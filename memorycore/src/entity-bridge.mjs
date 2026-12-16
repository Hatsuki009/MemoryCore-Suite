// memorycore/src/entity-bridge.mjs —— 纯文件 1-hop 实体共现桥接（P10，专治多跳检索）
//
// 为什么需要这一层：
//   单跳检索（BM25 / Embedding）能找到「与问题直接相关」的第 1 条证据（种子节点），
//   但多跳问题往往需要通过种子里提到的某个**低频枢纽实体**（如地名、活动名、宠物名、项目名）
//   顺藤摸瓜拉出第 2 条关联记忆。
//
// 三道防噪音铁律（保证涨多跳、不伤单跳、零图数据库）：
//   1. DF 带通滤波（Bandpass）：只保留 `2 <= df <= maxDf` 的中低频实体。
//      出现率过高的主角名/通用词（如 Caroline / Melanie / 用户）全部挡在图外，绝不扩散成全库噪音。
//   2. 排除原查询已有实体：查询里已经出现的词首轮已经搜过，只拿种子节点里「新发现的桥接实体」去 1 跳。
//   3. 克制补位：桥接得分按 `seedScore * decay * idfWeight` 衰减，且最多只补 `maxBridgeItems` 条，
//      绝不抢占首轮高置信 Top-1/Top-2，只替掉尾部的弱匹配噪音或补齐多跳缺失证据。

import { extractEntities } from './entities.mjs';
import { clamp01 } from './score.mjs';
import { seqOf } from './store.mjs';

export const DEFAULT_ENTITY_BRIDGE = {
  enabled: false,
  seedTopK: 3,
  maxBridgeItems: 2,
  decay: 0.65,
  maxDfRatio: 0.06,
  maxDfCap: 24,
  minSeedScore: 0.25,
};

/**
 * 为活节点池构建轻量内存实体倒排（纯函数，毫秒级，零数据库）。
 *
 * @param {Array<object>} items
 * @param {{maxDfRatio?: number, maxDfCap?: number}} [opts]
 */
export function buildEntityIndex(items, opts = {}) {
  const postings = new Map();
  const nodeEntities = new Map();
  let N = 0;

  for (const it of items || []) {
    const s = seqOf(it?.id);
    if (!s || it.dead) continue;
    N += 1;
    const ents = extractEntities(it.text, it.tags);
    if (!ents.length) continue;
    nodeEntities.set(s, ents);
    for (const e of ents) {
      let set = postings.get(e);
      if (!set) {
        set = new Set();
        postings.set(e, set);
      }
      set.add(s);
    }
  }

  const maxDfRatio = Number.isFinite(opts.maxDfRatio) ? opts.maxDfRatio : DEFAULT_ENTITY_BRIDGE.maxDfRatio;
  const maxDfCap = Number.isInteger(opts.maxDfCap) ? opts.maxDfCap : DEFAULT_ENTITY_BRIDGE.maxDfCap;
  // 带通上限：至少允许 df=3（小库友好），大库按比例和硬顶夹紧，彻底剔除主角名与泛词
  const maxDf = Math.max(3, Math.min(maxDfCap, Math.floor(N * maxDfRatio)));

  const bridgePostings = new Map();
  for (const [e, set] of postings) {
    if (set.size >= 2 && set.size <= maxDf) {
      bridgePostings.set(e, set);
    }
  }

  return { N, maxDf, postings: bridgePostings, nodeEntities };
}

/**
 * 基于首轮排序好的候选种子，执行 1-hop 实体共现桥接，返回带解释字段的新增/提分候选列表。
 *
 * @param {Array<object>} rankedSeeds  首轮已按 score 降序排列的候选（每项含 seq, id, score）
 * @param {Map<number, object>} bySeq  所有可见活节点映射
 * @param {object} entityIndex         buildEntityIndex() 产物
 * @param {string} query               原始查询
 * @param {object} [opts]
 * @returns {Array<object>}            桥接补召出的候选（含 bridged:true, bridgeVia, bridgeFrom, score）
 */
export function expandByEntityBridge(rankedSeeds, bySeq, entityIndex, query, opts = {}) {
  if (!Array.isArray(rankedSeeds) || !rankedSeeds.length || !entityIndex?.postings?.size) {
    return [];
  }

  const cfg = { ...DEFAULT_ENTITY_BRIDGE, ...(opts || {}) };
  const N = Math.max(2, entityIndex.N || bySeq.size || 2);
  const queryEnts = new Set(extractEntities(query, []));

  // 只取首轮高分种子
  const seeds = rankedSeeds
    .filter((c) => c && c.score >= cfg.minSeedScore)
    .slice(0, cfg.seedTopK);
  if (!seeds.length) return [];

  // 首轮已经排在前列的强命中保护集合（绝不重复插入）
  const seedSeqs = new Set(seeds.map((s) => s.seq));
  const bestIdf = Math.log(1 + N / 2);

  // 聚合：targetSeq -> { score, vias: Set, from: seedId, hitSeeds: Set }
  const agg = new Map();

  for (const seed of seeds) {
    const ents = entityIndex.nodeEntities.get(seed.seq) || [];
    for (const ent of ents) {
      if (queryEnts.has(ent)) continue; // 查询里已有的词首轮已搜过，不做冗余桥接
      const linked = entityIndex.postings.get(ent);
      if (!linked || linked.size < 2) continue;

      const df = linked.size;
      const idfNorm = bestIdf > 0 ? Math.min(1, Math.log(1 + N / df) / bestIdf) : 0.8;
      // 单条桥接贡献分：紧贴种子分并按稀有度衰减
      const contrib = seed.score * cfg.decay * (0.55 + 0.45 * idfNorm);

      for (const targetSeq of linked) {
        if (seedSeqs.has(targetSeq)) continue;
        if (!bySeq.has(targetSeq)) continue;

        let rec = agg.get(targetSeq);
        if (!rec) {
          rec = { bestContrib: contrib, vias: new Set([ent]), from: seed.id, hitSeeds: new Set([seed.seq]) };
          agg.set(targetSeq, rec);
        } else {
          if (contrib > rec.bestContrib) {
            rec.bestContrib = contrib;
            rec.from = seed.id;
          }
          rec.vias.add(ent);
          rec.hitSeeds.add(seed.seq);
        }
      }
    }
  }

  if (!agg.size) return [];

  const bridged = [];
  for (const [targetSeq, rec] of agg) {
    const it = bySeq.get(targetSeq);
    if (!it) continue;
    // 多实体/多种子交叉印证加成（最多 +20%），单桥不虚高
    const multiBonus = 1 + Math.min(0.20, (rec.vias.size - 1) * 0.08 + (rec.hitSeeds.size - 1) * 0.08);
    const bridgeScore = clamp01(rec.bestContrib * multiBonus);
    bridged.push({
      ...it,
      seq: targetSeq,
      bm25: 0,
      cosine: 0,
      hardHit: false,
      hits: [],
      coarseScore: bridgeScore,
      score: bridgeScore,
      rerankScore: null,
      bridged: true,
      bridgeVia: [...rec.vias].slice(0, 4),
      bridgeFrom: rec.from,
    });
  }

  bridged.sort((a, b) => b.score - a.score || b.bridgeVia.length - a.bridgeVia.length);
  return bridged.slice(0, cfg.maxBridgeItems);
}
