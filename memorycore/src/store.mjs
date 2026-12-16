// 库的读写路径（规格 §9.1 发号 / §9.2 锁 / 附录 A 二 碎片格式 / 写入三道闸）
//
// 三条纪律，全部来自规格，改之前先看规格：
//   ① nodes 与 tombstones 都是**纯 append**，永不原地改写。失效靠追加墓碑行，
//      读侧合并。这样「append-only 不会写坏行」这个卖点才成立。
//   ② 发号在锁内读改写 index/meta.json，**失败宁可跳号不要重号**（异步代价不对称）。
//   ③ 追加后回读最后一行校验：解析得出来、id 与 text 对得上，才算写成。

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  readdirSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { checkWrite, GUARD_DEFAULTS } from './write-guard.mjs';
import { localIso, localMonth } from './time.mjs';
import { acquireLock } from './lock.mjs';
import { appendTrace, createTrace } from './trace.mjs';

export const KINDS = Object.freeze(['work', 'life', 'style', 'skill']);
const STABILITIES = Object.freeze(['stable', 'normal', 'volatile']);
export const SCHEMA_VERSION = 1;

/**
 * 作用域（抄 dsh-long-term-memory 的 user / global / workspace）。
 *
 * 为什么要有这一层：一份记忆库经常被两个来源同时写 —— 我自己抽出来的（workspace：
 * 这个仓库的端口、这个项目的路径）和主人亲口说的（user：他的偏好、他的习惯）。
 * 同一个词两边都有时，**主人的话该先于项目事实**，否则换个项目就带着旧项目的结论跑。
 *
 * 老数据没有 scope → 一律当 `global`（**不改老文件**：append-only 是这套库的根，
 * 批量重写一遍等于把"永不改写"这个卖点作废；读侧兜默认值零成本）。
 */
export const SCOPES = Object.freeze(['user', 'global', 'workspace']);
export const DEFAULT_SCOPE = 'global';

/** 读侧兜默认值：没有 scope / scope 不认识（手改过的库）都当 global */
export const scopeOf = (item) => (SCOPES.includes(item?.scope) ? item.scope : DEFAULT_SCOPE);

/**
 * 作用域优先级（**排序用**，不是分数）：user > workspace > global。
 * 数值本身来自 config 的 `retrieve.scopeBoost`，这里只定先后与"没配就是 0"。
 */
export const SCOPE_ORDER = Object.freeze({ user: 3, workspace: 2, global: 1 });


export const REL = Object.freeze({
  nodes: 'nodes/nodes.jsonl',
  tombstones: 'nodes/tombstones.jsonl',
  // 标注层（2026-11-29 加，配合记忆整理中间层）。
  //
  // 为什么 annotate 也要走"追加一行"而不是改节点那一行：
  //   节点的 source / stale 这类元数据，整理中间层会想把它们改掉（源头没了、这条过期了）。
  //   要么原地改 nodes.jsonl（= 打破 append-only，一次写坏就没法回滚到那一行），
  //   要么追加一条标注、读侧合并（= 和墓碑同一个套路，历史全留）。
  //   后者贵一次读，但它换来的是「标错了还能再标一次」—— 这正是中间层要的东西。
  //
  // 为什么放在库根、不放在 nodes/ 下：scanNodes 是按目录扫的，
  //   nodes/ 里任何 .jsonl 都会被当成节点（见那里的 NON_NODE_FILES 警告）。
  //   放在库根就没有这个陷阱 —— 老版本的 mem 读这个库时也只会当它不存在，不会读出幻影节点。
  annotations: 'annotations.jsonl',
  meta: 'index/meta.json',
  lexicon: 'index/lexicon.json',
  logs: 'logs',
});

const ID_RE = /^n(\d+)$/;
export const isId = (s) => typeof s === 'string' && ID_RE.test(s);
export const seqOf = (id) => (isId(id) ? Number(ID_RE.exec(id)[1]) : 0);

export class StoreError extends Error {
  constructor(message, code = 'STORE') {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

const abs = (root, rel) => join(root, rel);
const ensureDir = (p) => mkdirSync(p, { recursive: true });

// ───────────────────────────── 读 ─────────────────────────────

/**
 * 逐行读 jsonl。坏行**不抛**，记进 bad（读侧容错是规格要求：
 * 重复窗口宁可少挡一次，也不能因为一行脏数据让注入整体失效）。
 */
export function readJsonl(root, rel) {
  const p = abs(root, rel);
  if (!existsSync(p)) return { rows: [], bad: [] };
  const raw = readFileSync(p, 'utf8');
  const rows = [];
  const bad = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('不是对象');
      rows.push({ no: i + 1, data: obj });
    } catch (e) {
      bad.push({ no: i + 1, line, error: e.message });
    }
  }
  return { rows, bad };
}

/**
 * 只取 `seq > afterSeq` 的节点行（尾部重放用）。
 *
 * 为什么不做「从文件末尾倒读」：倒读的收益只有二十毫秒级的读取，却要为 UTF-8 块边界
 * 写一堆小心代码；真正贵的是 JSON.parse（十万行 0.2–1 s），而那是能省的 ——
 * 先用正则从行里抠 id，水位线以下的直接跳过不 parse。
 *
 * 没有 id 字段的行照样 parse（宁可多花一次，也不能因为快筛认不出就把新数据漏掉）。
 */
export function readRowsAfter(root, rel, afterSeq) {
  const p = abs(root, rel);
  if (!existsSync(p)) return { rows: [], bad: [] };
  const raw = readFileSync(p, 'utf8');
  const rows = [];
  const bad = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const m = /"id"\s*:\s*"n(\d+)"/.exec(line);
    if (m && Number(m[1]) <= afterSeq) continue;
    try {
      const obj = JSON.parse(line);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('不是对象');
      rows.push({ no: i + 1, data: obj });
    } catch (e) {
      bad.push({ no: i + 1, line, error: e.message });
    }
  }
  return { rows, bad };
}

/**
 * nodes/*.jsonl 全部扫一遍（doctor 重建 meta 与 loadLibrary 共用）
 *
 * ⚠ 这个函数**按目录扫**，所以 nodes/ 下任何新加的 jsonl 都会被当成条目。
 * 审核队列的 pending.jsonl / review-log.jsonl 就住在 nodes/ 里（与节点同一个磁盘邻居，
 * 便于一起备份），必须在这里排掉 —— 否则一条待审候选会被赋 id、进索引、被检索到，
 * 等于审核队列没起作用。**加新文件进 nodes/ 时先回来改这个集合。**
 */
const NON_NODE_FILES = new Set(['tombstones.jsonl', 'pending.jsonl', 'review-log.jsonl']);

export function scanNodes(root) {
  const items = [];
  const bad = [];
  const dir = abs(root, 'nodes');
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.jsonl') && !NON_NODE_FILES.has(f));
  } catch {
    files = [];
  }
  files.sort();
  for (const f of files) {
    const { rows, bad: b } = readJsonl(root, `nodes/${f}`);
    for (const r of rows) items.push(r.data);
    for (const x of b) bad.push({ ...x, file: f });
  }
  let maxSeq = 0;
  for (const it of items) {
    const s = seqOf(it.id);
    if (s > maxSeq) maxSeq = s;
  }
  return { items, bad, maxSeq };
}

/** 墓碑：id → {supersededBy, created} */
export function readTombstones(root) {
  const { rows, bad } = readJsonl(root, REL.tombstones);
  const map = new Map();
  for (const { data } of rows) {
    if (isId(data.id)) map.set(data.id, { supersededBy: data.supersededBy ?? null, created: data.created ?? null });
  }
  return { map, bad };
}

/**
 * 标注：id → {source?, stale?, staleSince?, revive?, note?, at}，**同一字段后来者覆盖**。
 *
 * 为什么不是整行覆盖：一次 apply 可能给同一条同时改 source 和打 stale，
 * 而两次 apply（隔天各一批）又可能各只说一件事。整行覆盖会让后一批
 * 悄悄把前一批的标注抹掉 —— 那种丢失不会报错，只会让"我明明标过"变成查无此事。
 * 所以按字段合并。
 *
 * `revive` 单独处理成**累积**（见到就置 true，行为不覆盖成 false）：
 * revive 是"撤销墓碑"这个动作的记号，它只能被后来的墓碑压过去（见 readEffectiveTombstones），
 * 不该被同一批里另一条无关标注顺手清掉。
 */
export function readAnnotations(root) {
  const { rows, bad } = readJsonl(root, REL.annotations);
  const map = new Map();
  for (const { data } of rows) {
    if (!isId(data.id)) continue;
    const prev = map.get(data.id) ?? {};
    const next = { ...prev };
    for (const k of ['source', 'stale', 'staleSince', 'staleReason', 'note', 'salience']) {
      if (data[k] !== undefined) next[k] = data[k];
    }
    if (data.revive) next.revive = true;
    // `at` 取最后一行的时间：revive 与墓碑比先后时要用它
    next.at = data.at ?? prev.at ?? null;
    map.set(data.id, next);
  }
  return { map, bad };
}

/**
 * **当前仍然生效**的墓碑 id 集合（revive 撤销过的除外）。
 *
 * 为什么要单独一个函数、而不是在 loadLibrary 里顺手算：
 *   索引有两条读路径 —— 全量重建（buildIndex(items) 用合并后的 it.dead）和
 *   尾部重放（applyTail 收一份墓碑 id 列表）。**重放那条走的是原始墓碑文件**，
 *   于是 revive 之后两条路径会得出不同的结论：重建说活的、重放说死的。
 *   这种分叉不会报错，只会让"这条到底活没活"取决于索引是重建的还是重放的。
 *   所以生效判定只写这一处，两边都调它。
 *
 * 规则：标注里的 revive 时间 ≥ 墓碑时间 → 墓碑作废。
 * 同一毫秒内的一对按"标注赢"处理（人是后来才想撤销的，系统时间没细到这个粒度）。
 */
export function readEffectiveTombstones(root) {
  const { map: tombs, bad: tombBad } = readTombstones(root);
  const { map: notes, bad: noteBad } = readAnnotations(root);
  const ids = new Set();
  for (const [id, t] of tombs) {
    const a = notes.get(id);
    if (a?.revive) {
      const tAt = Date.parse(t.created ?? '') || 0;
      const rAt = Date.parse(a.at ?? '') || 0;
      if (rAt >= tAt) continue;
    }
    ids.add(id);
  }
  return { ids, map: tombs, bad: [...tombBad, ...noteBad] };
}

/**
 * 读整库：nodes + 墓碑 + 标注，三层合并后的条目。
 *
 * 合并规则（**纯函数**，三份文件都只追加，所以怎么合并都只有一种结果）：
 *   dead     = 有条**仍然生效**的墓碑（见 readEffectiveTombstones）
 *   source   = 标注里给了就用标注的（孤儿 source 改写成 `orphan:...` 走这里）
 *   stale    = 标注里 stale:true 就在条目上带 `stale: true` + 原因/起点
 */
export function loadLibrary(root) {
  const { items, bad, maxSeq } = scanNodes(root);
  const { ids: deadIds, map: tombs, bad: tombBad } = readEffectiveTombstones(root);
  const { map: notes } = readAnnotations(root);

  const merged = items.map((it) => {
    const t = tombs.get(it.id);
    const a = notes.get(it.id);
    const dead = !!it.dead || deadIds.has(it.id);
    // 活过来之后 supersededBy 一并清掉：指向的那条新记忆还在，
    // 但"这条被它取代"这个结论已经被撤销了，留着会让 explain 说错话
    const supersededBy = dead ? (t?.supersededBy ?? it.supersededBy ?? null) : (t ? null : (it.supersededBy ?? null));

    const out = { ...it, dead, supersededBy };
    if (a) {
      if (a.source !== undefined) out.source = a.source;
      if (a.stale) {
        out.stale = true;
        if (a.staleSince) out.staleSince = a.staleSince;
        if (a.staleReason) out.staleReason = a.staleReason;
      }
      if (typeof a.salience === 'number' && Number.isFinite(a.salience)) {
        out.salience = a.salience;
      }
    }
    return out;
  });

  return { items: merged, live: merged.filter((it) => !it.dead), bad: [...bad, ...tombBad], maxSeq };
}

// ──────────────────────── meta / 发号 ────────────────────────

/**
 * 读 index/meta.json。缺失或坏掉时用「扫全库的 max」兜底 ——
 * 这让「别人给的库」「手改过的库」「从备份恢复的库」都能直接接管。
 * **只往前推，不往回退**（退回去就重号）。
 */
export function readMeta(root) {
  const p = abs(root, REL.meta);
  const scanned = () => {
    const { maxSeq } = scanNodes(root);
    return { schema: SCHEMA_VERSION, lastSeq: maxSeq, rebuilt: true, scannedMax: maxSeq };
  };
  if (!existsSync(p)) return scanned();
  try {
    const m = JSON.parse(readFileSync(p, 'utf8'));
    if (!m || !Number.isInteger(m.lastSeq) || m.lastSeq < 0) return scanned();
    const base = { schema: m.schema ?? SCHEMA_VERSION, lastSeq: m.lastSeq, rebuilt: false };
    return base.lastSeq === 0 ? { ...base, ...scanned(), lastSeq: Math.max(base.lastSeq, scanNodes(root).maxSeq) } : base;
  } catch {
    return scanned();
  }
}

/** 原子写 meta（tmp + rename）。失败就抛，调用方不许吞 */
export function writeMeta(root, meta) {
  const p = abs(root, REL.meta);
  ensureDir(dirname(p));
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ schema: SCHEMA_VERSION, lastSeq: meta.lastSeq }) + '\n');
  renameSync(tmp, p);
}

/**
 * 发号。**必须在锁内调用。**
 * 先把 meta 推到新号，再返回 —— 之后 append 失败也留着这个号（跳号），
 * 因为重号的代价是两条记忆抢一个 id，而且静默。
 *
 * 号取 `max(meta.lastSeq, 库里真实最大序号) + 1`，不是单纯 `meta + 1`：
 * meta 可能被人手改小、从旧备份恢复、或者被 `git checkout` 回退。那时
 * 「meta + 1」会发出一个已经存在的 id，两条不同的记忆从此共用一个号 ——
 * 读侧只按 id 去重，谁也发现不了。每次写入本来就扫了全库，核对 max 不额外花钱。
 */
export function issueId(root) {
  const { lastSeq } = readMeta(root);
  const { maxSeq } = scanNodes(root);
  const seq = Math.max(lastSeq, maxSeq) + 1;
  writeMeta(root, { lastSeq: seq });
  return { id: `n${seq}`, seq };
}

// ──────────────────────── 追加与校验 ────────────────────────

export function appendLine(root, rel, obj) {
  const p = abs(root, rel);
  ensureDir(dirname(p));
  appendFileSync(p, JSON.stringify(obj) + '\n', { encoding: 'utf8' });
  return p;
}

/** 回读最后一行：能解析、且是指定 id 的那条，才算写成 */
export function readBackLast(root, rel, expectId) {
  const p = abs(root, rel);
  if (!existsSync(p)) return { ok: false, error: '文件不存在' };
  const lines = readFileSync(p, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last) return { ok: false, error: '文件是空的' };
  let obj;
  try {
    obj = JSON.parse(last);
  } catch (e) {
    return { ok: false, error: `最后一行不是合法 JSON：${e.message}`, line: last };
  }
  if (expectId && obj.id !== expectId) {
    return { ok: false, error: `最后一行 id 是 ${obj.id}，期望 ${expectId}`, line: last };
  }
  return { ok: true, line: last, obj };
}

// ──────────────────────── 写入 ────────────────────────

/** 校验一条待写碎片；不合法直接抛（**不往库里写半条**） */
export function validateNode(input) {
  if (!input || typeof input !== 'object') throw new StoreError('写入内容必须是对象', 'BAD_INPUT');
  const text = typeof input.text === 'string' ? input.text : '';
  if (text.trim() === '') throw new StoreError('text 不能为空（零信息碎片）', 'EMPTY');
  const kind = input.kind ?? 'work';
  if (!KINDS.includes(kind)) {
    throw new StoreError(`kind 必须是 ${KINDS.join(' / ')} 之一，收到：${kind}`, 'BAD_KIND');
  }
  const tags = input.tags == null ? [] : typeof input.tags === 'string' ? input.tags.split(',').map((s) => s.trim()).filter(Boolean) : input.tags;
  if (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string')) {
    throw new StoreError('tags 必须是字符串数组（或逗号分隔的字符串）', 'BAD_TAGS');
  }
  let weight = input.weight ?? 0.5;
  if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 1) {
    throw new StoreError(`weight 必须是 0–1 的数，收到：${input.weight}`, 'BAD_WEIGHT');
  }
  // scope 只在**显式给了**的时候校验：不传 = 不写这个字段（老库的形状保持原样），
  // 传了就一定得是三个合法值之一。给个错值静默当 global 是最坏的一种，
  // 因为它会让「--scope user 写的，搜的时候却按 global 排」这种故障永远查不出来。
  if (input.scope != null && !SCOPES.includes(input.scope)) {
    throw new StoreError(`scope 必须是 ${SCOPES.join(' / ')} 之一，收到：${input.scope}`, 'BAD_SCOPE');
  }
  const stability = typeof input.stability === 'string' && STABILITIES.includes(input.stability.trim().toLowerCase())
    ? input.stability.trim().toLowerCase()
    : null;
  const rawEvidence = typeof input.evidence === 'string' ? input.evidence.trim().replace(/\s+/g, ' ') : '';
  const evidence = rawEvidence ? [...rawEvidence].slice(0, 180).join('') : '';
  return { text, kind, tags, weight, scope: input.scope ?? null, stability, evidence };
}

/**
 * 写侧轻量决策审计日志（P14）：记录每次 writeNode 的落盘/拒写/替代决策到 `logs/write-YYYYMM.jsonl`。
 * 纪律：旁路永不抛、绝不进入 nodes.jsonl、不污染主库 git diff。
 */
function appendWriteLog(root, entry, now = new Date()) {
  try {
    const file = join(root, 'logs', `write-${localMonth(now)}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    const row = {
      v: 1,
      ts: localIso(now),
      ...entry,
    };
    appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
  } catch {
    /* 审计日志失败绝不影响主写入路径 */
  }
}

/** 读取最近的写侧决策审计流水（新到旧，永不抛）。 */
export function readWriteLog(root, { limit = 40 } = {}) {
  try {
    const dir = join(root, 'logs');
    if (!existsSync(dir)) return [];
    const files = readdirSync(dir)
      .filter((f) => /^write-\d{6}\.jsonl$/.test(f))
      .sort()
      .reverse();
    const out = [];
    const cap = Math.max(1, Math.min(200, Number(limit) || 40));
    for (const f of files) {
      const lines = readFileSync(join(dir, f), 'utf8').split('\n').filter((l) => l.trim()).reverse();
      for (const line of lines) {
        try {
          out.push(JSON.parse(line));
        } catch {
          /* skip bad line */
        }
        if (out.length >= cap) return out;
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** 完整写路径。**唯一往库里写条目的入口。**
 *
 * 流程（顺序不能换）：
 *   校验 → 占锁 → 读 live → 三道闸 → 发号（meta 前推）→ append → 回读校验
 *   → 可选 supersedes 墓碑 → 放锁
 *
 * @returns {{ok:true, id:string, item:object, warn?:string, nearest?:object}
 *          |{ok:false, reason:'duplicate'|'near-duplicate', nearest:object}}
 *          |{ok:false, reason:'busy', error:Error}}
 */
export function writeNode(root, input, opts = {}) {
  const cfg = { ...GUARD_DEFAULTS, ...(opts.guard ?? {}) };
  const now = opts.now ?? new Date();
  const enableTrace = opts.trace !== false;
  const pTag = Array.isArray(input?.tags)
    ? input.tags.find((t) => typeof t === 'string' && t.startsWith('persona:'))
    : null;
  const tr = enableTrace
    ? createTrace({
        op: 'write',
        personaId: pTag ? pTag.slice('persona:'.length) : 'default',
        inputSummary: input?.text ?? '',
        plane: 'essence',
        now,
      })
    : null;

  let base;
  try {
    base = validateNode(input);
    tr?.step('validate', { kind: base.kind, scope: base.scope || null, textLen: [...base.text].length });
  } catch (e) {
    if (tr) {
      tr.step('validate', { failed: true }, false);
      appendTrace(root, tr.finish({ ok: false, status: 'error', error: e, now }), now);
    }
    throw e;
  }

  let lock;
  try {
    lock = acquireLock(abs(root, 'nodes'), {
      timeoutMs: opts.timeoutMs ?? 5000,
      staleMs: opts.staleMs ?? 60_000,
      cmd: 'write',
    });
    tr?.step('lock', { acquired: true });
  } catch (e) {
    if (tr) {
      tr.step('lock', { acquired: false }, false);
      appendTrace(root, tr.finish({ ok: false, status: 'error', error: e, resultSummary: { reason: 'busy' }, now }), now);
    }
    return { ok: false, reason: 'busy', error: e, ...(tr ? { traceId: tr.traceId } : {}) };
  }

  try {
    const { live } = loadLibrary(root);

    // 三道闸：force 跳过全部；forceMerge 只跳近重复
    if (!opts.force) {
      const texts = live.map((it) => it.text ?? '');
      const verdict = checkWrite(base.text, texts, {
        // forceMerge 只该放过「近重复」，**不该放过威胁** —— 那两道是完全不同的判据。
        // 把 jaccardThreshold 抬到 2 是它原来的做法（放过近重复），威胁扫描另有开关。
        jaccardThreshold: opts.forceMerge ? 2 : cfg.jaccardThreshold,
        minCharsForNearDup: cfg.minCharsForNearDup,
        maxLenRatio: cfg.maxLenRatio,
        warnChars: cfg.warnChars,
        threatScan: opts.threatScan ?? cfg.threatScan,
      });
      if (!verdict.ok) {
        if (verdict.reason === 'threat') {
          appendWriteLog(root, {
            action: 'reject',
            reason: 'threat',
            kind: base.kind,
            source: input.source ? String(input.source) : null,
            textPreview: [...base.text].slice(0, 60).join(''),
          }, now);
          // 单独一条路径：威胁不是"和某条太像"，报错文案完全不同（见 bin/mem.mjs 的 cmdWrite）
          if (tr) {
            tr.step('guard', { passed: false, reason: 'threat' }, false);
            appendTrace(root, tr.finish({ ok: false, status: 'reject', resultSummary: { reason: 'threat' }, now }), now);
          }
          return { ok: false, reason: 'threat', threat: verdict.threat, ...(tr ? { traceId: tr.traceId } : {}) };
        }
        const nearest = verdict.nearest ? { ...verdict.nearest, item: live[verdict.nearest.index] } : null;
        appendWriteLog(root, {
          action: 'reject',
          reason: verdict.reason,
          nearestId: nearest?.item?.id ?? null,
          kind: base.kind,
          source: input.source ? String(input.source) : null,
          textPreview: [...base.text].slice(0, 60).join(''),
        }, now);
        if (tr) {
          tr.step('guard', { passed: false, reason: verdict.reason, nearestId: nearest?.item?.id ?? null }, false);
          appendTrace(root, tr.finish({ ok: false, status: 'reject', resultSummary: { reason: verdict.reason, nearestId: nearest?.item?.id ?? null }, now }), now);
        }
        return { ok: false, reason: verdict.reason, nearest, ...(tr ? { traceId: tr.traceId } : {}) };
      }
      tr?.step('guard', { passed: true, warn: Boolean(verdict.warn), threatWarn: Boolean(verdict.threat && verdict.threat.level === 'warn') });
      opts._warn = verdict.warn;
      opts._nearest = verdict.nearest;
      // warn 级的威胁：写进去，但**在节点上留记号**。为什么是写进节点而不是只写日志：
      // 记忆库会被拷到别的机器、从备份恢复，而 logs/ 常常不跟着走。
      // 记号长在数据上，才不会在搬运过程中丢掉。
      opts._threat = verdict.threat && verdict.threat.level === 'warn' ? verdict.threat : null;
    }

    const rawRef =
      input.rawRef && typeof input.rawRef === 'object' && !Array.isArray(input.rawRef)
        ? {
            ...(input.rawRef.sessionId ? { sessionId: String(input.rawRef.sessionId) } : {}),
            ...(input.rawRef.ts ? { ts: String(input.rawRef.ts) } : {}),
            ...(input.rawRef.personaId ? { personaId: String(input.rawRef.personaId) } : {}),
            ...(input.rawRef.rawFile ? { rawFile: String(input.rawRef.rawFile).replace(/\\/g, '/').slice(0, 180) } : {}),
            ...(Number.isInteger(input.rawRef.line) && input.rawRef.line >= 1 ? { line: input.rawRef.line } : {}),
          }
        : typeof input.rawRef === 'string' && input.rawRef.trim()
          ? input.rawRef.trim().slice(0, 160)
          : null;
    const hasRawRef = rawRef && (typeof rawRef === 'string' || Object.keys(rawRef).length > 0);
    // P16 双平面显式溯源锚点数组：每条指向 EVIDENCE 平面的 rawFile + line + ts
    const evidenceRefs = Array.isArray(input.evidenceRefs)
      ? input.evidenceRefs
          .filter((r) => r && typeof r === 'object' && !Array.isArray(r))
          .slice(0, 6)
          .map((r) => ({
            ...(r.sessionId ? { sessionId: String(r.sessionId).slice(0, 120) } : {}),
            ...(r.rawFile ? { rawFile: String(r.rawFile).replace(/\\/g, '/').slice(0, 180) } : {}),
            ...(Number.isInteger(r.line) && r.line >= 1 ? { line: r.line } : {}),
            ...(r.ts ? { ts: String(r.ts).slice(0, 64) } : {}),
            ...(r.personaId ? { personaId: String(r.personaId).slice(0, 48) } : {}),
          }))
          .filter((r) => Object.keys(r).length > 0)
      : [];
    const supersedesId = typeof input.supersedes === 'string' && isId(input.supersedes.trim())
      ? input.supersedes.trim()
      : null;

    const item = {
      v: SCHEMA_VERSION,
      id: null,
      text: base.text,
      kind: base.kind,
      ...(base.tags.length ? { tags: base.tags } : {}),
      ...(base.scope ? { scope: base.scope } : {}),
      ...(base.stability ? { stability: base.stability } : {}),
      ...(base.evidence ? { evidence: base.evidence } : {}),
      ...(hasRawRef ? { rawRef } : {}),
      ...(evidenceRefs.length ? { evidenceRefs } : {}),
      ...(supersedesId ? { supersedes: supersedesId } : {}),
      ...(input.source ? { source: String(input.source) } : {}),
      created: localIso(now),
      ...(input.weight != null ? { weight: base.weight } : {}),
      ...(opts._threat ? { threatWarn: true } : {}),
    };

    const { id } = issueId(root); // meta 已前推；下面任何一步失败都是跳号，不是重号
    item.id = id;

    appendLine(root, REL.nodes, item);

    const back = readBackLast(root, REL.nodes, id);
    if (!back.ok) {
      throw new StoreError(`写入后回读校验失败：${back.error}（id ${id} 已占用，不回退 meta）`, 'READBACK');
    }

    // supersedes：追加墓碑（旧条不改，读侧合并）
    const supersedes = input.supersedes ?? opts.supersedes;
    if (supersedes) {
      if (!isId(supersedes)) throw new StoreError(`supersedes 必须是 id，收到：${supersedes}`, 'BAD_SUPERSEDES');
      const exists = live.some((it) => it.id === supersedes);
      if (!exists) throw new StoreError(`supersedes 指向的条目不存在：${supersedes}`, 'BAD_SUPERSEDES');
      appendLine(root, REL.tombstones, {
        v: SCHEMA_VERSION,
        id: supersedes,
        dead: true,
        supersededBy: id,
        created: item.created,
      });
    }

    const srcStr = input.source ? String(input.source) : null;
    const isAutoSource = Boolean(srcStr && /^(?:proxy:auto-extract|auto)/i.test(srcStr));
    const grounded = Boolean(base.evidence || hasRawRef || evidenceRefs.length || !isAutoSource);
    appendWriteLog(root, {
      action: 'write',
      rule: opts.force ? 'force' : (isAutoSource ? 'auto-extract' : 'explicit'),
      id,
      kind: base.kind,
      source: srcStr,
      grounded,
      ...(evidenceRefs.length ? { evidenceRefCount: evidenceRefs.length } : {}),
      ...(base.stability ? { stability: base.stability } : {}),
      ...(base.evidence ? { hasEvidence: true } : {}),
      ...(supersedes ? { supersedes } : {}),
      ...(opts._threat ? { threatWarn: true } : {}),
      textPreview: [...base.text].slice(0, 60).join(''),
    }, now);

    if (tr) {
      tr.step('commit', { id, grounded, evidenceRefCount: evidenceRefs.length, supersedes: supersedes || null });
      appendTrace(
        root,
        tr.finish({
          ok: true,
          status: 'ok',
          plane: evidenceRefs.length || hasRawRef ? 'hybrid' : 'essence',
          resultSummary: { id, kind: base.kind, grounded, evidenceRefCount: evidenceRefs.length },
          now,
        }),
        now,
      );
    }

    return {
      ok: true,
      id,
      item,
      ...(tr ? { traceId: tr.traceId } : {}),
      ...(opts._warn ? { warn: opts._warn } : {}),
      ...(opts._nearest ? { nearest: opts._nearest } : {}),
      ...(opts._threat ? { threat: opts._threat } : {}),
    };
  } finally {
    lock.release();
  }
}

/** 手动标死（不改行，追加墓碑）。幂等。 */
export function markDead(root, id, { by = null, now = new Date() } = {}) {
  if (!isId(id)) throw new StoreError(`不是合法 id：${id}`, 'BAD_ID');
  const { items } = loadLibrary(root);
  const target = items.find((it) => it.id === id);
  if (!target) throw new StoreError(`条目不存在：${id}`, 'NOT_FOUND');
  if (target.dead) return { ok: true, id, already: true };
  if (by != null && !isId(by)) throw new StoreError(`supersededBy 必须是 id，收到：${by}`, 'BAD_ID');
  appendLine(root, REL.tombstones, {
    v: SCHEMA_VERSION,
    id,
    dead: true,
    ...(by ? { supersededBy: by } : {}),
    created: localIso(now),
  });
  return { ok: true, id, already: false };
}

const SALIENCE_ALIASES = Object.freeze({
  error: -2,
  wrong: -2,
  irrelevant: -1,
  low: -1,
  normal: 0,
  important: 1,
  high: 1,
  core: 2,
  critical: 2,
});

/**
 * 归一化显式显著性权重（-2..+2；支持语义别名 error/irrelevant/normal/important/core）。
 * @param {unknown} raw
 * @returns {number | null}
 */
export function normalizeSalience(raw) {
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(SALIENCE_ALIASES, key)) return SALIENCE_ALIASES[key];
    const parsed = Number(key);
    if (!Number.isFinite(parsed)) return null;
    return Math.max(-2, Math.min(2, Math.round(parsed * 10) / 10));
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(-2, Math.min(2, Math.round(raw * 10) / 10));
  }
  return null;
}

/**
 * 给一条记忆加标注（不改行，追加 annotations.jsonl）。幂等性交给调用方判。
 *
 * 与 markDead 分成两个函数的理由：**它们的可逆性不同**。
 * 标死是不可逆的（这条永不再被召回，只能靠 revive 追加撤销）；标注是可逆的
 * （再标一次覆盖同一字段就行）。中间层的 stale / orphan / salience 均走这里 ——
 * 这些标注不改"这条还在不在"，只追加元信息。
 *
 * @param {object} patch 可含 source / stale / staleReason / note / salience
 */
export function annotate(root, id, patch = {}, { now = new Date() } = {}) {
  if (!isId(id)) throw new StoreError(`不是合法 id：${id}`, 'BAD_ID');
  const { items } = loadLibrary(root);
  if (!items.some((it) => it.id === id)) throw new StoreError(`条目不存在：${id}`, 'NOT_FOUND');
  const row = { v: SCHEMA_VERSION, id, at: localIso(now) };
  if (patch.source !== undefined) row.source = String(patch.source);
  if (patch.stale !== undefined) {
    row.stale = !!patch.stale;
    // 打上 stale 时顺手记起点：以后想按"过期多久了"排序或自动清理时，
    // 这一列是唯一的时间依据（节点自己的 created 说的是"什么时候记下的"，不是"什么时候被发现过时"）
    if (patch.stale) row.staleSince = patch.staleSince ?? row.at;
  }
  if (patch.staleReason !== undefined) row.staleReason = String(patch.staleReason);
  if (patch.note !== undefined) row.note = String(patch.note);
  if (patch.salience !== undefined) {
    const sal = normalizeSalience(patch.salience);
    if (sal === null) throw new StoreError(`非法 salience 值：${patch.salience}（应为 -2..2 或 error/irrelevant/normal/important/core）`, 'BAD_SALIENCE');
    row.salience = sal;
  }
  appendLine(root, REL.annotations, row);
  return { ok: true, id, row };
}

/**
 * 撤销一条墓碑（追加 revive 标注，读侧按时间戳判先后）。
 *
 * 这个函数存在的理由只有一个：**中间层的回滚**。
 * 第三道闸发现基线掉了要回滚整批，而被回滚的那批里可能有 markDead ——
 * 物理上不能删墓碑行（append-only），所以只能追加一条"我又把它救回来了"。
 *
 * 它是整套设计里最不优雅的一处，必须说清代价：每一次错误的标死 + 回滚，
 * 都会在库里留下两行历史。这不影响正确性（读侧按时间合并），
 * 但库会越来越啰嗦 —— 这正是"标死必须隔天确认"这条路要走窄的原因。
 */
export function revive(root, id, { note = null, now = new Date() } = {}) {
  if (!isId(id)) throw new StoreError(`不是合法 id：${id}`, 'BAD_ID');
  const { items } = loadLibrary(root);
  if (!items.some((it) => it.id === id)) throw new StoreError(`条目不存在：${id}`, 'NOT_FOUND');
  const row = { v: SCHEMA_VERSION, id, at: localIso(now), revive: true };
  if (note) row.note = String(note);
  appendLine(root, REL.annotations, row);
  // 派生索引里有一份"谁死了"的集合，而重放**只会往里加、不会往外拿**（applyTail 的 killed 只增）。
  // 所以 revive 之后那份缓存永远是错的，且不会自愈 —— 只能扔掉让它重建。
  // 代价是一次重建（这个库约 3 秒），换来的是"撤回标死"真的立刻生效。
  invalidateIndex(root);
  return { ok: true, id, row };
}

/**
 * 扔掉派生索引，让下一次读自己重建。
 *
 * 只删 index/lexicon.json 这一个文件（**派生缓存**，可从 nodes 重建）；
 * index/meta.json 是发号用的，绝对不碰 —— 那是"不能往回退"的东西。
 * 失败静默：删不掉只会退化成"多一次重建也不亏"，不该让撤销标死本身失败。
 */
function invalidateIndex(root) {
  try {
    const p = abs(root, REL.lexicon);
    if (existsSync(p)) unlinkSync(p);
  } catch {
    /* 静默降级：缓存清不掉不影响正确性，下一次 loadIndex 的自洽校验会兜住 */
  }
}
