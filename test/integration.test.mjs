import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { startSuite } from '../suite.mjs';
import { createModelHubServer } from '../modelhub/src/server.mjs';
import { loadBindings, resolveEffectiveBinding } from '../modelhub/src/bindings.mjs';
import { createSessionStore } from '../context-governor/src/state.mjs';

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'memorycore-suite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Studio, scoped model API and Responses streaming share a single socket', { timeout: 15000 }, async t => {
  const root = scratch(t);
  let finish;
  const release = new Promise(resolve => { finish = resolve; });
  const requests = [];
  const mock = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, body });
    if (req.url === '/v1/responses?stream=1') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: first\n\n');
      await release;
      res.end('data: final\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'local-model' }] }));
    }
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  t.after(() => { finish(); mock.closeAllConnections(); mock.close(); });
  const app = await startSuite({ root, port: 0, upstream: 'http://127.0.0.1:' + mock.address().port + '/v1' });
  t.after(() => app.stop());
  const json = async path => (await fetch(app.url + path)).json();
  assert.equal((await json('/api/ping')).service, 'memorycore-studio');
  assert.equal((await json('/health')).service, 'memorycore-proxy');
  const eco = await json('/api/ecosystem');
  assert.equal(eco.onboarding.proxyUrl, app.url + '/v1');
  assert.deepEqual(eco.components.find(c => c.id === 'memory-core').ports, [app.port]);
  assert.equal(eco.components.find(c => c.id === 'channel-organ').status.present, true);
  assert.equal((await startSuite({ root, port: app.port })).reused, true);
  for (const stream of [false, true]) {
    const reply = await fetch(app.url + '/v1/responses', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'local-model', input: '/persona list', stream }),
    });
    assert.equal(reply.status, 200);
    if (stream) assert.match(await reply.text(), /response.completed/);
    else assert.equal((await reply.json()).usage.total_tokens, 0);
  }
  assert.equal(requests.length, 0);
  assert.equal((await json('/v1/models')).data[0].id, 'local-model');
  assert.equal((await fetch(app.url + '/p/unknown-persona/v1/models')).status, 404);
  const body = JSON.stringify({ model: 'local-model', stream: true, input: 'test' });
  const response = await fetch(app.url + '/v1/responses?stream=1', {
    method: 'POST', body, signal: AbortSignal.timeout(4000),
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  assert.equal(decoder.decode((await reader.read()).value), 'data: first\n\n');
  finish();
  assert.equal(decoder.decode((await reader.read()).value), 'data: final\n\n');
  assert.equal(requests.at(-1).body, body);
});

test('Magpie bootstrap only seeds a new hub, compact state omits provider configuration', async t => {
  const dataDir = scratch(t);
  const hub = createModelHubServer({ magpie: true, dataDir, port: 0 });
  const { url } = await hub.start();
  try {
    const summary = await (await fetch(url + '/api/state?view=bindings')).json();
    assert.deepEqual(summary.providers.map(p => p.id), ['magpie']);
    assert.equal('baseUrl' in summary.providers[0], false);
    assert.equal('quickStats' in summary, false);
    assert.ok(summary.aliases.some(a => a.id === 'chat-fast'));
    assert.ok(summary.aliases.some(a => a.id === 'chat-pro'));
    const full = await (await fetch(url + '/api/state')).json();
    assert.equal(full.providers[0].baseUrl, 'http://127.0.0.1:3425/v1');
  } finally { await hub.stop(); }
  const aliases = join(dataDir, 'aliases.json');
  writeFileSync(aliases, '[]');
  createModelHubServer({ magpie: true, dataDir, port: 0 });
  assert.equal(readFileSync(aliases, 'utf8'), '[]');
});

test('pre-rename Studio bindings follow the new client ID without modifying stored data', t => {
  const dataDir = scratch(t);
  const file = join(dataDir, 'bindings.json');
  const oldId = 'fish' + 'mem-studio';
  const original = JSON.stringify({ clients: [{ id: oldId, defaultModel: 'chat-pro' }] });
  writeFileSync(file, original);
  const doc = loadBindings(dataDir);
  assert.equal(doc.clients[0].id, 'memorycore-studio');
  for (const clientId of [oldId, 'memorycore-studio']) {
    assert.equal(resolveEffectiveBinding(doc, { clientId }).effectiveModel, 'chat-pro');
  }
  assert.equal(readFileSync(file, 'utf8'), original);
});

test('governor can resume archived summaries and protects checkpoints', t => {
  const stateDir = scratch(t);
  const store = createSessionStore({ stateDir });
  const old = new Date(Date.now() - 9 * 86400000);
  for (const id of ['old', 'pinned']) {
    store.save(id, { rollingSummary: 'summary', checkpoint: id === 'pinned' ? { goal: 'keep' } : null });
    utimesSync(join(stateDir, id + '.json'), old, old);
  }
  for (let i = 0; i < 100; i++) store.save('recent' + i, {});
  const resumed = createSessionStore({ stateDir });
  assert.ok(existsSync(join(stateDir, 'archive', 'old.json')));
  assert.ok(existsSync(join(stateDir, 'pinned.json')));
  assert.equal(resumed.get('old').rollingSummary, 'summary');
  resumed.save('old', { label: 'active' });
  assert.equal(resumed.get('old').rollingSummary, 'summary');
  assert.equal(resumed.get('old').label, 'active');
});
