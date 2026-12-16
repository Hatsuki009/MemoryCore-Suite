#!/usr/bin/env node
// memory-core / eval/repro.mjs —— 第三方一键离线复现验证入口（0 Key、不联网、可审计）
//
// 用法：
//   npm run repro
//   node eval/repro.mjs

import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

function runJson(scriptRel, args) {
  const out = execFileSync(process.execPath, [join(ROOT, scriptRel), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return JSON.parse(out.trim());
}

const t0 = Date.now();
const locomo = runJson('eval/locomo-adapter.mjs', ['--sample', '--json']);
const blind = runJson('eval/run-persona-blind.mjs', ['--dry-run', '--json']);
const multidim = runJson('eval/bench-multidim.mjs', []);

const summary = {
  ok: Boolean(locomo && blind && multidim && multidim.ok === true),
  elapsedMs: Date.now() - t0,
  offlineChecks: {
    locomoSample: {
      questions: locomo.totalQuestions ?? locomo.answeredQuestions ?? 0,
      memoryRecallAtK: locomo.memoryRecall?.recallAtK ?? null,
      rawRecallAtK: locomo.rawRecall?.recallAtK ?? null,
    },
    personaBlindDryRun: {
      ok: blind.ok !== false,
      probes: blind.totalProbes ?? blind.probes?.length ?? blind.count ?? 0,
    },
    multidim: {
      ok: multidim.ok === true,
      suite: multidim.suite,
      recallAccuracy: multidim.recall?.accuracy ?? null,
      stablePrefixIdentical: multidim.assembleRequest?.stablePrefix?.crossTurnIdentical ?? null,
      cacheBreakpointAt: multidim.assembleRequest?.stablePrefix?.cacheBreakpointAt ?? null,
      gracefulDegradationRate: multidim.assembleRequest?.fidelityBudgetDegradation?.gracefulDegradationRate ?? null,
    },
  },
  fullDatasetCommands: {
    downloadLocomo: 'node eval/locomo-adapter.mjs --download',
    runLocomoFull: 'node eval/locomo-adapter.mjs --file eval/datasets/locomo10.json --json',
  },
};

console.log(JSON.stringify(summary, null, 2));
if (!summary.ok) process.exit(1);
