#!/usr/bin/env node
// memorycore/eval/clongeval-adapter.mjs —— CLongEval 中文长对话记忆（LCvMem）原生检索评测适配器
//
// 专门评测 memorycore 中文 2-gram + 停用短语 + 硬标识在真实中文长对话上的表现（零 LLM、零 Embedding）。
// 将每条多日中文对话记录切分为带日期标签的对话轮次节点，原生调用 retrieve() 测答案覆盖 Recall@K / MRR / 压缩比。
//
// 用法：
//   node eval/clongeval-adapter.mjs --file eval/datasets/clongeval-lcvmem-small.jsonl [--limit N] [--json]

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

/** 将 CLongEval 单条中文长对话文本拆分为带日期的轮次节点（每 1 轮 = 用户 + AI） */
export function parseClongContextToItems(context) {
  const text = String(context || '');
  const sections = text.split(/(?=以下是\d{4}年\d{2}月\d{2}日的对话记录)/);
  const items = [];
  let seq = 1;

  for (const sec of sections) {
    const trimmed = sec.trim();
    if (!trimmed) continue;
    const dm = /以下是(\d{4})年(\d{2})月(\d{2})日的对话记录/.exec(trimmed);
    const dateLabel = dm ? `${dm[1]}年${Number(dm[2])}月${Number(dm[3])}日` : '';
    const shortDate = dm ? `${Number(dm[2])}月${Number(dm[3])}日` : '';
    const created = dm ? `${dm[1]}-${dm[2]}-${dm[3]}T12:00:00+08:00` : '2023-05-01T12:00:00+08:00';
    const body = dm ? trimmed.slice(dm[0].length).replace(/^[：:\s“"]+/, '') : trimmed;

    // 按空行分成用户+AI一轮
    const blocks = body.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
    for (const blk of blocks) {
      const clean = blk.replace(/^[“"]+|[”"]+$/g, '').trim();
      if (!clean) continue;
      const id = `n${String(seq++).padStart(5, '0')}`;
      items.push({
        v: 1,
        id,
        kind: 'life',
        weight: 0.5,
        dead: false,
        text: dateLabel ? `[${dateLabel}] ${clean}` : clean,
        tags: dateLabel ? [dateLabel, shortDate] : [],
        created,
      });
    }
  }
  return items;
}

/** 规范化答案字符串，去掉书名号与多余标点，检查召回文本是否包含关键答案证据 */
function answerMatched(itemText, answer) {
  const hay = String(itemText || '').toLowerCase();
  const raw = String(answer || '').trim().toLowerCase();
  if (!raw) return false;
  if (hay.includes(raw)) return true;
  const stripped = raw.replace(/[《》「」『』“”"'。！？!?,，、\s]/g, '');
  if (stripped.length >= 2 && hay.replace(/[《》「」『』“”"'。！？!?,，、\s]/g, '').includes(stripped)) return true;
  // 若答案是短句（带标点分隔的多个要点），拆出 ≥2 字核心片段，全部命中即算命中
  const parts = raw.split(/[、，,;；/\s]+/).map((p) => p.replace(/[《》“”"']/g, '').trim()).filter((p) => p.length >= 2);
  if (parts.length >= 2 && parts.every((p) => hay.includes(p))) return true;
  return false;
}

export function evaluateClongEval(rows, opts = {}) {
  const cfg = mergeConfig({});
  const bOpts = bm25Options(cfg);
  const tStart = performance.now();

  let hitsAt1 = 0;
  let hitsAt5 = 0;
  let hitsAt10 = 0;
  let mrrSum = 0;
  let totalRetrieveMs = 0;
  let totalOrigChars = 0;
  let totalTop5Chars = 0;
  let totalNodes = 0;

  const buckets = {
    short_lt5k: { total: 0, hitsAt5: 0, recallAt5: 0 },
    mid_5k_15k: { total: 0, hitsAt5: 0, recallAt5: 0 },
    long_gt15k: { total: 0, hitsAt5: 0, recallAt5: 0 },
  };

  for (const row of rows) {
    const ctx = String(row.context || '');
    const q = String(row.query || '');
    const ans = String(row.answer || '');
    const items = parseClongContextToItems(ctx);
    totalNodes += items.length;
    totalOrigChars += ctx.length;

    const index = buildIndex(items, bOpts);
    const t0 = performance.now();
    const res = retrieve(items, q, cfg, { k: 10, index, now: Date.parse('2023-12-31T00:00:00+08:00') });
    totalRetrieveMs += performance.now() - t0;

    const picked = res.items || [];
    const top5Chars = picked.slice(0, 5).reduce((s, it) => s + String(it.text || '').length, 0);
    totalTop5Chars += top5Chars;

    let firstRank = 0;
    for (let i = 0; i < picked.length; i++) {
      if (answerMatched(picked[i].text, ans)) {
        firstRank = i + 1;
        break;
      }
    }
    if (firstRank === 1) hitsAt1 += 1;
    if (firstRank > 0 && firstRank <= 5) hitsAt5 += 1;
    if (firstRank > 0 && firstRank <= 10) hitsAt10 += 1;
    if (firstRank > 0) mrrSum += 1 / firstRank;

    const bKey = ctx.length < 5000 ? 'short_lt5k' : ctx.length <= 15000 ? 'mid_5k_15k' : 'long_gt15k';
    buckets[bKey].total += 1;
    if (firstRank > 0 && firstRank <= 5) buckets[bKey].hitsAt5 += 1;
  }

  for (const b of Object.values(buckets)) {
    b.recallAt5 = b.total ? Number((b.hitsAt5 / b.total).toFixed(4)) : 0;
  }

  const n = rows.length || 1;
  return {
    benchmark: 'CLongEval 1-2_long_conversation_memory (small.jsonl, Chinese)',
    totalQuestions: rows.length,
    elapsedSec: Number(((performance.now() - tStart) / 1000).toFixed(2)),
    recallAt1: Number((hitsAt1 / n).toFixed(4)),
    recallAt5: Number((hitsAt5 / n).toFixed(4)),
    recallAt10: Number((hitsAt10 / n).toFixed(4)),
    mrr: Number((mrrSum / n).toFixed(4)),
    avgNodesPerDialog: Number((totalNodes / n).toFixed(1)),
    avgOrigChars: Math.round(totalOrigChars / n),
    avgTop5Chars: Math.round(totalTop5Chars / n),
    contextCompressionRatio: Number((1 - totalTop5Chars / Math.max(1, totalOrigChars)).toFixed(4)),
    avgRetrieveMs: Number((totalRetrieveMs / n).toFixed(2)),
    byLengthBucket: buckets,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]).endsWith('clongeval-adapter.mjs');
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const file = opts.file || resolve(process.cwd(), 'eval/datasets/clongeval-lcvmem-small.jsonl');
  const lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  const rows = (opts.limit > 0 ? lines.slice(0, opts.limit) : lines).map((l) => JSON.parse(l));
  const report = evaluateClongEval(rows, opts);
  console.log(JSON.stringify(report, null, 2));
}
