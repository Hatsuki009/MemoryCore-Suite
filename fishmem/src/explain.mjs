// memorycore/src/explain.mjs —— 可解释召回：给定查询 + 一条记忆，说清它为什么进/没进
//
// 动机（主人 2026-11-28）：「调参时能回答『这条为什么没被召回』，而不是靠猜。
// 今天我们调共现权重，全是扫档位看总分，没有一条能解释单次召回。」
// 对标 dsh-noema 的 noema_explain。
//
// ── 为什么这个文件要**重算一遍**，而不是给 retrieve 加个 trace 开关 ──
//
//   · retrieve 是热路径（每次 inject 都跑），加开关就多一个分支、一份可选状态，
//     而分支只有在诊断时才走到 —— 这种代码永远不会被日常路径覆盖，坏了自己也不知道。
//   · trace 对象一旦被 retrieve 持有，就会有人往里加字段、有人依赖字段，
//     热路径会被诊断逻辑一点点吃掉。旁路重算反而把这两件事解耦干净。
//
//   代价是**两份流水线会漂移**（改了 retrieve 忘了改这里），所以下面有一道硬性自检：
//   重算完之后再真跑一次 retrieve()，逐项比对 candidateCount / 分数分布 / 置信度 /
//   前 K 的 id。不一致就 consistent=false —— **漂移不许静默**：
//   CLI 会把它打在输出第一行，test/explain.test.mjs 会红。
//
// ── 试过什么不行 ──
//
//   · 只报「最终分 + 各项占比」不行：占比看不出「是不是被闸门筛的」。
//     实测 n0128（ffmpeg 那条）对「denoise 参数」的事实是"一个词都没命中"，
//     但它如果只报 0.168 的总分，人会以为是"分不够"，然后去调 minScoreLexical —— 白调。
//   · 不重跑 retrieve 直接算：会漏掉「整轮被主题闸门判死」这条路径（那时全库都不进注入，
//     光看单条分数永远解释不了）。
//
// 本文件只读：不写盘、不改 items、不改 cfg。

import { buildIndex, matchedTokenCount, scoreFromIndex } from './index.mjs';
import { scopeOf, seqOf } from './store.mjs';
import { extractHardTokens, hardHits, hasHardHit, tokenSet } from './text.mjs';
import { bestFactor } from './salience.mjs';
import { DEFAULT_COOCCUR_BOOST, cooccurrence, queryPieces } from './cooccur.mjs';
import {
  DEFAULT_RETRIEVE,
  DEFAULT_WEIGHT,
  HALF_LIFE_DAYS,
  WEIGHTS,
  clamp01,
  confidenceOf,
  minScoreFor,
  recencyScore,
  saturateBm25,
  scoreItem,
} from './score.mjs';
import { parseIso } from './time.mjs';
import { bm25Options } from './config.mjs';
import { BM25_DEFAULTS, idf, indexDoc, queryTokens, termsOf } from './bm25.mjs';
// 这几个是 retrieve 导出的零件，直接用 —— 重新实现一遍才是真正的漂移源。
import {
  THEME_DF_FLOOR,
  aboveThreshold,
  missingEnglishTerms,
  missingHardTokens,
  parseScopeFilter,
  rankDesc,
  retrieve,
  scopeRanker,
  themeTokensOf,
} from './retrieve.mjs';

/** 硬标识命中要看的文本：正文 + tags（与 retrieve.mjs 的 haystackOf 同口径） */
function haystackOf(it) {
  const tags = Array.isArray(it?.tags) ? it.tags.join(' ') : typeof it?.tags === 'string' ? it.tags : '';
  return `${it?.text ?? ''} ${tags}`.trim();
}

/** 某个 token 的活条目 seq 集合。retrieve.mjs 里的 aliveSeqsOf 没导出，
 *  这里按同一口径（posting 是 [seq, tf, ...] 步长 2，跳过 dead）重写。
 *  ⚠ 改 posting 的存储格式时**这两处必须一起改**，否则闸门会算错而检索不会报错。 */
function aliveSeqsOf(index, token) {
  const arr = index.postings?.get(token);
  const out = new Set();
  if (!arr) return out;
  for (let i = 0; i < arr.length; i += 2) if (!index.dead?.has(arr[i])) out.add(arr[i]);
  return out;
}

/** 出现次数（保留重复，供 tf 用） */
function countIn(tokens, t) {
  let n = 0;
  for (const x of tokens) if (x === t) n += 1;
  return n;
}

const tagWordsOf = (tags) => (Array.isArray(tags) ? tags : typeof tags === 'string' ? tags.split(/[,，\s]+/).filter(Boolean) : []);

/**
 * 把 retrieve 的流水线原样重放一遍，拿到中间态（候选、闸门、池、排序）。
 * 除了多留下中间量，每一步的算式与顺序都与 retrieve.mjs 一致 —— 改动前先读那边的注释。
 */
function replay(items, query, cfg, opts) {
  const now = opts.now;
  const mode = opts.mode;
  const rcfg = cfg?.retrieve ?? cfg ?? {};
  const minScore = minScoreFor(mode, rcfg);
  const topK = opts.k ?? rcfg.topK ?? DEFAULT_RETRIEVE.topK;
  const index = opts.index ?? buildIndex(items, bm25Options(cfg));

  const raw = scoreFromIndex(index, query);
  const bySeq = new Map();
  // scope 过滤：与 retrieve.mjs 逐字对应（那边过滤掉的不该参与重放，否则 consistent=false）
  const scopeWant = opts.scope === undefined ? null : parseScopeFilter(opts.scope, { strict: opts.scopeStrict ?? true });
  for (const it of items ?? []) {
    const s = seqOf(it?.id);
    if (!s || it.dead) continue;
    if (scopeWant && scopeOf(it) !== scopeWant) continue;
    bySeq.set(s, it);
  }

  const hardTokens = opts.hardTokens ?? extractHardTokens(query);
  const pieces = queryPieces(query);
  const seqs = new Set(raw.keys());

  // 硬标识整词命中但分词没匹配上的，也算候选（与 retrieve 同一条补丁）
  if (hardTokens.size > 0) {
    for (const [s, it] of bySeq) {
      if (seqs.has(s)) continue;
      if (hasHardHit(haystackOf(it), hardTokens)) seqs.add(s);
    }
  }

  const cands = [];
  for (const s of seqs) {
    const it = bySeq.get(s);
    if (!it) continue;
    const bm25 = raw.get(s) ?? 0;
    const hits = hardTokens.size > 0 ? hardHits(haystackOf(it), hardTokens) : [];
    const hardHit = hits.length > 0;
    const salienceFactor = hardHit
      ? bestFactor(hits, (t) => index.df.get(t) ?? 0, index.N, { halfLife: rcfg.hardTokenHalfLife })
      : 0;
    const co = cooccurrence(haystackOf(it), pieces, { halfLife: rcfg.cooccurHalfLife });
    const coBoost = co.score * (rcfg.cooccurBoost ?? DEFAULT_COOCCUR_BOOST);
    const score = clamp01(
      scoreItem(
        { cosine: 0, bm25, createdAt: parseIso(it.created) ?? now, weight: it.weight, kind: it.kind },
        mode,
        now,
        hardHit,
        {
          saturation: rcfg.bm25Saturation,
          hardTokenBoost: rcfg.hardTokenBoost,
          hardTokenScale: salienceFactor,
          defaultWeight: rcfg.defaultWeight,
          halfLifeDays: rcfg.halfLifeDays,
        },
      ) + coBoost,
    );
    cands.push({ ...it, seq: s, bm25, hardHit, hits, salienceFactor, cooccur: co, coBoost, score });
  }

  // ---- 主题证据闸门（与 retrieve.mjs 逐条对应，见那边的长注释）----
  let cands2 = cands;
  let blocked = false;
  const gate = { blocked: false, reasons: [], themes: [], hardOk: false, strictCount: null, strictSeqs: null };

  if (cands.length) {
    const scopeItems = scopeWant ? [...bySeq.values()] : items;
    const missing = missingHardTokens(index, hardTokens, scopeItems);
    if (hardTokens.size > 0 && missing.length) {
      blocked = true;
      gate.reasons.push({ kind: 'missing-hard', tokens: missing });
    }

    if (!blocked) {
      const missingEn = missingEnglishTerms(index, query);
      if (missingEn.length) {
        blocked = true;
        gate.reasons.push({ kind: 'missing-word', tokens: missingEn });
      }
    }

    const themes = blocked ? [] : themeTokensOf(index, tokenSet(query));
    gate.themes = themes;
    if (!blocked) {
      const hardOk = cands.some((c) => c.hardHit);
      gate.hardOk = hardOk;
      if (!themes.length) {
        if (!hardOk) {
          blocked = true;
          gate.reasons.push({ kind: 'no-theme' });
        }
      } else {
        const maxDf = Math.max(...themes.map((t) => index.df?.get(t) ?? 0));
        if (THEME_DF_FLOOR > 0 && maxDf <= THEME_DF_FLOOR) {
          blocked = true;
          gate.reasons.push({ kind: 'theme-too-common', tokens: themes });
        }
        const hit = new Set();
        for (const t of themes) for (const s of aliveSeqsOf(index, t)) hit.add(s);
        const strict = cands.filter((c) => c.hardHit || hit.has(c.seq));
        gate.strictCount = strict.length;
        gate.strictSeqs = new Set(strict.map((c) => c.seq));
        if (!strict.length) {
          if (!hardOk) {
            blocked = true;
            gate.reasons.push({ kind: 'strict-empty', tokens: themes });
          }
        } else if (strict.length >= 2) {
          cands2 = strict;
        }
      }
    }
  }
  gate.blocked = blocked;

  const scores = cands2.map((c) => c.score);
  // 覆盖面口径必须与 retrieve.mjs 逐字一致（2026-12-11）：首名命中了几个不同原查询词。
  // 少这一行，consistent 立刻变 false —— 那是自检在正确工作，不是 bug。
  let top1 = cands2[0];
  for (const c of cands2) if (c.score > top1.score) top1 = c;
  const coverage = top1
    ? Math.max(matchedTokenCount(index, query, top1.seq), top1.hardHit ? 1 : 0)
    : 0;
  let confidence = confidenceOf(scores, {
    minScore,
    coverage,
    highCoverageMin: rcfg.highCoverageMin,
    noiseMargin: rcfg.noiseMargin,
    strongScore: rcfg.strongScore,
    minCandidatesForNoise: rcfg.minCandidatesForNoise,
  });
  if (blocked) confidence = 'low';

  const passed = aboveThreshold(cands2, minScore);
  const ranker = scopeRanker(rcfg);
  const ranked = rankDesc(cands2, ranker); // 全池排序（不受阈值影响，用来答「排第几」）
  const picked = confidence === 'low' ? [] : rankDesc(passed, ranker).slice(0, topK);

  return { now, mode, rcfg, minScore, topK, index, raw, hardTokens, pieces, cands, cands2, gate, scores, confidence, ranked, picked, ranker };
}

/** 排名：在给定池里按分数降序（稳定，同分保持池内顺序 —— 与 rankDesc 一致） */
function rankIn(pool, seq, ranker = null) {
  const sorted = rankDesc(pool, ranker);
  const i = sorted.findIndex((c) => c.seq === seq);
  return { rank: i < 0 ? null : i + 1, sorted };
}

const num = (x) => (Number.isFinite(x) ? x : 0);

/**
 * 可解释召回。
 * @param {Array<object>} items  loadLibrary(root).items（含 dead）
 * @param {string} query
 * @param {string} targetId  目标记忆 id，如 'n0128'
 * @param {object} cfg       合并后的配置（与 retrieve 收到的是同一个对象）
 * @param {{now?:number,k?:number,mode?:'full'|'lexical',index?:object}} [opts]
 * @returns {object} 结构化说明，见下方注释里的字段
 */
export function explainRecall(items, query, targetId, cfg = {}, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  const now = opts.now ?? Date.now();
  const mode = opts.mode ?? 'lexical';
  const k = opts.k;

  // scope 必须**两处都传**：重放和真跑各一份，否则加了 --scope 之后
  // consistent 会立刻 false（那是自检在正确工作，不是 bug）
  const rp = replay(list, query, cfg, { now, mode, k, index: opts.index, hardTokens: opts.hardTokens, scope: opts.scope });
  const { index, rcfg, minScore, topK } = rp;
  const w = WEIGHTS[mode] ?? WEIGHTS.lexical;

  // 真跑一次，用来验「重算的那份流水线没漂移」
  const real = retrieve(list, query, cfg, { now, mode, k: topK, index, scope: opts.scope });
  const sortedA = [...rp.scores].sort((x, y) => y - x);
  const sortedB = [...(real.scores ?? [])].sort((x, y) => y - x);
  const scoresMatch = sortedA.length === sortedB.length && sortedA.every((x, i) => Math.abs(x - sortedB[i]) < 1e-9);
  const idsA = rp.picked.map((c) => c.id);
  const idsB = (real.items ?? []).map((c) => c.id);
  const consistent =
    real.candidateCount === rp.cands.length &&
    real.confidence === rp.confidence &&
    scoresMatch &&
    idsA.length === idsB.length &&
    idsA.every((x, i) => x === idsB[i]);

  // ---- 目标 ----
  const targetItem = list.find((it) => it?.id === targetId) ?? null;
  const seq = seqOf(targetId);
  const inLibrary = Boolean(targetItem);
  const dead = Boolean(targetItem?.dead);

  const cand = rp.cands.find((c) => c.seq === seq) ?? null;
  const poolC = rp.cands2.find((c) => c.seq === seq) ?? null;
  const allRank = cand ? rankIn(rp.cands, seq, rp.ranker).rank : null;
  const poolRank = poolC ? rankIn(rp.cands2, seq, rp.ranker).rank : null;

  // ---- 切词 ----
  const qt = queryTokens(query);
  const tagWords = tagWordsOf(targetItem?.tags);
  const doc = targetItem ? indexDoc(targetItem, bm25Options(cfg)) : null;
  const len = targetItem ? (index.lens.get(seq) ?? doc?.len ?? 0) : 0;
  const k1 = index.k1 ?? BM25_DEFAULTS.k1;
  const b = index.b ?? BM25_DEFAULTS.b;
  const avgdl = index.avgdl > 0 ? index.avgdl : 1;
  const norm = 1 - b + b * (len / avgdl);

  const tokens = qt.map((t) => {
    const df = index.df?.get(t) ?? 0;
    const idfV = idf(index.N, df);
    const inText = targetItem ? countIn(termsOf(targetItem.text), t) : 0;
    const inTags = targetItem ? tagWords.reduce((s, tag) => s + countIn(termsOf(tag), t), 0) : 0;
    // tf 口径与 indexDoc 一致：tags 命中按 tagTfWeight 倍计入（长度也算 —— 否则 b 会反向惩罚靠 tag 命中的那条）
    const tf = doc?.tf.get(t) ?? 0;
    const contrib = tf && idfV > 0 ? (idfV * tf * (k1 + 1)) / (tf + k1 * norm) : 0;
    return { token: t, df, idf: idfV, inText, inTags, tf, contribution: contrib };
  });

  const bm25Raw = cand?.bm25 ?? 0;
  const sat = saturateBm25(bm25Raw, rcfg.bm25Saturation ?? DEFAULT_RETRIEVE.bm25Saturation);

  // ---- 各分项（算式与数值）----
  const createdAt = targetItem ? (parseIso(targetItem.created) ?? now) : now;
  const days = Math.max(0, (now - createdAt) / 86400000);
  const halfLife =
    rcfg.halfLifeDays?.[targetItem?.kind] ?? HALF_LIFE_DAYS[targetItem?.kind] ?? HALF_LIFE_DAYS.life;
  const rec = recencyScore(createdAt, now, targetItem?.kind, rcfg.halfLifeDays);
  const defaultWeight = rcfg.defaultWeight ?? DEFAULT_WEIGHT;
  const weightRaw = targetItem?.weight ?? defaultWeight;
  const weightDefaulted = targetItem?.weight == null;

  const cCosine = w.cosine * 0;
  const cBm25 = w.bm25 * sat;
  const cRec = w.recency * rec;
  const cWeight = w.weight * weightRaw;
  const base = cCosine + cBm25 + cRec + cWeight;

  const hits = targetItem ? hardHits(haystackOf(targetItem), rp.hardTokens) : [];
  const hardHit = hits.length > 0;
  const scale = hardHit
    ? bestFactor(hits, (t) => index.df?.get(t) ?? 0, index.N, { halfLife: rcfg.hardTokenHalfLife })
    : 0;
  const boostParam = rcfg.hardTokenBoost ?? DEFAULT_RETRIEVE.hardTokenBoost;
  const hardValue = hardHit ? boostParam * clamp01(scale) : 0;

  const beforeClamp = base + hardValue;
  const clamped = clamp01(beforeClamp);

  const co = targetItem ? cooccurrence(haystackOf(targetItem), rp.pieces, { halfLife: rcfg.cooccurHalfLife }) : { score: 0, matched: 0, total: rp.pieces.length, closest: null };
  const coBoostParam = rcfg.cooccurBoost ?? DEFAULT_COOCCUR_BOOST;
  const coValue = co.score * coBoostParam;
  const finalScore = clamp01(clamped + coValue);

  const components = {
    weights: { cosine: w.cosine, bm25: w.bm25, recency: w.recency, weight: w.weight, mode },
    cosine: { value: 0, weighted: cCosine, formula: `cosine ${w.cosine.toFixed(3)} × 0（词法模式没有向量通道）= ${cCosine.toFixed(4)}` },
    bm25: {
      raw: bm25Raw,
      saturation: rcfg.bm25Saturation ?? DEFAULT_RETRIEVE.bm25Saturation,
      sat,
      weighted: cBm25,
      formula: `bm25 ${w.bm25.toFixed(3)} × sat(${bm25Raw.toFixed(3)}) = ${w.bm25.toFixed(3)} × ${bm25Raw.toFixed(3)}/(${bm25Raw.toFixed(3)}+${(rcfg.bm25Saturation ?? DEFAULT_RETRIEVE.bm25Saturation)}) = ${w.bm25.toFixed(3)} × ${sat.toFixed(4)} = ${cBm25.toFixed(4)}`,
    },
    recency: {
      value: rec,
      days,
      halfLifeDays: halfLife,
      weighted: cRec,
      formula: `recency ${w.recency.toFixed(3)} × 0.5^(${days.toFixed(1)}天/${halfLife}天) = ${w.recency.toFixed(3)} × ${rec.toFixed(4)} = ${cRec.toFixed(4)}`,
    },
    weight: {
      raw: weightRaw,
      defaulted: weightDefaulted,
      weighted: cWeight,
      formula: `weight ${w.weight.toFixed(3)} × ${weightRaw.toFixed(2)}${weightDefaulted ? '（记忆没写 weight，用默认值）' : ''} = ${cWeight.toFixed(4)}`,
    },
    base: { value: base, formula: `四项之和 = ${cCosine.toFixed(4)} + ${cBm25.toFixed(4)} + ${cRec.toFixed(4)} + ${cWeight.toFixed(4)} = ${base.toFixed(4)}` },
    hardToken: {
      hit: hardHit,
      tokens: hits,
      scale,
      boost: boostParam,
      value: hardValue,
      formula: hardHit
        ? `硬标识 ${boostParam.toFixed(2)} × 通用度折扣 ${scale.toFixed(3)}（命中 ${hits.join('/')}）= +${hardValue.toFixed(4)}`
        : `硬标识 未命中（查询里${rp.hardTokens.size ? `有 ${[...rp.hardTokens].join('/')}，但目标里没有整词命中` : '没有硬标识'}）= +0.0000`,
    },
    clamped: { value: clamped, clampFired: beforeClamp !== clamped, formula: `clamp01(${base.toFixed(4)} + ${hardValue.toFixed(4)}) = ${clamped.toFixed(4)}${beforeClamp !== clamped ? '（碰到上限，被截）' : ''}` },
    cooccur: {
      score: co.score,
      matched: co.matched,
      total: co.total,
      boost: coBoostParam,
      value: coValue,
      formula: coBoostParam === 0
        ? `共现 ${(co.score).toFixed(3)} × 0（cooccurBoost=0，2026-11-28 实测后关掉）= +0.0000`
        : `共现 ${(co.score).toFixed(3)} × ${coBoostParam} = +${coValue.toFixed(4)}`,
    },
    final: { value: finalScore, formula: `clamp01(${clamped.toFixed(4)} + ${coValue.toFixed(4)}) = ${finalScore.toFixed(4)}` },
  };

  // ---- 排名 ----
  const ranked = rankIn(rp.cands2, seq, rp.ranker).sorted;
  const cutoff = ranked.length > topK ? ranked[topK - 1] : null;
  const rank = {
    inPool: Boolean(poolC),
    poolSize: rp.cands2.length,
    position: poolRank,
    beforeGate: allRank,
    candidateCount: rp.cands.length,
    topK,
    cutoffId: cutoff?.id ?? null,
    cutoffScore: cutoff?.score ?? null,
  };

  // ---- 结论 ----
  const verdict = verdictOf({ targetId, inLibrary, dead, targetItem, cand, poolC, rp, minScore, topK, finalScore, rank, confidence: rp.confidence });

  return {
    query,
    target: {
      id: targetId,
      inLibrary,
      dead,
      kind: targetItem?.kind ?? null,
      created: targetItem?.created ?? null,
      text: targetItem?.text ?? null,
      tags: tagWords,
      seq,
    },
    tokens,
    bm25: {
      k1,
      b,
      docLen: len,
      avgdl,
      norm,
      N: index.N,
      df: Object.fromEntries(tokens.map((t) => [t.token, t.df])),
      value: bm25Raw,
      saturation: sat,
      strongScore: rcfg.strongScore ?? DEFAULT_RETRIEVE.strongScore,
      aboveStrong: (cand?.score ?? 0) >= (rcfg.strongScore ?? DEFAULT_RETRIEVE.strongScore),
    },
    components,
    final: {
      score: finalScore,
      confidence: rp.confidence,
      minScore,
      minScoreKey: mode === 'full' ? 'minScoreFull' : 'minScoreLexical',
      passedThreshold: finalScore >= minScore,
      strongScore: rcfg.strongScore ?? DEFAULT_RETRIEVE.strongScore,
    },
    rank,
    gate: {
      blocked: rp.gate.blocked,
      reasons: rp.gate.reasons,
      themes: rp.gate.themes,
      hardOk: rp.gate.hardOk,
      strictCount: rp.gate.strictCount,
      targetInStrict: rp.gate.strictSeqs ? rp.gate.strictSeqs.has(seq) : null,
    },
    picked: rp.picked.map((c) => ({ id: c.id, score: c.score, rank: rankIn(rp.cands2, c.seq, rp.ranker).rank })),
    // 漂移自检：false 说明 explain 与 retrieve 已经对不上，先修 explain 再用它的结论
    consistent,
    real: { candidateCount: real.candidateCount, confidence: real.confidence, ids: idsB },
    verdict: verdict.text,
    verdictCode: verdict.code,
  };
}

/** 一句话结论。**要先说最上游的原因** —— 分数低往往是下游现象，上游是"根本没进候选"。 */
function verdictOf({ targetId, inLibrary, dead, targetItem, cand, poolC, rp, minScore, topK, finalScore, rank, confidence }) {
  const id = targetId ?? '(空)';
  if (!inLibrary) {
    return { code: 'not-in-library', text: `${id} 不在库里 —— id 写错了，或者那一行是坏数据（坏行不进索引、也不进序号空间）` };
  }
  if (dead) {
    return { code: 'dead', text: `${id} 已失效（dead=true）：失效不等于删除，原文还在 raw/，但检索永远不会返回它` };
  }
  if (!cand) {
    return {
      code: 'no-token-hit',
      text: `没被召回 —— 一个查询词都没在它身上命中（bm25=0，硬标识也没命中），它压根没进候选集（本轮候选 ${rp.cands.length} 条）。这跟阈值无关，调 minScore 不会有任何变化。`,
    };
  }
  if (rp.gate.blocked) {
    const why = rp.gate.reasons
      .map((r) => {
        if (r.kind === 'missing-hard') return `查询里的 ${r.tokens.join('/')} 库里一条都没有`;
        if (r.kind === 'missing-word') return `查询里的 ${r.tokens.join('/')} 库里一条都没有`;
        if (r.kind === 'no-theme') return '查询里没有可用主题词，也没有硬标识命中';
        if (r.kind === 'theme-too-common') return `主题词 ${r.tokens.join('/')} 太通用（df 太小）`;
        if (r.kind === 'strict-empty') return `没有一条候选命中主题词 ${r.tokens.join('/')}`;
        return r.kind;
      })
      .join('；');
    return {
      code: 'gate-blocked',
      text: `没被召回 —— 整轮被主题闸门判死（${why}），置信度强制 low，**全库一条都不进注入**。它自己的分是 ${finalScore.toFixed(3)}，但那不是原因。`,
    };
  }
  if (!poolC) {
    const themes = rp.gate.themes?.length ? rp.gate.themes.join('/') : '(无)';
    return {
      code: 'gate-strict',
      text: `没被召回 —— 它进了候选（候选内第 ${rank.beforeGate} 名，${finalScore.toFixed(3)}），但被主题词闸门筛掉了：闸门只留下命中主题词 ${themes} 的 ${rp.gate.strictCount} 条，它不在其中（自己也没硬标识命中）。`,
    };
  }
  const passed = finalScore >= minScore;
  if (!passed) {
    return {
      code: 'below-threshold',
      text: `没被召回 —— 分数 ${finalScore.toFixed(3)} 没过下限 ${minScore}（差 ${(minScore - finalScore).toFixed(3)}），在池里排第 ${rank.position}/${rank.poolSize}。命中是真的，只是证据不够。`,
    };
  }
  if (confidence === 'low') {
    return {
      code: 'confidence-low',
      text: `没被召回 —— 分数 ${finalScore.toFixed(3)} 过了下限，但整轮置信度判成 low（头部与噪声尾部分不开），low 档一条都不注入。`,
    };
  }
  if (rank.position > topK) {
    const cut = rank.cutoffId ? `第 ${topK} 名是 ${rank.cutoffId}（${(rank.cutoffScore ?? 0).toFixed(3)}）` : `前 ${topK} 名`;
    return {
      code: 'rank-cutoff',
      text: `没被召回 —— 分数 ${finalScore.toFixed(3)} 过了下限、置信度 ${confidence}，但排第 ${rank.position}/${rank.poolSize}，在前 K=${topK} 之外，被前面 ${rank.position - 1} 条更高分的压过（${cut}）。`,
    };
  }
  return {
    code: 'included',
    text: `被召回 —— 第 ${rank.position}/${rank.poolSize} 名，分数 ${finalScore.toFixed(3)}，置信度 ${confidence}，在前 K=${topK} 之内。`,
  };
}

// ──────────────────────── 人读格式 ────────────────────────

const f3 = (x) => num(x).toFixed(3);
const f4 = (x) => num(x).toFixed(4);

const KIND_LABEL = { work: '工作', life: '日常', style: '风格', skill: '技能' };

function clip(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ');
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/**
 * 渲染成给人看的说明（`mem explain` 的默认输出）。
 * 顺序是刻意的：结论 → 目标 → 切词 → 词法分 → 分数构成 → 竞争。先回答"为什么"，再摊证据。
 */
export function formatExplain(r) {
  const out = [];
  if (!r.consistent) {
    out.push('⚠ 自检失败：explain 重算的流水线与 retrieve 的实际结果不一致（候选数/分数/置信度/前 K 有差异）。');
    out.push('  下面这些数字可能已经过时 —— 先修 src/explain.mjs（多半是 retrieve.mjs 改了没同步），再信它的结论。');
    out.push('');
  }

  out.push(`查询「${r.query}」 → 目标 ${r.target.id}`);
  out.push(`结论：${r.verdict}`);
  out.push('');

  // 目标
  if (!r.target.inLibrary) {
    out.push('目标：不在库里');
  } else {
    out.push(`目标：${r.target.id}  [${KIND_LABEL[r.target.kind] ?? r.target.kind}]${r.target.dead ? '  ← dead' : ''}`);
    out.push(`  ${clip(r.target.text, 70)}`);
    const created = r.target.created ?? '?';
    out.push(`  建于 ${created}${Number.isFinite(r.components.recency.days) ? `（${r.components.recency.days.toFixed(1)} 天前）` : ''}　weight ${f3(num(r.components.weight.raw))}${r.components.weight.defaulted ? '（默认）' : ''}　tags ${r.target.tags.join('/') || '(无)'}`);
  }
  out.push('');

  // 切词
  const hitCount = r.tokens.filter((t) => t.tf > 0).length;
  out.push(`查询切词（${r.tokens.length} 个 token，目标里命中 ${hitCount} 个）`);
  if (!r.tokens.length) out.push('  （空查询切不出 token）');
  for (const t of r.tokens) {
    out.push(
      `  ${t.token.padEnd(14)} df ${String(t.df).padStart(4)}  idf ${f3(t.idf)}  ` +
        `目标内 正文 ${t.inText} + tags ${t.inTags}×2 = tf ${t.tf}  ` +
        `bm25 贡献 ${f4(t.contribution)}`,
    );
  }
  out.push('');

  // 词法
  out.push(`词法分 bm25（k1=${f3(r.bm25.k1)} b=${f3(r.bm25.b)}　目标长度 ${r.bm25.docLen} / 全库均值 ${num(r.bm25.avgdl).toFixed(1)}　N=${r.bm25.N}）`);
  out.push(`  未归一化 bm25 = ${f3(r.bm25.value)}　饱和后 sat = ${f4(r.bm25.saturation)}`);
  out.push(`  sat(x) = x/(x+${r.components.bm25.saturation})　高分线 strongScore=${f3(r.bm25.strongScore)}　下限 ${r.final.minScoreKey}=${f3(r.final.minScore)}`);
  out.push('');

  // 分数构成
  const wsum = r.components.weights.cosine + r.components.weights.bm25 + r.components.weights.recency + r.components.weights.weight;
  out.push(`分数构成（mode=${r.components.weights.mode}，权重和 ${f3(wsum)}）`);
  if (!r.rank.candidateCount || !r.tokens.some((t) => t.tf > 0)) {
    // 没命中任何词时，下面这串数字是「以 bm25=0 代入」算出来的底分（只剩时间衰减 + weight）。
    // 必须说清楚：它不是这条记忆的真实排名分，否则人会拿它去跟阈值比、去调参。
    out.push('  ⚠ 它没命中任何查询词，下面是以 bm25=0 代入算出的底分（只剩新近 + 权重），不是真实排名分');
  }
  out.push(`  词法　${r.components.bm25.formula}`);
  out.push(`  新近　${r.components.recency.formula}`);
  out.push(`  权重　${r.components.weight.formula}`);
  out.push(`  基础　${r.components.base.formula}`);
  out.push(`  加成　${r.components.hardToken.formula}`);
  out.push(`  截断　${r.components.clamped.formula}`);
  out.push(`  共现　${r.components.cooccur.formula}`);
  out.push(`  总分　${r.components.final.formula}`);
  out.push(`  ⇒ ${f3(r.final.score)} ${r.final.passedThreshold ? '≥' : '<'} 下限 ${f3(r.final.minScore)}　整轮置信度 ${r.final.confidence}　高分线 ${r.final.score >= r.final.strongScore ? '已过' : '未过'}（${f3(r.final.strongScore)}）`);
  out.push('');

  // 竞争
  out.push(`竞争：候选 ${r.rank.candidateCount} 条 → 过闸门后池 ${r.rank.poolSize} 条（前 K=${r.rank.topK} 进注入）`);
  out.push(`  它在池里的位置：${r.rank.inPool ? `第 ${r.rank.position}/${r.rank.poolSize}` : '不在池里'}${r.rank.beforeGate ? `　过闸门前第 ${r.rank.beforeGate}/${r.rank.candidateCount}` : ''}`);
  if (r.gate.themes.length) out.push(`  主题词：${r.gate.themes.join('/')}${r.gate.strictCount != null ? `　严格集 ${r.gate.strictCount} 条` : ''}`);
  if (r.gate.blocked) {
    const why = r.gate.reasons.map((x) => `${x.kind}${x.tokens ? `(${x.tokens.join('/')})` : ''}`).join(', ');
    out.push(`  ⚠ 闸门判死：${why} —— 整轮 low，全库都不进注入`);
  }
  if (r.picked.length) {
    out.push(`  本轮实际召回：${r.picked.map((p) => `${p.id}(${f3(p.score)})`).join(' ')}`);
  } else {
    out.push('  本轮实际召回：（空）');
  }
  return out.join('\n');
}
