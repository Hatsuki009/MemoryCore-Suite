import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { executeEcosystemAction, listEcosystem, readOrganMountMap, setOrganMount, COMPONENTS } from '../src/ecosystem.mjs';

const HERE = resolve(fileURLToPath(import.meta.url), '..');
const PKG_ROOT = resolve(HERE, '..');

test('listEcosystem returns onboarding 3-step guide and recommendedOnDemand', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-eco-'));
  try {
    const eco = await listEcosystem({ dir });
    assert.ok(eco.onboarding, 'should include onboarding summary');
    assert.equal(eco.onboarding.steps.length, 3);
    assert.equal(eco.onboarding.studioUrl, 'http://127.0.0.1:3737/');
    assert.ok(eco.onboarding.recommendedOnDemand.some((c) => c.id === 'context-governor'));
    assert.ok(eco.onboarding.recommendedOnDemand.some((c) => c.id === 'affect-organ' && c.organMountable));
    assert.ok(eco.onboarding.recommendedOnDemand.some((c) => c.id === 'corpus-organ' && c.organMountable));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('setOrganMount safely merges organs.json and rejects invalid JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-mount-'));
  const fakeOrganDir = mkdtempSync(join(tmpdir(), 'mc-affect-'));
  try {
    mkdirSync(join(fakeOrganDir, 'src'), { recursive: true });
    writeFileSync(join(fakeOrganDir, 'src', 'affect.mjs'), 'export function createAffectOrgan() { return {}; }\n', 'utf8');
    // 预置一个自定义器官，验证不会覆盖
    writeFileSync(join(dir, 'organs.json'), JSON.stringify({ organs: [{ id: 'custom-one', enabled: true, module: './x.mjs' }] }, null, 2), 'utf8');

    const affectSpec = COMPONENTS.find((c) => c.id === 'affect-organ');
    assert.ok(affectSpec);
    const m1 = setOrganMount(dir, affectSpec, fakeOrganDir, true);
    assert.equal(m1.ok, true);
    assert.equal(readOrganMountMap(dir).get('affect-organ'), true);
    assert.equal(readOrganMountMap(dir).get('custom-one'), true);

    const m2 = setOrganMount(dir, affectSpec, fakeOrganDir, false);
    assert.equal(m2.ok, true);
    assert.equal(readOrganMountMap(dir).get('affect-organ'), false);

    // 坏 JSON 不覆盖
    writeFileSync(join(dir, 'organs.json'), '{broken json', 'utf8');
    const bad = setOrganMount(dir, affectSpec, fakeOrganDir, true);
    assert.equal(bad.ok, false);
    assert.equal(readFileSync(join(dir, 'organs.json'), 'utf8'), '{broken json');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeOrganDir, { recursive: true, force: true });
  }
});

test('executeEcosystemAction rejects unknown or pending components', async () => {
  const r1 = await executeEcosystemAction('nonexistent-xyz', 'install');
  assert.equal(r1.ok, false);
  const r2 = await executeEcosystemAction('strategy-router', 'install');
  assert.equal(r2.ok, false);
});

test('mem-mcp exposes memorycore_ecosystem tool and returns setup guidance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-mcp-eco-'));
  try {
    const mcpBin = join(PKG_ROOT, 'bin', 'mem-mcp.mjs');
    const child = spawn(process.execPath, [mcpBin, '--dir', dir], { stdio: ['pipe', 'pipe', 'pipe'] });
    const responses = [];
    let buf = '';
    const waitResp = (targetId) =>
      new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => rejectPromise(new Error(`timeout waiting id=${targetId}`)), 8000);
        const check = () => {
          const hit = responses.find((r) => r.id === targetId);
          if (hit) {
            clearTimeout(timer);
            resolvePromise(hit);
          }
        };
        child.stdout.on('data', (chunk) => {
          buf += String(chunk);
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) {
              responses.push(JSON.parse(line));
              check();
            }
          }
        });
        check();
      });

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } })}\n`);
    const initResp = await waitResp(1);
    assert.ok(initResp.result.instructions.includes('memorycore_ecosystem'));

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    const listResp = await waitResp(2);
    assert.ok(listResp.result.tools.some((t) => t.name === 'memorycore_ecosystem'));

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memorycore_ecosystem', arguments: { action: 'status' } } })}\n`);
    const callResp = await waitResp(3);
    const text = callResp.result.content[0].text;
    assert.ok(text.includes('http://127.0.0.1:3737/'));
    assert.ok(text.includes('context-governor'));
    assert.ok(text.includes('affect-organ'));

    child.kill();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
