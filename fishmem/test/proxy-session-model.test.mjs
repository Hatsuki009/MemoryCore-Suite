import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createMemoryProxy } from '../src/proxy.mjs';
import { createStudioServer } from '../src/studio.mjs';

function makeTempRoot() {
  return mkdtempSync(join(tmpdir(), 'memorycore-session-model-'));
}

test('3739 反代：/model 指令 0 Token 拦截、会话隔离覆写模型与热同步', async () => {
  const root = makeTempRoot();
  const upstreamCalls = [];

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/v1/models')) {
      return new Response(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'memorycore-proxy', owned_by: 'memorycore' },
            { id: 'group/dsh', display_name: 'DSH 路由组', owned_by: 'magpie' },
            { id: 'auto/fast', display_name: '自动快池', owned_by: 'magpie' },
            { id: 'lmuai-kimi/k3.1-pro', display_name: 'Kimi K3.1 Pro', owned_by: 'lmuai-kimi' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    const body = JSON.parse(String(init.body || '{}'));
    upstreamCalls.push({ url: u, model: body.model });
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-upstream',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: `echo:${body.model}` }, finish_reason: 'stop' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const proxy = createMemoryProxy({
    root,
    upstream: 'http://127.0.0.1:3425/v1',
    port: 0,
    modelMap: { dsh: 'group/dsh' },
    autoExtract: false,
    fetchFn: mockFetch,
  });
  const studio = createStudioServer({
    root,
    port: 0,
    autoSync: false,
    fetchFn: mockFetch,
    getProxyStatus: () => ({
      ok: true,
      upstream: 'http://127.0.0.1:3425/v1',
      preset: 'magpie',
      modelMap: { dsh: 'group/dsh' },
    }),
  });

  try {
    const pxAddr = await proxy.start();
    const stAddr = await studio.start();

    // 1. QQ 时间戳格式 /model list：0 Token 拦截且拉取上游模型（过滤 memorycore-proxy）
    const rList = await fetch(`${pxAddr.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memorycore-session': 'sess-a' },
      body: JSON.stringify({
        model: 'dsh',
        messages: [{ role: 'user', content: '[12-07 15:00] 【管理员】/model list' }],
      }),
    });
    assert.equal(rList.status, 200);
    assert.equal(rList.headers.get('x-memorycore-command'), 'model');
    const jList = await rList.json();
    const txtList = jList.choices[0].message.content;
    assert.match(txtList, /group\/dsh/);
    assert.match(txtList, /lmuai-kimi\/k3\.1-pro/);
    assert.doesNotMatch(txtList, /memorycore-proxy/);
    assert.equal(upstreamCalls.length, 0);

    // 2. /model 切换 sess-a 的模型
    const rSet = await fetch(`${pxAddr.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memorycore-session': 'sess-a' },
      body: JSON.stringify({
        model: 'dsh',
        messages: [{ role: 'user', content: '/model lmuai-kimi/k3.1-pro' }],
      }),
    });
    assert.equal(rSet.headers.get('x-memorycore-command'), 'model');
    assert.equal(upstreamCalls.length, 0);

    // 3. sess-a 真实聊天应覆写为 lmuai-kimi/k3.1-pro；sess-b 仍走 modelMap -> group/dsh
    const rChatA = await fetch(`${pxAddr.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memorycore-session': 'sess-a' },
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '你好' }] }),
    });
    assert.equal(rChatA.headers.get('x-memorycore-model'), 'lmuai-kimi/k3.1-pro');
    assert.equal(upstreamCalls.at(-1).model, 'lmuai-kimi/k3.1-pro');

    const rChatB = await fetch(`${pxAddr.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memorycore-session': 'sess-b' },
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '你好' }] }),
    });
    assert.equal(rChatB.headers.get('x-memorycore-model'), 'group/dsh');
    assert.equal(upstreamCalls.at(-1).model, 'group/dsh');

    // 4. Studio API 查询与热切 sess-b，免重启即时生效
    const rGet = await fetch(`${stAddr.url}/api/proxy/models`);
    const jGet = await rGet.json();
    assert.equal(jGet.ok, true);
    assert.equal(jGet.online, true);
    assert.equal(jGet.models[0].id, 'group/dsh');
    assert.equal(jGet.bindings['sess-a'], 'lmuai-kimi/k3.1-pro');

    const rPost = await fetch(`${stAddr.url}/api/proxy/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-b', model: 'auto/fast' }),
    });
    const jPost = await rPost.json();
    assert.equal(jPost.ok, true);
    assert.equal(jPost.model, 'auto/fast');

    const rChatB2 = await fetch(`${pxAddr.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memorycore-session': 'sess-b' },
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '再聊一句' }] }),
    });
    assert.equal(rChatB2.headers.get('x-memorycore-model'), 'auto/fast');
    assert.equal(upstreamCalls.at(-1).model, 'auto/fast');

    // 5. /model reset 恢复默认 modelMap
    await fetch(`${pxAddr.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memorycore-session': 'sess-a' },
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '/model reset' }] }),
    });
    const rChatA2 = await fetch(`${pxAddr.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memorycore-session': 'sess-a' },
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '恢复了吗' }] }),
    });
    assert.equal(rChatA2.headers.get('x-memorycore-model'), 'group/dsh');
    assert.equal(upstreamCalls.at(-1).model, 'group/dsh');
  } finally {
    await proxy.stop();
    await studio.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
