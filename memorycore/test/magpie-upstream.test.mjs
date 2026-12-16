// test/magpie-upstream.test.mjs —— 方案 A 契约：透明反代上游热切换（Magpie/ModelHub/直连）与 Studio 一键对接 Magpie

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMemoryProxy } from '../src/proxy.mjs';
import { readProxyUpstreamConfig, writeProxyUpstreamConfig } from '../src/proxy-upstream.mjs';
import { createStudioServer } from '../src/studio.mjs';

test('透明反代支持免重启热切上游（ModelHub → Magpie）并按 modelMap 防止 dsh 路由错配/循环', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-up-'));
  const calls = [];
  const mockFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url: String(url), model: body?.model || '' });
    return new Response(
      JSON.stringify({
        id: 'cmpl-1',
        object: 'chat.completion',
        model: body?.model || 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const proxy = createMemoryProxy({
    root,
    upstream: 'http://127.0.0.1:3738/v1',
    port: 0,
    autoExtract: false,
    fetchFn: mockFetch,
  });
  const { url } = await proxy.start();
  try {
    // 1. 初始走 ModelHub (3738)，原样传 dsh
    const r1 = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer k1' },
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r1.status, 200);
    assert.equal(calls[0].url, 'http://127.0.0.1:3738/v1/chat/completions');
    assert.equal(calls[0].model, 'dsh');

    // 2. 热切至 Magpie (3425) + modelMap: { dsh: 'group/dsh' }（免重启即时生效）
    const saved = writeProxyUpstreamConfig(root, { preset: 'magpie' });
    assert.equal(saved.upstream, 'http://127.0.0.1:3425/v1');
    assert.equal(saved.modelMap.dsh, 'group/dsh');
    proxy.setUpstream(saved.upstream, { preset: saved.preset, modelMap: saved.modelMap });

    const r2 = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer k1' },
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: 'hi again' }] }),
    });
    assert.equal(r2.status, 200);
    assert.equal(calls[1].url, 'http://127.0.0.1:3425/v1/chat/completions');
    assert.equal(calls[1].model, 'group/dsh');

    const health = await (await fetch(`${url}/health`)).json();
    assert.equal(health.upstream, 'http://127.0.0.1:3425/v1');
    assert.equal(health.preset, 'magpie');
    assert.equal(health.modelMap.dsh, 'group/dsh');

    // 3. 防套娃守卫：即使模型被设为指向 memorycore 自身的 group/qq-chat，发往 Magpie 时也自动纠偏为 group/dsh
    const r3 = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer k1' },
      body: JSON.stringify({ model: 'group/qq-chat', messages: [{ role: 'user', content: 'loop test' }] }),
    });
    assert.equal(r3.status, 200);
    assert.equal(calls[2].model, 'group/dsh');

    // 4. 跳数防环熔断：携带 x-memorycore-hop >= 1 立刻返回 508 Loop Detected 绝不死锁
    const rLoop = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer k1', 'x-memorycore-hop': '1' },
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: 'loop hop' }] }),
    });
    assert.equal(rLoop.status, 508);
  } finally {
    await proxy.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Studio /api/providers/sync-magpie 过滤 memorycore 防套娃 & /api/proxy/upstream 持久化并热切换', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-studio-magpie-'));
  let liveUpstream = 'http://127.0.0.1:3738/v1';
  let livePreset = 'modelhub';
  let liveModelMap = {};

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/v1/models')) {
      return new Response(
        JSON.stringify({
          data: [
            { id: 'group/dsh' },
            { id: 'group/dafayu' },
            { id: 'group/qq-chat' },
            { id: 'group/tobs-56775294' },
            { id: 'memorycore-proxy/dsh' },
            { id: 'auto/deepseek-v4.1-flash' },
            { id: 'auto/claude-opus-5-5' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const studio = createStudioServer({
    root,
    port: 0,
    autoSync: false,
    fetchFn: mockFetch,
    getProxyStatus: () => ({ status: 'running', url: 'http://127.0.0.1:3739/v1', upstream: liveUpstream, preset: livePreset, modelMap: liveModelMap }),
    setProxyUpstream: (u, extra) => {
      liveUpstream = u;
      livePreset = extra?.preset || 'custom';
      liveModelMap = extra?.modelMap || {};
      return true;
    },
  });
  const { url } = await studio.start();
  try {
    // 1. 拒绝非本机 Magpie 地址
    const bad = await fetch(`${url}/api/providers/sync-magpie`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ magpieUrl: 'https://evil.example.com' }),
    });
    assert.equal(bad.status, 400);

    // 2. 一键同步本机 Magpie，自动剔除 memorycore-* 与 group/dafayu/qq-chat/tobs-* 防套娃
    const syncRes = await fetch(`${url}/api/providers/sync-magpie`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ magpieUrl: 'http://127.0.0.1:3425' }),
    });
    assert.equal(syncRes.status, 200);
    const syncJson = await syncRes.json();
    assert.equal(syncJson.ok, true);
    assert.deepEqual(syncJson.synced, [
      'magpie-group-dsh',
      'magpie-auto-deepseek-v4.1-flash',
      'magpie-auto-claude-opus-5-5',
    ]);

    // 3. POST /api/proxy/upstream 切到 Magpie，持久化并热生效
    const upRes = await fetch(`${url}/api/proxy/upstream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'magpie' }),
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.ok, true);
    assert.equal(upJson.hotApplied, true);
    assert.equal(upJson.upstream, 'http://127.0.0.1:3425/v1');
    assert.equal(liveUpstream, 'http://127.0.0.1:3425/v1');

    const disk = readProxyUpstreamConfig(root);
    assert.equal(disk.upstream, 'http://127.0.0.1:3425/v1');
    assert.equal(disk.modelMap.dsh, 'group/dsh');
  } finally {
    await studio.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
