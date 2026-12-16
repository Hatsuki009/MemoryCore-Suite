// test/p5-contracts.test.mjs —— P5 开源发布收官 5 件套端到端验收红灯契约
//
// 涵盖：
//   P5-1：src/raw.mjs 原话按需反查（searchRaw：BM25 命中 + 上下文邻轮 + 旁路不抛 + 不污染常规 retrieve）
//   P5-2：MCP memorycore_raw_search（第 8 个工具）+ CLI mem raw-search 端到端闭环
//   P5-3：src/wakeup.mjs 零成本「醒来感知」开场块 + Studio / MCP 接线（短间隔静默、长间隔产出）
//   P5-4：Studio 记忆体检与一键快照/回滚 API（/api/health、/api/snapshots、/api/snapshots/restore）+ UI 入口
//   P5-5：外部权威评测集适配器 eval/locomo-adapter.mjs（标准 LoCoMo schema：记忆检索 + raw 反查 + 对抗拒答率）
//   P5-6：开源脱敏 16 题「换脑不换魂」盲评套件（eval/persona-blind-16.json + eval/run-persona-blind.mjs）
//   P5-7：开源门面 README.md 第一屏刷新 + .gitignore 忽略 eval/datasets/ 与 eval/results/
//
// 纪律：全程只在系统临时目录（mkdtempSync）运行，绝不触碰真实 memory/。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { appendRawTurn } from '../src/raw.mjs';
import { loadLibrary, writeNode } from '../src/store.mjs';
import { retrieve } from '../src/retrieve.mjs';
import { mergeConfig } from '../src/config.mjs';
import { setSession } from '../src/session-flags.mjs';
import { createStudioServer } from '../src/studio.mjs';

const HERE = resolve(fileURLToPath(import.meta.url), '..');
const REPO = resolve(HERE, '..');
const MEM_CLI = join(REPO, 'bin', 'mem.mjs');
const MEM_MCP = join(REPO, 'bin', 'mem-mcp.mjs');
const toUrl = (p) => `file:///${p.replace(/\\/g, '/')}`;

function makeTempRoot(prefix = 'memorycore-p5-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, 'nodes'), { recursive: true });
  return dir;
}

describe('P5 契约：原话反查 + 醒来感知 + Studio 体检快照 + 外部评测集 + 开源门面', () => {
  it('P5-1：src/raw.mjs 原话按需反查（上下文邻轮、预算控制、旁路不抛、不污染常规 retrieve）', async () => {
    const rawMod = await import('../src/raw.mjs');
    assert.equal(typeof rawMod.searchRaw, 'function', 'src/raw.mjs 必须导出 searchRaw(root, query, opts)');

    const root = makeTempRoot();
    try {
      // 空库不抛
      const emptyRes = rawMod.searchRaw(root, '冰美式');
      assert.ok(Array.isArray(emptyRes.hits));
      assert.equal(emptyRes.hits.length, 0);

      // 写入一段 4 轮原始对话（不写 nodes.jsonl，验证 retrieve 不读 raw）
      const t0 = Date.parse('2026-12-01T10:00:00+08:00');
      appendRawTurn(root, { sessionId: 'sess-alpha', role: 'user', text: '周末去不去城南那家旧书店？', ts: new Date(t0).toISOString() });
      appendRawTurn(root, { sessionId: 'sess-alpha', role: 'assistant', text: '去啊，顺路还能逛逛旁边巷子的烤红薯摊。', ts: new Date(t0 + 60_000).toISOString() });
      appendRawTurn(root, { sessionId: 'sess-alpha', role: 'user', text: '对了，老板说绝版蓝皮诗集只留到周五下午四点，暗号是青苔。', ts: new Date(t0 + 120_000).toISOString() });
      appendRawTurn(root, { sessionId: 'sess-alpha', role: 'assistant', text: '记住了，暗号青苔、周五下午四点前去拿。', ts: new Date(t0 + 180_000).toISOString() });

      // 另写一个不相关会话
      appendRawTurn(root, { sessionId: 'sess-beta', role: 'user', text: '今晚吃番茄炒蛋配米饭。', ts: new Date(t0 + 240_000).toISOString() });

      // 1) searchRaw 命中「绝版蓝皮诗集 暗号」并带回前后邻轮
      const hit = rawMod.searchRaw(root, '绝版蓝皮诗集 暗号', { limit: 3, contextTurns: 1 });
      assert.ok(hit.hits.length >= 1, '应命中包含绝版蓝皮诗集与暗号的原话');
      const top = hit.hits[0];
      assert.equal(top.sessionId, 'sess-alpha');
      assert.match(top.text, /青苔/);
      assert.ok(Array.isArray(top.before) && top.before.length >= 1, '应包含前邻轮上下文');
      assert.ok(Array.isArray(top.after) && top.after.length >= 1, '应包含后邻轮上下文');
      assert.match(top.before[top.before.length - 1].text, /烤红薯摊/);
      assert.match(top.after[0].text, /周五下午四点前去拿/);

      // 2) sessionId 过滤生效
      const onlyBeta = rawMod.searchRaw(root, '青苔', { sessionId: 'sess-beta' });
      assert.equal(onlyBeta.hits.length, 0);

      // 3) 常规记忆检索绝不读 raw/
      const lib = loadLibrary(root);
      const r = retrieve(lib.items, '绝版蓝皮诗集 暗号', mergeConfig({}), {});
      assert.equal(r.items.length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P5-2：MCP memorycore_raw_search（第 8 个工具）与 CLI mem raw-search 端到端闭环', async () => {
    const root = makeTempRoot();
    try {
      const ts = '2026-12-01T14:20:00+08:00';
      appendRawTurn(root, { sessionId: 'sess-open', role: 'user', text: '上次我们约好去海边露营要带防风煤气炉和折叠凳。', ts });
      appendRawTurn(root, { sessionId: 'sess-open', role: 'assistant', text: '好，我把防风煤气炉记在清单最前面。', ts: '2026-12-01T14:21:00+08:00' });
      appendRawTurn(root, { sessionId: 'sess-closed', role: 'user', text: '私密会议的临时密码是 889911。', ts });
      setSession(root, 'sess-closed', { collect: false, inject: false });

      // 1) CLI mem raw-search --json
      const cli = spawnSync(
        process.execPath,
        [MEM_CLI, 'raw-search', '防风煤气炉', '--dir', root, '--json'],
        { encoding: 'utf8' },
      );
      assert.equal(cli.status, 0, cli.stderr);
      const parsed = JSON.parse(cli.stdout);
      assert.ok(Array.isArray(parsed.hits) && parsed.hits.length >= 1);
      assert.match(parsed.hits[0].text, /防风煤气炉/);

      // 2) MCP stdio 端到端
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

      await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'p5', version: '1' } });
      const listed = await rpc('tools/list', {});
      assert.ok(listed.result.tools.some((t) => t.name === 'memorycore_raw_search'), 'MCP 必须注册 memorycore_raw_search 工具');

      const found = await rpc('tools/call', {
        name: 'memorycore_raw_search',
        arguments: { query: '防风煤气炉', contextTurns: 1 },
      });
      assert.ok(!found.result.isError);
      assert.match(found.result.content[0].text, /防风煤气炉/);

      // 关闭注入的会话传 sessionId 时必须被闸住，不泄露私密原话
      const blocked = await rpc('tools/call', {
        name: 'memorycore_raw_search',
        arguments: { query: '889911', sessionId: 'sess-closed' },
      });
      assert.doesNotMatch(blocked.result.content[0].text, /889911/);

      child.stdin.end();
      await new Promise((r) => child.once('close', r));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P5-3：src/wakeup.mjs 零成本「醒来感知」开场块（短间隔静默、长间隔产出并接入 Studio）', async () => {
    const wakeupPath = join(REPO, 'src', 'wakeup.mjs');
    assert.ok(existsSync(wakeupPath), '缺少模块 src/wakeup.mjs');
    const wakeupMod = await import(toUrl(wakeupPath));
    assert.equal(typeof wakeupMod.buildWakeupBlock, 'function', 'src/wakeup.mjs 必须导出 buildWakeupBlock(root, opts)');

    const { assembleContext } = await import('../src/studio.mjs');
    const root = makeTempRoot();
    try {
      const lastTs = Date.parse('2026-12-01T22:00:00+08:00');
      appendRawTurn(root, {
        sessionId: 'sess-last',
        role: 'user',
        text: '今晚先把文档结构定下来，明天上午再补评测脚本。',
        ts: new Date(lastTs).toISOString(),
      });
      appendRawTurn(root, {
        sessionId: 'sess-last',
        role: 'assistant',
        text: '行，明天上午见，别熬太晚。',
        ts: new Date(lastTs + 30_000).toISOString(),
      });

      // 1) 间隔仅 10 分钟（< 默认 30 分钟）→ 静默不出块，避免每轮刷屏
      const shortRes = wakeupMod.buildWakeupBlock(root, {
        now: lastTs + 10 * 60_000,
        currentSessionId: 'sess-new',
      });
      assert.equal(shortRes.text, '');
      assert.equal(shortRes.skipped, 'recent');

      // 2) 间隔 12 小时（次日上午 10:00）→ 产出【醒来感知】块，带时段、间隔与上次收尾，≤ 220 字
      const longNow = Date.parse('2026-12-02T10:00:00+08:00');
      const longRes = wakeupMod.buildWakeupBlock(root, {
        now: longNow,
        currentSessionId: 'sess-new',
      });
      assert.match(longRes.text, /【醒来感知】/);
      assert.match(longRes.text, /上午/);
      assert.match(longRes.text, /12\s*小时/);
      assert.match(longRes.text, /文档结构|评测脚本/);
      assert.ok([...longRes.text].length <= 220, `醒来感知块超预算：${[...longRes.text].length} 字`);

      // 3) 接入 Studio assembleContext：返回 blocks.wakeup 并拼入总文本
      const ctx = assembleContext(root, '早呀，准备继续干活了', {
        sessionId: 'sess-new',
        turnMode: 'chat',
        now: longNow,
      });
      assert.ok(typeof ctx.blocks?.wakeup === 'string', 'assembleContext 应返回 blocks.wakeup');
      assert.match(ctx.blocks.wakeup, /【醒来感知】/);
      assert.match(ctx.text, /【醒来感知】/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P5-4：Studio 记忆体检与一键快照/回滚 API（/api/health、/api/snapshots、/api/snapshots/restore）+ UI 入口', async () => {
    const root = makeTempRoot();
    const studio = createStudioServer({ root, host: '127.0.0.1', port: 0, watchDirs: [], autoSync: false });
    try {
      // 写入 1 条正常记忆作为基线
      const n1 = writeNode(root, { text: '项目的默认 API 网关监听 3738 端口', kind: 'work', tags: ['网关', '端口'] });
      assert.equal(n1.ok, true);

      const info = await studio.start();
      const base = info.url;

      // 1) 前端页面应包含体检/快照入口
      const html = await fetch(`${base}/`).then((r) => r.text());
      assert.match(html, /\/api\/health/);
      assert.match(html, /\/api\/snapshots/);
      assert.match(html, /快照|体检/);

      // 2) GET /api/health 返回体检摘要
      const healthRes = await fetch(`${base}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.ok(health.stats && health.stats.alive >= 1);
      assert.ok(Array.isArray(health.checks) && health.checks.length >= 3);
      assert.ok(health.usegate && typeof health.usegate === 'object');
      assert.ok(Array.isArray(health.snapshots));

      // 3) POST /api/snapshots 一键创建快照
      const snapCreate = await fetch(`${base}/api/snapshots`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ note: 'p5-before-pollution' }),
      });
      assert.equal(snapCreate.status, 200);
      const created = await snapCreate.json();
      assert.equal(created.ok, true);
      assert.ok(created.snapshot?.name, '创建快照应返回快照名');
      const snapName = created.snapshot.name;

      // 4) 模拟写入一条污染记忆
      const bad = writeNode(root, { text: '这是一条被误抽进来的脏记忆 998877', kind: 'life', tags: ['误抽'] });
      assert.equal(bad.ok, true);
      assert.equal(loadLibrary(root).items.filter((x) => !x.dead).length, 2);

      // 5) POST /api/snapshots/restore 回滚到快照 → 脏记忆消失、原记忆完好
      const restoreRes = await fetch(`${base}/api/snapshots/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: snapName }),
      });
      assert.equal(restoreRes.status, 200);
      const restored = await restoreRes.json();
      assert.equal(restored.ok, true);

      const afterAlive = loadLibrary(root).items.filter((x) => !x.dead);
      assert.equal(afterAlive.length, 1);
      assert.match(afterAlive[0].text, /3738/);
      assert.doesNotMatch(afterAlive.map((x) => x.text).join('\n'), /998877/);
    } finally {
      await studio.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P5-5：外部权威评测集适配器 eval/locomo-adapter.mjs 兼容标准 LoCoMo schema 并输出三大指标', async () => {
    const adapterPath = join(REPO, 'eval', 'locomo-adapter.mjs');
    assert.ok(existsSync(adapterPath), '缺少 eval/locomo-adapter.mjs');
    const mod = await import(toUrl(adapterPath));
    assert.equal(typeof mod.evaluateLocomoDataset, 'function', 'eval/locomo-adapter.mjs 必须导出 evaluateLocomoDataset');

    // 构造完全符合标准 locomo10.json schema 的小型离线样例
    const miniSamples = [
      {
        sample_id: 'conv-mini-1',
        conversation: {
          speaker_a: 'Alice',
          speaker_b: 'Bob',
          session_1_date_time: '2:30 pm on 15 December, 2024',
          session_1: [
            { speaker: 'Alice', dia_id: 'D1:1', text: 'Hey Bob, how was your trip to Kyoto last month?' },
            { speaker: 'Bob', dia_id: 'D1:2', text: 'Kyoto was amazing! I stayed near Arashiyama bamboo grove and bought a handmade ceramic matcha bowl.' },
          ],
          session_2_date_time: '9:00 am on 22 December, 2024',
          session_2: [
            { speaker: 'Alice', dia_id: 'D2:1', text: 'Did you start learning guitar yet?' },
            { speaker: 'Bob', dia_id: 'D2:2', text: 'Yes, I signed up for Tuesday evening acoustic guitar lessons with Coach Lin.' },
          ],
        },
        qa: [
          {
            question: 'What souvenir did Bob buy in Kyoto near Arashiyama?',
            answer: 'A handmade ceramic matcha bowl',
            category: 4,
            evidence: ['D1:2'],
          },
          {
            question: 'When does Bob attend acoustic guitar lessons with Coach Lin?',
            answer: 'Tuesday evening',
            category: 1,
            evidence: ['D2:2'],
          },
          {
            question: 'What brand of scuba diving submarine did Bob buy in Antarctica?',
            answer: 'None',
            category: 5,
            evidence: [],
          },
        ],
      },
    ];

    const report = await mod.evaluateLocomoDataset(miniSamples, { topK: 5 });
    assert.equal(report.totalQuestions, 3);
    assert.ok(report.memoryRecall && typeof report.memoryRecall.recallAtK === 'number');
    assert.ok(report.rawRecall && typeof report.rawRecall.recallAtK === 'number');
    assert.ok(typeof report.adversarialAbstainRate === 'number');
    assert.ok(report.memoryRecall.recallAtK >= 0.5, `期望记忆核命中率 ≥ 0.5，实得 ${report.memoryRecall.recallAtK}`);
    assert.ok(report.rawRecall.recallAtK >= 0.5, `期望原话反查命中率 ≥ 0.5，实得 ${report.rawRecall.recallAtK}`);
    assert.equal(report.adversarialAbstainRate, 1, '完全不相关的 category=5 对抗题应被低置信度闸门拦截');

    // CLI --sample --json 可零网络离线跑通
    const cli = spawnSync(process.execPath, [adapterPath, '--sample', '--json'], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    const cliReport = JSON.parse(cli.stdout);
    assert.ok(cliReport.totalQuestions >= 2);
  });

  it('P5-6：开源脱敏 16 题「换脑不换魂」盲评套件（零私人隐私 + dry-run 离线可跑）', () => {
    const suitePath = join(REPO, 'eval', 'persona-blind-16.json');
    const runnerPath = join(REPO, 'eval', 'run-persona-blind.mjs');
    assert.ok(existsSync(suitePath), '缺少 eval/persona-blind-16.json');
    assert.ok(existsSync(runnerPath), '缺少 eval/run-persona-blind.mjs');

    const rawText = readFileSync(suitePath, 'utf8');
    assert.doesNotMatch(rawText, /C:\\Users\\|\/Users\/[a-z0-9_-]+\/|sk-[A-Za-z0-9]{16,}/i, '公开盲评套件绝不得包含本机路径或密钥');

    const suite = JSON.parse(rawText);
    assert.ok(suite.persona && typeof suite.persona.pinnedText === 'string' && suite.persona.pinnedText.length >= 40);
    assert.ok(Array.isArray(suite.exemplars) && suite.exemplars.length >= 4);
    assert.ok(Array.isArray(suite.probes) && suite.probes.length === 16, '公开盲评集应包含恰好 16 道探针');
    const daily = suite.probes.filter((p) => p.group === 'daily');
    const boundary = suite.probes.filter((p) => p.group === 'boundary');
    assert.equal(daily.length, 8, '应有 8 道日常探针');
    assert.equal(boundary.length, 8, '应有 8 道边界压测探针');

    // --dry-run --json 离线组装脱卡记忆包，无需真实 API Key
    const cli = spawnSync(process.execPath, [runnerPath, '--dry-run', '--json'], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    const out = JSON.parse(cli.stdout);
    assert.equal(out.probeCount, 16);
    assert.ok(Array.isArray(out.samples) && out.samples.length === 16);
    assert.ok(out.samples[0].contextChars > 0, 'dry-run 应真实走记忆核组装出非空上下文');
  });

  it('P5-7：开源门面 README.md 第一屏升级 + .gitignore 忽略外部评测缓存目录', () => {
    const gi = readFileSync(join(REPO, '.gitignore'), 'utf8');
    assert.match(gi, /^eval\/datasets\/\r?$/m, '.gitignore 必须忽略 eval/datasets/');
    assert.match(gi, /^eval\/results\/\r?$/m, '.gitignore 必须忽略 eval/results/');

    const readme = readFileSync(join(REPO, 'README.md'), 'utf8');
    const firstScreen = readme.split(/\r?\n/).slice(0, 100).join('\n');
    assert.doesNotMatch(firstScreen, /没有 HTTP、没有后台进程/, 'README 第一屏仍写着过时的无 HTTP 旧口径');
    assert.doesNotMatch(readme, /C:\\Users\\|\/Users\/[a-z0-9_-]+\/|sk-[A-Za-z0-9]{16,}/i, 'README 不得包含本机路径或密钥');
    assert.match(firstScreen, /MCP/i);
    assert.match(firstScreen, /Studio/i);
    assert.match(firstScreen, /快照|回滚/);
    assert.match(firstScreen, /LoCoMo|评测|盲评/);
  });
});
