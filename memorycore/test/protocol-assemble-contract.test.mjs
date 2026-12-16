// test/protocol-assemble-contract.test.mjs —— Organ v1 冻结契约守卫

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openMemoryOrgan } from '../src/organ.mjs';
import { createStudioServer } from '../src/studio.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEM_BIN = path.join(REPO_ROOT, 'bin', 'mem.mjs');

const REQUIRED_TOP_LEVEL = [
  'apiVersion',
  'ok',
  'session_id',
  'fidelity_budget',
  'trace_id',
  'cache_breakpoint_at',
  'stable_prefix',
  'mutable_suffix',
  'decisions',
];

function makeTempRoot(prefix = 'memory-core-protocol-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync(process.execPath, [MEM_BIN, 'init', '--dir', dir], { stdio: 'pipe' });
  return dir;
}

function hasKeys(value, keys) {
  return Boolean(value && typeof value === 'object' && keys.every((key) => Object.hasOwn(value, key)));
}

function seedContractFixture(organ) {
  const stable = organ.remember({
    text: 'Helios-3 固定发布规则：先灰度再全量',
    kind: 'work',
    stability: 'stable',
    tags: ['Helios-3'],
    evidenceRefs: [{ sessionId: 'missing-raw', rawFile: 'raw/209901/missing.jsonl', line: 1 }],
  });
  const mutable = organ.remember({
    text: 'Helios-3 本轮发布记录：灰度节点 7 个',
    kind: 'work',
    stability: 'volatile',
    tags: ['Helios-3'],
    evidenceRefs: [
      { sessionId: 'contract-session', rawFile: 'raw/202601/contract-session.jsonl', line: 2 },
      { sessionId: 'contract-session', rawFile: 'raw/202601/contract-session.jsonl', line: 5 },
    ],
  });
  assert.equal(stable.ok, true);
  assert.equal(mutable.ok, true);
  return { stable, mutable };
}

async function postJson(base, pathname, body) {
  const response = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { response, body: await response.json() };
}

describe('Organ v1 冻结契约与 assemble_request 下游交接', () => {
  const dirs = [];
  after(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('SDK 输出保留冻结字段、1 基切点、兼容别名与 Trace 审计', () => {
    const root = makeTempRoot();
    dirs.push(root);
    const organ = openMemoryOrgan(root);
    const { stable, mutable } = seedContractFixture(organ);

    const out = organ.assembleRequest({
      session_id: 'contract-sdk',
      turn: 'Helios-3 发布规则 灰度节点',
      fidelity_budget: 'verbatim',
    });

    assert.equal(hasKeys(out, REQUIRED_TOP_LEVEL), true);
    assert.equal(out.apiVersion, '1.0');
    assert.equal(out.ok, true);
    assert.equal(out.session_id, 'contract-sdk');
    assert.equal(out.fidelity_budget, 'verbatim');
    assert.equal(typeof out.trace_id, 'string');
    assert.ok(out.trace_id.trim());

    assert.equal(hasKeys(out.stable_prefix, ['items', 'text', 'content', 'cache_breakpoint_at']), true);
    assert.equal(hasKeys(out.mutable_suffix, ['items', 'text', 'content', 'evidence_refs']), true);
    assert.equal(Number.isInteger(out.cache_breakpoint_at), true);
    assert.ok(out.cache_breakpoint_at >= 1);
    assert.equal(out.cache_breakpoint_at, out.stable_prefix.items.length);
    assert.equal(out.stable_prefix.cache_breakpoint_at, out.cache_breakpoint_at);
    assert.equal(out.stable_prefix.content, out.stable_prefix.text);
    assert.equal(out.mutable_suffix.content, out.mutable_suffix.text);
    assert.equal(out.stable_prefix.items[0].id, stable.id);
    assert.equal(out.stable_prefix.items[0].stability, 'stable');
    assert.equal(out.mutable_suffix.items.some((item) => item.id === mutable.id), true);
    assert.deepEqual(out.mutable_suffix.evidence_refs, mutable.item.evidenceRefs);

    for (const decision of out.decisions) {
      assert.equal(hasKeys(decision, ['id', 'decision', 'bucket', 'reason']), true);
      assert.ok(decision.decision === 'include' || decision.decision === 'exclude');
      assert.ok(typeof decision.reason === 'string' && decision.reason.trim());
    }
    assert.ok(
      out.decisions.some(
        (item) =>
          item.id === stable.id &&
          item.decision === 'include' &&
          item.bucket === 'stable_prefix' &&
          item.reason === 'stable-essence',
      ),
    );

    const trace = organ.audit.traceById(out.trace_id).trace;
    assert.equal(trace.traceId, out.trace_id);
    assert.equal(trace.op, 'recall');
    assert.equal(trace.savedTokens, trace.saved_tokens);
  });

  it('HTTP 接受数字 turn 与未知附加字段，保持旧字段兼容', async () => {
    const root = makeTempRoot();
    dirs.push(root);
    seedContractFixture(openMemoryOrgan(root));
    const server = createStudioServer({ root, port: 0, autoSync: false });
    const address = await server.start();

    try {
      const metaResponse = await fetch(`${address.url}/api/v1/organ/meta`);
      const meta = await metaResponse.json();
      assert.equal(metaResponse.status, 200);
      assert.equal(meta.apiVersion, '1.0');
      assert.deepEqual(meta.fidelityLevels, ['essence', 'balanced', 'verbatim']);

      const first = await postJson(address.url, '/api/v1/organ/assemble_request', {
        session_id: 'contract-http',
        turn: 1,
        fidelity_budget: 'balanced',
        client_metadata: { forwardCompatible: true },
      });
      assert.equal(first.response.status, 200);
      assert.equal(first.body.ok, true);
      assert.equal(first.body.session_id, 'contract-http');
      assert.equal(first.body.stable_prefix.content, first.body.stable_prefix.text);
      assert.equal(first.body.mutable_suffix.content, first.body.mutable_suffix.text);
      assert.equal(first.body.cache_breakpoint_at, first.body.stable_prefix.cache_breakpoint_at);
    } finally {
      await server.stop();
    }
  });

  it('空结果走可消费的空降级，非法输入保持 v1 错误信封', async () => {
    const root = makeTempRoot();
    dirs.push(root);
    const server = createStudioServer({ root, port: 0, autoSync: false });
    const address = await server.start();

    try {
      const empty = await postJson(address.url, '/api/v1/organ/assemble_request', {
        session_id: 'contract-empty',
        turn: 'zzzz-no-such-memory-404',
        fidelity_budget: 'essence',
      });
      assert.equal(empty.response.status, 200);
      assert.equal(empty.body.ok, true);
      assert.equal(empty.body.cache_breakpoint_at, 0);
      assert.equal(empty.body.stable_prefix.content, '');
      assert.equal(empty.body.mutable_suffix.content, '');
      assert.deepEqual(empty.body.stable_prefix.items, []);
      assert.deepEqual(empty.body.mutable_suffix.items, []);
      assert.deepEqual(empty.body.mutable_suffix.evidence_refs, []);
      assert.deepEqual(empty.body.decisions, []);

      const badBudget = await postJson(address.url, '/api/v1/organ/assemble_request', {
        session_id: 'contract-empty',
        turn: 'valid turn',
        fidelity_budget: 'full',
      });
      assert.equal(badBudget.response.status, 400);
      assert.equal(badBudget.body.apiVersion, '1.0');
      assert.equal(badBudget.body.ok, false);
      assert.ok(typeof badBudget.body.error === 'string' && badBudget.body.error.trim());
    } finally {
      await server.stop();
    }
  });
});
