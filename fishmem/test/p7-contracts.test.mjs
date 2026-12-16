// test/p7-contracts.test.mjs —— P7 短板补齐（代理自动蒸馏 + SSE 分块边界 + 年份硬标识修复 + Obsidian 视图 + MCP 连通自检）
//
// 涵盖：
//   P7-1：src/proxy.mjs 旁路自动攒批蒸馏抽取（满 N 轮静默抽取写 nodes.jsonl + 策略闸拦凭证 + 关采集零抽取 + Key 零落盘）
//   P7-2：src/proxy.mjs 碎片化 SSE 多字节分块透传回归 + bin/mem-proxy.mjs 自动抽取参数与 MEMORYCORE_DIR
//   P7-3：src/text.mjs 年份数字（2023年 / 2026-03）不再被误判为端口号硬标识，避免 missing-hard 误杀
//   P7-4：src/export-md.mjs + CLI `mem export-md` 只读导出 Obsidian 友好 Markdown 视图（零改动源 JSONL）
//   P7-5：src/connect.mjs + CLI `mem connect --check` 端到端 MCP 子进程握手自检
//
// 纪律：全程只在系统临时目录（mkdtempSync）运行，绝不触碰真实 memory/。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createMemoryProxy } from '../src/proxy.mjs';
import { loadLibrary, writeNode, markDead } from '../src/store.mjs';
import { setSession } from '../src/session-flags.mjs';
import { searchRaw } from '../src/raw.mjs';
import { extractHardTokens } from '../src/text.mjs';
import { retrieve } from '../src/retrieve.mjs';
import { mergeConfig } from '../src/config.mjs';
import { savePersona } from '../src/personas.mjs';

const HERE = resolve(fileURLToPath(import.meta.url), '..');
const REPO = resolve(HERE, '..');
const MEM_CLI = join(REPO, 'bin', 'mem.mjs');
const MEM_PROXY = join(REPO, 'bin', 'mem-proxy.mjs');
const toUrl = (p) => `file:///${p.replace(/\\/g, '/')}`;

function makeTempRoot(prefix = 'memorycore-p7-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, 'nodes'), { recursive: true });
  return dir;
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return predicate();
}

describe('P7 契约：代理无感自动蒸馏 + 年份硬标识修复 + Obsidian 视图 + MCP 连通自检', () => {
  it('P7-1：src/proxy.mjs 旁路自动攒批蒸馏（满 N 轮静默入库 + 策略闸防凭证 + 关采集零抽取 + Key 零落盘）', async () => {
    const root = makeTempRoot();
    savePersona(root, { id: 'coder', name: '代码搭子', userTitle: '开发者', assistantTitle: '搭子' });

    const upstreamCalls = [];
    const mockFetch = async (url, init) => {
      const headers = Object.fromEntries(new Headers(init?.headers || {}).entries());
      const body = JSON.parse(init.body);
      upstreamCalls.push({ url: String(url), headers, body });

      // 识别后台自动抽取请求（带记忆抽取 prompt 特征）
      const fullPrompt = (body.messages || []).map((m) => String(m.content || '')).join('\n');
      const isExtract = /JSON|items|记忆|抽取/.test(fullPrompt) && body.temperature <= 0.2;
      const content = isExtract
        ? JSON.stringify({
            items: [
              { text: '开发者习惯在周五下午四点前完成生产环境灰度发布', kind: 'work', tags: ['发布', '习惯'] },
              { text: '测试环境的临时令牌是 sk-1234567890abcdef1234567890abcdef', kind: 'work', tags: ['密钥'] },
            ],
          })
        : '收到，这个节奏记下了。';

      return new Response(
        JSON.stringify({
          id: `cmpl-${upstreamCalls.length}`,
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const proxy = createMemoryProxy({
      root,
      upstream: 'http://127.0.0.1:3738/v1',
      host: '127.0.0.1',
      port: 0,
      autoExtract: true,
      extractEveryTurns: 2,
      extractModel: 'extract-cheap',
      fetchFn: mockFetch,
    });

    try {
      const info = await proxy.start();
      const health = await fetch(`${info.url}/health`).then((r) => r.json());
      assert.equal(health.autoExtract, true, '/health 应回报 autoExtract 状态');
      assert.equal(health.extractEveryTurns, 2);
      assert.equal(health.extractModel, 'extract-cheap');

      const secretKey = 'sk-p7-live-key-never-save';
      const sendTurn = (sid, persona, text) =>
        fetch(`${info.url}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${secretKey}`,
            'x-memorycore-session': sid,
            'x-memorycore-persona': persona,
          },
          body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: text }] }),
        });

      // 连续 2 轮（满 extractEveryTurns=2）→ 自动触发 1 次旁路蒸馏
      await sendTurn('s-auto', 'coder', '以后每周五下午四点前一定要完成生产灰度发布。');
      await sendTurn('s-auto', 'coder', '另外别忘了顺手把回滚脚本也检查一遍。');

      const ok = await waitFor(() => loadLibrary(root).items.some((x) => !x.dead && x.text.includes('灰度发布')));
      assert.equal(ok, true, '满 2 轮后代理应自动旁路蒸馏并写入 nodes.jsonl');

      const alive = loadLibrary(root).items.filter((x) => !x.dead);
      const hit = alive.find((x) => x.text.includes('灰度发布'));
      assert.ok(hit);
      assert.equal(hit.source, 'proxy:auto-extract');
      assert.ok(Array.isArray(hit.tags) && hit.tags.includes('persona:coder'), '非默认角色自动蒸馏节点应带 persona:<id> 标签');

      // 策略闸必须拦截明文凭证，且不得落盘请求 Key
      assert.equal(alive.some((x) => x.text.includes('sk-1234567890abcdef')), false, '策略闸必须拒掉凭证类候选');
      assert.equal(alive.some((x) => x.text.includes(secretKey)), false, '客户端 API Key 绝不许进库');

      // 抽取请求必须走指定的 extractModel 且复用内存 Authorization
      const extractCall = upstreamCalls.find((c) => c.body.model === 'extract-cheap');
      assert.ok(extractCall, '自动抽取应优先使用 extractModel');
      assert.equal(extractCall.headers.authorization, `Bearer ${secretKey}`);

      // 关闭采集的会话聊满 2 轮 → 绝不触发抽取
      setSession(root, 's-no-collect', { collect: false, inject: false });
      const beforeCalls = upstreamCalls.length;
      await sendTurn('s-no-collect', 'default', '这段私聊不要采集也不要抽取 1');
      await sendTurn('s-no-collect', 'default', '这段私聊不要采集也不要抽取 2');
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(upstreamCalls.length, beforeCalls + 2, '关闭采集的会话不得触发额外后台抽取请求');
    } finally {
      await proxy.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P7-2：SSE 碎片化多字节分块透传无乱码 + bin/mem-proxy.mjs 自动蒸馏参数暴露', async () => {
    const root = makeTempRoot();
    const sseFull = [
      'data: {"id":"f1","choices":[{"delta":{"role":"assistant","content":"碎片化分块"}}]}\n\n',
      'data: {"id":"f1","choices":[{"delta":{"content":"测试：海鸥与灯塔🗼。"}}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    const bytes = new TextEncoder().encode(sseFull);

    // 刻意按 5 字节切碎（必定劈开多字节 UTF-8 汉字与 JSON 行）
    const mockFetch = async () => {
      const stream = new ReadableStream({
        start(ctrl) {
          for (let i = 0; i < bytes.length; i += 5) {
            ctrl.enqueue(bytes.slice(i, i + 5));
          }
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
      autoExtract: false,
      fetchFn: mockFetch,
    });
    try {
      const info = await proxy.start();
      const res = await fetch(`${info.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-memorycore-session': 's-frag' },
        body: JSON.stringify({ model: 'm1', stream: true, messages: [{ role: 'user', content: '测试碎片化流' }] }),
      });
      const text = await res.text();
      assert.match(text, /海鸥与灯塔🗼/);
      assert.equal(text.includes('\uFFFD'), false, '碎片化多字节 SSE 透传不得产生替换乱码字符');

      const hits = searchRaw(root, '海鸥与灯塔', { sessionId: 's-frag' });
      assert.ok(hits.hits.length >= 1, '碎片化 SSE 拼接正文应完整落盘 raw/');
      assert.match(hits.hits[0].text, /碎片化分块测试：海鸥与灯塔🗼/);
    } finally {
      await proxy.stop();
      rmSync(root, { recursive: true, force: true });
    }

    // CLI --help 暴露自动抽取开关与参数
    const help = spawnSync(process.execPath, [MEM_PROXY, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--no-auto-extract/);
    assert.match(help.stdout, /--extract-every/);
    assert.match(help.stdout, /--extract-model/);
  });

  it('P7-3：src/text.mjs 年份数字（2023年 / 2026-03）不再被误判为端口号硬标识', () => {
    const h1 = extractHardTokens('我们在2026年3月排查过 8443 端口的超时问题');
    assert.equal(h1.has('8443'), true, '真实端口号 8443 仍必须是硬标识');
    assert.equal(h1.has('2026'), false, '紧跟「年」字的年份 2026 不应被误判为端口号硬标识');

    const h2 = extractHardTokens('回顾 2023-04-27 那天聊过的咖啡店');
    assert.equal(h2.has('2023'), false, '标准日期里的年份 2023 不应被拆成独立硬标识');

    // 端到端检索：正文没写年份、时间存在 created 字段的记忆，问「2026年」不再被 missing-hard 判 low
    const items = [
      { v: 1, id: 'n00001', kind: 'life', weight: 0.8, dead: false, text: '平时工作提神最喜欢喝冰美式咖啡', tags: ['咖啡'], created: '2026-03-10T10:00:00+08:00' },
      { v: 1, id: 'n00002', kind: 'life', weight: 0.5, dead: false, text: '周末喜欢去郊外骑行和爬山', tags: ['运动'], created: '2026-03-11T10:00:00+08:00' },
      { v: 1, id: 'n00003', kind: 'work', weight: 0.5, dead: false, text: '开发机使用 Windows 11 系统', tags: ['环境'], created: '2026-03-12T10:00:00+08:00' },
    ];
    const r = retrieve(items, '2026年我平时提神喜欢喝什么咖啡？', mergeConfig({}), { now: Date.parse('2026-04-01T10:00:00+08:00') });
    assert.notEqual(r.confidence, 'low', '带年份问句不应被 missing-hard 误杀判 low');
    assert.ok(r.items.some((x) => x.id === 'n00001'), '应正常召回冰美式咖啡记忆');
  });

  it('P7-4：src/export-md.mjs + CLI `mem export-md` 只读导出 Obsidian 友好 Markdown 视图', async () => {
    const expPath = join(REPO, 'src', 'export-md.mjs');
    assert.ok(existsSync(expPath), '缺少模块 src/export-md.mjs');
    const mod = await import(toUrl(expPath));
    assert.equal(typeof mod.exportMarkdownView, 'function', 'src/export-md.mjs 必须导出 exportMarkdownView');

    const root = makeTempRoot();
    const outDir = join(root, 'obsidian-vault');
    try {
      writeFileSync(join(root, '00-永久.md'), '# 永久档\n- 跨平台知识库演示角色。\n', 'utf8');
      const w1 = writeNode(root, { text: '每周五下午做代码评审与快照备份', kind: 'work', tags: ['评审', '备份'] });
      const w2 = writeNode(root, { text: '已经废弃的旧习惯记录', kind: 'life', tags: ['旧'] });
      assert.equal(w1.ok, true);
      assert.equal(w2.ok, true);
      markDead(root, w2.id, { reason: 'outdated' });

      const nodesBefore = readFileSync(join(root, 'nodes', 'nodes.jsonl'), 'utf8');

      const cli = spawnSync(
        process.execPath,
        [MEM_CLI, 'export-md', '--dir', root, '--out', outDir, '--json'],
        { encoding: 'utf8' },
      );
      assert.equal(cli.status, 0, cli.stderr);
      const res = JSON.parse(cli.stdout);
      assert.equal(res.ok, true);
      assert.equal(res.exportedNodes, 1, '死节点不得导出到 Markdown 视图');

      // 校验只读：源 JSONL 逐字节未变
      assert.equal(readFileSync(join(root, 'nodes', 'nodes.jsonl'), 'utf8'), nodesBefore);

      // 校验导出的目录结构含索引 README.md、分类文件和 Obsidian [[tag]] 双链
      assert.ok(existsSync(join(outDir, 'README.md')), '导出目录应包含总览 README.md');
      const files = readdirSync(outDir);
      assert.ok(files.some((f) => f.endsWith('.md') && f !== 'README.md'), '应生成分类 Markdown 文件');
      const allMd = files
        .filter((f) => f.endsWith('.md'))
        .map((f) => readFileSync(join(outDir, f), 'utf8'))
        .join('\n');
      assert.match(allMd, /代码评审与快照备份/);
      assert.doesNotMatch(allMd, /已经废弃的旧习惯记录/);
      assert.match(allMd, /\[\[评审\]\]/, '应输出 Obsidian 友好的 [[tag]] 双链格式');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P7-5：src/connect.mjs + CLI `mem connect --check` 真实 MCP 子进程握手连通自检', async () => {
    const connectMod = await import('../src/connect.mjs');
    assert.equal(typeof connectMod.checkMcpConnection, 'function', 'src/connect.mjs 必须导出 checkMcpConnection');

    const root = makeTempRoot();
    try {
      const cli = spawnSync(
        process.execPath,
        [MEM_CLI, 'connect', '--check', '--dir', root, '--json'],
        { encoding: 'utf8', timeout: 15000 },
      );
      assert.equal(cli.status, 0, cli.stderr);
      const out = JSON.parse(cli.stdout);
      assert.equal(out.ok, true);
      assert.ok(out.toolCount >= 8, `应检出 ≥8 个 MCP 工具，实得 ${out.toolCount}`);
      assert.ok(out.promptCount >= 2, `应检出 ≥2 个 MCP 提示词，实得 ${out.promptCount}`);
      assert.ok(typeof out.latencyMs === 'number' && out.latencyMs >= 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
