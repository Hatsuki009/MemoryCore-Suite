import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSuiteServiceController, matchesServiceIdentity } from '../src/service-control.mjs';
import { createStudioServer } from '../src/studio.mjs';

const SUITE_ROOT = fileURLToPath(new URL('../../', import.meta.url));

async function freePort() {
  const server = createNetServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function runCli(args, cwd, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(SUITE_ROOT, 'bin', 'suite-control.mjs'), ...args], {
      cwd,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const FAKE_SERVICE = `
import http from 'node:http';
const portIndex = process.argv.indexOf('--port');
const port = Number(process.argv[portIndex + 1]);
const server = http.createServer((req, res) => res.end('ok'));
server.listen(port, '127.0.0.1');
`;

test('identity requires the exact executable and entry, including quoted spaces', () => {
  const entry = join(tmpdir(), 'suite test', 'suite.mjs');
  const node = '"' + process.execPath + '"';
  assert.ok(matchesServiceIdentity({ entry }, node + ' "' + entry + '" --test'));
  assert.equal(matchesServiceIdentity({ entry }, node + ' "' + entry + '.bak"'), false);
  assert.equal(matchesServiceIdentity({ entry }, node + ' other.mjs "' + entry + '"'), false);
  assert.equal(matchesServiceIdentity({ entry }, 'other "' + entry + '"'), false);
});

test('stop cancels if the listener changed after the identity check', async () => {
  let pid = 4200;
  const entry = join(SUITE_ROOT, 'suite.mjs');
  const controller = createSuiteServiceController({
    platform: 'win32',
    services: [{ id: 'demo', port: 45678, entry }],
    runCommand: async (command) => command === 'netstat'
      ? 'TCP 127.0.0.1:45678 0.0.0.0:0 LISTENING ' + pid++
      : 'CommandLine="' + process.execPath + '" "' + entry + '"',
    kill: () => assert.fail('listener must not be stopped'),
  });
  assert.equal((await controller.stop('demo')).state, 'listener_changed');
});

test('default offline command starts Suite with an isolated port and library', { timeout: 60000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memorycore-offline-'));
  const port = await freePort();
  const env = {
    ...process.env, MEMORYCORE_PORT: String(port), MEMORYCORE_DIR: dir,
    MEMORYCORE_UPSTREAM: 'http://127.0.0.1:1/v1',
  };
  const cli = (action) => runCli(['--json', action, 'memorycore'], SUITE_ROOT, env);
  const started = await cli('start');
  assert.equal(started.code, 0, started.stderr + started.stdout);
  assert.equal(JSON.parse(started.stdout).state, 'started');
  t.after(async () => {
    const stopped = await cli('stop');
    assert.equal(JSON.parse(stopped.stdout).state, 'stopped');
    rmSync(dir, { recursive: true, force: true });
  });
  const ping = await fetch('http://127.0.0.1:' + port + '/api/ping');
  assert.equal((await ping.json()).service, 'memorycore-studio');
  assert.equal(JSON.parse((await cli('start')).stdout).state, 'already_running');
});

test('service controller starts, de-duplicates, restarts, stops and repeats stop', { timeout: 90000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memorycore-service-'));
  const script = join(dir, 'fake-service.mjs');
  writeFileSync(script, FAKE_SERVICE);
  const port = await freePort();
  const controller = createSuiteServiceController({
    services: [{
      id: 'demo',
      name: 'Demo Service',
      port,
      cwd: dir,
      command: process.execPath,
      args: [script, '--port', String(port)],
      entry: script,
    }],
    timeoutMs: 8000,
    pollMs: 100,
  });

  t.after(async () => {
    await controller.stop('demo').catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  const started = await controller.start('demo');
  assert.equal(started.ok, true, started.message);
  assert.equal(started.state, 'started');
  assert.ok(started.pid > 0);

  const duplicate = await controller.start('demo');
  assert.equal(duplicate.ok, true, duplicate.message);
  assert.equal(duplicate.state, 'already_running');
  assert.equal(duplicate.pid, started.pid);

  const restarted = await controller.restart('demo');
  assert.equal(restarted.ok, true, restarted.message);
  assert.equal(restarted.state, 'started');
  assert.equal(restarted.previousPid, started.pid);
  assert.notEqual(restarted.pid, started.pid);

  const stopped = await controller.stop('demo');
  assert.equal(stopped.ok, true, stopped.message);
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.previousPid, restarted.pid);

  const repeated = await controller.stop('demo');
  assert.equal(repeated.ok, true, repeated.message);
  assert.equal(repeated.state, 'already_stopped');

  const status = await controller.listStatus();
  assert.equal(status.services[0].running, false);
});

test('service controller refuses a foreign port and protects the current process', { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memorycore-foreign-'));
  const script = join(dir, 'fake-service.mjs');
  writeFileSync(script, FAKE_SERVICE);
  const port = await freePort();
  const foreign = createHttpServer((req, res) => res.end('foreign'));
  foreign.listen(port, '127.0.0.1');
  await once(foreign, 'listening');
  t.after(() => new Promise((resolve) => foreign.close(resolve)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const controller = createSuiteServiceController({
    services: [{
      id: 'demo',
      port,
      cwd: dir,
      command: process.execPath,
      args: [script, '--port', String(port)],
      entry: script,
    }],
    timeoutMs: 3000,
    pollMs: 100,
  });

  const protectedStart = await controller.start('demo', { protectedPid: process.pid });
  assert.equal(protectedStart.ok, true);
  assert.equal(protectedStart.state, 'already_running');
  assert.equal(protectedStart.self, true);
  const started = await controller.start('demo');
  assert.equal(started.ok, false);
  assert.equal(started.state, 'port_in_use_by_other');
  assert.equal(started.pid, process.pid);

  const stopped = await controller.stop('demo');
  assert.equal(stopped.ok, false);
  assert.equal(stopped.state, 'foreign_process');
  assert.equal(stopped.pid, process.pid);

  const protectedStop = await controller.stop('demo', { protectedPid: process.pid });
  assert.equal(protectedStop.ok, false);
  assert.equal(protectedStop.state, 'self_protected');

  const response = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(await response.text(), 'foreign');
});

test('one-shot CLI manages an isolated manifest and exits', { timeout: 120000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memorycore-cli-'));
  const script = join(dir, 'fake-service.mjs');
  const manifest = join(dir, 'services.json');
  writeFileSync(script, FAKE_SERVICE);
  const port = await freePort();
  writeFileSync(manifest, JSON.stringify([{
    id: 'demo',
    name: 'Demo CLI Service',
    port,
    cwd: dir,
    command: process.execPath,
    args: [script, '--port', String(port)],
    entry: script,
  }]));
  const cli = (...args) => runCli(['--json', '--manifest', manifest, ...args], dir);
  t.after(async () => {
    await cli('stop', 'demo').catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  const startedRun = await cli('start', 'demo');
  assert.equal(startedRun.code, 0, startedRun.stderr);
  const started = JSON.parse(startedRun.stdout);
  assert.equal(started.ok, true);
  assert.equal(started.state, 'started');

  const duplicateRun = await cli('start', 'demo');
  assert.equal(duplicateRun.code, 0, duplicateRun.stderr);
  const duplicate = JSON.parse(duplicateRun.stdout);
  assert.equal(duplicate.state, 'already_running');
  assert.equal(duplicate.pid, started.pid);

  const stoppedRun = await cli('stop', 'demo');
  assert.equal(stoppedRun.code, 0, stoppedRun.stderr);
  const stopped = JSON.parse(stoppedRun.stdout);
  assert.equal(stopped.ok, true);
  assert.equal(stopped.state, 'stopped');

  const repeatedRun = await cli('stop', 'demo');
  assert.equal(repeatedRun.code, 0, repeatedRun.stderr);
  const repeated = JSON.parse(repeatedRun.stdout);
  assert.equal(repeated.state, 'already_stopped');
});

test('Studio service routes require a same-origin control header and pass self protection', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-studio-control-'));
  const calls = [];
  const serviceControl = {
    async listStatus(opts) {
      calls.push({ action: 'status', opts });
      return {
        ok: true,
        services: [{ id: 'demo', name: 'Demo', port: 43210, running: false, pid: null, self: false }],
      };
    },
    async run(action, id, opts) {
      calls.push({ action, id, opts });
      if (id === 'missing') {
        return { ok: false, action, serviceId: id, state: 'unknown_service', message: 'Unknown service' };
      }
      if (id === 'self' && action === 'stop') {
        return { ok: false, action, serviceId: id, state: 'self_protected', message: 'Protected' };
      }
      return {
        ok: true,
        action,
        serviceId: id,
        state: action === 'start-all' ? 'already_running' : 'started',
      };
    },
  };
  const app = createStudioServer({
    root,
    port: 0,
    serviceControl,
    autoSync: false,
  });
  const info = await app.start();
  t.after(async () => {
    await app.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const base = info.url;

  const status = await fetch(base + '/api/services');
  assert.equal(status.status, 200);
  assert.equal((await status.json()).services[0].id, 'demo');
  assert.equal(calls.at(-1).opts.protectedPid, process.pid);

  const denied = await fetch(base + '/api/services/demo/start', { method: 'POST' });
  assert.equal(denied.status, 403);
  assert.equal(calls.filter((call) => call.action === 'start').length, 0);

  const started = await fetch(base + '/api/services/demo/start', {
    method: 'POST',
    headers: { 'x-memorycore-control': '1', origin: base },
  });
  assert.equal(started.status, 200);
  assert.equal(calls.at(-1).action, 'start');
  assert.equal(calls.at(-1).id, 'demo');
  assert.equal(calls.at(-1).opts.protectedPid, process.pid);

  const badOrigin = await fetch(base + '/api/services/demo/start', {
    method: 'POST',
    headers: { 'x-memorycore-control': '1', origin: 'http://example.invalid' },
  });
  assert.equal(badOrigin.status, 403);

  const unknown = await fetch(base + '/api/services/missing/start', {
    method: 'POST',
    headers: { 'x-memorycore-control': '1' },
  });
  assert.equal(unknown.status, 404);

  const protectedStop = await fetch(base + '/api/services/self/stop', {
    method: 'POST',
    headers: { 'x-memorycore-control': '1' },
  });
  assert.equal(protectedStop.status, 409);

  const bulk = await fetch(base + '/api/services/start-all', {
    method: 'POST',
    headers: { 'x-memorycore-control': '1' },
  });
  assert.equal(bulk.status, 200);
  assert.equal(calls.at(-1).action, 'start-all');
  assert.equal(calls.at(-1).opts.protectedPid, process.pid);
});

test('static entry keeps direct links and one-shot offline guidance without 3736 API calls', () => {
  const html = readFileSync(join(SUITE_ROOT, '入口.html'), 'utf8');
  assert.ok(html.includes('href="http://127.0.0.1:3737/"'));
  assert.ok(html.includes('href="http://127.0.0.1:3738/"'));
  assert.ok(html.includes('href="http://127.0.0.1:3740/"'));
  assert.ok(html.includes('npm run service -- start memorycore'));
  assert.equal(html.includes('API_BASE'), false);
  assert.equal(html.includes('/api/services'), false);
  assert.equal(html.includes('npm run control'), false);
  const ui = readFileSync(join(SUITE_ROOT, 'memorycore', 'ui', 'index.html'), 'utf8');
  assert.ok(ui.includes('id="serviceControlList"'));
  assert.ok(ui.includes('x-memorycore-control'));
  const cli = readFileSync(join(SUITE_ROOT, 'bin', 'suite-control.mjs'), 'utf8');
  assert.equal(cli.includes('createServer'), false);
  assert.equal(cli.includes('.listen('), false);
});
