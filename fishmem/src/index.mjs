// memorycore/src/index.mjs —— 倒排索引（M1b 第 3 步）
// 规格：记忆核设计 v3.3 §4.3.3「索引：统计口径、重放、版本闸门」
//
// 这个文件只做一件事：把「一堆条目」变成「词 → 文档」的反向表，让查询
// 只遍历命中的 posting，而不是把全库切一遍词。它不负责打分融合
// （cos / recency / weight 在 score.mjs），也不负责过滤阈值（retrieve.mjs）。
//
// 口径（§4.3.3 ①，写死的部分，改动前先看规格）：
//   - posting 里**保留死条目**：写路径只追加，绝不回头改索引
//   - N / df / avgdl **只统计活条目**：死条留在表里，但不进这三个量
//   - 这两件事必须分开：分数只由 N/df/avgdl 决定，与「删不删 posting」无关
//
// 为什么 posting 是扁平数字数组而不是对象数组：
//   十万条 × 平均 30 token ≈ 300 万 posting。`[{doc,tf}]` 在 V8 里每条要
//   一个对象头，能吃掉几百 MB；扁平数组是 PACKED_DOUBLE，压到十分之一。
//   格式是 [seq, tf, seq, tf, ...]，步长 2。

import { BM25_DEFAULTS, idf, indexDoc, queryTokens } from './bm25.mjs';
import { TOKENIZER_VERSION } from './text.mjs';
import { seqOf } from './store.mjs';

/** 分词规则版本的家在 text.mjs —— 那里才是规则本身；这里只是转出去，
 *  让 buildIndex 的调用方不必再多认一个模块。 */
export { TOKENIZER_VERSION };

/** 规模门槛（§4.3.3 ⑥）：≤ 这个数每次全量重建，超过才落盘 + 尾部重放。
 *  实测 390 条约 1 ms，十万条约 2–5 s —— 门槛放在两者之间。 */
export const PERSIST_THRESHOLD = 5000;

/**
 * 从条目数组建索引。items 里的条目**可以带 dead**，也可以不带。
 * @param {Array<{id:string,text:string,tags?:any,dead?:boolean}>} items
 * @param {{k1?:number,b?:number,tagTfWeight?:number,tokenizerVersion?:number}} [opts]
 */
export function buildIndex(items, opts = {}) {
  const { k1, b, tagTfWeight } = { ...BM25_DEFAULTS, ...opts };
  const tv = opts.tokenizerVersion ?? TOKENIZER_VERSION;

  const postings = new Map(); // term -> [seq, tf, seq, tf, ...]
  const lens = new Map(); // seq -> 加权长度
  const dead = new Set();

  let N = 0;
  let totalLen = 0;
  let maxSeq = 0;

  for (const it of items ?? []) {
    const seq = seqOf(it?.id);
    if (!seq) continue; // 坏行不进索引（S12 同一口径：坏行不进序号空间；seqOf 对坏 id 返 0）
    if (seq > maxSeq) maxSeq = seq;

    const doc = indexDoc(it, { tagTfWeight });
    lens.set(seq, doc.len);
    if (it.dead) {
      dead.add(seq);
    } else {
      N += 1;
      totalLen += doc.len;
    }

    for (const [t, tf] of doc.tf) {
      let arr = postings.get(t);
      if (arr === undefined) {
        arr = [];
        postings.set(t, arr);
      }
      arr.push(seq, tf);
    }
  }

  // df 只数活条目 —— 这一步就是「统计按活条算」与「posting 不删」的交点
  const df = new Map();
  for (const [t, arr] of postings) {
    let c = 0;
    for (let i = 0; i < arr.length; i += 2) if (!dead.has(arr[i])) c += 1;
    df.set(t, c);
  }

  return {
    v: 1,
    tokenizerVersion: tv,
    k1,
    b,
    N,
    avgdl: N > 0 ? totalLen / N : 0,
    postings,
    lens,
    dead,
    df,
    size: Array.isArray(items) ? items.length : 0,
    // 水位线（§4.3.3③）：这份索引盖到了哪个 seq。落盘时写进 picture，重放时只看它之后的行。
    // 坏行不算 —— 它们连 posting 都没有，写进水位线会让尾部重放跳过它们。
    watermarkSeq: maxSeq,
  };
}

/** 索引里当前的活条目数（doctor / stat 用） */
export const aliveOf = (index) => (index?.N ?? 0);

/**
 * 一个查询在索引上的原始 BM25 分。OR 语义：任一 token 命中即入选。
 * 只遍历命中的 posting —— 这就是倒排的意义。
 *
 * ⚠ 查询侧的去重与「剔嵌套碎片」都在 `bm25.mjs` 的 `queryTokens()` 里，
 *   和逐条版共用同一入口 —— 分开写会让 I3 等价性测试红。
 * @returns {Map<number, number>} seq -> 原始 BM25（**未饱和**，饱和在 score.mjs）
 */
export function scoreFromIndex(index, q, opts = {}) {
  const out = new Map();
  if (!index || !index.N) return out;

  const { k1, b } = { ...index, ...opts };
  const { N, avgdl, postings, df, dead, lens } = index;
  const avg = avgdl > 0 ? avgdl : 1;

  for (const t of queryTokens(q)) {
    const arr = postings.get(t);
    if (!arr) continue;
    const w = idf(N, df.get(t) ?? 0);
    if (w <= 0) continue;

    for (let i = 0; i < arr.length; i += 2) {
      const seq = arr[i];
      if (dead.has(seq)) continue; // 死的留在表里，但不进结果
      const tf = arr[i + 1];
      if (!tf) continue;
      const norm = 1 - b + b * ((lens.get(seq) ?? 0) / avg);
      const s = (w * tf * (k1 + 1)) / (tf + k1 * norm);
      out.set(seq, (out.get(seq) ?? 0) + s);
    }
  }
  return out;
}

/**
 * 一条记忆命中了**几个不同的查询词**（不是 tf 总和，也不是 BM25 分）。
 *
 * 为什么单独一个函数而不在 `scoreFromIndex` 里顺手记：置信度判据（score.mjs 的
 * `highCoverageMin`，2026-12-11）只关心「最高分那条压住了几个词」，而这必须相对
 * **用户原话**去数 —— 增强检索打分的查询是扩写过的（同义词一大堆），拿扩写后的
 * token 数覆盖面会把「靠一个词 + 一堆同义词」误判成定论。所以口径固定在原查询上。
 *
 * @param {object} index buildIndex 的产物
 * @param {string} q 查询（原话）
 * @param {number} seq 记忆序号
 * @returns {number} 命中词数（0 表示这条只是硬标识/桥接进来的）
 */
export function matchedTokenCount(index, q, seq) {
  if (!index || !seq) return 0;
  const { postings, dead } = index;
  if (!postings || dead?.has(seq)) return 0;
  let n = 0;
  for (const t of new Set(queryTokens(q))) {
    const arr = postings.get(t);
    if (!arr) continue;
    // posting 每 2 个一组（seq, tf），按 seq 升序 —— 线性扫够用（查询词通常 <10 个）。
    for (let i = 0; i < arr.length; i += 2) {
      if (arr[i] === seq) {
        if (arr[i + 1] > 0) n += 1;
        break;
      }
    }
  }
  return n;
}

/** 索引 → 候选数组（按分数降序，只含命中者）。给 retrieve/search 用。 */
export function candidatesOf(index, q, opts = {}) {
  const scored = scoreFromIndex(index, q, opts);
  return [...scored.entries()]
    .map(([seq, bm25]) => ({ seq, bm25 }))
    .sort((x, y) => y.bm25 - x.bm25 || x.seq - y.seq);
}

/**
 * 自检：posting 与 lens/dead 是否自洽。doctor 用。
 * 返回问题清单，空数组 = 干净。**不自动修**（§4.3.3 ⑤：索引是派生缓存，
 * 修法是重建，不是补丁）。
 */
export function verifyIndex(index) {
  const problems = [];
  if (!index) return ['索引为空'];

  const seen = new Set();
  for (const [t, arr] of index.postings ?? []) {
    if (!Array.isArray(arr)) {
      problems.push(`词项 ${t} 的 posting 不是数组`);
      continue;
    }
    if (arr.length % 2 !== 0) problems.push(`词项 ${t} 的 posting 长度是奇数（${arr.length}），步长应为 2`);
    for (let i = 0; i < arr.length; i += 2) {
      const seq = arr[i];
      if (!Number.isInteger(seq) || seq <= 0) problems.push(`词项 ${t} 含非法 docSeq：${seq}`);
      if (!index.lens.has(seq)) problems.push(`词项 ${t} 引用了没有长度的 docSeq ${seq}`);
      seen.add(seq);
    }
  }

  if (seen.size !== index.lens.size) {
    problems.push(`lens 有 ${index.lens.size} 条，posting 里只出现 ${seen.size} 条（有文档没有词？）`);
  }
  for (const seq of index.dead) {
    if (!index.lens.has(seq)) problems.push(`dead 集里的 ${seq} 不在 lens 里`);
  }
  for (const [t, arr] of index.postings ?? []) {
    let live = 0;
    for (let i = 0; i < arr.length; i += 2) if (!index.dead.has(arr[i])) live += 1;
    if (live !== (index.df.get(t) ?? 0)) problems.push(`词项 ${t} 的 df=${index.df.get(t)}，实算活条 ${live}`);
  }
  if (index.avgdl < 0) problems.push(`avgdl 为负：${index.avgdl}`);

  return problems;
}
