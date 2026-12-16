// test/p3-contracts.test.mjs —— P3 脱离 qq-bridge + 四端统一会话双开关 + 独立本地工作台端到端契约

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';

import { pinnedCandidates, findPinnedFile, resetPinnedCache } from '../plugin/lib/pinned.js';
import {
  clearSession,
  collectAllowed,
  getFlagDefaults,
  injectAllowed,
  listSessions,
  readSession,
  setSession,
} from '../src/session-flags.mjs';
import {
  discoverExternalSessions,
  readExternalSessionMessages,
  recallRecentCrossSession,
  syncWatchedSessions,
} from '../src/sessions-sync.mjs';
import { writeNode, loadLibrary } from '../src/store.mjs';
import { appendExemplar } from '../src/exemplars.mjs';
import { createStudioServer } from '../src/studio.mjs';

const HERE = resolve(fileURLToPath(import.meta.url), '..');
const REPO = resolve(HERE, '..');
const MEM_CLI = join(REPO, 'bin', 'mem.mjs');
const MEM_MCP = join(REPO, 'bin', 'mem-mcp.mjs');

function makeTempRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'memorycore-p3-'));
  mkdirSync(join(dir, 'nodes'), { recursive: true });
  return dir;
}

describe('P3 契约：脱离 qq-bridge + 四端统一会话开关 + 独立工作台', () => {
  it('P3-1：永久档候选优先级以 <库根>/00-永久.md 优先于 qq-bridge', () => {
    const root = makeTempRoot();
    const prevEnv = process.env.MEMORYCORE_PINNED_FILE;
    delete process.env.MEMORYCORE_PINNED_FILE;
    try {
      resetPinnedCache();
      const cands = pinnedCandidates(root);
      assert.equal(resolve(cands[0]), resolve(join(root, '00-永久.md')));
      assert.ok(cands.some((c) => c.includes('qq-bridge')));

      writeFileSync(join(root, '00-永久.md'), '# 永久档\n- 我是独立记忆核\n', 'utf8');
      const hit = findPinnedFile(root);
      assert.ok(hit);
      assert.equal(resolve(hit.path), resolve(join(root, '00-永久.md')));
    } finally {
      if (prevEnv !== undefined) process.env.MEMORYCORE_PINNED_FILE = prevEnv;
      resetPinnedCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P3-2：src/session-flags.mjs 支持可配默认策略与单会话覆写', () => {
    const root = makeTempRoot();
    try {
      // 未配置 config.json 时默认双开
      assert.deepEqual(getFlagDefaults(root), { collect: true, inject: true });
      assert.equal(collectAllowed(root, 's-new'), true);
      assert.equal(injectAllowed(root, 's-new'), true);

      // config.json 改为默认双关（按需开启模式）
      writeFileSync(
        join(root, 'config.json'),
        JSON.stringify({ sessionFlags: { defaultCollect: false, defaultInject: false } }, null, 2),
        'utf8',
      );
      assert.deepEqual(getFlagDefaults(root), { collect: false, inject: false });
      assert.equal(collectAllowed(root, 's-new'), false);
      assert.equal(injectAllowed(root, 's-new'), false);

      // 单会话按需打开注入、保持采集关
      const res = setSession(root, 's-new', { inject: true });
      assert.equal(res.ok, true);
      assert.equal(injectAllowed(root, 's-new'), true);
      assert.equal(collectAllowed(root, 's-new'), false);
      assert.equal(listSessions(root).length, 1);

      // 清除后恢复库默认（双关）
      const clr = clearSession(root, 's-new');
      assert.equal(clr.ok, true);
      assert.equal(injectAllowed(root, 's-new'), false);
      assert.equal(readSession(root, 's-new').known, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P3-3：bin/mem-mcp.mjs 接通 memorycore_session_flags 并真实闸住读写', async () => {
    const root = makeTempRoot();
    try {
      writeFileSync(join(root, '00-永久.md'), '# 永久档\n- 我是独立测试鱼\n', 'utf8');
      writeNode(root, { text: '项目的部署端口定在 9091', kind: 'work', tags: ['端口'] });

      const child = spawn(process.execPath, [MEM_MCP, '--dir', root], { stdio: ['pipe', 'pipe', 'pipe'] });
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

      await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      const listed = await rpc('tools/list', {});
      assert.ok(listed.result.tools.some((t) => t.name === 'memorycore_session_flags'));

      // 关掉 mcp-s1 的采集与注入
      const setRes = await rpc('tools/call', {
        name: 'memorycore_session_flags',
        arguments: { action: 'set', sessionId: 'mcp-s1', collect: false, inject: false },
      });
      assert.ok(!setRes.result.isError);

      // 注入已关 → persona_context 与 recall 都返回已关闭提示且不含记忆正文
      const ctxOff = await rpc('tools/call', {
        name: 'memorycore_persona_context',
        arguments: { query: '部署端口是多少', sessionId: 'mcp-s1' },
      });
      assert.match(ctxOff.result.content[0].text, /注入.*已关闭/);
      assert.doesNotMatch(ctxOff.result.content[0].text, /9091/);

      // 采集已关 → remember 拒写
      const remOff = await rpc('tools/call', {
        name: 'memorycore_remember',
        arguments: { text: '这一条不该被写入', sessionId: 'mcp-s1' },
      });
      assert.equal(remOff.result.isError, true);
      assert.match(remOff.result.content[0].text, /采集.*已关闭/);

      // 打开采集与注入后恢复正常
      await rpc('tools/call', {
        name: 'memorycore_session_flags',
        arguments: { action: 'set', sessionId: 'mcp-s1', collect: true, inject: true },
      });
      const ctxOn = await rpc('tools/call', {
        name: 'memorycore_persona_context',
        arguments: { query: '部署端口是多少', sessionId: 'mcp-s1' },
      });
      assert.match(ctxOn.result.content[0].text, /9091/);

      const remOn = await rpc('tools/call', {
        name: 'memorycore_remember',
        arguments: { text: '这条应该成功写入记忆核 8848', sessionId: 'mcp-s1' },
      });
      assert.ok(!remOn.result.isError);
      assert.match(remOn.result.content[0].text, /已写入/);

      child.stdin.end();
      await new Promise((r) => child.once('close', r));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P3-4：CLI mem flags set / get / list / clear 端到端闭环', () => {
    const root = makeTempRoot();
    try {
      const r1 = spawnSync(process.execPath, [MEM_CLI, 'flags', 'set', 'cli-s1', '--collect', 'off', '--inject', 'on', '--dir', root], { encoding: 'utf8' });
      assert.equal(r1.status, 0, r1.stderr);
      assert.equal(collectAllowed(root, 'cli-s1'), false);
      assert.equal(injectAllowed(root, 'cli-s1'), true);

      const r2 = spawnSync(process.execPath, [MEM_CLI, 'flags', 'list', '--json', '--dir', root], { encoding: 'utf8' });
      assert.equal(r2.status, 0);
      const parsed = JSON.parse(r2.stdout);
      assert.equal(parsed.sessions.length, 1);
      assert.equal(parsed.sessions[0].sessionId, 'cli-s1');

      const r3 = spawnSync(process.execPath, [MEM_CLI, 'flags', 'clear', 'cli-s1', '--dir', root], { encoding: 'utf8' });
      assert.equal(r3.status, 0);
      assert.equal(readSession(root, 'cli-s1').known, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P3-5 / P3-6 / P3-7：独立本地工作台直连模型、会话双开关、抽取入库与 Key 脱敏', async () => {
    const root = makeTempRoot();
    const sentPayloads = [];
    let mockMode = 'chat';
    const mockFetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      sentPayloads.push(body);
      const content = mockMode === 'extract'
        ? JSON.stringify({
            items: [{
              text: '用户把独立工作台的默认端口设为了 3737',
              kind: 'work',
              tags: ['studio', '端口'],
            }],
          })
        : '收到，部署端口 9091 我记着呢！';
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            model: body.model,
            choices: [{ message: { role: 'assistant', content } }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          });
        },
      };
    };

    const studio = createStudioServer({ root, host: '127.0.0.1', port: 0, fetchFn: mockFetch, watchDirs: [], autoSync: false });
    try {
      writeFileSync(join(root, '00-永久.md'), '# 永久档\n- 我是独立伙伴阿星\n', 'utf8');
      writeNode(root, { text: '服务的部署端口固定为 9091', kind: 'work', tags: ['端口'] });
      appendExemplar(root, { scene: '打招呼', user: '早呀', reply: '早，醒得挺早嘛', tags: ['test'] });
      // 模拟一个来自外部 DSH 的会话开关
      setSession(root, 'dsh-ext-001', { collect: false, inject: true });

      const info = await studio.start();
      const base = info.url;

      // 首页 HTML
      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.match(html, /MemoryCore Studio|memorycore Studio/);

      // 保存带密钥的模型档案并验证脱敏（P3-7）
      const pRes = await fetch(`${base}/api/providers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'mock-llm',
          name: 'Mock DeepSeek',
          baseUrl: 'http://mock.local/v1',
          model: 'mock-model',
          apiKey: 'sk-super-secret-1234567890',
        }),
      }).then((r) => r.json());
      assert.equal(pRes.ok, true);
      assert.equal(pRes.provider.hasKey, true);
      assert.doesNotMatch(JSON.stringify(pRes), /sk-super-secret-1234567890/);

      // 检查外部 DSH 会话可见（P3-6）
      const st0 = await fetch(`${base}/api/state`).then((r) => r.json());
      assert.ok(st0.externalSessions.some((x) => x.sessionId === 'dsh-ext-001' && x.collect === false && x.inject === true));

      // 新建会话（默认采开、注开）并对话
      const sRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: '测试直连', providerId: 'mock-llm' }),
      }).then((r) => r.json());
      const sid = sRes.session.id;

      const c1 = await fetch(`${base}/api/sessions/${sid}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '上次定的部署端口是多少？' }),
      }).then((r) => r.json());
      assert.equal(c1.ok, true);
      assert.equal(c1.injection.injected, true);
      assert.equal(c1.collected.allowed, true);
      assert.equal(c1.collected.rawUserOk, true);
      assert.equal(c1.collected.rawAsstOk, true);
      // 验证发给模型的 system 消息真的注入了永久档和 9091
      const sys1 = sentPayloads[0].messages.find((m) => m.role === 'system')?.content || '';
      assert.match(sys1, /【永久档】/);
      assert.match(sys1, /9091/);

      // 递归数 raw/ 下所有 .jsonl 行数（raw.mjs 按月份分目录落盘）
      const rawDir = join(root, 'raw');
      const countRawLines = (dir = rawDir) => {
        if (!existsSync(dir)) return 0;
        let n = 0;
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, ent.name);
          if (ent.isDirectory()) n += countRawLines(full);
          else if (ent.name.endsWith('.jsonl')) {
            n += readFileSync(full, 'utf8').trim().split('\n').filter(Boolean).length;
          }
        }
        return n;
      };
      const rawBefore = countRawLines();
      assert.equal(rawBefore, 2); // user + assistant

      // 关掉该会话的「注入」和「采集」再聊一轮
      await fetch(`${base}/api/flags`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, collect: false, inject: false }),
      });

      const c2 = await fetch(`${base}/api/sessions/${sid}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '再问一遍部署端口是多少？' }),
      }).then((r) => r.json());
      assert.equal(c2.ok, true);
      assert.equal(c2.injection.injected, false);
      assert.equal(c2.injection.reason, 'session-inject-off');
      assert.equal(c2.collected.allowed, false);
      // 裸连无 system 注入块
      const sys2 = sentPayloads[1].messages.find((m) => m.role === 'system')?.content || '';
      assert.equal(sys2, '');
      // raw 行数不增加
      assert.equal(countRawLines(), rawBefore);

      // 采集关时，手动记一条与一键抽取均应被拦截
      const remBlocked = await fetch(`${base}/api/memory/remember`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, text: '不该被录入的事实' }),
      });
      assert.equal(remBlocked.status, 403);

      const extBlocked = await fetch(`${base}/api/sessions/${sid}/extract`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providerId: 'mock-llm' }),
      });
      assert.equal(extBlocked.status, 400);

      // 重新开启采集并触发一键抽取 → 成功写入 nodes.jsonl
      await fetch(`${base}/api/flags`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, collect: true }),
      });
      mockMode = 'extract';
      const extOk = await fetch(`${base}/api/sessions/${sid}/extract`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providerId: 'mock-llm' }),
      }).then((r) => r.json());
      assert.equal(extOk.ok, true);
      assert.equal(extOk.written.length, 1);
      assert.ok(loadLibrary(root).live.some((n) => n.text.includes('3737')));
    } finally {
      await studio.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P3-8：自动发现 DSH(.zstd) / JSONL 会话、增量同步守采集开关、跨会话近期记忆联动与外部抽取', async () => {
    const root = makeTempRoot();
    const watchDir = mkdtempSync(join(tmpdir(), 'memorycore-watch-'));
    const mockFetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            model: body.model,
            choices: [{
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  items: [{ text: '外部 DSH 会话里决定下周上线本地模型网关', kind: 'work', tags: ['网关'] }],
                }),
              },
            }],
          });
        },
      };
    };
    const studio = createStudioServer({
      root,
      host: '127.0.0.1',
      port: 0,
      fetchFn: mockFetch,
      watchDirs: [watchDir],
      autoSync: false,
    });
    try {
      const nowMs = Date.now();
      // 1) 造一个真实格式的 DSH .zstd 会话（采集=开）
      const dshDir = join(watchDir, '--D-WorkSpace-demo-memorycore--', 'session-dsh-open');
      mkdirSync(dshDir, { recursive: true });
      const dshLines = [
        JSON.stringify({ type: 'session', id: 'session-dsh-open', cwd: 'D:/WorkSpace/demo/memorycore' }),
        JSON.stringify({ type: 'user/message', time: nowMs - 60_000, data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Current runtime context: should be ignored' }] } }),
        JSON.stringify({ type: 'user/message', time: nowMs - 50_000, data: { content: [{ type: 'text', text: '我们定一下下周上线本地模型网关的方案吧' }] } }),
        JSON.stringify({ type: 'assistant/message', time: nowMs - 40_000, data: { message: { content: [{ type: 'text', text: '好呀，先定 3738 端口统一转发 OpenAI 接口。' }] } } }),
      ].join('\n');
      writeFileSync(join(dshDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(dshLines, 'utf8')));

      // 2) 造一个采集=关的外部 JSONL 会话（绝不该被同步或跨会话泄露）
      setSession(root, 'secret-closed-session', { collect: false, inject: false });
      const secretLines = [
        JSON.stringify({ sessionId: 'secret-closed-session', role: 'user', text: '这是绝密私聊，不应该被同步或跨会话读到', ts: new Date(nowMs - 20_000).toISOString() }),
      ].join('\n');
      writeFileSync(join(watchDir, 'secret-closed-session.jsonl'), `${secretLines}\n`, 'utf8');

      // 自动发现
      const found = discoverExternalSessions(root, { watchDirs: [watchDir] });
      assert.equal(found.length, 2);
      const openMeta = found.find((x) => x.sessionId === 'session-dsh-open');
      assert.ok(openMeta);
      assert.equal(openMeta.source, 'dsh');
      assert.equal(openMeta.messageCount, 2); // 宿主 runtime-context 已被过滤

      const parsed = readExternalSessionMessages(openMeta.filePath);
      assert.equal(parsed.messages.length, 2);

      // 增量同步：open 写入 raw/，secret 被采集开关拦截
      const s1 = syncWatchedSessions(root, { watchDirs: [watchDir] });
      assert.equal(s1.syncedSessions, 1);
      assert.equal(s1.appendedTurns, 2);
      assert.equal(s1.skippedCollectOff, 1);

      // 二次同步（文件未变）→ 0 新增（幂等游标）
      const s2 = syncWatchedSessions(root, { watchDirs: [watchDir] });
      assert.equal(s2.appendedTurns, 0);
      assert.equal(s2.unchanged, 1);

      // 跨会话近期记忆联动：在另一个会话 B 召回时能看到 session-dsh-open，且绝不含 secret-closed-session
      const cross = recallRecentCrossSession(root, { currentSessionId: 'studio-other' });
      assert.match(cross.block, /【刚聊过·跨会话】/);
      assert.match(cross.block, /本地模型网关/);
      assert.doesNotMatch(cross.block, /绝密私聊/);

      // 在 session-dsh-open 自己里面召回时排除自身
      const selfCross = recallRecentCrossSession(root, { currentSessionId: 'session-dsh-open' });
      assert.equal(selfCross.block, '');

      // Studio HTTP 预览外部会话 + 一键抽取记忆入库
      const info = await studio.start();
      await fetch(`${info.url}/api/providers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'mock-ext', name: 'Mock', baseUrl: 'http://mock.local/v1', model: 'mock', apiKey: 'k' }),
      });
      const prevRes = await fetch(`${info.url}/api/external-sessions/session-dsh-open/messages`).then((r) => r.json());
      assert.equal(prevRes.ok, true);
      assert.equal(prevRes.session.messages.length, 2);

      const extRes = await fetch(`${info.url}/api/external-sessions/session-dsh-open/extract`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providerId: 'mock-ext' }),
      }).then((r) => r.json());
      assert.equal(extRes.ok, true);
      assert.equal(extRes.written.length, 1);
      assert.ok(loadLibrary(root).live.some((n) => n.text.includes('本地模型网关')));

      // CLI mem sync 端到端
      const cliSync = spawnSync(process.execPath, [MEM_CLI, 'sync', '--src', watchDir, '--dir', root, '--json'], { encoding: 'utf8' });
      assert.equal(cliSync.status, 0, cliSync.stderr);
      const cliJson = JSON.parse(cliSync.stdout);
      assert.equal(cliJson.scanned, 2);
    } finally {
      await studio.stop();
      rmSync(root, { recursive: true, force: true });
      rmSync(watchDir, { recursive: true, force: true });
    }
  });

  it('P3-9：回归守卫——无自定义 fetchFn 时一键对接 ModelHub、过滤非对话 JSONL、raw 兜底查看会话', async () => {
    const { createServer } = await import('node:http');
    const { appendRawTurn } = await import('../src/raw.mjs');
    const root = makeTempRoot();
    const watchDir = mkdtempSync(join(tmpdir(), 'memorycore-p39-watch-'));

    // 启动一个真实的本地 HTTP Mock ModelHub（验证 Studio 默认 globalThis.fetch 路径）
    const mockHub = createServer((req, res) => {
      if (req.url === '/api/catalog') {
        const addr = mockHub.address();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          gatewayUrl: `http://127.0.0.1:${addr.port}/v1`,
          aliases: [
            { id: 'chat-fast', name: '日常快聊', enabled: true },
            { id: 'qq-chat', name: 'QQ主聊', enabled: true },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockHub.listen(0, '127.0.0.1', r));
    const hubPort = mockHub.address().port;

    // 刻意不传 fetchFn，复现生产环境 mem-ui.mjs 启动路径
    const studio = createStudioServer({ root, host: '127.0.0.1', port: 0, watchDirs: [watchDir], autoSync: false });
    try {
      // 1) 放一个非对话型 jsonl（类似 outfits.jsonl）—— 必须被过滤，不污染列表
      writeFileSync(join(watchDir, 'outfits.jsonl'), '{"name":"hoodie","color":"blue"}\n', 'utf8');

      // 2) 放一个仅存在 memory/raw/ 的会话（不在 watchDir 中）
      setSession(root, 'raw-only-sid', { collect: true, inject: true });
      appendRawTurn(root, { sessionId: 'raw-only-sid', role: 'user', text: '在 raw 归档里的第一句提问', source: 'dsh-session' });
      appendRawTurn(root, { sessionId: 'raw-only-sid', role: 'assistant', text: '这是 raw 归档里的回复正文', source: 'dsh-session' });

      const info = await studio.start();

      // 验证非对话 jsonl 被过滤，且 raw-only-sid 出现在外部列表
      const st = await fetch(`${info.url}/api/state`).then((r) => r.json());
      assert.ok(!st.externalSessions.some((x) => x.sessionId === 'outfits'));
      assert.ok(st.externalSessions.some((x) => x.sessionId === 'raw-only-sid'));

      // 验证 raw 兜底可查看完整对话内容
      const msgRes = await fetch(`${info.url}/api/external-sessions/raw-only-sid/messages`).then((r) => r.json());
      assert.equal(msgRes.ok, true);
      assert.equal(msgRes.session.source, 'raw');
      assert.equal(msgRes.session.messages.length, 2);
      assert.match(msgRes.session.messages[0].content, /raw 归档里/);

      // 验证不传 fetchFn 时一键对接 ModelHub 正常 200 并写入别名档案
      const hubRes = await fetch(`${info.url}/api/providers/sync-modelhub`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hubUrl: `http://127.0.0.1:${hubPort}` }),
      }).then((r) => r.json());
      assert.equal(hubRes.ok, true);
      assert.deepEqual(hubRes.synced.sort(), ['modelhub-chat-fast', 'modelhub-qq-chat']);
    } finally {
      await studio.stop();
      await new Promise((r) => mockHub.close(r));
      rmSync(root, { recursive: true, force: true });
      rmSync(watchDir, { recursive: true, force: true });
    }
  });
});
