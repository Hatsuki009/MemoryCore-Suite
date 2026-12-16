// @ts-check

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { createFsActions, parseGitStatus } from '../src/fs-actions.mjs';
import { createHandoffStore } from '../src/handoff.mjs';
import { createOpenAIHand } from '../src/hands/openai-hand.mjs';
import { createCliHand } from '../src/hands/cli-hand.mjs';
import { createNativeAppHand } from '../src/hands/native-app-hand.mjs';
import { commitMemoryFeedback, recallMemoryContext } from '../src/memory-feedback.mjs';
import { createTaskPlanner } from '../src/planner.mjs';
import { createStrategyRouter } from '../src/router.mjs';
import { createRouterServer, createThoughtSplitter, parseAgentText } from '../src/server.mjs';
import { createSessionStore } from '../src/sessions.mjs';

const cleanups = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

// 本机动态端口从 1024 起，偶发落进 undici 的禁用端口列表（如 2049/6000/10080）。
const UNDICI_BAD_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179,
  389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601,
  636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/**
 * @param {string} prefix
 */
function tempDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * @param {string} id
 * @param {string} instruction
 */
function taskEnvelope(id, instruction) {
  return {
    taskId: id,
    instruction,
    sessionId: 'test',
    scope: 'default',
    preferredHand: 'auto',
    budgetTier: /** @type {const} */ ('fast'),
    dryRun: false,
  };
}

/**
 * @param {http.RequestListener} listener
 */
async function listen(listener) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const server = http.createServer(listener);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve(undefined);
      });
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    if (port > 0 && !UNDICI_BAD_PORTS.has(port)) {
      cleanups.push(() => new Promise((resolve) => {
        if (!server.listening) return resolve(undefined);
        server.close(() => resolve(undefined));
      }));
      return { server, port, url: `http://127.0.0.1:${port}` };
    }
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }
  throw new Error('未能分配到 undici 可用的测试端口');
}

/**
 * @param {Parameters<typeof createRouterServer>[0]} input
 */
async function startRouter(input) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const app = createRouterServer(input);
    const address = await app.start();
    if (address.port > 0 && !UNDICI_BAD_PORTS.has(address.port)) {
      cleanups.push(() => app.stop());
      return { app, address };
    }
    await app.stop();
  }
  throw new Error('未能分配到 undici 可用的测试端口');
}

/**
 * @param {string} url
 * @param {Record<string, any>} body
 */
async function postJson(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

/**
 * @param {string} raw
 */
function parseSse(raw) {
  const events = [];
  for (const block of String(raw).split('\n\n')) {
    if (!block || block.startsWith(':')) continue;
    let event = 'message';
    const data = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length > 0) events.push({ event, payload: JSON.parse(data.join('\n')) });
  }
  return events;
}

function hasGit() {
  try {
    return spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
  } catch {
    return false;
  }
}

/**
 * @param {string} dir
 * @param {string[]} args
 */
function git(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} 失败`);
  return result.stdout;
}

/**
 * @param {string} id
 * @param {'fast' | 'balanced' | 'deep'} costTier
 * @param {object} [options]
 */
function fakeHand(id, costTier, options = {}) {
  return {
    id,
    costTier,
    capabilities: ['chat'],
    async health() {
      return { ok: options.healthOk !== false, error: options.healthError || 'unhealthy' };
    },
    async execute(task) {
      if (options.error) throw new Error(options.error);
      if (options.hang) await new Promise(() => {});
      return {
        ok: options.executeOk !== false,
        output: `${id}:${task.instruction}`,
        artifacts: [],
        memorySuggestions: options.suggestions || [],
        error: options.executeError || 'failed',
      };
    },
  };
}

describe('strategy-router', () => {
  it('默认任务走快路径', async () => {
    const router = createStrategyRouter({
      hands: [fakeHand('fast-http', 'fast'), fakeHand('deep-http', 'deep')],
    });
    const result = await router.dispatch({ instruction: '帮我总结这一条消息', taskId: 't-fast' });
    assert.equal(result.ok, true);
    assert.equal(result.handId, 'fast-http');
    assert.equal(result.routeReason, 'default-fast-path');
    assert.equal(result.degraded, false);
    assert.deepEqual(result.fallbackChain, ['fast-http']);
  });

  it('复杂架构任务自动路由到 deep', async () => {
    const router = createStrategyRouter({
      hands: [fakeHand('fast-http', 'fast'), fakeHand('deep-http', 'deep')],
    });
    const result = await router.dispatch({
      instruction: '请分析这个多文件架构的改造方案和根因',
      taskId: 't-deep',
    });
    assert.equal(result.ok, true);
    assert.equal(result.handId, 'deep-http');
    assert.equal(result.routeReason, 'task-complexity-deep');
    assert.equal(result.degraded, false);
  });

  it('preferredHand 可显式覆盖自动路由', async () => {
    const router = createStrategyRouter({
      hands: [fakeHand('fast-http', 'fast'), fakeHand('deep-http', 'deep')],
    });
    const result = await router.dispatch({
      instruction: '普通总结',
      preferredHand: 'deep-http',
      taskId: 't-preferred',
    });
    assert.equal(result.ok, true);
    assert.equal(result.handId, 'deep-http');
    assert.equal(result.routeReason, 'preferred-hand');
  });

  it('深路径首选 hand 报错后降级到快手并标记 degraded', async () => {
    const router = createStrategyRouter({
      hands: [
        fakeHand('fast-http', 'fast'),
        fakeHand('deep-http', 'deep', { error: '上游断开' }),
      ],
    });
    const result = await router.dispatch({ instruction: '多文件架构深度推理', taskId: 't-fallback-deep' });
    assert.equal(result.ok, true);
    assert.equal(result.handId, 'fast-http');
    assert.equal(result.degraded, true);
    assert.deepEqual(result.fallbackChain, ['deep-http', 'fast-http']);
  });

  it('快路径首选失败时默认不升级到 deep', async () => {
    const router = createStrategyRouter({
      hands: [
        fakeHand('fast-http', 'fast', { error: '上游断开' }),
        fakeHand('deep-http', 'deep'),
      ],
    });
    const result = await router.dispatch({ instruction: '普通总结', taskId: 't-no-upgrade' });
    assert.equal(result.ok, false);
    assert.equal(result.handId, null);
    assert.deepEqual(result.fallbackChain, ['fast-http']);
  });

  it('显式允许时快路径失败可升级到 deep', async () => {
    const router = createStrategyRouter({
      hands: [
        fakeHand('fast-http', 'fast', { error: '上游断开' }),
        fakeHand('deep-http', 'deep'),
      ],
      allowFastFallbackToDeep: true,
    });
    const result = await router.dispatch({ instruction: '普通总结', taskId: 't-allow-upgrade' });
    assert.equal(result.ok, true);
    assert.equal(result.handId, 'deep-http');
    assert.equal(result.degraded, true);
    assert.deepEqual(result.fallbackChain, ['fast-http', 'deep-http']);
  });

  it('首选 hand 超时后自动降级', async () => {
    const router = createStrategyRouter({
      hands: [
        fakeHand('fast-http', 'fast', { hang: true }),
        fakeHand('deep-http', 'deep'),
      ],
      allowFastFallbackToDeep: true,
      executeTimeoutMs: 20,
    });
    const result = await router.dispatch({ instruction: '普通总结', taskId: 't-timeout' });
    assert.equal(result.ok, true);
    assert.equal(result.handId, 'deep-http');
    assert.equal(result.degraded, true);
  });

  it('cli-hand 正常执行标准输出', async () => {
    const cli = createCliHand({
      id: 'node-cli',
      costTier: 'fast',
      capabilities: ['code'],
      command: process.execPath,
      args: ['-e', 'process.stdout.write("cli-ok")'],
      timeoutMs: 1000,
    });
    const router = createStrategyRouter({ hands: [cli] });
    const result = await router.dispatch({ instruction: '触发 CLI', taskId: 't-cli-ok' });
    assert.equal(result.ok, true);
    assert.equal(result.handId, 'node-cli');
    assert.equal(result.output, 'cli-ok');
  });

  it('cli-hand 超时终止并触发路由降级', async () => {
    const cli = createCliHand({
      id: 'slow-cli',
      costTier: 'fast',
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000)'],
      timeoutMs: 40,
    });
    const router = createStrategyRouter({
      hands: [cli, fakeHand('deep-http', 'deep')],
      allowFastFallbackToDeep: true,
      executeTimeoutMs: 500,
    });
    const result = await router.dispatch({ instruction: '触发慢 CLI', taskId: 't-cli-timeout' });
    assert.equal(result.ok, true);
    assert.equal(result.handId, 'deep-http');
    assert.equal(result.degraded, true);
    assert.deepEqual(result.fallbackChain, ['slow-cli', 'deep-http']);
  });

  it('cli-hand 透传 cwd 到子进程工作目录', async () => {
    const dir = tempDir('strategy-router-cwd-');
    const cli = createCliHand({
      id: 'cwd-cli',
      costTier: 'fast',
      command: process.execPath,
      args: ['-e', 'process.stdout.write(process.cwd())'],
      timeoutMs: 3000,
    });
    const result = await cli.execute({ ...taskEnvelope('t-cwd', '打印工作目录'), cwd: dir });
    assert.equal(result.ok, true);
    assert.equal(path.resolve(String(result.output)), path.resolve(dir));
  });

  it('cli-hand 通过 onChunk 实时推送 stdout 片段', async () => {
    const cli = createCliHand({
      id: 'chunk-cli',
      costTier: 'fast',
      command: process.execPath,
      args: [
        '-e',
        'process.stdout.write("第一段"); setTimeout(() => process.stdout.write("第二段"), 80)',
      ],
      timeoutMs: 3000,
    });
    const chunks = [];
    const result = await cli.execute(taskEnvelope('t-chunk', '分段输出'), {
      onChunk: (text) => chunks.push(String(text)),
    });
    assert.equal(result.ok, true);
    assert.equal(result.output, '第一段第二段');
    assert.ok(chunks.length >= 2, `期望至少 2 个流式片段，实际 ${chunks.length}`);
    assert.equal(chunks.join(''), '第一段第二段');
  });

  it('cli-hand 安全调用 Windows .cmd 且参数不可注入', { skip: process.platform !== 'win32' }, async () => {
    const dir = tempDir('strategy-router-cmd-');
    const shimDir = path.join(dir, 'dir (x86)', 'a b');
    mkdirSync(shimDir, { recursive: true });
    writeFileSync(
      path.join(shimDir, 'printer.js'),
      'process.stdout.write(JSON.stringify(process.argv.slice(2)))',
      'utf8',
    );
    const shim = path.join(shimDir, 'shim.cmd');
    writeFileSync(shim, '@ECHO off\r\nnode "%~dp0printer.js" %*\r\n', 'utf8');
    const cli = createCliHand({
      id: 'cmd-cli',
      costTier: 'fast',
      command: shim,
      timeoutMs: 5000,
    });
    const payload = 'a & echo INJECTED & "x"';
    const result = await cli.execute(taskEnvelope('t-cmd', payload));
    assert.equal(result.ok, true);
    assert.deepEqual(JSON.parse(String(result.output)), [payload]);
    assert.doesNotMatch(String(result.output), /INJECTED\r?\n/);
  });

  it('bin 暴露 codex-cli 与 qoder-cli 的原生参数形态', async () => {
    const { createNativeCliHands } = await import('../bin/strategy-router.mjs');
    const hands = createNativeCliHands({ nativeTimeoutMs: 1000, native: true });
    const codex = hands.find((hand) => hand.id === 'codex-cli');
    const qoder = hands.find((hand) => hand.id === 'qoder-cli');
    assert.ok(codex, '缺少 codex-cli');
    assert.ok(qoder, '缺少 qoder-cli');
    const cwd = 'C:\\work\\demo';
    assert.deepEqual(
      codex.buildArgs({ ...taskEnvelope('t-codex', '修复 bug'), cwd }, { cwd }),
      ['exec', '--skip-git-repo-check', '-s', 'workspace-write', '-C', cwd, '修复 bug'],
    );
    assert.deepEqual(
      qoder.buildArgs({ ...taskEnvelope('t-qoder', '修复 bug'), cwd }, { cwd }),
      ['-p', '-w', cwd, '修复 bug'],
    );
  });

  it('高纯度结论回流 memory-core，不可达时静默降级', async () => {
    const received = [];
    const organ = await listen(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: 'n-test' }));
    });
    const ok = await commitMemoryFeedback({
      organUrl: organ.url,
      sessionId: 's1',
      suggestions: [
        '最终结论：迁移必须先灰度再全量，回滚窗口保持三十秒。',
        '临时日志：正在重试',
        'ok',
        { text: '低纯度猜测，不应写入记忆。', purity: 0.2 },
      ],
    });
    assert.deepEqual({ attempted: ok.attempted, written: ok.written }, { attempted: 1, written: 1 });
    assert.equal(received.length, 1);
    assert.match(received[0].text, /^最终结论/);
    assert.equal(received[0].scope, 'workspace');

    const unreachable = await commitMemoryFeedback({
      organUrl: 'http://127.0.0.1:1',
      sessionId: 's1',
      timeoutMs: 50,
      suggestions: ['最终结论：这是一条应该静默失败的稳定结论。'],
    });
    assert.deepEqual({ attempted: unreachable.attempted, written: unreachable.written }, { attempted: 1, written: 0 });
  });

  it('会话存储支持增删改查并持久化到 JSON', () => {
    const root = tempDir('strategy-router-sessions-');
    const store = createSessionStore({ root });
    const created = store.create({ cwd: 'C:\\work\\a' });
    assert.equal(created.title, '新会话');

    const autoSession = store.create({});
    store.append(autoSession.id, { role: 'user', text: '帮我把 strategy-router 的会话面板做出来' });
    assert.equal(store.get(autoSession.id).title, '帮我把 strategy-router 的会话面板做出来'.slice(0, 24));
    store.remove(autoSession.id);

    store.rename(created.id, '重构任务');
    store.update(created.id, { cwd: 'C:\\work\\b' });
    store.append(created.id, {
      role: 'user',
      text: '帮我把这个模块改成流式',
      attachments: ['C:\\work\\b\\spec.md'],
    });
    store.append(created.id, {
      role: 'assistant',
      content: '已完成',
      thought: '先读代码，再改接口',
      artifacts: ['C:\\work\\b\\a.mjs', 'C:\\work\\b\\a.mjs'],
      handId: 'codex-cli',
      latencyMs: 1234,
      degraded: false,
    });
    const second = store.create({ title: '第二会话', cwd: 'D:\\x' });
    store.setActive(created.id);
    assert.equal(store.snapshot().activeId, created.id);
    assert.equal(store.snapshot().sessions.length, 2);

    const stateFile = path.join(root, 'state', 'ui-sessions.json');
    assert.equal(existsSync(stateFile), true);
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(raw.sessions.length, 2);
    assert.equal(raw.activeId, created.id);

    const reloaded = createSessionStore({ root });
    const session = reloaded.get(created.id);
    assert.equal(session.title, '重构任务');
    assert.equal(session.cwd, 'C:\\work\\b');
    assert.equal(session.messages.length, 2);
    assert.deepEqual(session.messages[1].artifacts, ['C:\\work\\b\\a.mjs']);
    assert.equal(session.messages[1].handId, 'codex-cli');
    assert.equal(reloaded.snapshot().sessions.length, 2);

    reloaded.remove(second.id);
    assert.equal(reloaded.snapshot().sessions.length, 1);
    assert.throws(() => reloaded.remove('missing-id'), /会话不存在/);
  });

  it('思考与正文解析支持标签、段落头与跨 chunk 标签', () => {
    const tagged = parseAgentText('<thinking>先读路由层\n再看接口</thinking>最终答复如下');
    assert.equal(tagged.thought, '先读路由层\n再看接口');
    assert.equal(tagged.content, '最终答复如下');

    const headed = parseAgentText('思考：先确认端口占用\n\n最终答复：链路正常');
    assert.equal(headed.thought, '先确认端口占用');
    assert.equal(headed.content, '最终答复：链路正常');

    const plain = parseAgentText('只有正文，没有任何思考标记');
    assert.equal(plain.thought, '');
    assert.equal(plain.content, '只有正文，没有任何思考标记');

    const splitter = createThoughtSplitter();
    const segments = [];
    for (const chunk of ['<thin', 'king>内部推理', '</thinking>', '最终']) {
      segments.push(...splitter.feed(chunk));
    }
    segments.push(...splitter.flush());
    assert.deepEqual(
      segments.map((segment) => `${segment.kind}:${segment.text}`),
      ['thought:内部推理', 'content:最终'],
    );
  });

  it('parseGitStatus 过滤删除项并按绝对路径去重', () => {
    const cwd = path.join(os.tmpdir(), 'strategy-router-parse-repo');
    const text = [
      ' M src/a.mjs',
      '?? notes/new file.md',
      'R  old.mjs -> new.mjs',
      'D  gone.mjs',
      ' D deleted2.mjs',
      'A  added.mjs',
      '?? "quoted name.mjs"',
    ].join('\n');
    const files = parseGitStatus(text, cwd);
    assert.deepEqual(
      files.map((file) => path.relative(cwd, file)),
      ['added.mjs', 'new.mjs', path.join('notes', 'new file.md'), 'quoted name.mjs', path.join('src', 'a.mjs')],
    );
  });

  it('collectArtifacts 真实仓库采集变更并排除删除项', { skip: !hasGit() }, async () => {
    const dir = tempDir('strategy-router-git-');
    git(dir, ['init', '-q']);
    writeFileSync(path.join(dir, 'a.txt'), 'a', 'utf8');
    writeFileSync(path.join(dir, 'b.txt'), 'b', 'utf8');
    git(dir, ['add', '.']);
    git(dir, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init']);
    writeFileSync(path.join(dir, 'a.txt'), 'changed', 'utf8');
    writeFileSync(path.join(dir, 'c.txt'), 'new', 'utf8');
    rmSync(path.join(dir, 'b.txt'));

    const actions = createFsActions();
    const files = await actions.collectArtifacts(dir);
    assert.deepEqual(files.map((file) => path.basename(file)).sort(), ['a.txt', 'c.txt']);
    assert.deepEqual(await actions.collectArtifacts(path.join(dir, 'missing-dir')), []);
  });

  it('POST /api/v1/dispatch 端到端贯通 OpenAI hand 与记忆回流', async () => {
    const requests = [];
    const feedback = [];
    const openai = await listen(async (req, res) => {
      requests.push({ method: req.method, url: req.url });
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: `完成：${body.messages[0].content}` } }],
          memory_suggestions: ['最终结论：策略路由端到端链路已验证可用。'],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const organ = await listen(async (req, res) => {
      assert.equal(req.url, '/api/v1/organ/remember');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      feedback.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: 'n-e2e' }));
    });

    const fast = createOpenAIHand({
      id: 'fast-http',
      costTier: 'fast',
      baseUrl: `${openai.url}/v1`,
      model: 'mock-model',
      timeoutMs: 1000,
    });
    const deep = createOpenAIHand({
      id: 'deep-http',
      costTier: 'deep',
      baseUrl: `${openai.url}/v1`,
      model: 'mock-model',
      timeoutMs: 1000,
    });
    const router = createStrategyRouter({
      hands: [fast, deep],
      memoryFeedback: ({ suggestions, sessionId, task }) => commitMemoryFeedback({
        organUrl: organ.url,
        suggestions,
        sessionId,
        taskId: task.taskId,
      }),
    });
    const { address } = await startRouter({ router, port: 0, stateRoot: tempDir('strategy-router-e2e-') });

    const health = await fetch(`${address.url}/health`).then((res) => res.json());
    assert.equal(health.ok, true);
    assert.equal(health.version, '0.4.0');
    const page = await fetch(`${address.url}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') || '', /^text\/html/);
    const html = await page.text();
    assert.match(html, /策略路由器/);
    assert.match(html, /交付成果/);
    assert.match(html, /dispatch\/stream/);
    const hands = await fetch(`${address.url}/api/v1/hands`).then((res) => res.json());
    assert.deepEqual(hands.hands.map((hand) => hand.id), ['fast-http', 'deep-http']);

    const response = await fetch(`${address.url}/api/v1/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        taskId: 't-e2e',
        instruction: '普通总结',
        sessionId: 's-e2e',
        preferredHand: 'auto',
        budgetTier: 'fast',
      }),
    });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.ok, true);
    assert.equal(result.handId, 'fast-http');
    assert.match(result.output, /^完成：/);
    assert.deepEqual(result.memoryFeedback, { attempted: 1, written: 1 });
    assert.equal(requests.some((row) => row.url === '/v1/models'), true);
    assert.equal(requests.some((row) => row.url === '/v1/chat/completions'), true);
    assert.equal(feedback.length, 1);
    assert.equal(feedback[0].organ, 'strategy-router');
  });

  it('/api/v1/sessions 端到端支持新建/切换/重命名/追加/删除', async () => {
    const root = tempDir('strategy-router-sess-http-');
    const router = createStrategyRouter({ hands: [fakeHand('fast-http', 'fast')] });
    const { address } = await startRouter({ router, port: 0, stateRoot: root });
    const base = `${address.url}/api/v1/sessions`;

    const initial = await fetch(base).then((res) => res.json());
    assert.equal(initial.ok, true);
    assert.deepEqual(initial.sessions, []);

    const created = await postJson(base, { action: 'create', cwd: 'Z:\\tmp' });
    assert.equal(created.status, 200);
    const id = created.body.session.id;
    assert.equal(created.body.activeId, id);

    const appended = await postJson(base, {
      action: 'append',
      id,
      message: { role: 'user', text: '整理接口', attachments: ['Z:\\tmp\\a.md'] },
    });
    assert.equal(appended.body.session.messages.length, 1);
    assert.deepEqual(appended.body.session.messages[0].attachments, ['Z:\\tmp\\a.md']);

    const renamed = await postJson(base, { action: 'rename', id, title: '接口整理' });
    assert.equal(renamed.body.session.title, '接口整理');

    const second = await postJson(base, { action: 'create', title: '第二会话' });
    const activated = await postJson(base, { action: 'activate', id });
    assert.equal(activated.body.activeId, id);

    const detail = await fetch(`${base}?id=${encodeURIComponent(id)}`).then((res) => res.json());
    assert.equal(detail.session.id, id);
    assert.equal(detail.session.cwd, 'Z:\\tmp');

    const list = await fetch(base).then((res) => res.json());
    assert.equal(list.sessions.length, 2);
    assert.equal(list.sessions.find((row) => row.id === id).messageCount, 1);

    const missing = await fetch(`${base}?id=missing-id`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).ok, false);

    const deleted = await fetch(`${base}?id=${encodeURIComponent(second.body.session.id)}`, { method: 'DELETE' });
    const deletedBody = await deleted.json();
    assert.equal(deletedBody.sessions.length, 1);
    assert.equal(deletedBody.activeId, id);

    const stateFile = path.join(root, 'state', 'ui-sessions.json');
    assert.equal(existsSync(stateFile), true);
    assert.match(readFileSync(stateFile, 'utf8'), new RegExp(id));
  });

  it('文件动作接口可注入，不弹真实窗口', async () => {
    const calls = [];
    const fsActions = {
      openPath(target) {
        calls.push(['open', target]);
        return { ok: true, path: target };
      },
      revealPath(target) {
        calls.push(['reveal', target]);
        return { ok: true, path: target };
      },
      async pickLocalFiles(options) {
        calls.push(['pick', options.multiple]);
        return { ok: true, files: [path.join(os.tmpdir(), 'picked.txt')] };
      },
      async collectArtifacts() {
        return [];
      },
    };
    const router = createStrategyRouter({ hands: [fakeHand('fast-http', 'fast')] });
    const { address } = await startRouter({
      router,
      port: 0,
      stateRoot: tempDir('strategy-router-fs-'),
      fsActions,
    });
    const target = path.join(os.tmpdir(), 'demo file.txt');

    const opened = await postJson(`${address.url}/api/v1/fs/open`, { path: target });
    assert.equal(opened.status, 200);
    const revealed = await postJson(`${address.url}/api/v1/fs/reveal`, { path: target });
    assert.equal(revealed.status, 200);
    const picked = await postJson(`${address.url}/api/v1/fs/pick`, { multiple: true });
    assert.equal(picked.status, 200);
    assert.deepEqual(picked.body.files, [path.join(os.tmpdir(), 'picked.txt')]);
    assert.deepEqual(calls, [
      ['open', target],
      ['reveal', target],
      ['pick', true],
    ]);
  });

  it('POST /api/v1/dispatch/stream 推送 thought/content 并在 done 附带 artifacts', async () => {
    const artifact = path.join(os.tmpdir(), 'strategy-router-artifact.mjs');
    const fsActions = {
      openPath: (target) => ({ ok: true, path: target }),
      revealPath: (target) => ({ ok: true, path: target }),
      pickLocalFiles: async () => ({ ok: true, files: [] }),
      collectArtifacts: async () => [artifact],
    };
    const cli = createCliHand({
      id: 'stream-cli',
      costTier: 'fast',
      command: process.execPath,
      args: [
        '-e',
        'process.stdout.write("<thinking>先读配置"); setTimeout(() => { process.stdout.write("再改接口</thinking>最终答复如下"); }, 80)',
      ],
      timeoutMs: 5000,
    });
    const router = createStrategyRouter({ hands: [cli] });
    const { address } = await startRouter({
      router,
      port: 0,
      stateRoot: tempDir('strategy-router-sse-'),
      fsActions,
    });

    const response = await fetch(`${address.url}/api/v1/dispatch/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        instruction: '流式输出',
        preferredHand: 'stream-cli',
        budgetTier: 'fast',
        cwd: os.tmpdir(),
      }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /^text\/event-stream/);
    const events = parseSse(await response.text());

    const thoughts = events.filter((item) => item.event === 'thought').map((item) => item.payload.text);
    const contents = events.filter((item) => item.event === 'content').map((item) => item.payload.text);
    const done = events.find((item) => item.event === 'done');
    assert.equal(thoughts.join(''), '先读配置再改接口');
    assert.equal(contents.join(''), '最终答复如下');
    assert.ok(done, '缺少 done 事件');
    assert.equal(done.payload.ok, true);
    assert.equal(done.payload.handId, 'stream-cli');
    assert.equal(done.payload.output, '<thinking>先读配置再改接口</thinking>最终答复如下');
    assert.equal(done.payload.thought, '先读配置再改接口');
    assert.equal(done.payload.content, '最终答复如下');
    assert.deepEqual(done.payload.artifacts, [artifact]);
    assert.equal(typeof done.payload.latencyMs, 'number');
  });

  it('规划大脑：简单问答直走快路径，零规划请求开销', async () => {
    let plannerCalled = 0;
    const planner = createTaskPlanner({
      plannerFn: async () => {
        plannerCalled += 1;
        return null;
      },
    });
    const router = createStrategyRouter({
      hands: [fakeHand('fast-http', 'fast'), fakeHand('deep-http', 'deep')],
      planner,
    });
    const result = await router.dispatch({ instruction: '帮我起草一句会议开场白', taskId: 't-plan-fast' });
    assert.equal(result.ok, true);
    assert.equal(plannerCalled, 0);
    assert.equal(result.handId, 'fast-http');
    assert.equal(result.plan?.mode, 'fast-direct');
    assert.equal(result.degraded, false);
  });

  it('规划大脑：复杂工程任务结合记忆背景自动拆解多步并按强项派发', async () => {
    const receivedContext = [];
    const planner = createTaskPlanner({
      plannerFn: async ({ task, memoryContext }) => {
        receivedContext.push({ instruction: task.instruction, memoryContext });
        return {
          summary: '先架构评审再编码落地',
          steps: [
            { id: 'step-1', title: '方案设计', handId: 'deep-http', budgetTier: 'deep', instruction: '梳理模块接口边界' },
            { id: 'step-2', title: '代码实现', handId: 'codex-cli', budgetTier: 'deep', instruction: '按方案修改代码并验证' },
          ],
        };
      },
    });
    const router = createStrategyRouter({
      hands: [
        fakeHand('fast-http', 'fast'),
        fakeHand('deep-http', 'deep'),
        fakeHand('codex-cli', 'deep'),
      ],
      planner,
      memoryRecall: async () => ({
        ok: true,
        items: [{ id: 'm1', kind: 'work', text: '项目约束：保持零外部 npm 依赖' }],
        summary: '- [work] 项目约束：保持零外部 npm 依赖',
      }),
    });
    const result = await router.dispatch({
      instruction: '先梳理多文件架构边界，再修改代码实现并验证',
      taskId: 't-plan-multi',
    });
    assert.equal(result.ok, true);
    assert.equal(result.plan?.mode, 'planned');
    assert.equal(result.stepResults?.length, 2);
    assert.equal(result.stepResults?.[0].handId, 'deep-http');
    assert.equal(result.stepResults?.[1].handId, 'codex-cli');
    assert.match(result.output, /方案设计/);
    assert.match(result.output, /代码实现/);
    assert.equal(receivedContext.length, 1);
    assert.match(receivedContext[0].memoryContext, /零外部 npm 依赖/);
  });

  it('规划大脑：规划服务异常或返回非法 JSON 时自动降级单路执行', async () => {
    const brokenPlanner = createTaskPlanner({
      plannerFn: async () => '这不是合法JSON',
    });
    const router = createStrategyRouter({
      hands: [fakeHand('fast-http', 'fast'), fakeHand('deep-http', 'deep')],
      planner: brokenPlanner,
    });
    const result = await router.dispatch({
      instruction: '请做一次多文件架构深度重构分析',
      taskId: 't-plan-fallback',
    });
    assert.equal(result.ok, true);
    assert.equal(result.handId, 'deep-http');
    assert.equal(result.plan?.mode, 'single-fallback');
    assert.equal(result.degraded, true);
    assert.match(result.output, /请做一次多文件架构深度重构分析/);
  });

  it('任务信箱持久化 task/status/result，支持 afterSeq 断线增量拉取与回执确认', () => {
    const root = tempDir('strategy-router-handoff-');
    const store = createHandoffStore({ root });
    const created = store.createTask({
      taskId: 'tsk-mailbox-01',
      sessionId: 'sess-mobile',
      instruction: '生成交付报告并汇总结论',
      cwd: root,
    });
    assert.equal(existsSync(created.files.taskFile), true);
    assert.equal(existsSync(created.files.statusFile), true);

    store.appendEvent('tsk-mailbox-01', { state: 'planning', type: 'planning', message: '后台规划中' });
    const ev3 = store.appendEvent('tsk-mailbox-01', { state: 'running', type: 'hand-selected', handId: 'codex-cli', message: '已派发 codex-cli' });
    assert.equal(ev3.event.seq, 3);

    const delta = store.getTask('tsk-mailbox-01', { afterSeq: 2 });
    assert.ok(delta);
    assert.equal(delta.events.length, 1);
    assert.equal(delta.events[0].seq, 3);
    assert.equal(delta.nextSeq, 3);

    store.completeTask('tsk-mailbox-01', {
      ok: true,
      awaitingAck: true,
      handId: 'workbuddy-app',
      output: '等待桌面端回执',
      artifacts: [path.join(root, 'report.md')],
    });
    assert.equal(existsSync(created.files.resultFile), true);
    assert.equal(store.getTask('tsk-mailbox-01')?.status?.state, 'waiting_ack');

    const acked = store.ackTask('tsk-mailbox-01', {
      ok: true,
      output: '桌面端已完成报告生成',
      artifacts: [path.join(root, 'report.md')],
    });
    assert.equal(acked.ok, true);
    assert.equal(store.getTask('tsk-mailbox-01')?.status?.state, 'completed');
    assert.deepEqual(store.getTask('tsk-mailbox-01')?.mobileSummary.artifactNames, ['report.md']);
    assert.equal(store.listTasks({ sessionId: 'sess-mobile' }).length, 1);
  });

  it('桌面原生客户端驱动支持无注入钩子优雅降级与自动注入钩子双模式', async () => {
    const root = tempDir('strategy-router-native-app-');
    const handoffStore = createHandoffStore({ root });
    const launched = [];
    const copied = [];

    const fallbackHand = createNativeAppHand({
      id: 'workbuddy-app',
      appName: 'WorkBuddy',
      launchCommand: 'workbuddy.exe',
      launchArgs: ['--activate'],
      handoffStore,
      launcher: (cmd, args) => launched.push({ cmd, args }),
      clipboardWriter: async (text) => {
        copied.push(text);
        return true;
      },
    });
    assert.equal((await fallbackHand.health()).ok, true);
    const degradedRes = await fallbackHand.execute(taskEnvelope('t-wb-1', '请帮我整理这周的产品评审纪要'), { cwd: root });
    assert.equal(degradedRes.ok, true);
    assert.equal(degradedRes.degraded, true);
    assert.equal(degradedRes.awaitingAck, true);
    assert.equal(launched.length, 1);
    assert.equal(launched[0].cmd, 'workbuddy.exe');
    assert.equal(copied.length, 1);
    assert.match(copied[0], /请帮我整理这周的产品评审纪要/);
    assert.equal(handoffStore.getTask('t-wb-1')?.status?.state, 'waiting_ack');

    const hookedHand = createNativeAppHand({
      id: 'antigravity-app',
      appName: 'Antigravity',
      launchCommand: 'antigravity.exe',
      launcher: () => {},
      injectHook: async (task) => ({
        ok: true,
        output: `自动注入完成：${task.instruction}`,
        artifacts: [],
        memorySuggestions: [],
      }),
    });
    const hookedRes = await hookedHand.execute(taskEnvelope('t-ag-1', '执行自动化构建'));
    assert.equal(hookedRes.ok, true);
    assert.equal(hookedRes.output, '自动注入完成：执行自动化构建');
  });

  it('全链路记忆联动：任务前静默召回与收口自动过滤噪声并回流结论产物', async () => {
    const recallCalls = [];
    const rememberCalls = [];
    const organ = await listen(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (req.url === '/api/v1/organ/recall') {
        recallCalls.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          items: [{ id: 'n1', kind: 'work', text: '桌面工作台采用三栏极简布局', score: 0.91 }],
        }));
        return;
      }
      if (req.url === '/api/v1/organ/remember') {
        rememberCalls.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, id: 'n2' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const recalled = await recallMemoryContext({ organUrl: organ.url, query: '工作台布局' });
    assert.equal(recalled.ok, true);
    assert.equal(recalled.items.length, 1);
    assert.match(recalled.summary, /三栏极简布局/);
    assert.equal(recallCalls[0].fidelity, 'essence');

    const unreachableRecall = await recallMemoryContext({ organUrl: 'http://127.0.0.1:1', query: '测试', timeoutMs: 50 });
    assert.equal(unreachableRecall.ok, false);
    assert.deepEqual(unreachableRecall.items, []);

    const committed = await commitMemoryFeedback({
      organUrl: organ.url,
      sessionId: 's-full',
      taskId: 't-full',
      suggestions: [],
      instruction: '升级工作台接口',
      output: '<thinking>临时日志：正在调试</thinking>\n最终结论：工作台鉴权与任务信箱已全部贯通并验证通过。',
      artifacts: [path.join(os.tmpdir(), 'handoff.mjs')],
      handId: 'codex-cli',
    });
    assert.equal(committed.written, 2);
    assert.equal(rememberCalls.length, 2);
    assert.match(rememberCalls[0].text, /最终结论/);
    assert.match(rememberCalls[1].text, /handoff\.mjs/);
  });

  it('跨端远程接入鉴权与持久化任务信箱接口端到端贯通', async () => {
    const root = tempDir('strategy-router-auth-');
    const router = createStrategyRouter({ hands: [fakeHand('fast-http', 'fast')] });
    const token = 'test-secret-bearer-token-v040';
    const { address } = await startRouter({
      router,
      port: 0,
      stateRoot: root,
      accessToken: token,
    });

    const health = await fetch(`${address.url}/health`).then((res) => res.json());
    assert.equal(health.ok, true);
    assert.equal(health.authRequired, true);

    const noAuth = await fetch(`${address.url}/api/v1/hands`);
    assert.equal(noAuth.status, 401);

    const wrongAuth = await fetch(`${address.url}/api/v1/hands`, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrongAuth.status, 401);

    const okHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    };
    const authedHands = await fetch(`${address.url}/api/v1/hands`, { headers: okHeaders });
    assert.equal(authedHands.status, 200);

    const dispatched = await fetch(`${address.url}/api/v1/dispatch`, {
      method: 'POST',
      headers: okHeaders,
      body: JSON.stringify({
        taskId: 'tsk-remote-01',
        sessionId: 'mobile-s1',
        instruction: '生成今日摘要',
      }),
    });
    assert.equal(dispatched.status, 200);
    const dispatchBody = await dispatched.json();
    assert.equal(dispatchBody.ok, true);

    const listRes = await fetch(`${address.url}/api/v1/tasks?sessionId=mobile-s1`, { headers: okHeaders });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.tasks.length, 1);
    assert.equal(listBody.tasks[0].taskId, 'tsk-remote-01');

    const detailRes = await fetch(`${address.url}/api/v1/tasks/tsk-remote-01?afterSeq=1`, { headers: okHeaders });
    assert.equal(detailRes.status, 200);
    const detailBody = await detailRes.json();
    assert.equal(detailBody.ok, true);
    assert.equal(detailBody.result.ok, true);
    assert.ok(detailBody.events.length >= 1);

    const ackRes = await fetch(`${address.url}/api/v1/tasks/tsk-remote-01/ack`, {
      method: 'POST',
      headers: okHeaders,
      body: JSON.stringify({ ok: true, output: '手机端已确认' }),
    });
    assert.equal(ackRes.status, 200);
    const ackBody = await ackRes.json();
    assert.equal(ackBody.result.content, '手机端已确认');
  });
});
