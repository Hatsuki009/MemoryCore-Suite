import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createAdapterServer } from '../server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SETUP_SCRIPT = path.join(REPO_ROOT, 'setup-codex-config.ps1');
const EXAMPLE_CONFIG = path.join(REPO_ROOT, 'config.example.toml');

function runSetupScript(args) {
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SETUP_SCRIPT, ...args],
    { encoding: 'utf8' },
  );
}

test('config.example.toml contains required fields and no top-level openai_base_url', () => {
  const content = fs.readFileSync(EXAMPLE_CONFIG, 'utf8');
  assert.match(content, /^model\s*=\s*"memorycore-proxy\/dsh"/m);
  assert.match(content, /^model_provider\s*=\s*"magpie-memorycore"/m);
  assert.match(content, /^\[model_providers\.magpie-memorycore\]/m);
  assert.match(content, /^base_url\s*=\s*"http:\/\/127\.0\.0\.1:3741\/v1"/m);
  assert.match(content, /^wire_api\s*=\s*"responses"/m);
  assert.doesNotMatch(content, /^\s*openai_base_url\s*=/m);
});

test('setup-codex-config.ps1 backs up config, updates provider, and removes top-level openai_base_url', { skip: process.platform !== 'win32' }, () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-memorycore-setup-'));
  try {
    const configPath = path.join(tmpDir, 'config.toml');
    const original = [
      'openai_base_url = "http://127.0.0.1:3425/v1"',
      'model = "group/dsh"',
      'model_provider = "magpie"',
      '',
      '[model_providers.magpie]',
      'base_url = "http://127.0.0.1:3425/v1"',
      'name = "magpie"',
      'wire_api = "responses"',
      '',
    ].join('\n');
    fs.writeFileSync(configPath, original, 'utf8');

    // DryRun should not modify file or create backups
    runSetupScript(['-ConfigPath', configPath, '-DryRun']);
    assert.equal(fs.readFileSync(configPath, 'utf8'), original);
    assert.equal(fs.readdirSync(tmpDir).length, 1);

    // Actual run should create backup, clean top-level openai_base_url, and upsert magpie-memorycore
    runSetupScript(['-ConfigPath', configPath]);
    const files = fs.readdirSync(tmpDir);
    const backups = files.filter((f) => f.startsWith('config.toml.bak-before-memorycore-setup-'));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(tmpDir, backups[0]), 'utf8'), original);

    const updated = fs.readFileSync(configPath, 'utf8');
    assert.doesNotMatch(updated, /^\s*openai_base_url\s*=/m);
    assert.match(updated, /^model\s*=\s*"memorycore-proxy\/dsh"$/m);
    assert.match(updated, /^model_provider\s*=\s*"magpie-memorycore"$/m);
    assert.match(updated, /^\[model_providers\.magpie-memorycore\]$/m);
    assert.match(updated, /^base_url\s*=\s*"http:\/\/127\.0\.0\.1:3741\/v1"$/m);
    assert.match(updated, /^wire_api\s*=\s*"responses"$/m);
    // Preserve unrelated provider section
    assert.match(updated, /^\[model_providers\.magpie\]$/m);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('adapter server handles /health, /persona list zero-token interception, and normal forwarding', async () => {
  const memorycoreServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: 'Personas: default, helper' } }],
    }));
  });

  const magpieServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      proxied: true,
      method: req.method,
      path: req.url,
    }));
  });

  await new Promise((resolve) => memorycoreServer.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => magpieServer.listen(0, '127.0.0.1', resolve));

  const memorycorePort = memorycoreServer.address().port;
  const magpiePort = magpieServer.address().port;

  const adapter = createAdapterServer({
    memorycoreUrl: `http://127.0.0.1:${memorycorePort}`,
    magpieUrl: `http://127.0.0.1:${magpiePort}`,
    memorycoreSession: 'test-session',
  });
  await new Promise((resolve) => adapter.listen(0, '127.0.0.1', resolve));
  const adapterPort = adapter.address().port;
  const baseUrl = `http://127.0.0.1:${adapterPort}`;

  try {
    // 1. /health
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);

    // 2. /persona list zero-token interception
    const personaRes = await fetch(`${baseUrl}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'memorycore-proxy/dsh',
        stream: false,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '/persona list' }] }],
      }),
    });
    assert.equal(personaRes.status, 200);
    const personaJson = await personaRes.json();
    assert.equal(personaJson.status, 'completed');
    assert.equal(personaJson.usage.total_tokens, 0);
    assert.equal(personaJson.output[0].content[0].text, 'Personas: default, helper');

    // 3. Normal request forwarding to Magpie
    const forwardRes = await fetch(`${baseUrl}/v1/models`);
    assert.equal(forwardRes.status, 200);
    const forwardJson = await forwardRes.json();
    assert.deepEqual(forwardJson, {
      proxied: true,
      method: 'GET',
      path: '/v1/models',
    });
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
    await new Promise((resolve) => memorycoreServer.close(resolve));
    await new Promise((resolve) => magpieServer.close(resolve));
  }
});
