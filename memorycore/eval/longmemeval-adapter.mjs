#!/usr/bin/env node
// memorycore/eval/longmemeval-adapter.mjs —— ICLR 2025 LongMemEval 原生同口径评测适配器
//
// 严格对齐原论文 Table 9 的检索层口径（零 LLM、零 Embedding、100% 原生 retrieve()）：
//   · Session 级（Value = Session）：每个历史会话作为 1 条记忆节点，命中 answer_session_ids 计成功
//   · Round 级（Value = Round）：每轮 user+assistant 对话作为 1 条记忆节点，命中含 has_answer=true 的轮次计成功
//   · Abstention 拒答率：question_id 以 `_abs` 结尾的题目被 low 置信度拦截的比例
//
// 用法：
//   node eval/longmemeval-adapter.mjs --file eval/datasets/longmemeval_s_cleaned.json [--limit N] [--json]

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import { bm25Options, mergeConfig } from '../src/config.mjs';
import { buildIndex } from '../src/index.mjs';
import { retrieve } from '../src/retrieve.mjs';

function parseArgs(argv) {
  const opts = { file: '', limit: 0, topK: 5, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--file') opts.file = argv[++i] || '';
    else if (a === '--limit') opts.limit = Number(argv[++i] || 0);
    else if (a === '--k') opts.topK = Number(argv[++i] || 5);
    else if (a === '--json') opts.json = true;
  }
  return opts;
}

function toIsoDate(rawDate) {
  const s = String(rawDate || '').trim();
  const m = /^(\d{4})\/(\d{2})\/(\d{2})(?:\s*\([^)]+\))?\s*(\d{2}):(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00+00:00`;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : '2025-01-01T00:00:00+00:00';
}

function buildRoundItems(inst) {
  const items = [];
  const goldIds = new Set();
  const sids = inst.haystack_session_ids || [];
  const dates = inst.haystack_dates || [];
  const sessions = inst.haystack_sessions || [];
  let seq = 1;
  for (let si = 0; si < sessions.length; si++) {
    const sid = sids[si] || `s${si}`;
    const dt = dates[si] || '';
    const created = toIsoDate(dt);
    const turns = sessions[si] || [];
    // 按轮（user + assistant 配对，与论文 Value = Round 口径一致）
    for (let ti = 0; ti < turns.length; ti += 2) {
      const pair = turns.slice(ti, ti + 2);
      const hasAns = pair.some((t) => t?.has_answer === true);
      const body = pair
        .map((t) => `${t?.role || 'user'}: ${String(t?.content || '').trim()}`)
        .filter(Boolean)
        .join('\n');
      if (!body) continue;
      const id = `n${String(seq++).padStart(5, '0')}`;
      if (hasAns) goldIds.add(id);
      items.push({
        v: 1,
        id,
        kind: 'life',
        weight: 0.5,
        dead: false,
        text: dt ? `[${dt}] ${body}` : body,
        tags: [],
        created,
        _sid: sid,
      });
    }
  }
  return { items, goldIds };
}

function buildSessionItems(inst) {
  const items = [];
  const goldIds = new Set();
  const ansSids = new Set(inst.answer_session_ids || []);
  const sids = inst.haystack_session_ids || [];
  const dates = inst.haystack_dates || [];
  const sessions = inst.haystack_sessions || [];
  let seq = 1;
  for (let si = 0; si < sessions.length; si++) {
    const sid = sids[si] || `s${si}`;
    const dt = dates[si] || '';
    const created = toIsoDate(dt);
    const turns = sessions[si] || [];
    const body = turns
      .map((t) => `${t?.role || 'user'}: ${String(t?.content || '').trim()}`)
      .filter(Boolean)
      .join('\n');
    if (!body) continue;
    const id = `n${String(seq++).padStart(5, '0')}`;
    if (ansSids.has(sid)) goldIds.add(id);
    items.push({
      v: 1,
      id,
      kind: 'life',
      weight: 0.5,
      dead: false,
      text: dt ? `[${dt}] ${body}` : body,
      tags: [],
      created,
      _sid: sid,
    });
  }
  return { items, goldIds };
}

function evalGranularity(dataset, builder, cfg, topK) {
  const bOpts = bm25Options(cfg);
  let answered = 0;
  let hitsAt5 = 0;
  let hitsAt10 = 0;
  let fullRecallAt5Sum = 0;
  let fullRecallAt10Sum = 0;
  let allFoundAt5 = 0;
  let mrrSum = 0;
  let ndcg5Sum = 0;
  let absTotal = 0;
  let absAbstained = 0;
  let totalRetrieveMs = 0;
  const byType = {};

  for (const inst of dataset) {
    const q = String(inst.question || '');
    const qType = String(inst.question_type || 'unknown');
    const isAbs = String(inst.question_id || '').endsWith('_abs');
    const nowMs = Date.parse(toIsoDate(inst.question_date)) || Date.now();
    const { items, goldIds } = builder(inst);
    const index = buildIndex(items, bOpts);

    const t0 = performance.now();
    const res = retrieve(items, q, cfg, { k: Math.max(10, topK), index, now: nowMs });
    totalRetrieveMs += performance.now() - t0;

    if (isAbs) {
      absTotal += 1;
      if (res.confidence === 'low' || !res.items.length) absAbstained += 1;
      continue;
    }

    answered += 1;
    const bucket = byType[qType] ?? (byType[qType] = { total: 0, hitsAt5: 0, hitsAt10: 0, recallAll5Sum: 0, recallAt5: 0, hitAnyAt5: 0 });
    bucket.total += 1;

    const picked = res.items || [];
    const top5 = picked.slice(0, 5);
    const top10 = picked.slice(0, 10);
    let firstRank = 0;
    for (let i = 0; i < picked.length; i++) {
      if (goldIds.has(picked[i].id)) {
        firstRank = i + 1;
        break;
      }
    }
    const matched5 = top5.filter((it) => goldIds.has(it.id)).length;
    const matched10 = top10.filter((it) => goldIds.has(it.id)).length;
    const goldCount = Math.max(1, goldIds.size);
    const r5 = matched5 / goldCount;
    const r10 = matched10 / goldCount;
    fullRecallAt5Sum += r5;
    fullRecallAt10Sum += r10;
    bucket.recallAll5Sum += r5;
    if (matched5 >= goldIds.size && goldIds.size > 0) allFoundAt5 += 1;

    if (firstRank > 0 && firstRank <= 5) {
      hitsAt5 += 1;
      bucket.hitsAt5 += 1;
    }
    if (firstRank > 0 && firstRank <= 10) {
      hitsAt10 += 1;
      bucket.hitsAt10 += 1;
    }
    if (firstRank > 0) mrrSum += 1 / firstRank;

    // nDCG@5（按二元相关性，与论文 Table 9 对齐）
    let dcg = 0;
    for (let i = 0; i < top5.length; i++) {
      if (goldIds.has(top5[i].id)) dcg += 1 / Math.log2(i + 2);
    }
    const idealCount = Math.min(5, goldIds.size);
    let idcg = 0;
    for (let i = 0; i < idealCount; i++) idcg += 1 / Math.log2(i + 2);
    if (idcg > 0) ndcg5Sum += dcg / idcg;
  }

  for (const b of Object.values(byType)) {
    b.hitAnyAt5 = b.total ? Number((b.hitsAt5 / b.total).toFixed(4)) : 0;
    b.recallAt5 = b.total ? Number((b.recallAll5Sum / b.total).toFixed(4)) : 0;
    delete b.recallAll5Sum;
  }

  return {
    answeredQuestions: answered,
    abstentionQuestions: absTotal,
    hitAnyAt5: answered ? Number((hitsAt5 / answered).toFixed(4)) : 0,
    recallAt5: answered ? Number((fullRecallAt5Sum / answered).toFixed(4)) : 0,
    allFoundAt5: answered ? Number((allFoundAt5 / answered).toFixed(4)) : 0,
    hitAnyAt10: answered ? Number((hitsAt10 / answered).toFixed(4)) : 0,
    recallAt10: answered ? Number((fullRecallAt10Sum / answered).toFixed(4)) : 0,
    ndcgAt5: answered ? Number((ndcg5Sum / answered).toFixed(4)) : 0,
    mrr: answered ? Number((mrrSum / answered).toFixed(4)) : 0,
    abstentionRate: absTotal ? Number((absAbstained / absTotal).toFixed(4)) : 0,
    avgRetrieveMs: dataset.length ? Number((totalRetrieveMs / dataset.length).toFixed(2)) : 0,
    byType,
  };
}

export function evaluateLongMemEval(dataset, opts = {}) {
  const cfg = mergeConfig({});
  const topK = opts.topK || 5;
  const tStart = performance.now();
  const session = evalGranularity(dataset, buildSessionItems, cfg, topK);
  const round = evalGranularity(dataset, buildRoundItems, cfg, topK);
  return {
    benchmark: 'LongMemEval (ICLR 2025, longmemeval_s_cleaned)',
    totalInstances: dataset.length,
    elapsedSec: Number(((performance.now() - tStart) / 1000).toFixed(2)),
    sessionLevel: session,
    roundLevel: round,
    paperTable9Reference: {
      note: 'ICLR 2025 LongMemEval Table 9 (K=V vanilla key)',
      bm25: { sessionRecallAt5: 0.634, sessionNdcgAt5: 0.516, roundRecallAt5: 0.472, roundNdcgAt5: 0.352 },
      contriever: { sessionRecallAt5: 0.723, sessionNdcgAt5: 0.634, roundRecallAt5: 0.589, roundNdcgAt5: 0.454 },
      stellaV5_1_5B: { sessionRecallAt5: 0.720, sessionNdcgAt5: 0.594, roundRecallAt5: 0.660, roundNdcgAt5: 0.498 },
    },
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]).endsWith('longmemeval-adapter.mjs');
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const file = opts.file || resolve(process.cwd(), 'eval/datasets/longmemeval_s_cleaned.json');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const slice = opts.limit > 0 ? raw.slice(0, opts.limit) : raw;
  const report = evaluateLongMemEval(slice, opts);
  console.log(JSON.stringify(report, null, 2));
}
