#!/usr/bin/env node
// memorycore/eval/e2e-qa-benchmark.mjs —— 同模型 4 路端到端 QA 对比评测（零偏心、全实测）
//
// 严格在同一款模型下对比 4 种上下文策略，直接量化「记忆核到底帮模型多答对多少题、省了多少 Token」：
//   1. no-memory    ：裸模型，不给任何历史（下界）
//   2. recent-20    ：滑动窗口，仅保留最近 20 轮对话（模拟无记忆核的普通聊天软件）
//   3. memorycore-top5 ：纯本地零向量 memorycore 检索 Top-5 注入（核心主角）
//   4. full-context ：把整段超长原始对话全塞进上下文（性能上界 + 暴露 Token 税）
//
// 支持两个真实公开数据集：
//   · --dataset clongeval ：中文长对话 CLongEval（筛选 ≥8,000 字长对话，最能拉开记忆核 vs 滑动窗口的差距）
//   · --dataset locomo    ：英文超长跨会话 LoCoMo（均衡覆盖 Cat1/2/3/4 可答题）
//
// 用法：
//   node eval/e2e-qa-benchmark.mjs --dataset clongeval --limit 40 --base-url http://127.0.0.1:3738/v1 --model dsh --concurrency 4
//   node eval/e2e-qa-benchmark.mjs --dataset locomo    --limit 40 --base-url http://127.0.0.1:3738/v1 --model dsh --concurrency 4

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import { bm25Options, mergeConfig } from '../src/config.mjs';
import { buildIndex } from '../src/index.mjs';
import { retrieve } from '../src/retrieve.mjs';
import { retrieveEnhanced } from '../src/retrieve-enhanced.mjs';
import { embedTexts } from '../src/enhancer.mjs';
import { parseClongContextToItems } from './clongeval-adapter.mjs';

function parseArgs(argv) {
  const opts = {
    dataset: 'clongeval',
    limit: 40,
    baseUrl: 'http://127.0.0.1:3738/v1',
    apiKey: process.env.MEMORYCORE_EVAL_API_KEY || 'local',
    model: 'dsh',
    judgeModel: '',
    concurrency: 4,
    out: '',
    only: '',
    twoTurn: false,
    embedEndpoint: '',
    embedModel: 'bge-m3',
    contextWindow: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dataset') opts.dataset = argv[++i] || 'clongeval';
    else if (a === '--limit') opts.limit = Number(argv[++i] || 40);
    else if (a === '--base-url') opts.baseUrl = (argv[++i] || '').replace(/\/+$/, '');
    else if (a === '--api-key') opts.apiKey = argv[++i] || 'local';
    else if (a === '--model') opts.model = argv[++i] || 'dsh';
    else if (a === '--judge-model') opts.judgeModel = argv[++i] || '';
    else if (a === '--concurrency') opts.concurrency = Math.max(1, Number(argv[++i] || 4));
    else if (a === '--out') opts.out = argv[++i] || '';
    else if (a === '--only') opts.only = argv[++i] || '';
    else if (a === '--two-turn') opts.twoTurn = true;
    else if (a === '--embed-endpoint') opts.embedEndpoint = (argv[++i] || '').replace(/\/+$/, '');
    else if (a === '--embed-model') opts.embedModel = argv[++i] || 'bge-m3';
    else if (a === '--context-window') opts.contextWindow = Math.max(0, Number(argv[++i] || 0));
  }
  if (!opts.judgeModel) opts.judgeModel = opts.model;
  return opts;
}

async function callLlm(baseUrl, apiKey, model, messages, { maxTokens = 128, temperature = 0 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const t0 = performance.now();
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens }),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 180)}`);
      const json = JSON.parse(text);
      const msg = json?.choices?.[0]?.message || {};
      const reply = String(msg.content ?? '').trim();
      const usage = json?.usage || {};
      const promptTokens = Number(usage.prompt_tokens || Math.round(JSON.stringify(messages).length / 2.5));
      const completionTokens = Number(usage.completion_tokens || Math.round(reply.length / 2.5));
      return { reply, promptTokens, completionTokens, latencyMs: performance.now() - t0 };
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }
  throw lastErr;
}

function normStr(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[《》「」『』“”"'`.,!?;:()\[\]{}，。！？；：、\s]/g, '');
}

function exactOrSubstrMatch(reply, gold) {
  const r = normStr(reply);
  const g = normStr(gold);
  if (!r || !g) return false;
  if (r.includes(g)) return true;
  const parts = String(gold || '')
    .split(/[、，,;；/\n]+/)
    .map((p) => normStr(p))
    .filter((p) => p.length >= 2);
  if (parts.length >= 2 && parts.every((p) => r.includes(p))) return true;
  return false;
}

async function llmJudge(baseUrl, apiKey, judgeModel, question, gold, prediction) {
  // 命中精确子串直接判对，省去无谓裁判调用
  if (exactOrSubstrMatch(prediction, gold)) return { correct: true, by: 'exact' };
  const prompt = [
    '你是一个严格、客观的问答评测裁判。请判断【模型回答】是否准确包含了【标准答案】的核心事实。',
    '规则：允许合理同义表述或中英简写；但如果答非所问、拒绝回答、说“不知道”或关键事实错误，一律判 WRONG。',
    '只输出一个词：CORRECT 或 WRONG。不要输出任何解释。',
    '',
    `【问题】${question}`,
    `【标准答案】${gold}`,
    `【模型回答】${prediction}`,
  ].join('\n');
  try {
    const res = await callLlm(baseUrl, apiKey, judgeModel, [{ role: 'user', content: prompt }], {
      maxTokens: 256,
      temperature: 0,
    });
    const verdict = res.reply.toUpperCase();
    return { correct: verdict.includes('CORRECT') && !verdict.includes('WRONG'), by: 'judge' };
  } catch {
    return { correct: false, by: 'judge-err' };
  }
}

function loadClongCases(limit) {
  const file = resolve(process.cwd(), 'eval/datasets/clongeval-lcvmem-small.jsonl');
  const rows = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  // 优先抽选上下文 ≥8000 字的真实长对话，确保超出普通滑动窗口
  const longRows = rows.filter((r) => String(r.context || '').length >= 8000);
  const pool = longRows.length >= limit ? longRows : rows;
  const step = Math.max(1, Math.floor(pool.length / limit));
  const picked = [];
  for (let i = 0; i < pool.length && picked.length < limit; i += step) {
    const r = pool[i];
    const items = parseClongContextToItems(r.context);
    picked.push({
      id: r.id,
      lang: 'zh',
      question: r.query,
      answer: r.answer,
      fullText: r.context,
      items,
      nowMs: Date.parse('2023-12-31T00:00:00+08:00'),
    });
  }
  return picked;
}

function loadLocomoCases(limit) {
  const file = resolve(process.cwd(), 'eval/datasets/locomo10.json');
  const ds = JSON.parse(readFileSync(file, 'utf8'));
  const picked = [];
  const perSample = Math.max(1, Math.ceil(limit / ds.length));
  for (const s of ds) {
    const conv = s.conversation || {};
    const skeys = Object.keys(conv)
      .filter((k) => /^session_\d+$/.test(k))
      .sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)));
    const items = [];
    const lines = [];
    let seq = 1;
    let clock = Date.parse('2024-01-01T10:00:00+00:00');
    for (const sk of skeys) {
      const dt = conv[`${sk}_date_time`] || '';
      const dtPrefix = dt ? `[${dt}] ` : '';
      for (const t of conv[sk] || []) {
        const cap = t.blip_caption ? ` [Image: ${t.blip_caption}]` : '';
        const text = `${dtPrefix}${t.speaker}: ${t.text}${cap}`.trim();
        lines.push(text);
        items.push({
          v: 1,
          id: `n${String(seq++).padStart(5, '0')}`,
          kind: 'life',
          weight: 0.5,
          dead: false,
          text,
          tags: [t.dia_id, t.speaker].filter(Boolean),
          created: new Date(clock).toISOString(),
        });
        clock += 60_000;
      }
    }
    const fullText = lines.join('\n');
    // 从 Cat 1/2/3/4 均衡抽题
    const answerable = (s.qa || []).filter((q) => q.category !== 5 && q.answer !== undefined && String(q.answer).trim());
    const step = Math.max(1, Math.floor(answerable.length / perSample));
    let taken = 0;
    for (let i = 0; i < answerable.length && taken < perSample && picked.length < limit; i += step) {
      const qa = answerable[i];
      picked.push({
        id: `${s.sample_id}-q${i}`,
        lang: 'en',
        category: qa.category,
        question: qa.question,
        answer: String(qa.answer),
        fullText,
        items,
        nowMs: clock + 86_400_000,
      });
      taken += 1;
    }
  }
  return picked;
}

async function runPool(tasks, concurrency) {
  const results = new Array(tasks.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    for (;;) {
      const idx = next++;
      if (idx >= tasks.length) break;
      results[idx] = await tasks[idx]();
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cfg = mergeConfig(
    opts.embedEndpoint
      ? {
          retrieve: { mode: 'hybrid' },
          embedding: { mode: 'on', endpoint: opts.embedEndpoint, model: opts.embedModel, batchSize: 32, timeoutMs: 30_000 },
        }
      : {},
  );
  const bOpts = bm25Options(cfg);
  const cases = opts.dataset === 'locomo' ? loadLocomoCases(opts.limit) : loadClongCases(opts.limit);

  // 可选：把相邻 2-turn 拼成问答回合块（与 v1.3/v1.4 检索口径一致）
  const buildRetrievePool = (rawItems) => {
    if (!opts.twoTurn) return rawItems;
    const out = [];
    for (let i = 0; i < rawItems.length; i += 1) {
      const a = rawItems[i];
      const b = rawItems[i + 1];
      out.push({
        ...a,
        _rawIdx: i,
        text: b ? `${a.text}\n${b.text}` : a.text,
      });
    }
    return out;
  };

  const allStrategies = ['no-memory', 'recent-20', 'memorycore-top5', 'full-context'];
  const strategies = opts.only
    ? opts.only.split(',').map((s) => s.trim()).filter((s) => allStrategies.includes(s))
    : allStrategies;
  const summary = {};
  for (const s of strategies) {
    summary[s] = {
      total: cases.length,
      correct: 0,
      exactCorrect: 0,
      accuracy: 0,
      avgPromptTokens: 0,
      avgRetrieveMs: 0,
      avgTotalLatencyMs: 0,
      errors: 0,
    };
  }

  // 预先按对话共享索引与向量缓存（同 sample 不重复算 embedding）
  const poolCache = new WeakMap();
  const idxCache = new WeakMap();
  const vecCache = new WeakMap();
  const getPool = (items) => {
    if (!poolCache.has(items)) poolCache.set(items, buildRetrievePool(items));
    return poolCache.get(items);
  };
  const getIndex = (items) => {
    const pool = getPool(items);
    if (!idxCache.has(items)) idxCache.set(items, buildIndex(pool, bOpts));
    return idxCache.get(items);
  };
  const getVecMap = async (items) => {
    if (!opts.embedEndpoint) return null;
    if (vecCache.has(items)) return vecCache.get(items);
    const pool = getPool(items);
    const map = new Map();
    const bs = 32;
    for (let i = 0; i < pool.length; i += bs) {
      const slice = pool.slice(i, i + bs);
      const embs = await embedTexts(slice.map((x) => x.text), cfg.embedding);
      if (Array.isArray(embs)) {
        for (let j = 0; j < slice.length; j += 1) {
          if (Array.isArray(embs[j]) && embs[j].length) map.set(slice[j].id, embs[j]);
        }
      }
    }
    vecCache.set(items, map);
    return map;
  };

  // 串行预热所有不重复对话的本地 embedding，避免并发打爆单卡 llama-server
  if (opts.embedEndpoint) {
    for (const c of cases) await getVecMap(c.items);
  }

  const tAll = performance.now();
  const tasks = cases.map((c) => async () => {
    const pool = getPool(c.items);
    const idx = getIndex(c.items);
    const tRet0 = performance.now();
    let ret;
    if (opts.embedEndpoint) {
      const vecMap = await getVecMap(c.items);
      const lex = retrieve(pool, c.question, cfg, { k: 20, index: idx, now: c.nowMs });
      const qEmbs = await embedTexts([c.question], cfg.embedding);
      const qVec = Array.isArray(qEmbs?.[0]) ? qEmbs[0] : null;
      if (qVec && vecMap && vecMap.size) {
        let qNorm = 0;
        for (let i = 0; i < qVec.length; i += 1) qNorm += qVec[i] * qVec[i];
        qNorm = Math.sqrt(qNorm) || 1;
        const vecScores = [];
        for (const it of pool) {
          const v = vecMap.get(it.id);
          if (!v || v.length !== qVec.length) continue;
          let dot = 0;
          let vNorm = 0;
          for (let i = 0; i < v.length; i += 1) { dot += qVec[i] * v[i]; vNorm += v[i] * v[i]; }
          vecScores.push({ item: it, score: dot / (qNorm * (Math.sqrt(vNorm) || 1)) });
        }
        vecScores.sort((a, b) => b.score - a.score);
        // RRF 0.50/0.50 混合融合（与 locomo-adapter Route A 完全同口径）
        const rrf = new Map();
        const addRrf = (arr, w) => {
          arr.slice(0, 30).forEach((entry, rank) => {
            const it = entry.item || entry;
            rrf.set(it.id, { item: it, score: (rrf.get(it.id)?.score || 0) + w / (60 + rank + 1) });
          });
        };
        addRrf(lex.items || [], 0.5);
        addRrf(vecScores, 0.5);
        const merged = [...rrf.values()].sort((a, b) => b.score - a.score).slice(0, 5).map((x) => x.item);
        ret = { items: merged };
      } else {
        ret = { items: (lex.items || []).slice(0, 5) };
      }
    } else {
      ret = retrieve(pool, c.question, cfg, { k: 5, index: idx, now: c.nowMs });
    }
    const retMs = performance.now() - tRet0;

    const recentText = c.items.slice(-20).map((it) => it.text).join('\n');
    const memorycoreText = (ret.items || []).map((it) => {
      if (opts.contextWindow > 0 && Number.isInteger(it._rawIdx)) {
        const s = Math.max(0, it._rawIdx - opts.contextWindow);
        const e = Math.min(c.items.length - 1, it._rawIdx + opts.contextWindow + (opts.twoTurn ? 1 : 0));
        return `- ${c.items.slice(s, e + 1).map((x) => x.text).join(' | ')}`;
      }
      return `- ${it.text}`;
    }).join('\n');
    // 防止 full-context 爆掉单次模型上限，上限截到 48,000 字符（CLongEval small 最大 ~3万字，LoCoMo 单段 ~5万字符）
    const fullTrunc = c.fullText.length > 48000 ? c.fullText.slice(0, 48000) : c.fullText;

    const sysZh = '请严格依据提供的对话记录简短直接地回答问题；若记录中没有相关信息，直接回答“不知道”。';
    const sysEn = 'Answer the question briefly and directly based ONLY on the provided conversation history. If unknown, reply "Unknown".';
    const sys = c.lang === 'zh' ? sysZh : sysEn;

    const prompts = {
      'no-memory': [
        { role: 'system', content: sys },
        { role: 'user', content: c.question },
      ],
      'recent-20': [
        { role: 'system', content: `${sys}\n\n【最近对话记录】\n${recentText}` },
        { role: 'user', content: c.question },
      ],
      'memorycore-top5': [
        { role: 'system', content: memorycoreText ? `${sys}\n\n【memorycore 检索到的记忆】\n${memorycoreText}` : sys },
        { role: 'user', content: c.question },
      ],
      'full-context': [
        { role: 'system', content: `${sys}\n\n【完整历史对话记录】\n${fullTrunc}` },
        { role: 'user', content: c.question },
      ],
    };

    const rowOut = { id: c.id, question: c.question, answer: c.answer, results: {} };
    for (const s of strategies) {
      try {
        const resp = await callLlm(opts.baseUrl, opts.apiKey, opts.model, prompts[s], { maxTokens: 512, temperature: 0 });
        const judged = await llmJudge(opts.baseUrl, opts.apiKey, opts.judgeModel, c.question, c.answer, resp.reply);
        const st = summary[s];
        if (judged.correct) st.correct += 1;
        if (judged.by === 'exact') st.exactCorrect += 1;
        st.avgPromptTokens += resp.promptTokens;
        st.avgTotalLatencyMs += resp.latencyMs + (s === 'memorycore-top5' ? retMs : 0);
        if (s === 'memorycore-top5') st.avgRetrieveMs += retMs;
        rowOut.results[s] = {
          correct: judged.correct,
          by: judged.by,
          promptTokens: resp.promptTokens,
          reply: resp.reply.slice(0, 120),
        };
      } catch (e) {
        summary[s].errors += 1;
        rowOut.results[s] = { error: String(e?.message ?? e) };
      }
    }
    return rowOut;
  });

  const details = await runPool(tasks, opts.concurrency);
  const n = cases.length || 1;
  for (const s of strategies) {
    const st = summary[s];
    st.accuracy = Number((st.correct / n).toFixed(4));
    st.avgPromptTokens = Math.round(st.avgPromptTokens / n);
    st.avgRetrieveMs = Number((st.avgRetrieveMs / n).toFixed(2));
    st.avgTotalLatencyMs = Math.round(st.avgTotalLatencyMs / n);
  }

  const fullTok = summary['full-context']?.avgPromptTokens || 0;
  const fmTok = summary['memorycore-top5']?.avgPromptTokens || 0;
  const tokenSavedVsFull = fullTok > 0 && fmTok > 0
    ? Number((1 - fmTok / fullTok).toFixed(4))
    : null;

  const report = {
    benchmark: `E2E 4-Way QA (${opts.dataset})`,
    model: opts.model,
    judgeModel: opts.judgeModel,
    cases: cases.length,
    elapsedSec: Number(((performance.now() - tAll) / 1000).toFixed(2)),
    tokenSavedVsFull,
    summary,
    details,
  };

  if (opts.out) writeFileSync(resolve(opts.out), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({ ...report, details: details.slice(0, 5) }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
