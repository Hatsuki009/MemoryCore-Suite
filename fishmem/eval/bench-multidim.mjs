#!/usr/bin/env node
/**
 * 多维离线回归基准：召回、assemble_request 注入量、稳定前缀、预算降级与本地耗时。
 *
 * 设计边界：
 * - 只使用合成记忆与公开 Organ API，不联网、不调用模型；
 * - 所有数据写入 os.tmpdir() 下的随机临时目录，结束后删除；
 * - Token 采用内核同一套确定性近似口径（CJK 按字，其余约 4 字符 1 token）。
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

import { openMemoryOrgan } from '../src/organ.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const MEM_BIN = join(ROOT, 'bin', 'mem.mjs');
const FIXED_NOW = new Date('2026-01-15T12:00:00.000Z');

function makeTempRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'memory-core-bench-'));
  execFileSync(process.execPath, [MEM_BIN, 'init', '--dir', dir], {
    cwd: ROOT,
    stdio: 'pipe',
  });
  return dir;
}

function estimateUnits(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  const cjk = (s.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const rest = s.replace(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g, '');
  return cjk + Math.ceil(rest.length / 4);
}

function sha256(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function remember(organ, input) {
  const result = organ.remember(
    {
      kind: 'work',
      tags: ['benchmark'],
      ...input,
    },
    { force: true, now: FIXED_NOW, organ: 'multidim-benchmark' },
  );
  if (!result.ok) throw new Error(`基准夹具写入失败：${result.reason || result.error || 'unknown'}`);
  return result;
}

function seed(organ) {
  let seededItems = 0;
  const put = (input) => {
    seededItems += 1;
    return remember(organ, input);
  };

  const apollo = put({
    text: 'Apollo-9 在 2023 年完成最终迁移，负责人是蓝队。',
    stability: 'stable',
    tags: ['benchmark', 'key-fact', 'explicit-year'],
  });
  const orion = put({
    text: 'Orion-7 的电源保护阈值是 41 摄氏度。',
    stability: 'stable',
    tags: ['benchmark', 'key-fact'],
  });
  const nova = put({
    text: 'Nova 项目的负责团队是海豚小队。',
    stability: 'stable',
    tags: ['benchmark', 'key-fact'],
  });
  const dragon = put({
    text: 'Dragon-5 的加密方案使用 AES-256-GCM。',
    stability: 'stable',
    tags: ['benchmark', 'key-fact'],
  });
  const oldVela = put({
    text: 'Vela-12 历史状态是待验证，旧记录年份 2024。',
    stability: 'normal',
    tags: ['benchmark', 'state-change'],
  });
  const vela = put({
    text: 'Vela-12 当前状态是已上线，状态切换年份 2025。',
    stability: 'stable',
    supersedes: oldVela.id,
    tags: ['benchmark', 'state-change', 'explicit-year'],
  });
  const mutable = put({
    text: 'Vela-12 临时证据：电源温度 42 度，日志编号 9001。',
    stability: 'volatile',
    evidenceRefs: [
      { sessionId: 'bench-budget', rawFile: 'raw/202601/bench-budget.jsonl', line: 3 },
      { sessionId: 'bench-budget', rawFile: 'raw/202601/bench-budget.jsonl', line: 7 },
    ],
    tags: ['benchmark', 'mutable-evidence'],
  });

  for (let i = 1; i <= 6; i += 1) {
    put({
      text: `Polaris-${i} 是用于隔离召回干扰的合成记录，不含目标事实。`,
      stability: 'normal',
      tags: ['benchmark', 'distractor'],
    });
  }

  return { apollo, orion, nova, dragon, oldVela, vela, mutable, seededItems };
}

function recallCases(fixtures) {
  return [
    {
      id: 'team-fact',
      dimension: 'key_fact',
      query: 'Nova 项目的负责团队是谁',
      expectedId: fixtures.nova.id,
    },
    {
      id: 'power-threshold',
      dimension: 'key_fact',
      query: 'Orion-7 电源保护阈值是多少',
      expectedId: fixtures.orion.id,
    },
    {
      id: 'encryption-scheme',
      dimension: 'key_fact',
      query: 'Dragon-5 加密方案使用什么',
      expectedId: fixtures.dragon.id,
    },
    {
      id: 'explicit-migration-year',
      dimension: 'explicit_year',
      query: 'Apollo-9 哪一年完成最终迁移',
      expectedId: fixtures.apollo.id,
    },
    {
      id: 'explicit-switch-year',
      dimension: 'explicit_year',
      query: 'Vela-12 状态切换年份是哪一年',
      expectedId: fixtures.vela.id,
    },
    {
      id: 'current-state',
      dimension: 'state_change',
      query: 'Vela-12 当前状态是什么',
      expectedId: fixtures.vela.id,
      forbiddenId: fixtures.oldVela.id,
    },
  ];
}

function assertAssemblyShape(out) {
  return Boolean(
    out &&
      out.ok === true &&
      typeof out.trace_id === 'string' &&
      out.trace_id.trim() &&
      Number.isInteger(out.cache_breakpoint_at) &&
      out.cache_breakpoint_at >= 0 &&
      out.stable_prefix &&
      typeof out.stable_prefix.content === 'string' &&
      out.mutable_suffix &&
      typeof out.mutable_suffix.content === 'string' &&
      Array.isArray(out.mutable_suffix.evidence_refs) &&
      Array.isArray(out.decisions),
  );
}

function runAssembly(organ, input) {
  const started = performance.now();
  const out = organ.assembleRequest(input);
  return { out, latencyMs: performance.now() - started };
}

function main() {
  const dir = makeTempRoot();
  try {
    const organ = openMemoryOrgan(dir);
    const fixtures = seed(organ);

    const cases = recallCases(fixtures);
    const recallRows = cases.map((item) => {
      const started = performance.now();
      const result = organ.recall(item.query, {
        limit: 5,
        orderBy: 'relevance',
        fidelity: 'essence',
      });
      const latencyMs = performance.now() - started;
      const ids = Array.isArray(result.items) ? result.items.map((row) => row.id) : [];
      const hit = ids.includes(item.expectedId);
      const forbiddenHit = item.forbiddenId ? ids.includes(item.forbiddenId) : false;
      return {
        ...item,
        hit: hit && !forbiddenHit,
        topIds: ids.slice(0, 3),
        latencyMs,
      };
    });

    const dimensions = {};
    for (const row of recallRows) {
      const bucket = dimensions[row.dimension] || { hits: 0, total: 0 };
      bucket.total += 1;
      if (row.hit) bucket.hits += 1;
      dimensions[row.dimension] = bucket;
    }
    for (const bucket of Object.values(dimensions)) {
      bucket.accuracy = bucket.hits / bucket.total;
    }

    const firstStable = runAssembly(organ, {
      session_id: 'bench-stable-prefix',
      turn: 1,
      fidelity_budget: 'essence',
    });
    const secondStable = runAssembly(organ, {
      session_id: 'bench-stable-prefix',
      turn: 2,
      fidelity_budget: 'essence',
    });
    const stableContentA = firstStable.out.stable_prefix?.content || '';
    const stableContentB = secondStable.out.stable_prefix?.content || '';
    const stableIdentical = stableContentA === stableContentB;
    const stableBreakpointValid =
      assertAssemblyShape(firstStable.out) &&
      assertAssemblyShape(secondStable.out) &&
      firstStable.out.cache_breakpoint_at === firstStable.out.stable_prefix.items.length &&
      secondStable.out.cache_breakpoint_at === secondStable.out.stable_prefix.items.length;
    const averageChars = (stableContentA.length + stableContentB.length) / 2;
    const averageEstimatedTokens =
      (estimateUnits(stableContentA) + estimateUnits(stableContentB)) / 2;

    const empty = runAssembly(organ, {
      session_id: 'bench-empty',
      turn: 'zzzz-no-such-memory-404',
      fidelity_budget: 'essence',
    });
    const emptyFallbackOk =
      assertAssemblyShape(empty.out) &&
      empty.out.cache_breakpoint_at === 0 &&
      empty.out.stable_prefix.content === '' &&
      empty.out.mutable_suffix.content === '' &&
      empty.out.decisions.length === 0;

    const budgetInput = {
      session_id: 'bench-budget',
      turn: 'Vela-12 临时证据 电源温度 日志编号',
    };
    const fidelityBudgets = ['verbatim', 'balanced', 'essence'].map((fidelityBudget) => {
      const run = runAssembly(organ, { ...budgetInput, fidelity_budget: fidelityBudget });
      return {
        fidelity_budget: fidelityBudget,
        ok: assertAssemblyShape(run.out),
        evidenceRefs: run.out.mutable_suffix?.evidence_refs?.length ?? -1,
        chars:
          (run.out.stable_prefix?.content?.length ?? 0) +
          (run.out.mutable_suffix?.content?.length ?? 0),
        latencyMs: run.latencyMs,
      };
    });
    const validBudgetSteps = fidelityBudgets.filter((step) => step.ok).length;
    const evidenceCounts = fidelityBudgets.map((step) => step.evidenceRefs);
    const monotonicDegrade =
      evidenceCounts.every((count, index) => index === 0 || count <= evidenceCounts[index - 1]);
    const gracefulDegradationRate =
      (validBudgetSteps + (monotonicDegrade ? 1 : 0)) / (fidelityBudgets.length + 1);

    const latencySamples = [];
    for (let i = 0; i < 12; i += 1) {
      latencySamples.push(
        runAssembly(organ, {
          session_id: `bench-latency-${i}`,
          turn: 'Apollo-9 Vela-12 状态 年份',
          fidelity_budget: 'balanced',
        }).latencyMs,
      );
    }

    const hits = recallRows.filter((row) => row.hit).length;
    const summary = {
      ok: false,
      suite: 'multidim-v1',
      mode: 'offline-synthetic',
      corpus: {
        seededItems: fixtures.seededItems,
        recallCases: recallRows.length,
      },
      recall: {
        hits,
        total: recallRows.length,
        accuracy: hits / recallRows.length,
        byDimension: dimensions,
        cases: recallRows.map((row) => ({
          id: row.id,
          dimension: row.dimension,
          query: row.query,
          hit: row.hit,
          topIds: row.topIds,
          latencyMs: Number(row.latencyMs.toFixed(3)),
        })),
      },
      assembleRequest: {
        stablePrefix: {
          crossTurnIdentical: stableIdentical,
          breakpointValid: stableBreakpointValid,
          cacheBreakpointAt: firstStable.out.cache_breakpoint_at,
          utf8Bytes: Buffer.byteLength(stableContentA, 'utf8'),
          sha256: sha256(stableContentA),
          averageChars,
          averageEstimatedTokens,
        },
        emptyFallback: {
          ok: emptyFallbackOk,
          cacheBreakpointAt: empty.out.cache_breakpoint_at,
          decisions: empty.out.decisions?.length ?? -1,
        },
        fidelityBudgetDegradation: {
          gracefulDegradationRate,
          evidenceRefsByBudget: fidelityBudgets,
        },
        latencyMs: {
          samples: latencySamples.length,
          median: Number(median(latencySamples).toFixed(3)),
          p95: Number(percentile(latencySamples, 95).toFixed(3)),
          max: Number(Math.max(...latencySamples).toFixed(3)),
        },
      },
      limitations: [
        '合成小样本，只验证确定性回归，不替代 LoCoMo / LongMemEval / CLongEval 公开集结论。',
        'Token 为内核 estimateUnits 近似口径，不是特定模型 tokenizer 的精确计数。',
        '响应耗时受机器负载影响；准确率、切点、内容哈希与预算降级结果可重复。',
      ],
    };

    summary.ok =
      summary.recall.accuracy === 1 &&
      stableIdentical &&
      stableBreakpointValid &&
      emptyFallbackOk &&
      gracefulDegradationRate === 1;

    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    if (!summary.ok) process.exitCode = 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main();
