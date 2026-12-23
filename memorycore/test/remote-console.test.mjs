import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createRemoteAuth } from '../src/remote-auth.mjs';
import { createRemoteConsole } from '../src/remote-console.mjs';

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function temporaryDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memorycore-remote-'));
  tempDirs.push(dir);
  return dir;
}

function fakeRequest(remoteAddress, headers = {}) {
  return {
    socket: { remoteAddress },
    headers: {
      host: '127.0.0.1:3737',
      origin: 'http://127.0.0.1:3737',
      'content-type': 'application/json',
      ...headers,
    },
  };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

describe('移动远程入口安全与代理协议', () => {
  it('配对码单次消费，设备令牌可撤销且服务端不落明文', () => {
    const dir = temporaryDir();
    const stateFile = path.join(dir, 'remote-access.json');
    const auth = createRemoteAuth({ stateFile, env: {} });
    const request = fakeRequest('127.0.0.1');

    const issued = auth.issuePairing(request);
    assert.equal(issued.ok, true);
    assert.match(issued.code, /^[A-Z2-9]{8}$/);

    const paired = auth.exchange(request, { code: issued.code, deviceName: '测试手机' });
    assert.equal(paired.ok, true);
    assert.equal(auth.exchange(request, { code: issued.code }).ok, false);
    assert.equal(fs.readFileSync(stateFile, 'utf8').includes(paired.token), false);

    request.headers.cookie = `${auth.cookieName}=${encodeURIComponent(`${paired.device.id}.${paired.token}`)}`;
    assert.equal(auth.authenticate(request).device.name, '测试手机');
    assert.equal(auth.revoke(paired.device.id), true);
    assert.equal(auth.authenticate(request).ok, false);
  });

  it('默认拒绝未受信转发与局域网直连，显式配置后才放行', async () => {
    const dir = temporaryDir();
    const strict = createRemoteAuth({ stateFile: path.join(dir, 'strict.json'), env: {} });
    assert.equal(strict.policyFor(fakeRequest('127.0.0.1', {
      'x-forwarded-for': '203.0.113.8',
      'x-forwarded-proto': 'https',
    })).allowed, false);
    assert.equal(strict.policyFor(fakeRequest('192.168.1.20')).allowed, false);

    const proxy = createRemoteAuth({
      stateFile: path.join(dir, 'proxy.json'),
      env: {
        MEMORYCORE_TRUSTED_PROXIES: '127.0.0.1',
        MEMORYCORE_REMOTE_ORIGIN: 'https://memory.example.test',
      },
    });
    assert.equal(proxy.policyFor(fakeRequest('127.0.0.1', {
      'x-forwarded-for': '203.0.113.8',
      'x-forwarded-proto': 'http',
    })).allowed, false);
    const proxied = proxy.policyFor(fakeRequest('127.0.0.1', {
      'x-forwarded-for': '203.0.113.8',
      'x-forwarded-proto': 'https',
    }));
    assert.equal(proxied.allowed, true);
    assert.equal(proxied.https, true);
    const localIssue = proxy.issuePairing(fakeRequest('127.0.0.1'));
    assert.equal(localIssue.ok, true);
    assert.match(localIssue.pairUrl, /^https:\/\/memory\.example\.test\/m\/#pair=/);

    const dev = createRemoteAuth({
      stateFile: path.join(dir, 'dev.json'),
      env: { ALLOW_LAN_HTTP_DEV: '1' },
    });
    assert.equal(dev.policyFor(fakeRequest('192.168.1.20')).allowed, true);
    assert.equal(dev.policyFor(fakeRequest('8.8.8.8')).allowed, false);

    const remote = createRemoteConsole({
      root: dir,
      env: { ALLOW_LAN_HTTP_DEV: '1' },
      gatewayUrl: 'http://127.0.0.1:1',
    });
    const response = { status: 0, writeHead(status) { this.status = status; }, end() {} };
    const blocked = await remote.handle(fakeRequest('192.168.1.20'), response, new URL('http://192.168.1.2:3737/ops'));
    assert.equal(blocked, true);
    assert.equal(response.status, 403);
  });

  it('配对、会话代理、SSE 与安全响应头通过真实 HTTP 边界工作', async () => {
    const dir = temporaryDir();
    const upstream = http.createServer((req, res) => {
      if (req.url === '/api/v1/im/control/sessions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, items: [{ id: 's1_demo', title: '演示会话' }] }));
        return;
      }
      if (req.url === '/api/v1/im/control/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('id: 1\\ndata: {"type":"snapshot"}\\n\\n');
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"ok":false}');
    });
    const upstreamPort = await listen(upstream);
    const remote = createRemoteConsole({
      root: dir,
      env: {},
      gatewayUrl: `http://127.0.0.1:${upstreamPort}`,
    });
    const boundary = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (!(await remote.handle(req, res, url))) {
        res.writeHead(404);
        res.end();
      }
    });
    const port = await listen(boundary);
    const base = `http://127.0.0.1:${port}`;

    try {
      const app = await fetch(`${base}/m`);
      assert.equal(app.status, 200);
      assert.match(app.headers.get('content-security-policy') || '', /default-src 'self'/);
      assert.match(await app.text(), /MemoryCore Remote/);

      const issuedResponse = await fetch(`${base}/api/remote/v1/pairing/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: '{}',
      });
      const issued = await issuedResponse.json();
      assert.equal(issued.ok, true);
      assert.match(issued.qrSvg, /<svg/);
      assert.ok(issued.pairUrl.includes('/m/#pair='));

      const pairResponse = await fetch(`${base}/api/remote/v1/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ code: issued.code, deviceName: 'HTTP 测试' }),
      });
      assert.equal(pairResponse.status, 200);
      const cookie = String(pairResponse.headers.get('set-cookie') || '').split(';')[0];
      assert.match(cookie, /^mc_remote=/);

      const sessions = await fetch(`${base}/api/remote/v1/sessions`, {
        headers: { cookie },
      });
      assert.deepEqual(await sessions.json(), {
        ok: true,
        items: [{ id: 's1_demo', title: '演示会话' }],
      });
      assert.equal(sessions.headers.get('cache-control'), 'no-store');

      const stream = await fetch(`${base}/api/remote/v1/stream`, {
        headers: { cookie },
      });
      assert.match(stream.headers.get('content-type') || '', /text\/event-stream/);
      assert.match(await stream.text(), /"type":"snapshot"/);

      const blocked = await fetch(`${base}/api/remote/v1/sessions/s1_demo/abort`, {
        method: 'POST',
        headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(blocked.status, 403);
    } finally {
      await new Promise((resolve) => boundary.close(resolve));
      await new Promise((resolve) => upstream.close(resolve));
    }
  });
});
