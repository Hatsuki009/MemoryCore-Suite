// test/organ-contract-golden.test.mjs —— memory-core 侧跨仓 Organ 黄金契约

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { openMemoryOrgan } from '../src/organ.mjs';
import { handleOrganHttp } from '../src/organ-http.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEM_BIN = path.join(REPO_ROOT, 'bin', 'mem.mjs');

// 此夹具与 context-governor/test/organ-contract-golden.test.mjs 必须保持一致。
const GOLDEN = {
  meta: {
    apiVersion: '1.0',
    fidelityLevels: ['essence', 'balanced', 'verbatim'],
  },
  request: {
    session_id: 'golden-session',
    turn: 1,
    fidelity_budget: 'balanced',
  },
  turnText: 'Apollo-9 故障排查 电源模块 日志编号',
  stableText: 'Apollo-9 故障排查固定流程：先检查电源模块',
  mutableText: 'Apollo-9 本次故障排查临时记录：电源模块温度 41 度，日志编号 771',
  stableContent: '- [work] Apollo-9 故障排查固定流程：先检查电源模块',
  mutableContent: '- [work] Apollo-9 本次故障排查临时记录：电源模块温度 41 度，日志编号 771',
  evidenceRefs: [{ sessionId: 'golden-session', rawFile: 'raw/202612/golden-session.jsonl', line: 12 }],
  decisions: [
    { decision: 'include', bucket: 'stable_prefix', reason: 'stable-essence' },
    { decision: 'exclude', bucket: 'mutable_suffix', reason: 'already-in-stable-prefix' },
    { decision: 'include', bucket: 'mutable_suffix', reason: 'mutable-recall' },
  ],
};

function makeTempRoot(prefix = 'mc-organ-golden-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync(process.execPath, [MEM_BIN, 'init', '--dir', dir], { stdio: 'pipe' });
  return dir;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function createOrganTestServer(root) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const handled = await handleOrganHttp(req, res, {
      root,
      method: req.method || 'GET',
      pathname: url.pathname,
      url,
      readJsonBody,
      sendJson,
    });
    if (!handled) {
      sendJson(res, 404, { apiVersion: GOLDEN.meta.apiVersion, ok: false, error: '非 Organ 测试端点' });
    }
  });

  return {
    start: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          const address = server.address();
          resolve(`http://127.0.0.1:${address.port}`);
        });
      }),
    stop: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections?.();
      }),
  };
}

function seedGoldenMemory(organ) {
  const stable = organ.remember({
    text: GOLDEN.stableText,
    kind: 'work',
    stability: 'stable',
    tags: ['Apollo-9'],
  });
  const mutable = organ.remember({
    text: GOLDEN.mutableText,
    kind: 'work',
    stability: 'volatile',
    tags: ['Apollo-9'],
    evidenceRefs: GOLDEN.evidenceRefs,
  });
  assert.equal(stable.ok, true);
  assert.equal(mutable.ok, true);
  return { stable, mutable };
}

async function postJson(base, pathname, body) {
  const res = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { res, body: await res.json() };
}

function assertErrorEnvelope(status, body) {
  assert.equal(status, 400);
  assert.equal(body.apiVersion, GOLDEN.meta.apiVersion);
  assert.equal(body.ok, false);
  assert.equal(typeof body.error, 'string');
  assert.ok(body.error.trim());
}

describe('Organ v1 跨仓黄金契约（memory-core 服务端）', () => {
  const dirs = [];
  after(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('meta 暴露冻结预算，assemble_request 接受有限数字与非空字符串 turn', async () => {
    const root = makeTempRoot();
    dirs.push(root);
    seedGoldenMemory(openMemoryOrgan(root));
    const srv = createOrganTestServer(root);
    const base = await srv.start();

    try {
      const metaRes = await fetch(`${base}/api/v1/organ/meta`);
      const meta = await metaRes.json();
      assert.equal(metaRes.status, 200);
      assert.equal(meta.ok, true);
      assert.equal(meta.apiVersion, GOLDEN.meta.apiVersion);
      assert.deepEqual(meta.fidelityLevels, GOLDEN.meta.fidelityLevels);

      for (const fidelityBudget of GOLDEN.meta.fidelityLevels) {
        const { res, body } = await postJson(base, '/api/v1/organ/assemble_request', {
          ...GOLDEN.request,
          session_id: `golden-${fidelityBudget}`,
          fidelity_budget: fidelityBudget,
        });
        assert.equal(res.status, 200);
        assert.equal(body.ok, true);
        assert.equal(body.session_id, `golden-${fidelityBudget}`);
        assert.equal(body.fidelity_budget, fidelityBudget);
      }

      const { res: stringRes, body: stringBody } = await postJson(base, '/api/v1/organ/assemble_request', {
        ...GOLDEN.request,
        session_id: 'golden-string-turn',
        turn: GOLDEN.turnText,
      });
      assert.equal(stringRes.status, 200);
      assert.equal(stringBody.ok, true);
      assert.equal(stringBody.session_id, 'golden-string-turn');
    } finally {
      await srv.stop();
    }
  });

  it('响应严格满足黄金 Schema，1 基断点与 trace_id 审计闭环一致', async () => {
    const root = makeTempRoot();
    dirs.push(root);
    const { stable, mutable } = seedGoldenMemory(openMemoryOrgan(root));
    const srv = createOrganTestServer(root);
    const base = await srv.start();

    try {
      const { res, body } = await postJson(base, '/api/v1/organ/assemble_request', {
        ...GOLDEN.request,
        turn: GOLDEN.turnText,
      });
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      assert.equal(body.apiVersion, GOLDEN.meta.apiVersion);
      assert.equal(body.session_id, GOLDEN.request.session_id);
      assert.equal(body.fidelity_budget, GOLDEN.request.fidelity_budget);
      assert.equal(typeof body.trace_id, 'string');
      assert.ok(body.trace_id.trim());

      assert.equal(body.stable_prefix.content, GOLDEN.stableContent);
      assert.equal(body.stable_prefix.text, GOLDEN.stableContent);
      assert.equal(typeof body.stable_prefix.content, 'string');
      assert.equal(Number.isInteger(body.cache_breakpoint_at), true);
      assert.ok(body.cache_breakpoint_at >= 0);
      assert.equal(body.cache_breakpoint_at, 1);
      assert.equal(body.stable_prefix.cache_breakpoint_at, body.cache_breakpoint_at);
      assert.equal(body.stable_prefix.items.length, body.cache_breakpoint_at);
      assert.equal(body.stable_prefix.items[0].id, stable.id);
      assert.equal(body.stable_prefix.items[0].stability, 'stable');

      assert.equal(body.mutable_suffix.content, GOLDEN.mutableContent);
      assert.equal(body.mutable_suffix.text, GOLDEN.mutableContent);
      assert.deepEqual(body.mutable_suffix.evidence_refs, GOLDEN.evidenceRefs);
      assert.ok(body.mutable_suffix.items.some((item) => item.id === mutable.id));

      for (const expected of GOLDEN.decisions) {
        const id = expected.reason === 'mutable-recall' ? mutable.id : stable.id;
        assert.ok(
          body.decisions.some(
            (item) =>
              item.id === id &&
              item.decision === expected.decision &&
              item.bucket === expected.bucket &&
              item.reason === expected.reason,
          ),
        );
      }

      const traceRes = await fetch(
        `${base}/api/v1/organ/audit/traces/${encodeURIComponent(body.trace_id)}`,
      );
      const traceBody = await traceRes.json();
      assert.equal(traceRes.status, 200);
      assert.equal(traceBody.ok, true);
      assert.equal(traceBody.trace.traceId, body.trace_id);
      assert.equal(traceBody.trace.op, 'recall');
    } finally {
      await srv.stop();
    }
  });

  it('缺字段、非法预算与未知端点均返回统一错误响应', async () => {
    const root = makeTempRoot();
    dirs.push(root);
    seedGoldenMemory(openMemoryOrgan(root));
    const srv = createOrganTestServer(root);
    const base = await srv.start();

    try {
      const missingTurn = await postJson(base, '/api/v1/organ/assemble_request', {
        session_id: GOLDEN.request.session_id,
        turn: '',
        fidelity_budget: GOLDEN.request.fidelity_budget,
      });
      assertErrorEnvelope(missingTurn.res.status, missingTurn.body);

      const badBudget = await postJson(base, '/api/v1/organ/assemble_request', {
        ...GOLDEN.request,
        fidelity_budget: 'full',
      });
      assertErrorEnvelope(badBudget.res.status, badBudget.body);

      const unknownRes = await fetch(`${base}/api/v1/organ/not-a-contract`);
      const unknownBody = await unknownRes.json();
      assert.equal(unknownRes.status, 404);
      assert.equal(unknownBody.apiVersion, GOLDEN.meta.apiVersion);
      assert.equal(unknownBody.ok, false);
      assert.equal(typeof unknownBody.error, 'string');
    } finally {
      await srv.stop();
    }
  });
});
