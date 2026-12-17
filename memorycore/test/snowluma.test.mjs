import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSnowLumaControl } from '../src/snowluma.mjs';
import { createStudioServer } from '../src/studio.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'snow-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path, data) => writeFileSync(join(dir, path), JSON.stringify(data));
  mkdirSync(join(dir, 'config'));
  write('package.json', { name: '@snowluma/runtime', version: '2.4.2' });
  write('node.exe', '');
  write('index.mjs', '');
  write('config/runtime.json', { webuiHost: '127.0.0.1', webuiPort: 5101 });
  const endpoint = port => ({ host: '127.0.0.1', port, accessToken: 'fake-private-value' });
  write('config/onebot.json', { networks: { httpServers: [endpoint(3010)], wsServers: [endpoint(3011)] } });
  const listening = new Set();
  const calls = [];
  const adapters = [];
  const control = createSnowLumaControl({
    async start(id) {
      calls.push(id);
      listening.add(3743);
      return { ok: true };
    },
  }, {
    dir,
    probe: async port => listening.has(port),
    request: async url => url.endsWith('/health')
      ? Response.json({ service: 'im-gateway', adapters })
      : new Response(calls.includes('launch') || calls.includes('guard') ? '<title>SnowLuma 控制台</title>' : 'unrelated'),
    async run(folder, guarded) {
      assert.equal(folder, dir);
      if (guarded) {
        calls.push('guard');
        listening.add(5101);
        listening.add(3010);
        listening.add(3011);
        return;
      }
      calls.push('launch');
      listening.add(5101);
      return { exitCode: null, signalCode: null };
    },
  });
  return { control, listening, calls, adapters, write, dir };
}

test('guard handles cold start and offline repair, online calls are idempotent', async t => {
  const { control, calls, write, adapters } = fixture(t);
  write('guard.mjs', '');
  const state = await control.start();
  assert.equal(state.guarded, true);
  assert.equal(state.online, false);
  adapters.push({ adapter: 'qq-onebot', status: 'online', httpUrl: 'http://127.0.0.1:3010',
    wsUrl: 'ws://127.0.0.1:3011' });
  assert.equal((await control.start()).online, true);
  adapters[0].status = 'reconnecting';
  await Promise.all([control.start(), control.start()]);
  assert.deepEqual(calls, ['channel-organ', 'guard', 'guard']);
});

test('legacy and occupied ports block both launches, invalid binding fails closed', async t => {
  const { control, listening, calls, write } = fixture(t);
  for (const port of [3000, 3001, 5099, 5100, 3100, 5101, 3010, 3011]) {
    listening.add(port);
    assert.ok((await control.start()).blocked);
    listening.clear();
  }
  write('config/runtime.json', { webuiHost: '0.0.0.0', webuiPort: 5101 });
  assert.ok((await control.start()).blocked);
  assert.deepEqual(calls, []);
});

test('isolated Studio enforces local controls, deduplicates starts and reports WS separately', async t => {
  const { control, listening, calls, adapters, dir } = fixture(t);
  const app = createStudioServer({ root: join(dir, 'memory'), port: 0, autoSync: false, snowLuma: control });
  const info = await app.start();
  try {
    const url = info.url + '/api/snowluma';
    const headers = { 'x-memorycore-control': '1' };
    assert.equal((await fetch(url, { method: 'POST' })).status, 403);
    assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, origin: 'https://example.org' } })).status, 403);
    assert.deepEqual(calls, []);
    const start = () => fetch(url, { method: 'POST', headers }).then(r => r.json());
    for (const state of await Promise.all([start(), start()])) {
      assert.equal(state.web, true);
      assert.deepEqual(state.listening, [5101, 3743]);
      assert.match(state.bridge, /配置/);
    }
    listening.add(3010);
    listening.add(3011);
    adapters.push({ adapter: 'qq-onebot', status: 'online', httpUrl: 'http://127.0.0.1:3010',
      wsUrl: 'ws://127.0.0.1:3011', selfNickname: 'fake-private-value' });
    const state = await (await fetch(url, { headers })).json();
    assert.match(state.bridge, /在线/);
    assert.doesNotMatch(JSON.stringify(state), /fake-private-value/);
    await start();
    assert.deepEqual(calls, ['channel-organ', 'launch']);
  } finally {
    await app.stop();
  }
});
