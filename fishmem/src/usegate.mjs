// memorycore/src/usegate.mjs —— 使用证据：被注入的记忆，后来有没有被用上
//
// 动机（主人 2026-11-28，对标 dsh-flymemory 的 usegate.jsonl）：
//   「我们的基线测的是『检索对不对』，但检索对了不等于被用上了 —— 模型可能看都没看。
//     这个数据我们没有。」
//
// ── 这份日志要回答的问题，以及它回答不了什么 ──
//
//   能回答：某条记忆被注入过几次、其中几次后来真的被引用（模型展开了它 / 拿它答了话）。
//   回答不了：**"没被引用" ≠ "没用"**。模型可能读完了、用上了，只是没显式回指。
//   所以在汇总里给的是「注入过但一次都没被引用」这个**嫌疑名单**，
//   而不是"这些是废记忆"的判决 —— 拿它去 archive 之前得人看一眼（见 README 的用法）。
//   另一条时间陷阱：今天注入的还没到被引用的窗口，所以「从没被引用」天然偏向老记忆。
//   真正的判据要配上「注入次数」：注入过 8 次还没一次引用，比注入过 1 次有说服力得多。
//   汇总里 neverReferenced 就是按注入次数降序排的，就是为了让人从上往下看。
//
// ── 为什么这里所有函数都不抛 ──
//
//   这份日志是**旁路观测**：它的价值和「聊天能不能继续」不是一个量级。
//   与 store.mjs 的写入路径相反 —— 那边坏一行就拒写（记忆坏了要比丢一条贵），
//   这边写不进去就该当没发生（日志坏了绝不能挡住注入）。
//   所以每个入口都 try/catch 成 { ok:false, error }，调用方按需忽略。

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { sha1 } from './text.mjs';
import { localIso, localMonth } from './time.mjs';

/** 查询截断长度：与 inject 日志（bin/mem.mjs 的 cmdInject）保持同一口径 */
export const Q_MAX = 80;

const FILE_RE = /^usegate-(\d{6})\.jsonl$/;

/** 截断成 N 个字符（按码点，不按字节 —— 中文一个字不该算 3） */
export function clipQuery(q, max = Q_MAX) {
  const s = String(q ?? '');
  const chars = [...s];
  return chars.length > max ? chars.slice(0, max).join('') : s;
}

/**
 * 一次注入的指纹：`ts` + `q` 的哈希。
 *
 * 为什么不用自增序号：日志是**按月分文件、只追加**的，序号要求跨文件唯一，
 * 那就得维护一个计数器 —— 计数器本身又是一份要落盘、会写坏、会并发冲突的状态。
 * 哈希没有状态：同样的 (ts,q) 永远算出同一个键，重复注入同一句话（不同秒）也天然分开。
 * 代价是理论上的碰撞；这里用 sha1 前 16 位，一年几万条的量级下可以忽略。
 */
export function refKeyOf(ts, q) {
  return sha1(`${ts}\u0000${clipQuery(q)}`).slice(0, 16);
}

const fileOf = (root, month = localMonth()) => join(root, 'logs', `usegate-${month}.jsonl`);

/**
 * 追加一条事件。**永不抛**。
 * @param {string} root 库根
 * @param {object} ev   { event, q, injected, refId?, used? }
 * @returns {{ok:boolean, path?:string, error?:string}}
 */
export function appendUsegate(root, ev) {
  try {
    if (!root) return { ok: false, error: 'no root' };
    const dir = join(root, 'logs');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const line = JSON.stringify(ev);
    appendFileSync(fileOf(root), `${line}\n`, { encoding: 'utf8' });
    return { ok: true, path: fileOf(root) };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * 记一次注入。返回 refKey，调用方可以存着等以后 markReferenced 用。
 *
 * 注入空集时**不写**：这份日志的分母是「真正摆到模型眼前的记忆」。
 * 把 ids=[] 的空注入也算进去，会让"被引用比例"永远上不去（那些轮次结构上就不可能被引用），
 * 指标就废了。要查「这轮为什么没注入」有 inject-*.jsonl，那边每轮一条不少。
 */
export function markInjected(root, query, injected, opts = {}) {
  const ids = Array.isArray(injected) ? injected.filter((x) => typeof x === 'string' && x) : [];
  if (!ids.length) return { ok: true, skipped: 'empty' };
  const ts = opts.ts ?? localIso();
  const q = clipQuery(query);
  const refId = refKeyOf(ts, q);
  const r = appendUsegate(root, {
    ts,
    q,
    event: 'inject',
    injected: ids,
    refId,
    ...(opts.confidence ? { confidence: opts.confidence } : {}),
  });
  return { ...r, refId };
}

/**
 * 记「那次注入的记忆后来被引用了」。
 *
 * q / injected 会尽量从原始 inject 行回填 —— 日志的每一行都应该**自己说得清**，
 * 不然读的人还得回头 join 另一个文件、碰到已被轮转掉的那一行就断了。
 * 找不到原行不算错误（可能跨月、可能日志被清过），照写，字段留空。
 */
export function markReferenced(root, refKey, usedIds, opts = {}) {
  try {
    if (!refKey) return { ok: false, error: 'no refKey' };
    const used = Array.isArray(usedIds) ? [...new Set(usedIds.filter((x) => typeof x === 'string' && x))] : [];
    const origin = findInject(root, refKey);
    const ev = {
      ts: opts.ts ?? localIso(),
      q: origin?.q ?? clipQuery(opts.q ?? ''),
      event: 'referenced',
      injected: origin?.injected ?? [],
      refId: refKey,
      used,
    };
    return appendUsegate(root, ev);
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** 按月倒序排列的 usegate 文件（新的先读 —— 汇总时常常只需要最近几个月） */
function usegateFiles(root) {
  try {
    return readdirSync(join(root, 'logs'))
      .filter((f) => FILE_RE.test(f))
      .sort()
      .reverse()
      .map((f) => join(root, 'logs', f));
  } catch {
    return [];
  }
}

/**
 * 读全部 usegate 记录。坏行**计数后跳过**，绝不让一行坏数据毁掉整份统计
 * （这与 loadLibrary 同一取舍：日志的价值是趋势，不是逐字准确）。
 */
export function readUsegate(root) {
  const files = usegateFiles(root);
  const events = [];
  let badLines = 0;
  let lines = 0;
  for (const p of files) {
    let text = '';
    try {
      text = readFileSync(p, 'utf8');
    } catch {
      continue; // 权限 / 半截文件：当作这个月没数据
    }
    for (const raw of text.split('\n')) {
      if (!raw.trim()) continue;
      lines += 1;
      try {
        const o = JSON.parse(raw);
        if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('not object');
        events.push(o);
      } catch {
        badLines += 1;
      }
    }
  }
  return { files, events, lines, badLines };
}

/** 找某次注入的原始行（markReferenced 回填 q/injected 用）；找不到返回 null */
export function findInject(root, refKey) {
  const { events } = readUsegate(root);
  for (const e of events) {
    if (e.event === 'inject' && e.refId === refKey) return e;
  }
  return null;
}

/**
 * 汇总。返回：
 *   injects            注入事件条数（= 有记忆被摆到模型眼前的轮次数）
 *   references         被引用事件条数（同一次注入被引用多次会重复计）
 *   referencedInjects  去重后「至少被引用过一次」的注入次数
 *   referencedRatio    referencedInjects / injects
 *   memoriesInjected   出现在注入里的不同记忆数
 *   memoriesReferenced 至少被引用过一次的不同记忆数
 *   memoryCoverage     memoriesReferenced / memoriesInjected
 *   neverReferenced    注入过、但一次都没被引用的 id —— **按注入次数降序**
 *   byId               id → { injected: 次数, used: 次数 }
 *   window             { from, to }（日志覆盖的时间范围，读的人要能判断样本有多旧）
 *
 * 排序为什么按注入次数：这是唯一能把"没机会被引用"和"有机会却没被引用"分开的信号。
 *   按 id 排得到的是一张没法行动的清单；按次数排，最上面那几条才是值得看一眼的。
 */
export function summarizeUsegate(root, opts = {}) {
  const { files, events, lines, badLines } = readUsegate(root);
  const minInjections = Number.isFinite(opts.minInjections) ? opts.minInjections : 1;

  const injects = [];
  const referencedBy = new Map(); // refId -> Set(usedId)
  const references = [];

  for (const e of events) {
    if (e.event === 'inject') {
      injects.push(e);
    } else if (e.event === 'referenced') {
      references.push(e);
      const key = e.refId ?? '(no-ref)';
      let set = referencedBy.get(key);
      if (!set) {
        set = new Set();
        referencedBy.set(key, set);
      }
      for (const id of Array.isArray(e.used) ? e.used : []) set.add(id);
    }
  }

  const byId = new Map();
  const bump = (id, field) => {
    let row = byId.get(id);
    if (!row) {
      row = { id, injected: 0, used: 0 };
      byId.set(id, row);
    }
    row[field] += 1;
    return row;
  };

  // 「这个 id 有没有被引用」要按**全局**算，不能按单次注入算：
  // 同一条记忆这次注入了没被用、下次注入了用上了，它就是有用的。
  const everUsed = new Set();
  for (const e of references) for (const id of Array.isArray(e.used) ? e.used : []) everUsed.add(id);

  for (const e of injects) {
    for (const id of Array.isArray(e.injected) ? e.injected : []) bump(id, 'injected');
  }
  for (const id of everUsed) bump(id, 'used');

  const referencedInjects = injects.filter((e) => referencedBy.has(e.refId)).length;
  const memoryRows = [...byId.values()];
  const injectedRows = memoryRows.filter((r) => r.injected > 0);

  const neverReferenced = injectedRows
    .filter((r) => r.used === 0 && r.injected >= minInjections)
    .sort((a, b) => b.injected - a.injected || (a.id < b.id ? -1 : 1))
    .map((r) => r.id);

  const times = [...injects, ...references]
    .map((e) => Date.parse(e.ts))
    .filter((t) => Number.isFinite(t));
  const window = times.length ? { from: new Date(Math.min(...times)).toISOString(), to: new Date(Math.max(...times)).toISOString() } : null;

  return {
    files: files.length,
    lines,
    badLines,
    injects: injects.length,
    references: references.length,
    referencedInjects,
    referencedRatio: injects.length ? referencedInjects / injects.length : 0,
    memoriesInjected: injectedRows.length,
    memoriesReferenced: injectedRows.filter((r) => r.used > 0).length,
    memoryCoverage: injectedRows.length ? injectedRows.filter((r) => r.used > 0).length / injectedRows.length : 0,
    neverReferenced,
    byId: Object.fromEntries(memoryRows.map((r) => [r.id, { injected: r.injected, used: r.used }])),
    window,
  };
}

/** 给人看的摘要（`mem usegate` 的默认输出） */
export function formatSummary(s) {
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const out = [];
  if (!s.injects) {
    out.push('还没有 usegate 记录。');
    out.push('（注入口会在每次真的注入记忆时写一行 logs/usegate-YYYYMM.jsonl；注入空集时不写）');
    return out.join('\n');
  }
  out.push(`usegate：${s.files} 个文件 / ${s.lines} 行记录${s.badLines ? `（跳过 ${s.badLines} 行坏数据）` : ''}`);
  if (s.window) out.push(`覆盖时间：${s.window.from.slice(0, 10)} → ${s.window.to.slice(0, 10)}`);
  out.push('');
  out.push(`注入轮次：${s.injects}　其中被引用过：${s.referencedInjects}（${pct(s.referencedRatio)}）`);
  out.push(`被注入的记忆：${s.memoriesInjected} 条　至少被引用一次：${s.memoriesReferenced} 条（${pct(s.memoryCoverage)}）`);
  out.push(`引用事件：${s.references} 条`);
  out.push('');
  out.push(`注入过但从没被引用：${s.neverReferenced.length} 条${s.neverReferenced.length ? '（按注入次数降序，最上面几条才值得看）' : ''}`);
  const top = s.neverReferenced.slice(0, 10);
  for (const id of top) {
    const r = s.byId[id] ?? { injected: 0 };
    out.push(`  ${id}  注入 ${r.injected} 次`);
  }
  if (s.neverReferenced.length > top.length) out.push(`  …还有 ${s.neverReferenced.length - top.length} 条（--list 看全部）`);
  return out.join('\n');
}
