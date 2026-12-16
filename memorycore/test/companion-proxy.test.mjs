// test/companion-proxy.test.mjs —— 记忆核伴随反代启动与失败自动降级契约测试

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { startCompanionProxy } from '../src/companion-proxy.mjs';

test('伴随反代：正常启动、复用已有 memorycore-proxy、以及端口被占时自动降级并提示切回上游', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-companion-'));
  writeFileSync(join(root, '00-永久.md'), '伴随反代测试永久档。', 'utf8');

  // 1. 正常随机端口启动
  const c1 = await startCompanionProxy({
    root,
    port: 0,
    upstream: 'http://127.0.0.1:3738/v1',
    personaId: 'default',
  });
  try {
    assert.equal(c1.ok, true);
    assert.equal(c1.status, 'running');
    assert.equal(c1.degraded, false);
    const h = await fetch(`http://127.0.0.1:${c1.port}/health`);
    assert.equal(h.status, 200);

    // 2. 同端口再拉起一次：应识别为已有 memorycore-proxy 并优雅复用
    const cReuse = await startCompanionProxy({
      root,
      port: c1.port,
      upstream: 'http://127.0.0.1:3738/v1',
    });
    assert.equal(cReuse.ok, true);
    assert.equal(cReuse.status, 'reused');
    assert.equal(cReuse.degraded, false);
  } finally {
    await c1.stop();
  }

  // 3. 端口被非 memorycore 程序占用：绝不抛异常，自动降级并给出切回上游提示
  const blocker = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('other-app');
  });
  await new Promise((ok) => blocker.listen(0, '127.0.0.1', ok));
  const blockedPort = blocker.address().port;

  try {
    const cDeg = await startCompanionProxy({
      root,
      port: blockedPort,
      upstream: 'http://127.0.0.1:3738/v1',
    });
    assert.equal(cDeg.ok, false);
    assert.equal(cDeg.status, 'degraded');
    assert.equal(cDeg.degraded, true);
    assert.match(cDeg.fallbackHint, /自动降级/);
    assert.match(cDeg.fallbackHint, /http:\/\/127\.0\.0\.1:3738\/v1/);
  } finally {
    await new Promise((ok) => blocker.close(ok));
    rmSync(root, { recursive: true, force: true });
  }
});
