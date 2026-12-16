// test/trace.test.mjs —— v1.6 运行时结构化 Trace 与回放回归测试（兼参考测试样板）

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  TRACE_SCHEMA_VERSION,
  appendTrace,
  createTrace,
  formatTraceReplay,
  getTraceById,
  listTraces,
} from '../src/trace.mjs';
import { writeNode } from '../src/store.mjs';
import { appendRawTurn } from '../src/raw.mjs';
import { assembleContext } from '../src/context.mjs';
import { healUngroundedNodes, runSleepConsolidation } from '../src/sleep-consolidate.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEM_BIN = path.join(REPO_ROOT, 'bin', 'mem.mjs');

function makeTempRoot(prefix = 'mc-trace-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync(process.execPath, [MEM_BIN, 'init', '--dir', dir], { stdio: 'pipe' });
  return dir;
}

describe('v1.6 运行时结构化 Trace 与全链路埋点', () => {
  const dirs = [];
  after(() => {
    for (const d of dirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('createTrace / appendTrace / listTraces / getTraceById / formatTraceReplay 基本闭环', () => {
    const root = makeTempRoot();
    dirs.push(root);

    const now = new Date('2026-12-08T09:00:00+08:00');
    const tr = createTrace({
      op: 'recall',
      personaId: 'maomao',
      sessionId: 'sess-001',
      inputSummary: '我上次说 denoise 调成多少来着？',
      plane: 'hybrid',
      now,
    });
    tr.step('gate', { allowed: true });
    tr.step('retrieve', { picked: 2, confidence: 'high' });
    tr.step('drill', { triggered: true, hits: 1 });
    const rec = tr.finish({
      ok: true,
      status: 'ok',
      resultSummary: { picked: 2, drillHits: 1 },
      now,
    });

    assert.equal(rec.v, TRACE_SCHEMA_VERSION);
    assert.match(rec.traceId, /^tr-20261208-\d{6}-[0-9a-f]{6}$/);
    assert.equal(rec.steps.length, 3);

    const wr = appendTrace(root, rec, now);
    assert.equal(wr.ok, true);
    assert.equal(wr.relPath, 'logs/trace-202612.jsonl');

    const listed = listTraces(root, { limit: 10, op: 'recall', personaId: 'maomao' });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].traceId, rec.traceId);

    const exact = getTraceById(root, rec.traceId);
    assert.ok(exact);
    assert.equal(exact.traceId, rec.traceId);

    const byPrefix = getTraceById(root, rec.traceId.slice(0, 18));
    assert.ok(byPrefix);
    assert.equal(byPrefix.traceId, rec.traceId);

    const text = formatTraceReplay(rec);
    assert.match(text, /\[Trace tr-/);
    assert.match(text, /1\. \[OK\] gate/);
    assert.match(text, /3\. \[OK\] drill/);
  });

  it('writeNode / assembleContext（含原话下钻）/ runSleepConsolidation / healUngroundedNodes 全链路自动记 trace', () => {
    const root = makeTempRoot();
    dirs.push(root);

    const rawRes = appendRawTurn(root, {
      sessionId: 's-trace',
      role: 'user',
      text: '上次实测 denoise 设为 0.35 效果最稳，记住这个原话。',
      ts: '2026-12-08T08:00:00+08:00',
    });

    const w1 = writeNode(root, {
      text: 'denoise 参数实测设为 0.35 效果最稳',
      kind: 'work',
      source: 'proxy:auto-extract',
      evidenceRefs: [rawRes.anchor],
    });
    assert.equal(w1.ok, true);
    assert.ok(w1.traceId);

    // 重复写入应记录 reject trace
    const wDup = writeNode(root, {
      text: 'denoise 参数实测设为 0.35 效果最稳',
      kind: 'work',
    });
    assert.equal(wDup.ok, false);
    assert.ok(wDup.traceId);
    const dupTrace = getTraceById(root, wDup.traceId);
    assert.equal(dupTrace?.status, 'reject');
    assert.equal(dupTrace?.ok, false);

    // 召回 + 原话下钻
    const ctx = assembleContext(root, '我当时原话怎么说 denoise 的？', {
      sessionId: 's-trace',
      turnMode: 'work',
    });
    assert.ok(ctx.traceId);
    const recallTrace = getTraceById(root, ctx.traceId);
    assert.equal(recallTrace?.op, 'recall');
    assert.equal(recallTrace?.plane, 'hybrid');
    assert.ok(recallTrace?.steps.some((s) => s.name === 'drill' && s.detail?.triggered === true));

    // 睡眠巩固
    const sl = runSleepConsolidation(root);
    assert.equal(sl.ok, true);
    assert.ok(sl.traceId);
    const slTrace = getTraceById(root, sl.traceId);
    assert.equal(slTrace?.op, 'sleep');
    assert.equal(slTrace?.plane, 'sleep');

    // 孤儿治理
    const hl = healUngroundedNodes(root, { mode: 'backfill', limit: 5 });
    assert.equal(hl.ok, true);
    assert.ok(hl.traceId);
    const hlTrace = getTraceById(root, hl.traceId);
    assert.equal(hlTrace?.op, 'heal');
    assert.equal(hlTrace?.plane, 'evidence');

    // onlyErrors 过滤应能捞出 reject/error/degraded
    const errTraces = listTraces(root, { onlyErrors: true, limit: 20 });
    assert.ok(errTraces.some((t) => t.traceId === wDup.traceId));
  });

  it('CLI mem explain --traces 与 --trace <id> 支持列表与按 ID 回放', () => {
    const root = makeTempRoot();
    dirs.push(root);

    const w = writeNode(root, { text: 'CLI trace 回放验收测试节点', kind: 'work' });
    assert.equal(w.ok, true);

    const listOut = execFileSync(
      process.execPath,
      [MEM_BIN, 'explain', '--dir', root, '--traces', '--json'],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(listOut);
    assert.equal(parsed.ok, true);
    assert.ok(parsed.items.some((t) => t.traceId === w.traceId));

    const replayOut = execFileSync(
      process.execPath,
      [MEM_BIN, 'explain', '--dir', root, '--trace', w.traceId],
      { encoding: 'utf8' },
    );
    assert.match(replayOut, new RegExp(w.traceId));
    assert.match(replayOut, /op=write/);
    assert.match(replayOut, /commit/);
  });
});
