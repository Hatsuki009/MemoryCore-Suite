// test/p6-contracts.test.mjs —— P6 任意平台 1 分钟无感接入套件端到端验收红灯契约
//
// 涵盖：
//   P6-1：src/connect.mjs 多客户端 MCP 配置生成 + 非破坏性深度合并（.bak 备份 + 坏 JSON 保护）
//   P6-2：CLI `mem connect` 端到端闭环（list / 生成 / --write --config-path 无损合并）
//   P6-3：MCP 无感协议升级（initialize 含 instructions + prompts/list & prompts/get + 空库零配置自愈）
//   P6-4：src/proxy.mjs 透明 OpenAI 反代（非流式无感注入、透传 Key 不落盘、旁路采集、尊重会话双开关）
//   P6-5：src/proxy.mjs SSE 流式透传无感采集 + /v1/models 透明透传 + /health
//   P6-6：bin/mem-proxy.mjs CLI 入口与 package.json bin.mem-proxy 注册
//
// 纪律：全程只在系统临时目录（mkdtempSync）运行，绝不触碰真实 memory/。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { writeNode } from '../src/store.mjs';
import { setSession } from '../src/session-flags.mjs';
import { searchRaw } from '../src/raw.mjs';

const HERE = resolve(fileURLToPath(import.meta.url), '..');
const REPO = resolve(HERE, '..');
const MEM_CLI = join(REPO, 'bin', 'mem.mjs');
const MEM_MCP = join(REPO, 'bin', 'mem-mcp.mjs');
const MEM_PROXY = join(REPO, 'bin', 'mem-proxy.mjs');
const toUrl = (p) => `file:///${p.replace(/\\/g, '/')}`;

function makeTempRoot(prefix = 'memorycore-p6-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, 'nodes'), { recursive: true });
  return dir;
}

describe('P6 契约：任意平台 1 分钟无感接入（mem connect + MCP 无感协议 + 透明 OpenAI 反代）', () => {
  it('P6-1：src/connect.mjs 支持主流客户端配置生成与非破坏性深度合并', async () => {
    const connectPath = join(REPO, 'src', 'connect.mjs');
    assert.ok(existsSync(connectPath), '缺少模块 src/connect.mjs');
    const mod = await import(toUrl(connectPath));
    assert.ok(Array.isArray(mod.SUPPORTED_CLIENTS));
    for (const c of ['claude', 'cursor', 'windsurf', 'cline', 'claude-code', 'generic']) {
      assert.ok(mod.SUPPORTED_CLIENTS.includes(c), `SUPPORTED_CLIENTS 缺少 ${c}`);
    }
    assert.equal(typeof mod.buildMcpEntry, 'function');
    assert.equal(typeof mod.renderClientConfig, 'function');
    assert.equal(typeof mod.mergeMcpConfigFile, 'function');

    const root = makeTempRoot();
    try {
      const rendered = mod.renderClientConfig('claude', { dir: root });
      assert.equal(rendered.client, 'claude');
      assert.ok(rendered.entry.command);
      assert.ok(Array.isArray(rendered.entry.args));
      assert.ok(rendered.entry.args.some((a) => a.endsWith('mem-mcp.mjs')));
      assert.ok(rendered.entry.args.includes(root));
      assert.ok(rendered.config?.mcpServers?.memorycore);

      // 非破坏性合并：保留已有其他 server 与顶层字段，并留下 .bak 备份
      const cfgPath = join(root, 'claude_desktop_config.json');
      writeFileSync(
        cfgPath,
        JSON.stringify({ theme: 'dark', mcpServers: { existingTool: { command: 'npx', args: ['demo'] } } }, null, 2),
        'utf8',
      );
      const merged = mod.mergeMcpConfigFile(cfgPath, rendered.entry);
      assert.equal(merged.ok, true);
      assert.ok(existsSync(`${cfgPath}.bak`), '覆盖已有配置前必须写 .bak 备份');
      const after = JSON.parse(readFileSync(cfgPath, 'utf8'));
      assert.equal(after.theme, 'dark', '原有顶层字段必须保留');
      assert.ok(after.mcpServers.existingTool, '原有其他 MCP server 必须保留');
      assert.ok(after.mcpServers.memorycore, '应写入 memorycore MCP server');

      // 坏 JSON 保护：绝不破坏原文件
      const badPath = join(root, 'broken.json');
      writeFileSync(badPath, '{ broken json', 'utf8');
      const badRes = mod.mergeMcpConfigFile(badPath, rendered.entry);
      assert.equal(badRes.ok, false);
      assert.equal(readFileSync(badPath, 'utf8'), '{ broken json');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P6-2：CLI `mem connect` 列表、生成与 --write --config-path 端到端闭环', () => {
    const root = makeTempRoot();
    try {
      const rList = spawnSync(process.execPath, [MEM_CLI, 'connect', 'list', '--json'], { encoding: 'utf8' });
      assert.equal(rList.status, 0, rList.stderr);
      const list = JSON.parse(rList.stdout);
      assert.ok(Array.isArray(list) && list.includes('cursor'));

      const cfgFile = join(root, 'mcp.json');
      writeFileSync(cfgFile, JSON.stringify({ mcpServers: { other: { command: 'node', args: ['x.js'] } } }), 'utf8');

      const rWrite = spawnSync(
        process.execPath,
        [MEM_CLI, 'connect', 'cursor', '--dir', root, '--write', '--config-path', cfgFile, '--json'],
        { encoding: 'utf8' },
      );
      assert.equal(rWrite.status, 0, rWrite.stderr);
      const out = JSON.parse(rWrite.stdout);
      assert.equal(out.written, true);
      const saved = JSON.parse(readFileSync(cfgFile, 'utf8'));
      assert.ok(saved.mcpServers.other);
      assert.ok(saved.mcpServers.memorycore);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P6-3：MCP 无感协议升级（initialize.instructions + prompts/list & get + 未初始化空目录自愈写入）', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'memorycore-p6-mcp-'));
    // 刻意传一个尚未存在的子目录，验收新用户未跑 mem init 也能零报错写入！
    const freshRoot = join(parent, 'brand-new-memory');
    const child = spawn(process.execPath, [MEM_MCP, '--dir', freshRoot], { stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      const pending = new Map();
      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        for (;;) {
          const i = buf.indexOf('\n');
          if (i < 0) break;
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const fn = pending.get(msg.id);
          if (fn) { pending.delete(msg.id); fn(msg); }
        }
      });
      let seq = 1;
      const rpc = (method, params) => new Promise((res) => {
        const id = seq++;
        pending.set(id, res);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

      const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'p6', version: '1' } });
      assert.ok(init.result.capabilities?.prompts, 'initialize 必须声明 prompts 能力');
      assert.ok(typeof init.result.instructions === 'string' && init.result.instructions.length >= 40, 'initialize 必须返回无感运行 instructions');
      assert.doesNotMatch(init.result.instructions, /C:\\Users\\|sk-[A-Za-z0-9]{16,}/i);

      const prompts = await rpc('prompts/list', {});
      const names = (prompts.result?.prompts || []).map((p) => p.name);
      assert.ok(names.includes('memorycore_autopilot'), 'prompts/list 应包含 memorycore_autopilot');
      assert.ok(names.includes('memorycore_wakeup'), 'prompts/list 应包含 memorycore_wakeup');

      const got = await rpc('prompts/get', { name: 'memorycore_autopilot', arguments: { personaId: 'default' } });
      assert.ok(Array.isArray(got.result?.messages) && got.result.messages.length >= 1);
      assert.match(got.result.messages[0].content.text, /memorycore_persona_context|memorycore_remember/);

      // 未跑 mem init 的全新目录直接写记忆 → 自动建骨架成功，并可立刻召回
      const rem = await rpc('tools/call', {
        name: 'memorycore_remember',
        arguments: { text: '用户习惯把本地记忆代理端口定在 3739', kind: 'work', tags: ['proxy', '3739'] },
      });
      assert.ok(!rem.result.isError, `空目录自动初始化写入失败：${rem.result?.content?.[0]?.text}`);

      const rec = await rpc('tools/call', {
        name: 'memorycore_recall',
        arguments: { query: '本地记忆代理端口是多少' },
      });
      assert.ok(!rec.result.isError);
      assert.match(rec.result.content[0].text, /3739/);

      child.stdin.end();
      await new Promise((r) => child.once('close', r));
    } finally {
      if (child.exitCode === null) {
        try { child.stdin.end(); } catch { /* ignore */ }
        try { child.kill(); } catch { /* ignore */ }
      }
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('P6-4：src/proxy.mjs 透明 OpenAI 反代（非流式无感注入、透传 Key 零落盘、旁路采集、会话开关尊重）', async () => {
    const proxyPath = join(REPO, 'src', 'proxy.mjs');
    assert.ok(existsSync(proxyPath), '缺少模块 src/proxy.mjs');
    const { createMemoryProxy } = await import(toUrl(proxyPath));
    assert.equal(typeof createMemoryProxy, 'function');

    const root = makeTempRoot();
    const captured = [];
    const mockFetch = async (url, init) => {
      const headers = Object.fromEntries(new Headers(init?.headers || {}).entries());
      const body = init?.body ? JSON.parse(init.body) : null;
      captured.push({ url: String(url), method: init?.method || 'GET', headers, body });
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-p6',
          object: 'chat.completion',
          model: body?.model || 'demo-model',
          choices: [{ index: 0, message: { role: 'assistant', content: '收到，部署在 8443 端口的网关我记得。' }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const proxy = createMemoryProxy({
      root,
      upstream: 'http://127.0.0.1:3738/v1',
      host: '127.0.0.1',
      port: 0,
      fetchFn: mockFetch,
    });
    try {
      writeFileSync(join(root, '00-永久.md'), '# 永久档\n- 我是跨平台记忆助手阿星。\n', 'utf8');
      writeNode(root, { text: '测试项目的 HTTPS 网关部署在 8443 端口', kind: 'work', tags: ['网关', '8443'] });
      setSession(root, 's-proxy-closed', { collect: false, inject: false });

      const info = await proxy.start();
      const secretKey = 'sk-p6-super-secret-do-not-store';

      // 1) 正常会话：无感注入 + 透传 Key + 自动落盘 raw/
      const r1 = await fetch(`${info.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${secretKey}`,
          'x-memorycore-session': 's-proxy-open',
        },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages: [{ role: 'user', content: '查一下测试项目的 HTTPS 网关 8443 端口配置' }],
        }),
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get('x-memorycore-injected'), '1');
      const j1 = await r1.json();
      assert.match(j1.choices[0].message.content, /8443/);

      assert.equal(captured.length, 1);
      assert.equal(captured[0].headers.authorization, `Bearer ${secretKey}`, '必须原样透传客户端 API Key');
      const sysMsg = captured[0].body.messages.find((m) => m.role === 'system');
      assert.ok(sysMsg, '应无感注入 system 记忆消息');
      assert.match(sysMsg.content, /阿星/);
      assert.match(sysMsg.content, /8443/);

      // 验证旁路自动采集到 raw/
      const rawHits = searchRaw(root, '8443 端口配置', { sessionId: 's-proxy-open' });
      assert.ok(rawHits.hits.length >= 1, '代理应自动旁路采集对话到 raw/');

      // 2) 关闭双开关的会话：一字不改透传，且不采集
      const r2 = await fetch(`${info.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${secretKey}`,
          'x-memorycore-session': 's-proxy-closed',
        },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages: [{ role: 'user', content: '绝密私聊暗号 776655 不要记录也不要注入' }],
        }),
      });
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get('x-memorycore-injected'), '0');
      assert.equal(captured[1].body.messages.length, 1, '关闭注入的会话不得插入 system 记忆块');
      const closedRaw = searchRaw(root, '776655', { sessionId: 's-proxy-closed' });
      assert.equal(closedRaw.hits.length, 0, '关闭采集的会话不得落盘 raw/');

      // 3) API Key 零落盘核查
      const rawDir = join(root, 'raw');
      if (existsSync(rawDir)) {
        for (const m of readdirSync(rawDir)) {
          for (const f of readdirSync(join(rawDir, m))) {
            const content = readFileSync(join(rawDir, m, f), 'utf8');
            assert.doesNotMatch(content, new RegExp(secretKey), '严禁把客户端明文 API Key 落盘');
          }
        }
      }
    } finally {
      await proxy.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P6-5：src/proxy.mjs SSE 流式透传无感采集 + /v1/models 透明转发 + /health', async () => {
    const { createMemoryProxy } = await import(toUrl(join(REPO, 'src', 'proxy.mjs')));
    const root = makeTempRoot();
    const mockFetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/models')) {
        return new Response(JSON.stringify({ object: 'list', data: [{ id: 'mock-m1' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const sse = [
        'data: {"id":"c1","choices":[{"delta":{"role":"assistant","content":"流式"}}]}\n\n',
        'data: {"id":"c1","choices":[{"delta":{"content":"透传测试暗号：蓝鲸港。"}}]}\n\n',
        'data: [DONE]\n\n',
      ].join('');
      const stream = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(sse));
          ctrl.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      });
    };

    const proxy = createMemoryProxy({
      root,
      upstream: 'http://127.0.0.1:3738/v1',
      host: '127.0.0.1',
      port: 0,
      fetchFn: mockFetch,
    });
    try {
      const info = await proxy.start();

      // GET /health
      const h = await fetch(`${info.url}/health`).then((r) => r.json());
      assert.equal(h.ok, true);
      assert.equal(h.service, 'memorycore-proxy');

      // GET /v1/models 透明转发
      const m = await fetch(`${info.url}/v1/models`).then((r) => r.json());
      assert.equal(m.data?.[0]?.id, 'mock-m1');

      // POST /v1/chat/completions SSE 流式透传 + 旁路拼完整回复落盘 raw/
      const res = await fetch(`${info.url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-memorycore-session': 's-proxy-sse',
        },
        body: JSON.stringify({
          model: 'mock-m1',
          stream: true,
          messages: [{ role: 'user', content: '记住这个流式接头暗号吧' }],
        }),
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
      const bodyText = await res.text();
      assert.match(bodyText, /蓝鲸港/);
      assert.match(bodyText, /\[DONE\]/);

      // 稍等异步旁路落盘，验证完整拼接后的 assistant 回复已进 raw/
      const hits = searchRaw(root, '蓝鲸港', { sessionId: 's-proxy-sse' });
      assert.ok(hits.hits.length >= 1, 'SSE 流式响应拼接后的正文应旁路落盘到 raw/');
      assert.match(hits.hits[0].text, /流式透传测试暗号：蓝鲸港/);
    } finally {
      await proxy.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P6-6：bin/mem-proxy.mjs CLI 入口与 package.json bin.mem-proxy 注册', () => {
    assert.ok(existsSync(MEM_PROXY), '缺少入口文件 bin/mem-proxy.mjs');
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
    assert.equal(pkg.bin?.['mem-proxy'], 'bin/mem-proxy.mjs', 'package.json bin 必须注册 mem-proxy');

    const help = spawnSync(process.execPath, [MEM_PROXY, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--upstream/);
    assert.match(help.stdout, /--port/);
  });
});
