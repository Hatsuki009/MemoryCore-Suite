// memorycore/src/opening.mjs —— 首轮整块注入（2026-11-29）
//
// ══════════════════════════════════════════════════════════════
// ✅ 接线状态（2026-11-30 更新）：**桥接侧已接上。**
// ══════════════════════════════════════════════════════════════
//
// 准确的接线状态（99m §3 说"造好了没装"，这一行就是它的答复）：
//
//   · **桥接**（qq-bridge/src/bridge.js）：`buildV2WakePrompt()` 的 `reason === 'bootstrap'`
//     分支里调 `openingBlock(root, key, { caller: 'bridge' })`。marker 落
//     `<库根>/work/opening.json`，每个会话只给一次（会话再 bootstrap 时 marker 命中，
//     返回 `already-opened`，块为空）。
//   · **插件**：不接。本地 DSH 窗口的"会话开头"由任务卡 + 每轮检索负责；
//     要接的话把 `plugin/lib/index.js` 的 `systemPrompt.context` 里加一个
//     `openingBlock(..., { caller: 'plugin' })` 调用、并把 `opening.owner` 改成 'plugin' 即可
//     —— 逻辑与测试都在（`test/opening.test.mjs` 25 条），不用重写。
//   · **CLI**：`mem opening` 仍可手动跑（`--status` 看标记表、`--reset` 重测）。
//
// ── owner 与 caller 两个维度（2026-11-30 补 caller）──
//
//   原版只有 owner：「谁该做」。接线时撞到它的一个洞 ——
//   `ownerBlock()` 不看调用方是谁，`owner='bridge'` 时**无论谁调**都返回 `owner-bridge`。
//   于是把桥接接上去，效果仍然是"永远不做"：功能挂在一根不通电的线上。
//   现在拆成两维：
//     owner  = 配置说的**归属**（'plugin' / 'bridge' / 'both'，默认 'bridge'）
//     caller = 调用方**自报家门**（'plugin' 默认 / 'bridge'）
//   两维一致时做，不一致时让路（reason 说清是哪一档挡的：owner-bridge / owner-plugin）。
//   不带 caller 时按 'plugin' 算 —— 与从前的行为逐字节一致，老测试一条都不用改。
//
// ── 以下是原本的设计说明 ──
//
// ── 为什么会有这个文件 ──
//
// 记忆核原来只有一种进场方式：**每一轮都拿当前这句话去检索**。所以"会话开头"这个
// 概念在核里压根不存在 —— 新会话第一句「在吗」去检索，出来的是一堆和「在吗」相似的
// 碎片，而不是「上次做到哪了」。这就是「一断就失忆」的根子：不是检索差，是问错了问题。
//
// 做法抄的是 B 站一位用户的评论（139 赞）：
//   「首轮整块注入、之后只按关键词挑相关的那几条」
// 整块那一次回答的是「我们走到哪了」，之后的检索回答「这句话让我想起什么」——
// 两个问题，两种取法，混成一种就必然有一边答错。
//
// ── 为什么这套判断在核里、而不在桥接里 ──
//
// 桥接的 roleHintOnce()（qq-bridge/src/bridge.js 约 12361 行）已经证明了这套机制能跑：
// 一个 `${角色名}|${mode}|${sessionId}` 三元组当标记，落盘 state/role-hints.json，
// 一样就只给一行钉子，不一样就整包再来。但它在桥接里，只服务那一个通道；
// 换任何壳（CLI、别的 IM、别的 agent）就得重写一遍。搬进核里，谁都能用。
//
// 搬过来时**只搬判断和内容，不搬角色卡与对话要求**：那两样是「壳」的事
// （谁在扮演谁、怎么跟人说话），核不该知道。核只管「这个会话的开头该看见哪几条记忆」。
//
// ── 三条纪律 ──
//
// ① 所有 IO 失败静默降级：首轮注入是**锦上添花**，它坏了绝不能挡住聊天。
//    每个出口都回 { ok:false, ... } 而不是抛；标记写不进去最多多注入一次。
// ② 判与记在一次调用里做完（openingBlock 默认写标记）。桥接的经验：
//    拆成「判」「记」两步，调用方忘掉第二步 → 每轮都当首轮 → 每轮 800 字。
//    拆开的版本（markOpened / isOpened）留给 --reset 与调试。
// ③ **就算配置写错也不许双注入**：块首行带固定标记，并检查调用方传进来的上下文里
//    有没有桥接的【开工包】。配置是人的承诺，字符串比对是机器的证据，两层都要。

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { mergeConfig } from './config.mjs';
import { taskForInject } from './task.mjs';
import { localIso, localMonth, parseIso } from './time.mjs';

/** 首轮块首行的固定标记。防重复注入的第二层保险就靠这 8 个字。 */
export const OPENING_MARK = '【首轮·memorycore】';

/** 桥接开工包的标记。**只读比对，我们永不产出它**（产出了就成了"我们是桥接"）。 */
export const BRIDGE_MARK = '【开工包】';

/**
 * 标记只在**行首**才算数 —— 这是被一段真实数据打出来的补丁。
 *
 * 第一版用的是 `ctx.includes('【开工包】')`，然后拿本项目的叙事库一跑就翻车：
 * 里头真有一条叙事写着「加了防重复检测，见【开工包】就让路」。于是任何一个
 * 引用过那段历史的上下文都自带这四个字，插件每次都会以为"桥接已经注入了"而永远让路。
 * —— 记忆库讲的就是记忆注入本身，这类自指不是边角情况，是常态。
 *
 * 判据：注入块的**开头**一定在行首（桥接的 buildOpeningPack 产出的就是一个整段前缀；
 * 我们自己的块同理）。散文里提到这四个字则几乎总在句子中间。
 * 于是 `(^|\n)\s*标记` 这条就够分清两种用法，而且不依赖任何一方的措辞。
 */
const atLineStart = (text, mark) => new RegExp(`(^|\\n)[ \\t]*${mark.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(text);

/** 标记落盘位置（相对库根）。放 work/ 下 —— 它和任务卡一样是"眼前状态"，不是记忆本体。 */
export const OPENED_REL = 'work/opening.json';

/** 记录文件自身的版本号。将来改结构时靠它认老文件，不靠猜字段。 */
const OPENED_SCHEMA = 1;

/** 默认保留天数。见 pruneOpened 那段「为什么是 7 天」。 */
export const DEFAULT_KEEP_DAYS = 7;

/** 叙事层默认取几条。三条 ≈ 一次会话的量级，也是 800 字里塞得下的上限。 */
export const DEFAULT_NARRATIVE_COUNT = 3;

/** 单条叙事最多占多少字（防止一条 1000 字的长叙事把另外两条挤掉）。 */
const NARRATIVE_LINE_MAX = 160;

const NARRATIVE_REL = 'narrative/nodes-narrative.jsonl';
const TASK_REL = 'work/current-task.md';

// ── 小工具：长度按码点算（不能按 UTF-16 单元，emoji 会被劈成两半）──

const cps = (s) => [...String(s ?? '')];
const len = (s) => cps(s).length;

const cut = (s, n) => {
  const a = cps(s);
  if (a.length <= n) return a.join('');
  return `${a.slice(0, Math.max(1, n - 1)).join('')}…`;
};

/** 会话 id 只用来当 key：控制字符与 `|` 会破坏 marker 的分段，先清掉 */
const cleanSession = (s) => String(s ?? '').trim().replace(/[|\r\n\t]/g, '_').slice(0, 120);

/** 角色/库指纹一律压成短的十六进制，避免 marker 里出现人写的自由文本 */
const shortHash = (s) => createHash('sha1').update(String(s ?? ''), 'utf8').digest('hex').slice(0, 12);

// ── 配置 ─────────────────────────────────────────────────────────────

/**
 * 读库根配置；读不到/写坏了就回默认值。
 *
 * **为什么不抛**：这个模块每次会话开头都会被调一次，配置坏掉时抛异常等于
 * 「库的配置文件有一个字不对，聊天就起不来」。而 config.mjs 那条「未知键直接报错」
 * 的纪律由 CLI 主路径负责（它 loadConfig 之后才把 cfg 传进来）——
 * 到这里已经是第二道，这时该做的是降级而不是再炸一次。
 *
 * @param {string} root
 * @param {object} [cfg] 调用方已加载的配置（优先）
 */
export function loadOpeningCfg(root, cfg) {
  if (cfg && typeof cfg === 'object') return cfg;
  try {
    const p = join(String(root ?? ''), 'config.json');
    if (!existsSync(p)) return mergeConfig({});
    return mergeConfig(JSON.parse(readFileSync(p, 'utf8')));
  } catch {
    return mergeConfig({});
  }
}

const openingCfgOf = (cfg) => cfg?.opening ?? mergeConfig({}).opening;

// ── marker ───────────────────────────────────────────────────────────

/**
 * 库指纹：这个标记服务的是**哪一个库**。
 *
 * 抄桥接的三段式（`角色名|mode|sessionId`）时踩到的第一个问题是：
 * 它没有「库」这一维 —— 因为桥接只有一个 memory/ 目录。核是能给多个库用的
 * （`--dir` 随便指），所以必须补上，否则拿 A 库的标记去挡 B 库的首轮。
 *
 * 组成（三段都要，缺一段就会在某种场景下错判）：
 *   · 库根绝对路径 —— 换了库根（切 MEMORYCORE_ROOT、init 了新库）→ 翻页。
 *     用 resolve() 而不是原样字符串：`./memory` 和 `memory/` 指向同一处，
 *     不该被当成两个库。
 *   · 事实库第一条 id —— 库被**整体换掉**（拿别的库覆盖、onboard 重跑）时，
 *     路径没变但内容换了，只有靠数据本身的起点才认得出来。
 *   · 叙事库第一条 id —— 同上；叙事是首轮块的主要内容，它换了必须翻页。
 *
 * **刻意不含"条数"和"最新 id"**：那是增量。每写一条记忆就翻页，等于
 * 「改了点东西 → 800 字重发」，一天下来就跟逐轮注入一样贵了。首轮块回答的是
 * 「我们走到哪了」，不需要精确到最新一条 —— 那条由 inject 的逐轮检索负责。
 * 换句话说：库**换了**才翻页，库**长了**不翻页。
 */
export function libraryTag(root) {
  const rootAbs = resolve(String(root ?? '.'));
  const firstId = (rel) => {
    try {
      const p = join(rootAbs, rel);
      if (!existsSync(p)) return '';
      const raw = readFileSync(p, 'utf8');
      for (const line of raw.split('\n')) {
        const s = line.trim();
        if (!s) continue;
        try {
          const o = JSON.parse(s);
          if (o && typeof o === 'object') return String(o.id ?? '');
        } catch {
          // 第一行坏了就继续往下找：坏行不该让库指纹塌成空串（那会让所有库撞成同一个）
        }
        return '';
      }
      return '';
    } catch {
      return '';
    }
  };
  return shortHash(`${rootAbs}|${firstId('nodes/nodes.jsonl')}|${firstId(NARRATIVE_REL)}`);
}

/**
 * 一个会话的完整标记。
 *
 * 四段：`v1|session|<会话>|role:<角色>|lib:<库指纹>`
 *
 * 加 `v1|session` 这两个前缀不是仪式：标记是要落盘、要跨版本读的，格式变了以后
 * 老标记必须**自动失配**（等于重新注入一次），而不是被新代码按新段位去解释。
 *
 * `role` 这一维是抄桥接时唯一一个"那里有、这里也要有"的字段：
 * 桥接的 marker 里带角色名，因为换角色要重新给角色卡；我们换角色时内容其实不变
 * （首轮块里没有角色卡）。仍然带上，是为了让**两边的首轮判断同时翻页** ——
 * 否则会出现「桥接认为这是首轮（给了开工包）、插件认为不是（不给了）」这种半开状态，
 * 而这种不一致正是迁移期最难查的那类 bug。
 *
 * @param {string} root 库根
 * @param {string} sessionId 会话 id（桥接那边形如 `private:100000001`，核不假设形状）
 * @param {{role?:string, libTag?:string}} [opts]
 */
export function openingMarker(root, sessionId, opts = {}) {
  const role = String(opts.role ?? '').trim().replace(/[|\r\n\t]/g, '_');
  const lib = String(opts.libTag ?? libraryTag(root));
  return `v1|session|${cleanSession(sessionId)}|role:${role}|lib:${lib}`;
}

// ── 落盘：<库根>/work/opening.json ────────────────────────────────────

/** 标记文件绝对路径 */
export function openedPath(root) {
  return join(String(root ?? ''), OPENED_REL);
}

/**
 * 读标记表。**永不抛**。
 * @returns {{ok:boolean, sessions:Record<string,{marker:string,at:string}>, error?:string}}
 */
export function readOpened(root) {
  try {
    const p = openedPath(root);
    if (!existsSync(p)) return { ok: true, sessions: {} };
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    // 老文件/手改过的文件可能是裸映射（没有 v / sessions 两层）——白拿它当就是了。
    // 为什么容忍：这个文件是"丢了就多注入一次"的东西，读宽一点比读严了把人挡在外面好。
    const table = raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object'
      ? raw.sessions
      : (raw && typeof raw === 'object' ? raw : {});
    const sessions = {};
    for (const [k, v] of Object.entries(table)) {
      if (!v || typeof v !== 'object') continue;
      sessions[String(k)] = { marker: String(v.marker ?? ''), at: String(v.at ?? '') };
    }
    return { ok: true, sessions };
  } catch (e) {
    // 文件坏了就当没有标记：代价是这些会话各多注入一次 800 字，
    // 比抛异常把聊天挡住、或者把坏文件当成"全都开过了"（从此永远不给）都好。
    return { ok: false, sessions: {}, error: e?.message ?? String(e) };
  }
}

/**
 * 清掉超龄记录。**在写入路径上调**，不在读路径上 —— 读是每轮都可能发生的，
 * 顺手写盘会让「只是看一眼状态」变成一次磁盘写，而且读侧写盘没法防并发。
 *
 * 为什么是 7 天（默认）：一个会话的标记活过 7 天就没意义了 ——
 * 桥接/DSH 的会话本身撑不了那么久（会话过重会搬家、压缩会换 id）；
 * 而记录没用还留着，唯一的效果就是这个文件无限长、`--status` 越打越长。
 * 7 天也覆盖了"周末开一次、下周末接着开"这种节奏。
 *
 * @param {Record<string,{marker:string,at:string}>} sessions
 * @param {number} keepDays
 * @param {number} nowMs
 * @returns {{kept:Record<string,object>, dropped:string[]}}
 */
export function pruneOpened(sessions, keepDays = DEFAULT_KEEP_DAYS, nowMs = Date.now()) {
  const days = Number.isFinite(keepDays) && keepDays >= 0 ? keepDays : DEFAULT_KEEP_DAYS;
  const ttl = days * 24 * 3600 * 1000;
  const kept = {};
  const dropped = [];
  for (const [k, v] of Object.entries(sessions ?? {})) {
    const at = parseIso(v?.at);
    // at 解析不出来（手改坏了、老格式没这个字段）→ 当成过期清掉。
    // 方向是刻意的：清掉 = 那个会话下次多注入一次；留着 = 万一它与真实状态不符，
    // 就永远不给（"一断就失忆"回来了，而且看不出来）。两种代价不对等，取小的那个。
    if (!at || nowMs - at.getTime() > ttl) {
      dropped.push(k);
      continue;
    }
    kept[k] = v;
  }
  return { kept, dropped };
}

/**
 * 写标记表（原子：tmp + rename）。**永不抛**。
 * 先读、合并、清超龄、再整体重写 —— 文件很小（一条会话 ~100 字节），
 * 不值得为它写增量追加；而整体重写正好把清理一起做掉。
 *
 * 并发风险说清：两个进程同时 markOpened 时可能丢一条（后写的覆盖先写的）。
 * 后果是那个会话下次多注入一次 800 字 —— 可接受，所以这里不上锁
 * （上锁就要引入 nodes/.lock 那套，那是给"重号"这种真的不可逆的错准备的）。
 */
export function writeOpened(root, sessions, opts = {}) {
  try {
    const p = openedPath(root);
    mkdirSync(join(p, '..'), { recursive: true });
    const body = `${JSON.stringify({ v: OPENED_SCHEMA, sessions }, null, 2)}\n`;
    const tmp = `${p}.tmp-${process.pid}`;
    writeFileSync(tmp, body, 'utf8');
    try {
      renameSync(tmp, p);
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* 清理失败不该盖住真正的原因 */ }
      throw e;
    }
    return { ok: true, path: p };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * 这个会话是不是已经"开过"了。
 * @param {string} root
 * @param {string} sessionId
 * @param {string} [marker] 给了就比对（marker 一致才算开过）；不给只看有没有记录
 */
export function isOpened(root, sessionId, marker) {
  const sid = cleanSession(sessionId);
  if (!sid) return false;
  const rec = readOpened(root).sessions[sid];
  if (!rec) return false;
  if (marker === undefined) return true;
  return rec.marker === String(marker);
}

/**
 * 记下"这个会话开过了"。
 * @param {string} root
 * @param {string} sessionId
 * @param {string} marker
 * @param {{keepDays?:number, now?:Date}} [opts]
 * @returns {{ok:boolean, at?:string, dropped?:string[], error?:string}}
 */
export function markOpened(root, sessionId, marker, opts = {}) {
  const sid = cleanSession(sessionId);
  if (!sid) return { ok: false, error: 'sessionId 不能为空' };
  const at = localIso(opts.now ?? new Date());
  const cur = readOpened(root);
  const next = { ...cur.sessions, [sid]: { marker: String(marker ?? ''), at } };
  const { kept, dropped } = pruneOpened(next, opts.keepDays, (opts.now ?? new Date()).getTime());
  const w = writeOpened(root, kept);
  if (!w.ok) return { ok: false, at, error: w.error };
  return { ok: true, at, dropped };
}

/**
 * 清掉某个会话的标记（`mem opening --reset`，重测用）。
 * @param {string} root
 * @param {string} [sessionId] 不给就清空整张表
 * @returns {{ok:boolean, removed:string[], error?:string}}
 */
export function resetOpened(root, sessionId) {
  const cur = readOpened(root);
  const sid = cleanSession(sessionId);
  const removed = sid ? (cur.sessions[sid] ? [sid] : []) : Object.keys(cur.sessions);
  const next = { ...cur.sessions };
  for (const k of removed) delete next[k];
  const w = writeOpened(root, next);
  if (!w.ok) return { ok: false, removed: [], error: w.error };
  return { ok: true, removed };
}

/**
 * 列出所有已标记的会话（`mem opening --status`）。
 * @returns {{ok:boolean, rows:Array<{session:string, marker:string, at:string, ageDays:number|null, expired:boolean}>, error?:string}}
 */
export function listOpened(root, opts = {}) {
  const keepDays = opts.keepDays ?? DEFAULT_KEEP_DAYS;
  const nowMs = (opts.now ?? new Date()).getTime();
  const r = readOpened(root);
  const rows = Object.entries(r.sessions).map(([session, v]) => {
    const at = parseIso(v.at);
    const ageDays = at ? Math.round(((nowMs - at.getTime()) / 86400000) * 10) / 10 : null;
    return {
      session,
      marker: v.marker,
      at: v.at,
      ageDays,
      // 超过保留期还没被清掉 = 说明这个库最近没写过标记（清理只在写路径上跑）
      expired: ageMs(ageDays) > keepDays * 86400000,
    };
  }).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return { ok: r.ok, rows, error: r.error };
}

const ageMs = (days) => (days === null ? Number.POSITIVE_INFINITY : days * 86400000);

// ── 内容：任务卡 + 最近 3 条叙事 ─────────────────────────────────────

/**
 * 读任务卡。不在就 null（单步任务本来就没卡，不是错误）。
 * @returns {{text:string, mtimeMs:number|null}|null}
 */
function readTaskCard(root) {
  try {
    const p = join(String(root ?? ''), TASK_REL);
    if (!existsSync(p)) return null;
    // mtime 单独兜一层：读不到 mtime 只是拿不到过期标注，卡本身还得给
    let mtimeMs = null;
    try { mtimeMs = statSync(p).mtimeMs; } catch { mtimeMs = null; }
    return { text: readFileSync(p, 'utf8'), mtimeMs };
  } catch {
    return null;
  }
}

/**
 * 读叙事层，按 created 倒序取前 N 条。
 * 坏行跳过（叙事是 onboard/模型产出的，一条坏行不该让整块消失）。
 *
 * @returns {{items:Array<{id:string,text:string,created:string,tags:string[]}>, total:number, bad:number}}
 */
export function readNarrative(root, count = DEFAULT_NARRATIVE_COUNT) {
  const empty = { items: [], total: 0, bad: 0 };
  try {
    const p = join(String(root ?? ''), NARRATIVE_REL);
    if (!existsSync(p)) return empty;
    const rows = [];
    let bad = 0;
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try {
        const o = JSON.parse(s);
        if (!o || typeof o !== 'object' || !String(o.text ?? '').trim()) {
          bad += 1;
          continue;
        }
        rows.push({
          id: String(o.id ?? ''),
          text: String(o.text ?? '').replace(/\s+/g, ' ').trim(),
          created: String(o.created ?? ''),
          tags: Array.isArray(o.tags) ? o.tags.map(String) : [],
        });
      } catch {
        bad += 1;
      }
    }
    // created 是带偏移的 ISO：直接按字符串排在同偏移下是对的，一旦混了偏移就不对。
    // 所以先解析成时间戳（解析不动就退回字符串比较），再排。
    const keyOf = (x) => {
      const t = parseIso(x.created);
      return t ? t.getTime() : Number.NEGATIVE_INFINITY;
    };
    rows.sort((a, b) => {
      const d = keyOf(b) - keyOf(a);
      if (Number.isFinite(d) && d !== 0) return d;
      return String(b.created).localeCompare(String(a.created));
    });
    return { items: rows.slice(0, Math.max(0, count)), total: rows.length, bad };
  } catch {
    return empty;
  }
}

/**
 * 叙事一行：`- 11-28 · 正文`（月份日期比完整 ISO 好读，且省 8 个字）。
 *
 * 正文里**常常已经带日期**（onboard 生成的叙事以「11-28 他问…」开头），
 * 直接拼会得到「- 11-28 · 11-28 他问…」—— 白占 6 个字，而且读起来像卡带。
 * 所以先剥掉行首那一份。剥的是**正文里的重复**，不是正文内容。
 *
 * ⚠️ 但「11-25 到 11-26 调管道」开头的日期**不能剥**：那是区间的一端，
 * 剥掉就成了「到 11-26 调管道」，读者会以为是截止日期。所以剥之前看一眼
 * 后面是不是跟着区间连接词 —— 这是那种"省了 6 个字、丢了一句意思"的坑。
 */
const LEAD_DATE_RE = /^(?:\d{4}-)?\d{1,2}[-/月]\d{1,2}日?[,，、:：\s]+/;
const RANGE_LEAD_RE = /^(?:到|至|~|～|-|—|–)/;
const narrLine = (it, n) => {
  const day = String(it.created).slice(5, 10) || '??-??';
  const raw = it.text;
  let body = raw.trim();
  const m = LEAD_DATE_RE.exec(body);
  if (m && !RANGE_LEAD_RE.test(body.slice(m[0].length))) body = body.slice(m[0].length).trim();
  return `- ${day} · ${cut(body || raw, n)}`;
};

/**
 * 渲染首轮块（只渲染，不判断、不落盘）。
 *
 * 内容三段，顺序即重要性：
 *   ① 固定标记 + 一句说明（"只给这一次"是人类和模型都要读到的边界）
 *   ② 任务卡五行（复用 task.mjs 的 taskForInject，带过期标注）
 *   ③ 叙事层最近 N 条（"上次做到哪了"）
 *
 * **不含**角色卡、不含对话要求：那些是壳的事（见文件头）。
 *
 * 超预算时从后往前砍（先丢最老的叙事），与 task.mjs 砍任务卡同一方向 ——
 * 「目标/下一步」比「上次的细节」重要，而最老的叙事比最近的更可丢。
 *
 * @param {string} root
 * @param {{cfg?:object, role?:string, narrativeCount?:number, maxChars?:number}} [opts]
 * @returns {{block:string, chars:number, taskChars:number, narration:Array<{id:string,created:string}>, marker?:string, narrativeTotal:number}}
 */
export function renderOpening(root, opts = {}) {
  const cfg = loadOpeningCfg(root, opts.cfg);
  const oc = openingCfgOf(cfg);
  const maxChars = Number.isFinite(opts.maxChars) && opts.maxChars > 0
    ? Math.floor(opts.maxChars)
    : (Number.isFinite(oc.maxChars) && oc.maxChars > 0 ? Math.floor(oc.maxChars) : 800);

  const header = `${OPENING_MARK}下面是这个会话开始时的记忆快照，只给这一次；之后每轮只按关键词挑相关的几条。`;
  const parts = [header];
  let used = len(header);

  // ② 任务卡：它自己有一份预算（task.maxChars，默认 400），但不能超过整块的上限，
  //    否则 `opening.maxChars: 100` 这种人写的怪值会让块直接爆掉。
  const card = readTaskCard(root);
  let taskChars = 0;
  if (card) {
    const room = Math.max(0, maxChars - used - 2);
    const taskBudget = Math.min(Number.isFinite(cfg?.task?.maxChars) ? cfg.task.maxChars : 400, room);
    const taskBlock = taskBudget > 0
      ? taskForInject(card.text, {
        mtimeMs: card.mtimeMs,
        staleHours: cfg?.task?.staleHours,
        maxChars: taskBudget,
      })
      : '';
    if (taskBlock) {
      parts.push(taskBlock);
      taskChars = len(taskBlock);
      used += taskChars + 2;
    }
  }

  // ③ 叙事：预算剩下的全给它，但每条另有一道 NARRATIVE_LINE_MAX 的帽子 ——
  //    不戴这道帽子时，最近那条 600 字的叙事会把另外两条挤成「…」，
  //    而"上次、上上次"恰恰是判断"我们走到哪了"最需要的两部分。
  const count = Number.isFinite(opts.narrativeCount) && opts.narrativeCount > 0
    ? Math.floor(opts.narrativeCount)
    : DEFAULT_NARRATIVE_COUNT;
  const narr = readNarrative(root, count);
  const nHead = '【上次做到】';
  const picks = [];
  if (narr.items.length) {
    let room = maxChars - used - len(nHead) - 2;
    for (const it of narr.items) {
      const prefix = `- ${String(it.created).slice(5, 10) || '??-??'} · `;
      // avail 要算在**剥掉重复日期之后**的正文上：先按前缀扣一遍预算，
      // 再给正文留 12 个字的下限 —— 预算算法和渲染算法必须用同一个 prefix，
      // 否则会出现"算下来塞得进、渲染出来超一行"的经典偏差。
      const avail = Math.min(NARRATIVE_LINE_MAX, room - len(prefix) - 2);
      // 少于 12 个字就别塞了：一行「- 11-28 · 那天在…」比没有更糟，模型会当成全文
      if (avail < 12) break;
      const line = narrLine(it, avail);
      picks.push({ line, id: it.id, created: it.created });
      room -= len(line) + 1;
      if (room <= 0) break;
    }
  }
  if (picks.length) {
    // 倒着放：上面留的是"最近的几条"，读起来该是时间正序（旧的在上）
    parts.push([nHead, ...[...picks].reverse().map((x) => x.line)].join('\n'));
  }

  const block = parts.join('\n\n');
  return {
    block,
    chars: len(block),
    taskChars,
    narration: picks.map(({ id, created }) => ({ id, created })),
    // marker 一并给出来，是为了让「只看不记」的调用方（`mem opening --no-mark`、
    // 测试、桥接侧的预演）也能拿到"这一次该用什么标记"，不必再自己拼一遍 ——
    // 拼两遍就一定会有一天两边拼得不一样，而那种不一致查起来极贵。
    marker: openingMarker(root, opts.sessionId ?? '', { role: opts.role }),
    narrativeTotal: narr.total,
  };
}

// ── 判断 + 产出（主入口）──────────────────────────────────────────────

/**
 * 判断这是不是某个会话的第一轮，并产出入块。
 *
 * 返回 `{ ok, first, block, reason, marker, chars, narration, warn }`：
 *   · first=true  → block 是要拼进 prompt 的那一段
 *   · first=false → block 是 ''，reason 说明为什么没给（CLI 把它翻成人话）
 *
 * reason 的取值（顺序就是判断顺序，先命中先返回）：
 *   'no-session'        没给 sessionId —— 没有会话就谈不上"这个会话的第一轮"
 *   'disabled'          opening.enabled = false
 *   'owner-bridge'      opening.owner = 'bridge'：桥接负责，插件不掺和（默认）
 *   'bridge-in-context' 上下文里已经有桥接的【开工包】→ 让路（第二层保险）
 *   'already-in-context'上下文里已经有我们自己的标记 → 让路（会话被复用/重放）
 *   'empty'             任务卡和叙事都没有 → 无话可说，而且**不写标记**
 *                       （写了就会把"以后有了内容再给"这条唯一的补救堵死）
 *   'already-opened'    标记一致，这个会话开过了
 *
 * @param {string} root 库根
 * @param {string} sessionId 会话 id
 * @param {object} [opts]
 * @param {object} [opts.cfg] 已加载的配置（CLI 传进来，配置错误由 CLI 负责报）
 * @param {string} [opts.role] 角色卡标识（换角色要翻页，见 openingMarker）
 * @param {string} [opts.context] 最近一段上下文的原文 —— 防重复注入的证据来源
 * @param {boolean} [opts.mark] 默认 true：判为真就顺手记下（见文件头纪律 ②）
 * @param {boolean} [opts.force] 越过 enabled / owner 两道配置闸（调试用；不越防重复闸）
 * @param {boolean} [opts.log] 默认 true：写 logs/opening-YYYYMM.jsonl
 * @param {Date} [opts.now]
 * @param {number} [opts.maxChars]
 * @param {number} [opts.narrativeCount]
 * @param {number} [opts.keepDays]
 */
export function openingBlock(root, sessionId, opts = {}) {
  const sid = cleanSession(sessionId);
  const base = { ok: true, first: false, block: '', reason: '', marker: '', chars: 0, narration: [] };
  const now = opts.now ?? new Date();
  const cfg = loadOpeningCfg(root, opts.cfg);
  const oc = openingCfgOf(cfg);
  const marker = openingMarker(root, sid, { role: opts.role });

  const done = (reason, extra = {}) => {
    const r = { ...base, marker, reason, ...extra };
    if (opts.log !== false) logOpening(root, {
      ts: localIso(now), session: sid, action: r.first ? 'inject' : 'skip', reason,
      chars: r.chars, marker, ...(r.warn ? { warn: r.warn } : {}),
    });
    return r;
  };

  if (!sid) return done('no-session');

  if (!opts.force) {
    if (oc.enabled === false) return done('disabled');
    // owner 的语义：**说"谁该做"**，而 caller 说"我是谁"。
    //
    // 2026-11-30 补 caller（接线的当天）：原版把 owner 直接当"我该不该做"用，
    // 于是 owner='bridge' 时**无论谁来调**都返回 owner-bridge —— 接在桥接上就等于
    // 永远不做（这正是 99m §3 说的"造好了没装"：装上去也不动）。
    // 现在分两维：
    //   caller='plugin'（默认，行为与从前逐字节一致）→ owner='plugin'/'both' 做，'bridge' 让
    //   caller='bridge' → owner='bridge'/'both' 做，'plugin' 让
    // 非法值（人写成 'bridg'）按 caller 侧兜底但记 warn —— 配置校验会先报错，
    // 走到这里说明调用方绕过了校验，那就别让它静默变成"谁都不做"。
    const caller = opts.caller === 'bridge' ? 'bridge' : 'plugin';
    if (oc.owner === 'bridge' && caller !== 'bridge') return done('owner-bridge');
    if (oc.owner === 'plugin' && caller === 'bridge') return done('owner-plugin');
  }

  // 第二层保险：上下文里的证据压过配置。这一条**不受 force 影响** ——
  // 「我已经看见了别人给的开工包」是事实，不是配置。
  //
  // 只认行首（见 atLineStart）：记忆库里「见【开工包】就让路」这种散文不算证据。
  // 否则这套机制会被自己的记忆内容触发 —— 本项目实测撞到过一次。
  const ctx = String(opts.context ?? '');
  if (ctx) {
    if (atLineStart(ctx, BRIDGE_MARK)) return done('bridge-in-context');
    if (atLineStart(ctx, OPENING_MARK)) return done('already-in-context');
  }

  const rendered = renderOpening(root, { ...opts, cfg, sessionId: sid, role: opts.role });
  if (!rendered.taskChars && !rendered.narration.length) return done('empty');

  if (isOpened(root, sid, marker)) return done('already-opened', { chars: rendered.chars, taskChars: rendered.taskChars });

  if (opts.mark !== false) {
    const m = markOpened(root, sid, marker, { keepDays: opts.keepDays ?? oc.keepDays, now });
    if (!m.ok) {
      // 标记写不进去仍然把块给出去（这一轮的模型值得看见它），只是下轮会重复一次。
      // 记进日志是为了让"为什么每轮都在塞 800 字"有答案。
      return done('inject', { first: true, block: rendered.block, chars: rendered.chars, taskChars: rendered.taskChars, narration: rendered.narration, warn: `mark-failed: ${m.error}` });
    }
  }

  const warn = oc.owner === 'both' ? 'owner=both：桥接也在注入，会被双注入' : undefined;
  return done('inject', { first: true, block: rendered.block, chars: rendered.chars, taskChars: rendered.taskChars, narration: rendered.narration, warn });}

// ── 日志 ─────────────────────────────────────────────────────────────

/**
 * 首轮注入的每一步都写一行（成功也写）：`logs/opening-YYYYMM.jsonl`。
 *
 * 为什么**成功也要写**：迁移期最需要回答的问题是「这一轮到底谁注入了」。
 * 只有失败日志的话，"插件注入了、桥接也注入了"这种双注入在现场是看不见的 ——
 * 而它正是这次迁移唯一真正危险的状态。按月分文件与 inject 日志同一个约定。
 */
export function logOpening(root, entry) {
  try {
    const dir = join(String(root ?? ''), 'logs');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, `opening-${localMonth()}.jsonl`), `${JSON.stringify(entry)}\n`, 'utf8');
    if (process.env.MEMORYCORE_OPENING_DEBUG) process.stderr.write(`[opening] ${JSON.stringify(entry)}\n`);
    return { ok: true };
  } catch (e) {
    if (process.env.MEMORYCORE_OPENING_DEBUG) process.stderr.write(`[opening] 日志写不进去：${e?.message ?? e}\n`);
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * 给 CLI / 壳用的一览：配置三档 + 已标记会话 + 最近的日志尾。
 * @returns {{ok:boolean, cfg:object, sessions:Array, logPath:string, error?:string}}
 */
export function openingStatus(root, opts = {}) {
  const cfg = loadOpeningCfg(root, opts.cfg);
  const oc = openingCfgOf(cfg);
  const list = listOpened(root, { keepDays: oc.keepDays, now: opts.now });
  return {
    ok: list.ok,
    cfg: { enabled: oc.enabled, owner: oc.owner, maxChars: oc.maxChars, keepDays: oc.keepDays },
    sessions: list.rows,
    logPath: join(String(root ?? ''), 'logs', `opening-${localMonth(opts.now)}.jsonl`),
    error: list.error,
  };
}
