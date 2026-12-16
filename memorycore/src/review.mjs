// memorycore/src/review.mjs —— 审核队列（候选先进待审区，人点头才入库）
//
// 对标 dsh-noema 的 review_list / review_decide：抽取出来的一条「事实」先不直接写进
// nodes.jsonl，而是进 nodes/pending.jsonl 等人（或模型）复核。
//
// ── 为什么值得加这一层（而不是"反正 --force 也能改"）──
//
//   抽取管道的错误率和它的产出量是同一个量级的问题：一次从 40 个会话里抽，
//   出来 300 条候选里总能有几条是"模型自己编的结论"或者"把助手的建议当成了主人的偏好"。
//   这些进了库就会**一直**参与检索（append-only，只能靠墓碑失效，不能删行），
//   而错误的记忆比没有记忆更贵 —— 它会被当成事实注入到每一轮里。
//   审核队列把"生成"和"入库"之间插一道闸：成本是一次 list + 一次 accept，
//   收益是库里不会出现没人看过的结论。
//
// ── 为什么默认行为不改（`mem write` 仍然直接入库）──
//
//   这是刻意的。自动抽取（tools/extract-sessions.mjs 那类）走审核；
//   人亲口说的一句话（`mem write`）走直通 —— 人已经复核过自己了。
//   如果连 write 都要排队，这个功能就会变成"每写一条都要再跑两条命令"，
//   于是所有人都会去用 --skip-review，闸门等于没有。
//
// ── 文件位置与形状 ──
//
//   nodes/pending.jsonl     候选项，一行一条：{ k, text, kind, tags, scope, source, why, createdAt }
//   nodes/review-log.jsonl  决策记录，一行一条，**只追加**：谁、什么时候、怎么判的
//
//   为什么放在 nodes/ 而不是 logs/：它和节点是同一种东西（都是要长期留的数据），
//   一起备份、一起搬家最省事。代价是 `store.scanNodes` 会按目录扫到它们 ——
//   那边已经用 NON_NODE_FILES 排掉了（加文件时记得同步）。
//
//   为什么 pending 用 jsonl 而不是 json 数组：**只追加**。待审区会被并发地投递
//   （抽取脚本在跑，人同时在 list），json 数组必须整体重写 —— 一次写坏就是全丢。
//
// ── 三条 IO 纪律（与 usegate / layers 一致）──
//
//   ① 所有入口不抛，返回 { ok:false, error }。审核队列坏掉不能挡住 mem write / inject。
//   ② accept **复用 writeNode**，不自己拼 append：三道闸 + 威胁扫描 + 锁 + 回读校验
//      一整套都在那边，绕过去就等于开了个后门（"审核过的所以要放行"是错的：
//      审核的是**内容该不该记**，"这条内容能不能安全落盘"是另一条独立的判据）。
//   ③ 决策的顺序是「先真写进 nodes.jsonl，再记账，最后才从 pending 移除」。
//      崩在中间最坏的结果是"一条候选被接受了两次"（第二次会被 sha1 重复闸拦住），
//      而不是"pending 里没了，nodes 里也没有" —— 后者是真丢数据。

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { appendLine, isId, loadLibrary, markDead, readJsonl, seqOf, writeNode } from './store.mjs';
import { localIso } from './time.mjs';
import { scanThreat } from './threats.mjs';

export const PENDING_REL = 'nodes/pending.jsonl';
export const REVIEW_LOG_REL = 'nodes/review-log.jsonl';

/** 候选自己的 id 空间：`c` + 毫秒时间戳 + 两位序号，与节点的 n 前缀区分开 */
export const CANDIDATE_RE = /^c\d{6,}$/;

const abs = (root, rel) => join(root, rel);
const ensureDir = (p) => mkdirSync(p, { recursive: true });

/** 决策合法性：只认这四个。拼错了要报，不能静默当 reject */
export const DECISIONS = Object.freeze(['accept', 'reject', 'edit', 'merge']);

/**
 * 造一个候选 id。
 *
 * 用时间戳而不是自增号：待审区是**只追加**的，没有一个"权威的计数器"可以原子地前推
 * （store 的 issueId 要拿锁、要读改写 meta，那是给节点用的）。
 * 时间戳 + 两位碰撞后缀在"一次抽 300 条"的量级下足够，而它的好处是**无状态**：
 * 两个进程同时投递也不会撞（毫秒不同）；真撞了也只是 display 层面重名，accept 不受影响
 * （accept 按 pending 里的行来认，不按 id 去 nodes 里找）。
 */
function nextCandidateId(existing, now) {
  const base = `c${now.getTime()}`;
  const used = new Set(existing.map((x) => String(x.id ?? '')));
  if (!used.has(base)) return base;
  for (let i = 1; i < 100; i++) {
    const id = `${base}${String(i).padStart(2, '0')}`;
    if (!used.has(id)) return id;
  }
  return `${base}${String(now.getTime() % 97).padStart(2, '0')}`;
}

/** 读待审区（含坏行统计，但**不抛**）。注释行与空行忽略。 */
export function listPending(root) {
  try {
    const { rows, bad } = readJsonl(root, PENDING_REL);
    const items = rows
      .map((r) => ({ id: String(r.data.id ?? ''), no: r.no, ...r.data }))
      .filter((x) => x.id);
    return { ok: true, items, bad: bad.length };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e), items: [], bad: 0 };
  }
}

/**
 * 投一条候选进待审区。**不检查重复**（那是 accept 时三道闸的活）：
 * 投递阶段就拦掉重复，会让"我想记下这条，但它和库里某条像"这件事在投递时静默消失。
 */
export function submitCandidate(root, item = {}, opts = {}) {
  try {
    const text = typeof item.text === 'string' ? item.text : '';
    if (!text.trim()) return { ok: false, error: '候选必须有 text（空候选没有复核的意义）' };

    const kind = item.kind ?? 'work';
    if (!['work', 'life', 'style', 'skill'].includes(kind)) {
      return { ok: false, error: `kind 必须是 work / life / style / skill，收到：${kind}` };
    }

    const now = opts.now ?? new Date();
    const { items: existing } = listPending(root);
    const id = item.id && CANDIDATE_RE.test(String(item.id))
      ? String(item.id)
      : nextCandidateId(existing, now);

    // 投递时就扫一遍威胁：**只记录不拦**（拦是 accept 时 writeNode 的活）。
    // 为什么现在也扫：复核的人看 list 的时候，最该先看到的是"这条像注入"，
    // 而不是等他 accept 了才被拒。这是给**人**的信息，不是闸。
    const threat = scanThreat(text);

    const tags = item.tags == null
      ? []
      : typeof item.tags === 'string'
        ? item.tags.split(',').map((s) => s.trim()).filter(Boolean)
        : item.tags;

    const row = {
      id,
      text,
      kind,
      ...(Array.isArray(tags) && tags.length ? { tags } : {}),
      ...(item.scope ? { scope: String(item.scope) } : {}),
      ...(item.source ? { source: String(item.source) } : {}),
      // why 是**为什么把它当候选**（来自哪个抽取规则 / 哪句话触发的）。复核的人靠它判断。
      ...(item.why ? { why: String(item.why).slice(0, 300) } : {}),
      ...(threat.level !== 'clean' ? { threat: threat.level, threatHits: threat.hits.map((h) => h.pattern) } : {}),
      createdAt: localIso(now),
      by: String(item.by ?? 'unknown'),
    };

    appendLine(root, PENDING_REL, row);
    return { ok: true, id, item: row };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** 追加一条决策记录。**永不抛** —— 记账失败不该改变"已经写进库"这个事实 */
function logDecision(root, entry) {
  try {
    appendLine(root, REVIEW_LOG_REL, entry);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * 把待审区里某些行**删掉**（只删这些 id）。
 *
 * 这是本模块唯一一处**非追加写**，所以必须说清楚为什么可以：
 *   pending.jsonl 不是事实库，是**工作队列**。队列的语义就是要能出队；
 *   只追加的话，accept 过的候选会永久留在 list 里，第二次 list 还是那一堆 ——
 *   于是"待审"这个词失去意义。
 *   事实库（nodes.jsonl / tombstones.jsonl）仍然严格 append-only，那条纪律没动。
 *
 * 写法：读全量 → 过滤 → 写临时文件 → rename。用 rename 是为了崩在中间也留完整的一份
 * （要么旧的整份在，要么新的整份在，不会出现半截文件）。
 * 代价是并发投递可能丢一条（抽取在跑、人同时在 accept）—— 这个窗口很小，
 * 而"待审区丢一条候选"的代价是"它没进队列，重新抽一次"，不是丢事实。
 * 真要并发送，得给 pending 加锁；现在没加，写在这里免得下一个人以为它是原子的。
 */
function removePending(root, ids) {
  const p = abs(root, PENDING_REL);
  if (!existsSync(p)) return { ok: true, removed: 0 };
  const want = new Set(ids);
  const lines = readFileSync(p, 'utf8').split('\n');
  const keep = [];
  let removed = 0;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    let obj = null;
    try {
      obj = JSON.parse(t);
    } catch {
      // 坏行原样保留：它可能是手写的注记，删掉就查不出问题在哪了
      keep.push(line);
      continue;
    }
    if (obj && want.has(String(obj.id))) {
      removed += 1;
      continue;
    }
    keep.push(line);
  }
  ensureDir(dirname(p));
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, keep.length ? `${keep.join('\n')}\n` : '', 'utf8');
  renameSync(tmp, p);
  return { ok: true, removed };
}

/** 把 `--ids` 的原始值解析成数组（CLI 与测试共用，容错到"逗号/空格都行"） */
export function parseIds(raw) {
  return String(raw ?? '')
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 裁决。
 *
 * @param {string} root
 * @param {string|string[]} idOrIds 候选 id（可批量）
 * @param {'accept'|'reject'|'edit'|'merge'} decision
 * @param {object} [opts]
 *   opts.text    edit 的新正文（单条时生效）
 *   opts.textById { [id]: text }  批量 edit 时逐条给正文
 *   opts.into    merge 的目标节点 id（如 n0123）
 *   opts.note    人写的一句话理由（进 review-log，也进节点 source）
 *   opts.by      谁判的（默认 'user'）
 *   opts.now
 *   opts.force / opts.forceMerge  透传给 writeNode（**默认不开**）
 * @returns {{ok:boolean, results:Array, error?:string}}
 */
export function decidePending(root, idOrIds, decision, opts = {}) {
  const ids = Array.isArray(idOrIds) ? idOrIds.map(String) : parseIds(idOrIds);
  if (!DECISIONS.includes(decision)) {
    return { ok: false, error: `decision 只能是 ${DECISIONS.join(' / ')}，收到：${decision}`, results: [] };
  }
  if (!ids.length) return { ok: false, error: '没有给候选 id', results: [] };

  const { items, ok } = listPending(root);
  if (!ok) return { ok: false, error: '待审区读不出来', results: [] };

  const byId = new Map(items.map((it) => [it.id, it]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) {
    return {
      ok: false,
      error: `待审区里没有这些 id：${missing.join(', ')}（可能是已经裁决过、或者已经被清出队列）`,
      results: [],
    };
  }

  const now = opts.now ?? new Date();
  const by = String(opts.by ?? 'user');
  const note = opts.note == null ? undefined : String(opts.note);
  const results = [];
  const accepted = []; // 真正进了 nodes 的候选 id，最后一起从 pending 移除

  for (const id of ids) {
    const cand = byId.get(id);

    // ── reject ──
    if (decision === 'reject') {
      results.push({ id, decision, ok: true });
      accepted.push(id);
      logDecision(root, { ts: localIso(now), id, decision, by, ...(note ? { note } : {}), text: cand.text });
      continue;
    }

    // ── merge ──
    if (decision === 'merge') {
      const into = String(opts.into ?? '');
      if (!isId(into)) {
        results.push({ id, decision, ok: false, error: `merge 需要 --into <节点id>，收到：${into || '（空）'}` });
        continue;
      }
      const { items: live } = loadLibrary(root);
      const target = live.find((it) => it.id === into);
      if (!target || target.dead) {
        results.push({ id, decision, ok: false, error: `目标节点不存在或已失效：${into}` });
        continue;
      }

      // 「并进已有的某条」在 append-only 的库里怎么实现：**写一条新节点 + 把旧的标死**。
      // 不原地改 target.text —— 那会破坏"nodes 永不改写"这条根纪律
      // （改写了就没法回答"这条记忆原来说的是什么"）。
      // 所以 merge = supersedes 语义 + 正文里带上两边的信息。
      //
      // 合并后的正文：候选的正文在前（它是新证据，是这次审核的价值），
      // 后面用「（并入 nX：原话）」带上旧条目 —— 不这么做，accept 完之后
      // 搜旧说法就再也搜不到目标节点了。
      const mergedText = `${cand.text}\n（并入 ${into}：${target.text}）`;
      const r = writeNode(
        root,
        {
          text: mergedText,
          kind: cand.kind ?? target.kind ?? 'work',
          tags: cand.tags ?? target.tags,
          scope: cand.scope ?? target.scope,
          source: note ? `review:${by}:${note}` : `review:${by}`,
          supersedes: into,
        },
        { now, ...(opts.force ? { force: true } : {}), ...(opts.forceMerge ? { forceMerge: true } : {}) },
      );
      if (!r.ok) {
        results.push({ id, decision, ok: false, error: writeFailText(r), reason: r.reason });
        continue;
      }
      results.push({ id, decision, ok: true, nodeId: r.id, mergedInto: into });
      accepted.push(id);
      logDecision(root, { ts: localIso(now), id, decision, by, into, nodeId: r.id, ...(note ? { note } : {}), text: cand.text });
      continue;
    }

    // ── accept / edit ──
    const text = decision === 'edit'
      ? String(opts.textById?.[id] ?? opts.text ?? cand.text)
      : cand.text;
    if (!text.trim()) {
      results.push({ id, decision, ok: false, error: 'edit 之后的正文是空的' });
      continue;
    }
    if (decision === 'edit' && text === cand.text && !opts.text && !opts.textById?.[id]) {
      // 说清"edit 没改东西"：静默当成 accept 会让人以为自己编辑过
      results.push({ id, decision, ok: false, error: 'edit 需要 --text "<新正文>"（没给新正文，什么都没做）' });
      continue;
    }

    // **复用 writeNode**：三道闸（含威胁扫描）、锁、发号、回读校验全在那边。
    // 不改这一条是硬要求：审核的是"该不该记"，不是"能不能安全落盘"。
    const r = writeNode(
      root,
      {
        text,
        kind: cand.kind ?? 'work',
        tags: cand.tags,
        scope: cand.scope,
        source: note ? `review:${by}:${note}` : `review:${by}`,
      },
      { now, ...(opts.force ? { force: true } : {}), ...(opts.forceMerge ? { forceMerge: true } : {}) },
    );
    if (!r.ok) {
      results.push({ id, decision, ok: false, error: writeFailText(r), reason: r.reason });
      continue;
    }
    results.push({
      id,
      decision,
      ok: true,
      nodeId: r.id,
      ...(decision === 'edit' ? { edited: true, text } : {}),
      ...(r.threat ? { threat: r.threat } : {}),
    });
    accepted.push(id);
    logDecision(root, {
      ts: localIso(now),
      id,
      decision,
      by,
      nodeId: r.id,
      ...(note ? { note } : {}),
      ...(decision === 'edit' ? { from: cand.text, to: text } : {}),
      ...(r.threat ? { threat: r.threat.hits.map((h) => h.pattern) } : {}),
    });
  }

  // 只移除**真正处理掉**的那些：失败的留在队列里，人可以改完再判
  if (accepted.length) {
    const rm = removePending(root, accepted);
    if (!rm.ok) {
      // 队列没清干净不是数据丢失（nodes 里已经有了），但要让人知道 list 会重复
      return { ok: true, results, warning: `决策已记账，但待审区没清干净：${rm.error}` };
    }
  }

  return { ok: true, results };
}

/** 把 writeNode 的失败翻译成人话（复核的人不该去读代码才知道为什么被拒） */
function writeFailText(r) {
  if (r.reason === 'threat') {
    const hits = (r.threat?.hits ?? []).map((h) => h.pattern).join(', ');
    return `威胁扫描拒绝（${hits}）。确实是研究笔记就加 --force`;
  }
  if (r.reason === 'duplicate') return '一模一样的内容已经在库里了（没重复写）';
  if (r.reason === 'near-duplicate') {
    const near = r.nearest?.item;
    return `和 ${near?.id ?? '某条'} 太像（相似度 ${r.nearest?.jaccard}）。确实是新事实就加 --force-merge`;
  }
  if (r.reason === 'busy') return `库被占用：${r.error?.message ?? '锁拿不到'}`;
  return r.error?.message ?? String(r.reason ?? '未知原因');
}

/** 决策记录摘要（`mem review log` 用；也给测试断言） */
export function readReviewLog(root, { limit = 50 } = {}) {
  try {
    const { rows, bad } = readJsonl(root, REVIEW_LOG_REL);
    const items = rows.map((r) => r.data);
    return { ok: true, items: items.slice(-limit), total: items.length, bad: bad.length };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e), items: [], total: 0, bad: 0 };
  }
}

/** 下一个节点号（给 list 显示"accept 之后会变成什么号"，仅供参考，不保证） */
export function peekNextNodeId(root) {
  try {
    const { maxSeq } = loadLibrary(root);
    return `n${maxSeq + 1}`;
  } catch {
    return 'n?';
  }
}
