// test/organ-assemble-request.test.mjs —— assemble_request 稳定前缀切分契约

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { openMemoryOrgan } from '../src/organ.mjs';
import { savePersona } from '../src/personas.mjs';
import { appendRawTurn } from '../src/raw.mjs';
import { createStudioServer } from '../src/studio.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEM_BIN = path.join(REPO_ROOT, 'bin', 'mem.mjs');

function makeTempRoot(prefix = 'mc-assemble-request-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync(process.execPath, [MEM_BIN, 'init', '--dir', dir], { stdio: 'pipe' });
  return dir;
}

function rememberApolloFixture(organ) {
  const stablePower = organ.remember({
    text: 'Apollo-9 故障排查固定流程：先检查电源模块',
    kind: 'work',
    stability: 'stable',
    tags: ['Apollo-9'],
  });
  const stableLogs = organ.remember({
    text: 'Apollo-9 故障排查固定流程：再检查日志编号',
    kind: 'work',
    stability: 'stable',
    tags: ['Apollo-9'],
  });
  const mutable = organ.remember({
    text: 'Apollo-9 本次故障排查临时记录：电源模块温度 41 度，日志编号 771',
    kind: 'work',
    stability: 'volatile',
    tags: ['Apollo-9'],
  });
  assert.equal(stablePower.ok, true);
  assert.equal(stableLogs.ok, true);
  assert.equal(mutable.ok, true);
  return { stablePower, stableLogs, mutable };
}

describe('POST /api/v1/organ/assemble_request 契约', () => {
  const dirs = [];
  after(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('正常命中时按稳定条目数量给出 1 基 cache_breakpoint_at 切分', () => {
    const root = makeTempRoot();
    dirs.push(root);
    const organ = openMemoryOrgan(root);
    const { stablePower, stableLogs, mutable } = rememberApolloFixture(organ);

    const out = organ.assembleRequest({
      session_id: 's-normal',
      turn: 'Apollo-9 故障排查 电源模块 日志编号',
      fidelity_budget: 'balanced',
    });

    assert.equal(out.ok, true);
    assert.equal(out.session_id, 's-normal');
    assert.equal(out.fidelity_budget, 'balanced');
    assert.ok(out.trace_id);
    assert.deepEqual(
      out.stable_prefix.items.map((x) => x.id).sort(),
      [stablePower.id, stableLogs.id].sort(),
    );
    assert.equal(out.cache_breakpoint_at, 2);
    assert.equal(out.stable_prefix.content, out.stable_prefix.text);
    assert.equal(out.stable_prefix.cache_breakpoint_at, 2);
    assert.equal(out.stable_prefix.text.split('\n').length, 2);
    assert.deepEqual(out.mutable_suffix.items.map((x) => x.id), [mutable.id]);
    assert.equal(out.mutable_suffix.content, out.mutable_suffix.text);
  });

  it('空库或无匹配时降级为空前缀、空后缀且切点为 0', () => {
    const root = makeTempRoot();
    dirs.push(root);
    const organ = openMemoryOrgan(root);

    const out = organ.assembleRequest({
      session_id: 's-empty',
      turn: '完全不存在的条目 zzzq-404-没有命中',
      fidelity_budget: 'essence',
    });

    assert.equal(out.ok, true);
    assert.ok(out.trace_id);
    assert.equal(out.cache_breakpoint_at, 0);
    assert.equal(out.stable_prefix.content, '');
    assert.equal(out.stable_prefix.cache_breakpoint_at, 0);
    assert.deepEqual(out.stable_prefix.items, []);
    assert.deepEqual(out.mutable_suffix.items, []);
    assert.deepEqual(out.mutable_suffix.evidence_refs, []);
    assert.deepEqual(out.decisions, []);
  });

  it('decisions 与 evidence_refs 完整，essence / balanced / verbatim 预算符合契约', () => {
    const root = makeTempRoot();
    dirs.push(root);
    const organ = openMemoryOrgan(root);

    const rawStable = appendRawTurn(root, {
      sessionId: 's-refs',
      role: 'user',
      text: '稳定流程来自 ESSENCE 平面，不读取原文。',
    });
    const rawA = appendRawTurn(root, {
      sessionId: 's-refs',
      role: 'user',
      text: '临时证据甲：电源模块 41 度。',
    });
    const rawB = appendRawTurn(root, {
      sessionId: 's-refs',
      role: 'user',
      text: '临时证据乙：日志编号 771。',
    });

    const stable = organ.remember({
      text: 'Apollo-9 故障排查固定流程：先看电源模块',
      kind: 'work',
      stability: 'stable',
      evidenceRefs: [rawStable.anchor],
    });
    const mutable = organ.remember({
      text: 'Apollo-9 故障排查临时记录：电源模块 41 度，日志编号 771',
      kind: 'work',
      stability: 'volatile',
      evidenceRefs: [rawA.anchor, rawB.anchor],
    });
    assert.equal(stable.ok, true);
    assert.equal(mutable.ok, true);

    const essence = organ.assembleRequest({
      session_id: 's-refs',
      turn: 'Apollo-9 故障排查 电源模块 日志编号',
      fidelity_budget: 'essence',
    });
    assert.deepEqual(essence.mutable_suffix.evidence_refs, []);

    const balanced = organ.assembleRequest({
      session_id: 's-refs',
      turn: 'Apollo-9 故障排查 电源模块 日志编号',
      fidelity_budget: 'balanced',
    });
    assert.deepEqual(balanced.mutable_suffix.evidence_refs, [rawA.anchor]);
    assert.ok(
      balanced.decisions.some(
        (d) => d.id === stable.id && d.decision === 'include' && d.bucket === 'stable_prefix' && d.reason === 'stable-essence',
      ),
    );
    assert.ok(
      balanced.decisions.some(
        (d) =>
          d.id === stable.id &&
          d.decision === 'exclude' &&
          d.bucket === 'mutable_suffix' &&
          d.reason === 'already-in-stable-prefix',
      ),
    );
    assert.ok(
      balanced.decisions.some(
        (d) => d.id === mutable.id && d.decision === 'include' && d.bucket === 'mutable_suffix' && d.reason === 'mutable-recall',
      ),
    );
    assert.equal(balanced.decisions.every((d) => typeof d.reason === 'string' && d.reason.length > 0), true);

    const verbatim = organ.assembleRequest({
      session_id: 's-refs',
      turn: 'Apollo-9 故障排查 电源模块 日志编号',
      fidelity_budget: 'verbatim',
    });
    assert.deepEqual(verbatim.mutable_suffix.evidence_refs, [rawA.anchor, rawB.anchor]);
  });

  it('HTTP 端点返回同样契约，缺少必填字段或非法预算返回 400', async () => {
    const root = makeTempRoot();
    dirs.push(root);
    const organ = openMemoryOrgan(root);
    rememberApolloFixture(organ);

    const numericSdk = organ.assembleRequest({
      session_id: 's-numeric',
      turn: 1,
      fidelity_budget: 'balanced',
    });
    assert.equal(numericSdk.ok, true);
    assert.equal(numericSdk.cache_breakpoint_at, 2);
    assert.ok(numericSdk.stable_prefix.content.trim());
    const numericTrace = organ.audit.traceById(numericSdk.trace_id).trace;
    assert.ok(numericTrace.savedTokens < 0);

    const srv = createStudioServer({ root, port: 0, autoSync: false });
    const addr = await srv.start();
    const base = addr.url;
    try {
      const okRes = await fetch(`${base}/api/v1/organ/assemble_request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          session_id: 's-http',
          turn: 'Apollo-9 故障排查 电源模块 日志编号',
          fidelity_budget: 'verbatim',
        }),
      });
      const out = await okRes.json();
      assert.equal(okRes.status, 200);
      assert.equal(out.ok, true);
      assert.equal(out.session_id, 's-http');
      assert.ok(out.trace_id);
      assert.equal(out.cache_breakpoint_at, 2);
      assert.equal(out.stable_prefix.content, out.stable_prefix.text);
      assert.equal(out.stable_prefix.cache_breakpoint_at, 2);
      assert.ok(Array.isArray(out.mutable_suffix.evidence_refs));
      assert.ok(Array.isArray(out.decisions));

      const numericRes = await fetch(`${base}/api/v1/organ/assemble_request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: 's-http-numeric', turn: 1, fidelity_budget: 'balanced' }),
      });
      const numericOut = await numericRes.json();
      assert.equal(numericRes.status, 200);
      assert.equal(numericOut.ok, true);
      assert.equal(numericOut.cache_breakpoint_at, 2);
      assert.ok(numericOut.stable_prefix.content.trim());

      const badRes = await fetch(`${base}/api/v1/organ/assemble_request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: 's-http', turn: '', fidelity_budget: 'balanced' }),
      });
      const bad = await badRes.json();
      assert.equal(badRes.status, 400);
      assert.equal(bad.ok, false);

      const badBudgetRes = await fetch(`${base}/api/v1/organ/assemble_request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: 's-http', turn: 'Apollo-9', fidelity_budget: 'full' }),
      });
      const badBudget = await badBudgetRes.json();
      assert.equal(badBudgetRes.status, 400);
      assert.equal(badBudget.ok, false);
    } finally {
      await srv.stop();
    }
  });

  it('HTTP assemble_request 透传 personaId，显式 A/B 与缺省 default 正反例互不串味', async () => {
    const root = makeTempRoot();
    dirs.push(root);
    for (const role of ['default', 'A', 'B']) {
      const saved = savePersona(root, {
        id: role,
        name: `2BF-${role}`,
        shareFacts: false,
        voicePreset: 'direct-partner',
      });
      assert.equal(saved.ok, true);
    }
    const organ = openMemoryOrgan(root);
    for (const role of ['default', 'A', 'B']) {
      const stable = organ.remember(
        {
          text: `2BF_HTTP_STABLE_${role}=${role}-stable`,
          kind: 'work',
          stability: 'stable',
          shareFacts: false,
        },
        { personaId: role, shareFacts: false, force: true },
      );
      const dynamic = organ.remember(
        {
          text: `2BF_HTTP_DYNAMIC_${role}=${role}-dynamic`,
          kind: 'work',
          stability: 'volatile',
          shareFacts: false,
        },
        { personaId: role, shareFacts: false, force: true },
      );
      assert.equal(stable.ok, true);
      assert.equal(dynamic.ok, true);
    }

    const srv = createStudioServer({ root, port: 0, autoSync: false });
    const addr = await srv.start();
    const base = addr.url;
    const postAssemble = async (body) => {
      const response = await fetch(`${base}/api/v1/organ/assemble_request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { response, out: await response.json() };
    };
    try {
      const numericA = await postAssemble({
        session_id: '2bf-http-a',
        turn: 2,
        fidelity_budget: 'balanced',
        personaId: 'A',
      });
      assert.equal(numericA.response.status, 200);
      assert.equal(numericA.out.ok, true);
      assert.match(numericA.out.stable_prefix.content, /2BF_HTTP_STABLE_A/);
      assert.equal(numericA.out.stable_prefix.content.includes('2BF_HTTP_STABLE_B'), false);
      assert.equal(numericA.out.stable_prefix.content.includes('2BF_HTTP_STABLE_default'), false);

      const numericB = await postAssemble({
        session_id: '2bf-http-b',
        turn: 2,
        fidelity_budget: 'balanced',
        personaId: 'B',
      });
      assert.equal(numericB.response.status, 200);
      assert.match(numericB.out.stable_prefix.content, /2BF_HTTP_STABLE_B/);
      assert.equal(numericB.out.stable_prefix.content.includes('2BF_HTTP_STABLE_A'), false);
      assert.equal(numericB.out.stable_prefix.content.includes('2BF_HTTP_STABLE_default'), false);

      const numericDefault = await postAssemble({
        session_id: '2bf-http-default',
        turn: 2,
        fidelity_budget: 'balanced',
      });
      assert.equal(numericDefault.response.status, 200);
      assert.match(numericDefault.out.stable_prefix.content, /2BF_HTTP_STABLE_default/);
      assert.equal(numericDefault.out.stable_prefix.content.includes('2BF_HTTP_STABLE_A'), false);
      assert.equal(numericDefault.out.stable_prefix.content.includes('2BF_HTTP_STABLE_B'), false);

      const textB = await postAssemble({
        session_id: '2bf-http-text-b',
        turn: '2BF_HTTP_DYNAMIC_B',
        fidelity_budget: 'balanced',
        personaId: 'B',
      });
      assert.equal(textB.response.status, 200);
      assert.match(textB.out.mutable_suffix.content, /2BF_HTTP_DYNAMIC_B/);
      assert.equal(textB.out.mutable_suffix.content.includes('2BF_HTTP_DYNAMIC_A'), false);
      assert.equal(textB.out.mutable_suffix.content.includes('2BF_HTTP_DYNAMIC_default'), false);
    } finally {
      await srv.stop();
    }
  });
});
