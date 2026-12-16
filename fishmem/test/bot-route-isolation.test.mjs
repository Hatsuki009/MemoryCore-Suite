// test/bot-route-isolation.test.mjs —— 方案一（反代路径隔离）+ 方案二（MCP 工具侧硬锁角色）+ 统一切换降级开关契约测试

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { readBotRouteConfig, resolveBotRoute, writeBotRouteConfig } from '../src/bot-route.mjs';
import { savePersona } from '../src/personas.mjs';
import { createMemoryProxy } from '../src/proxy.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MCP_BIN = resolve(HERE, '..', 'bin', 'mem-mcp.mjs');

function makeFixtureRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'memorycore-bot-iso-'));
  writeFileSync(join(dir, '00-永久.md'), '默认主角色永久档。', 'utf8');
  savePersona(dir, {
    id: 'bot-alpha',
    name: '阿尔法Bot',
    shareFacts: false,
    pinnedText: '我是阿尔法Bot，绝对独立隔离。',
  });
  return dir;
}

/** 轻量 stdio JSON-RPC 客户端（用于端到端验收 mem-mcp --persona --lock-persona）。 */
function startMcpClient(args) {
  const child = spawn(process.execPath, [MCP_BIN, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let buf = '';
  let nextId = 1;

  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    for (;;) {
      const idx = buf.indexOf('\n');
      if (idx < 0) break;
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const cb = pending.get(msg.id);
      if (cb) {
        pending.delete(msg.id);
        cb(msg);
      }
    }
  });

  return {
    call(method, params = {}) {
      const id = nextId++;
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`MCP timeout: ${method}`)), 5000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          res(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    close() {
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    },
  };
}

test('方案一：mem-proxy 路径前缀 /p/<personaId>/v1 免疫剥头串号，非法角色 404 错在明处', async () => {
  const root = makeFixtureRoot();
  const seen = [];
  const proxy = createMemoryProxy({
    root,
    upstream: 'http://mock-upstream.local/v1',
    port: 0,
    autoExtract: false,
    fetchFn: async (url, init) => {
      seen.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(
        JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  try {
    const info = await proxy.start();

    // 1. 不带任何 x-memorycore-persona 头，仅凭 URL 路径 /p/bot-alpha/s/qq-bot-1/v1 精准锁定角色与会话
    const rOk = await fetch(`${info.url}/p/bot-alpha/s/qq-bot-1/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '你好' }] }),
    });
    assert.equal(rOk.status, 200);
    assert.equal(rOk.headers.get('x-memorycore-persona'), 'bot-alpha');
    assert.equal(rOk.headers.get('x-memorycore-session'), 'qq-bot-1');
    const sys = seen[0].body.messages.find((m) => m.role === 'system')?.content || '';
    assert.match(sys, /阿尔法Bot/);
    assert.doesNotMatch(sys, /默认主角色/);

    // 2. 路径中角色不存在：必须直接 404 错在明处，绝不静默回落 default！
    const r404 = await fetch(`${info.url}/p/no-such-bot/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '你好' }] }),
    });
    assert.equal(r404.status, 404);
    const j404 = await r404.json();
    assert.match(j404.error, /拒绝静默回落 default/);

    // 3. 非 chat 接口 /p/bot-alpha/v1/models 透传时自动剥离 /p/bot-alpha 前缀
    await fetch(`${info.url}/p/bot-alpha/v1/models`);
    assert.equal(seen[1].url, 'http://mock-upstream.local/v1/models');
  } finally {
    await proxy.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('方案二：mem-mcp --persona 与 --lock-persona 工具侧默认生效，模型无需传参且越权明文报错', async () => {
  const root = makeFixtureRoot();
  const mcp = startMcpClient(['--dir', root, '--persona', 'bot-alpha', '--lock-persona']);
  try {
    const init = await mcp.call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.match(init.result.instructions, /bot-alpha/);

    // 1. 模型调用时不传 personaId，服务端自动注入 bot-alpha，绝不回 default
    const ctx = await mcp.call('tools/call', { name: 'memorycore_persona_context', arguments: { query: '你好' } });
    const txt = ctx.result.content[0].text;
    assert.equal(Boolean(ctx.result.isError), false);
    assert.match(txt, /阿尔法Bot/);
    assert.doesNotMatch(txt, /默认主角色/);

    // 2. 越权传别的 personaId（如 default）：--lock-persona 直接报错拦住
    const denied = await mcp.call('tools/call', { name: 'memorycore_recall', arguments: { query: '你好', personaId: 'default' } });
    assert.equal(denied.result.isError, true);
    assert.match(denied.result.content[0].text, /已锁定角色 "bot-alpha"/);
  } finally {
    mcp.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('统一开关与自动降级：默认走反代路径隔离，反代不可达时自动降级为 MCP 硬锁模式', async () => {
  const root = makeFixtureRoot();
  const proxy = createMemoryProxy({
    root,
    upstream: 'http://127.0.0.1:3738/v1',
    port: 0,
    autoExtract: false,
  });

  try {
    // 默认配置为 mode=proxy, fallbackMode=mcp
    const def = readBotRouteConfig(root);
    assert.equal(def.mode, 'proxy');
    assert.equal(def.fallbackMode, 'mcp');

    const info = await proxy.start();
    writeBotRouteConfig(root, { proxyUrl: info.url, upstreamUrl: 'http://127.0.0.1:3738/v1' });

    // 1. 反代在线 → 走路径前缀 /p/bot-alpha/v1
    const rLive = await resolveBotRoute(root, { personaId: 'bot-alpha', sessionId: 'bot-room-1' });
    assert.equal(rLive.ok, true);
    assert.equal(rLive.activeMode, 'proxy');
    assert.equal(rLive.degraded, false);
    assert.equal(rLive.baseURL, `${info.url}/p/bot-alpha/s/bot-room-1/v1`);

    // 2. 反代停掉 → 自动降级到 fallbackMode=mcp（直连上游 + MCP --persona --lock-persona）
    await proxy.stop();
    const rDown = await resolveBotRoute(root, { personaId: 'bot-alpha' });
    assert.equal(rDown.ok, true);
    assert.equal(rDown.activeMode, 'mcp');
    assert.equal(rDown.degraded, true);
    assert.equal(rDown.baseURL, 'http://127.0.0.1:3738/v1');
    assert.ok(rDown.mcp.args.includes('--persona'));
    assert.ok(rDown.mcp.args.includes('bot-alpha'));
    assert.ok(rDown.mcp.args.includes('--lock-persona'));

    // 3. 手动切开关为 mcp → 直接走 MCP 硬绑定不探活反代
    const sw = writeBotRouteConfig(root, { mode: 'mcp' });
    assert.equal(sw.ok, true);
    const rMcp = await resolveBotRoute(root, { personaId: 'bot-alpha' });
    assert.equal(rMcp.activeMode, 'mcp');
    assert.equal(rMcp.degraded, false);

    // 4. 传入不存在的角色 → 报错拒绝静默回落 default
    const rBad = await resolveBotRoute(root, { personaId: 'ghost-bot' });
    assert.equal(rBad.ok, false);
    assert.match(rBad.error, /拒绝静默回落 default/);
  } finally {
    await proxy.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
