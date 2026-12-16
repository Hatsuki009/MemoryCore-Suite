// memorycore/src/retrieve-enhanced.mjs —— 标准化 A+B 混合检索管线（P8）
//
// 为什么不把 src/retrieve.mjs 改成 async：
//   现有同步 retrieve() 已被 398 条契约单测、CLI 与插件同步链路依赖。
//   新增 retrieveEnhanced() 作为超集：
//     - 当 enhancer 未开启且未配置 embedding.endpoint 时，0 毫秒直通原生 retrieve()；
//     - 当任一增强路开启时，串起：
//         Stage 1 (A1) Query Expand（可挂 LoRA）→ 扩展别名/关键词
//         Stage 2 (B)  原生 BM25 + 本地 vectors.f32 余弦相似度（正式激活 score.mjs full 模式）
//         Stage 3 (A2) Top-N Rerank 精排（可挂 LoRA）→ 与粗排融合重算置信度输出 Top-K
//     - 任意一路超时或报错，自动无感降级到剩余通道（最坏退回纯 BM25），永不拖死主流程。

import { bm25Options } from './config.mjs';
import { buildEntityIndex, expandByEntityBridge } from './entity-bridge.mjs';
import { embedTexts, expandQuery, rerankDocs } from './enhancer.mjs';
import { buildIndex, matchedTokenCount, scoreFromIndex } from './index.mjs';
import { retrieve } from './retrieve.mjs';
import { bestFactor } from './salience.mjs';
import { DEFAULT_SCOPE_BOOST, clamp01, confidenceOf, minScoreFor, scoreItem } from './score.mjs';
import { scopeOf, seqOf } from './store.mjs';
import { extractHardTokens, hardHits } from './text.mjs';
import { parseIso } from './time.mjs';
import { cosineSearch, loadVectors, syncVectors } from './vectors.mjs';

function haystackOf(it) {
  const tags = Array.isArray(it.tags) ? it.tags.join(' ') : '';
  return tags ? `${it.text ?? ''} ${tags}` : String(it.text ?? '');
}

/**
 * 标准化 A+B 异步增强检索。
 *
 * @param {string} root 记忆库根目录（用于读写 index/vectors.f32）
 * @param {Array<object>} items 候选节点池（通常已按 persona 过滤）
 * @param {string} query 用户原始查询
 * @param {object} cfg 合并后的配置对象
 * @param {{now?: number, scope?: string, fetchFn?: Function, autoSyncVectors?: boolean, topK?: number}} [opts]
 */
export async function retrieveEnhanced(root, items, query, cfg, opts = {}) {
  const q = String(query ?? '').trim();
  const enh = cfg?.enhancer || {};
  const emb = cfg?.embedding || {};
  const useExpand = Boolean(enh.enabled && enh.expand?.enabled && enh.expand?.endpoint);
  const useEmbed = Boolean(cfg?.retrieve?.mode !== 'lexical' && emb.mode !== 'lexical' && emb.endpoint);
  const useRerank = Boolean(enh.enabled && enh.rerank?.enabled && enh.rerank?.endpoint);

  // 未启用任何外部增强 → 0 毫秒直通原生同步 BM25
  if (!q || (!useExpand && !useEmbed && !useRerank)) {
    const base = retrieve(items, q, cfg, opts);
    return {
      ...base,
      enhanced: false,
      trace: {
        expand: { status: 'skipped' },
        embedding: { status: 'skipped' },
        rerank: { status: 'skipped' },
      },
    };
  }

  const now = opts.now ?? Date.now();
  const rcfg = cfg.retrieve;
  const fetchFn = opts.fetchFn;
  const trace = {
    expand: { status: 'skipped', terms: [], ms: 0 },
    embedding: { status: 'skipped', hits: 0, ms: 0 },
    entityBridge: { status: 'skipped', bridged: 0 },
    rerank: { status: 'skipped', count: 0, ms: 0 },
  };

  // ── Stage 1 (A1)：Query Expand ──
  let expandedQuery = q;
  if (useExpand) {
    const ex = await expandQuery(q, enh.expand, { fetchFn });
    if (ex.ok && ex.terms.length) {
      expandedQuery = `${q} ${ex.terms.join(' ')}`;
      trace.expand = { status: 'ok', terms: ex.terms, ms: ex.ms };
    } else {
      trace.expand = { status: ex.reason || 'fallback', terms: [], ms: ex.ms || 0 };
    }
  }

  // 构造可见活节点池
  const bySeq = new Map();
  const alive = [];
  for (const it of items || []) {
    const s = seqOf(it?.id);
    if (!s || it.dead) continue;
    if (opts.scope && opts.scope !== 'all' && scopeOf(it) !== opts.scope) continue;
    bySeq.set(s, it);
    alive.push(it);
  }
  const allowedSeqs = new Set(bySeq.keys());

  // ── Stage 2：双路并行粗排（BM25 + B 路 Embedding）──
  const bm25Opts = bm25Options(cfg);
  const index = buildIndex(alive, bm25Opts);
  const bm25Raw = scoreFromIndex(index, expandedQuery, bm25Opts);

  let cosMap = new Map();
  let mode = 'lexical';

  if (useEmbed && alive.length > 0) {
    let store = loadVectors(root);
    // 若本地还没有向量文件或模型已换且允许自动补齐 → 增量对齐
    const needSync =
      opts.autoSyncVectors !== false &&
      (!store.ok || (emb.model && store.model && store.model !== emb.model) || store.entries.length < alive.length);
    if (needSync) {
      const synced = await syncVectors(
        root,
        alive,
        (texts) => embedTexts(texts, emb, { fetchFn }),
        { model: emb.model || 'default', batchSize: emb.batchSize },
      );
      if (synced.ok) store = synced.store;
    }

    if (store.ok) {
      const qEmb = await embedTexts([q], emb, { fetchFn });
      if (qEmb.ok && qEmb.vectors[0]) {
        cosMap = cosineSearch(store, qEmb.vectors[0], allowedSeqs);
        if (cosMap.size > 0) {
          mode = 'full';
          trace.embedding = { status: 'ok', hits: cosMap.size, dim: qEmb.dim, ms: qEmb.ms };
        } else {
          trace.embedding = { status: 'empty', hits: 0, ms: qEmb.ms };
        }
      } else {
        trace.embedding = { status: qEmb.reason || 'fallback', hits: 0, ms: qEmb.ms || 0 };
      }
    } else {
      trace.embedding = { status: 'no-vector-store', hits: 0, ms: 0 };
    }
  }

  // 合并双路候选 seq（BM25 命中 ∪ 余弦 Top-60 命中）并计算双路排名用于 RRF 融合
  const seqs = new Set(bm25Raw.keys());
  const bm25RankMap = new Map();
  const cosRankMap = new Map();
  if (mode === 'full' && cosMap.size > 0) {
    const bm25Sorted = [...bm25Raw.entries()].sort((a, b) => b[1] - a[1]);
    for (let i = 0; i < bm25Sorted.length; i += 1) bm25RankMap.set(bm25Sorted[i][0], i + 1);
    const topCos = [...cosMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 60);
    for (let i = 0; i < topCos.length; i += 1) {
      seqs.add(topCos[i][0]);
      cosRankMap.set(topCos[i][0], i + 1);
    }
  }

  const RRF_K = 20;
  const RRF_COS_W = 1.35;
  const RRF_BM25_W = 1.0;
  const RRF_MAX = (RRF_COS_W + RRF_BM25_W) / (RRF_K + 1);

  const hardTokens = extractHardTokens(expandedQuery);
  const cands = [];
  for (const s of seqs) {
    const it = bySeq.get(s);
    if (!it) continue;
    const bm25 = bm25Raw.get(s) ?? 0;
    const cosine = cosMap.get(s) ?? 0;
    const hits = hardTokens.size > 0 ? hardHits(haystackOf(it), hardTokens) : [];
    const hardHit = hits.length > 0;
    const salienceFactor = hardHit
      ? bestFactor(hits, (t) => index.df.get(t) ?? 0, index.N, { halfLife: rcfg.hardTokenHalfLife })
      : 0;
    const linearScore = clamp01(
      scoreItem(
        { cosine, bm25, createdAt: parseIso(it.created) ?? now, weight: it.weight, kind: it.kind, stability: it.stability },
        mode,
        now,
        hardHit,
        {
          saturation: rcfg.bm25Saturation,
          hardTokenBoost: rcfg.hardTokenBoost,
          hardTokenScale: salienceFactor,
          defaultWeight: rcfg.defaultWeight,
          halfLifeDays: rcfg.halfLifeDays,
          weights: mode === 'full' ? rcfg.weightsFull : rcfg.weightsLexical,
        },
      ),
    );
    let coarseScore = linearScore;
    if (mode === 'full' && cosRankMap.size > 0) {
      const cr = cosRankMap.get(s);
      const br = bm25RankMap.get(s);
      const rrf = (cr ? RRF_COS_W / (RRF_K + cr) : 0) + (br ? RRF_BM25_W / (RRF_K + br) : 0);
      const rrfNorm = clamp01(rrf / RRF_MAX);
      // 线性分 × RRF 融合（0.50/0.50 实测最优）：让高语义 Top 命中不被 bm25=0 拖入低分，同时保留双路共振与硬标识加成
      coarseScore = clamp01(0.5 * linearScore + 0.5 * rrfNorm + (hardHit ? 0.08 * salienceFactor : 0));
    }
    cands.push({ ...it, seq: s, bm25, cosine, hardHit, hits, coarseScore, score: coarseScore, rerankScore: null });
  }

  const sb = rcfg.scopeBoost ?? DEFAULT_SCOPE_BOOST;
  const sortByScore = (arr) =>
    arr.sort((a, b) => (b.score + (sb[scopeOf(b)] ?? 0)) - (a.score + (sb[scopeOf(a)] ?? 0)));
  sortByScore(cands);

  // ── Stage 2.5 (P10)：1-hop 实体共现桥接补召（多跳顺藤摸瓜）──
  const bridgeCfg =
    typeof opts.entityBridge === 'object' && opts.entityBridge
      ? { ...(rcfg.entityBridge ?? {}), ...opts.entityBridge }
      : { ...(rcfg.entityBridge ?? {}), ...(typeof opts.entityBridge === 'boolean' ? { enabled: opts.entityBridge } : {}) };

  if (bridgeCfg.enabled && cands.length > 0) {
    const entityIndex = opts.entityIndex ?? buildEntityIndex(alive, bridgeCfg);
    const bridged = expandByEntityBridge(cands, bySeq, entityIndex, q, bridgeCfg);
    if (bridged.length > 0) {
      const idxBySeq = new Map(cands.map((c, idx) => [c.seq, idx]));
      let applied = 0;
      for (const b of bridged) {
        const hitIdx = idxBySeq.get(b.seq);
        if (hitIdx !== undefined) {
          // 已在粗排里但名次靠后 → 取高分提权并标注桥接路径（绝不降分）
          if (b.score > cands[hitIdx].score) {
            cands[hitIdx] = {
              ...cands[hitIdx],
              coarseScore: Math.max(cands[hitIdx].coarseScore, b.score),
              score: b.score,
              bridged: true,
              bridgeVia: b.bridgeVia,
              bridgeFrom: b.bridgeFrom,
            };
            applied += 1;
          }
        } else {
          idxBySeq.set(b.seq, cands.length);
          cands.push(b);
          applied += 1;
        }
      }
      if (applied > 0) sortByScore(cands);
      trace.entityBridge = { status: 'ok', bridged: applied };
    } else {
      trace.entityBridge = { status: 'empty', bridged: 0 };
    }
  }

  // ── Stage 3 (A2)：Top-N Rerank 精排 ──
  if (useRerank && cands.length > 0) {
    const topN = Math.min(cands.length, Number(enh.rerank.topN) || 24);
    const slice = cands.slice(0, topN);
    const rr = await rerankDocs(q, slice.map((c) => haystackOf(c)), enh.rerank, { fetchFn });
    if (rr.ok && rr.scores.length === slice.length) {
      const w = Number.isFinite(enh.rerank.blendWeight) ? enh.rerank.blendWeight : 0.65;
      for (let i = 0; i < slice.length; i += 1) {
        slice[i].rerankScore = rr.scores[i];
        slice[i].score = clamp01(w * rr.scores[i] + (1 - w) * slice[i].coarseScore);
      }
      sortByScore(slice);
      trace.rerank = { status: 'ok', count: slice.length, ms: rr.ms };
    } else {
      trace.rerank = { status: rr.reason || 'fallback', count: 0, ms: rr.ms || 0 };
    }
  }

  const minScore = minScoreFor(mode, rcfg);
  const allScores = cands.map((c) => c.score);
  // 覆盖面口径与 retrieve.mjs 同一把尺（2026-12-11）：首名命中几个不同原查询词。
  // enhanced 的分数掺了 cosine/rerank，但「排第一那条压住了几个词」还是拿原话去数 ——
  // 扩写出来的同义词不算，否则一个词加一堆别名就能装成定论。
  let top1 = cands[0];
  for (const c of cands) if (c.score > top1.score) top1 = c;
  const coverage = top1
    ? Math.max(matchedTokenCount(index, query, top1.seq), top1.hardHit ? 1 : 0)
    : 0;
  const confidence = confidenceOf(allScores, {
    minScore,
    coverage,
    highCoverageMin: rcfg.highCoverageMin,
    noiseMargin: rcfg.noiseMargin,
    strongScore: rcfg.strongScore,
    minCandidatesForNoise: rcfg.minCandidatesForNoise,
  });

  const topK = opts.topK ?? rcfg.topK ?? 8;
  const finalItems =
    confidence === 'low' ? [] : cands.filter((c) => c.score >= minScore).slice(0, topK);

  return {
    items: finalItems,
    confidence,
    mode,
    enhanced: true,
    expandedQuery,
    trace,
  };
}
