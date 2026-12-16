// P0 端到端契约验收测试（总工验收红灯）
//
// 目标：补齐「349 条纯函数单测全绿，但生产链路未接线」的结构性盲点。
// 纪律：
//   · 全程只在系统临时目录（mkdtempSync）运行，绝不触碰真实 memory/
//   · 走真实 CLI 子进程与真实插件导出入口，不绕路只测纯函数
//   · 每条断言对应《20261202-1045-P0施工单与对接日志.md》中的一个任务包（T1–T6）

import test from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  existsSync,
  rmSync,
  writeFileSync,
  appendFileSync,
  readdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { DEFAULT_RETRIEVE } from '../src/score.mjs';
import { DEFAULT_COOCCUR_BOOST } from '../src/cooccur.mjs';
import { __test as pluginTest } from '../plugin/lib/index.js';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const BIN = join(ROOT_DIR, 'bin', 'mem.mjs');
const WIRING_GUARD = join(ROOT_DIR, 'guard', 'check-wiring.mjs');

const runNode = (script, args = [], opts = {}) => {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', ...opts });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

const makeTmpLib = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memorycore-p0-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runNode(BIN, ['init', '--dir', dir]);
  assert.equal(r.code, 0, `init 失败：${r.stderr}`);
  return dir;
};

const fakeSession = (sid, userText) => ({
  id: sid,
  messages: [{ role: 'user', content: userText }],
});

// ────────────────────────── T1：注入去重接线 ──────────────────────────

test('P0-1 [T1] CLI 与插件注入链路必须实际调用 dedupeItems，同文本不同 id 只注入 1 条', (t) => {
  const dir = makeTmpLib(t);
  const nodesPath = join(dir, 'nodes', 'nodes.jsonl');
  const dupText = '星穹轨道部署脚本端口固定为 19842，切记不要改成 8080';
  const rows = [
    {
      v: 1,
      id: 'n10001',
      text: dupText,
      kind: 'work',
      tags: ['星穹轨道', '端口'],
      source: 'test:dup1',
      created: '2026-12-01T10:00:00+08:00',
      weight: 0.9,
      dead: false,
      supersededBy: null,
    },
    {
      v: 1,
      id: 'n10002',
      text: dupText,
      kind: 'work',
      tags: ['星穹轨道', '端口'],
      source: 'test:dup2',
      created: '2026-12-01T10:01:00+08:00',
      weight: 0.4,
      dead: false,
      supersededBy: null,
    },
  ];
  writeFileSync(nodesPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const query = '星穹轨道部署脚本端口是多少';

  // 1) CLI 端到端
  const cli = runNode(BIN, ['inject', query, '--dir', dir, '--no-task']);
  assert.equal(cli.code, 0, cli.stderr);
  const cliHits = cli.stdout.split(dupText).length - 1;
  assert.equal(cliHits, 1, `CLI 注入未去重：同一正文出现了 ${cliHits} 次\n输出：\n${cli.stdout}`);

  // 2) 插件端到端
  const res = pluginTest.buildInjection(dir, query, { session: fakeSession('p0-t1', query) });
  assert.equal(res.picked.length, 1, `插件 buildInjection 未去重：picked=${res.picked.map((x) => x.id).join(',')}`);
  assert.equal(res.picked[0].id, 'n10001', '去重后应保留高分条目 n10001');
  const plugHits = res.memBlock.split(dupText).length - 1;
  assert.equal(plugHits, 1, `插件渲染块未去重：出现 ${plugHits} 次`);
});

// ────────────────────────── T2：插件日志 schema 与防重复写 ──────────────────────────

test('P0-2 [T2] 插件注入日志必须包含 durMs，且同一轮重复装配不写出重复日志行', (t) => {
  const dir = makeTmpLib(t);
  const nodesPath = join(dir, 'nodes', 'nodes.jsonl');
  writeFileSync(
    nodesPath,
    JSON.stringify({
      v: 1,
      id: 'n10010',
      text: '蓝牙音频桥接服务的调试端口是 27731，日志在 bridge-audio.log',
      kind: 'work',
      tags: ['蓝牙音频', '27731'],
      source: 'test:log',
      created: '2026-12-01T11:00:00+08:00',
      weight: 0.8,
      dead: false,
      supersededBy: null,
    }) + '\n',
    'utf8',
  );

  const query = '蓝牙音频桥接服务的调试端口是多少';
  const session = fakeSession('p0-t2-sid', query);

  // 模拟一次对话装配里 buildInjection 被连续调用两次（跨过 1.5s 内存缓存的场景）
  const r1 = pluginTest.buildInjection(dir, query, { session });
  const r2 = pluginTest.buildInjection(dir, query, { session });
  assert.ok(r1.picked.length >= 1, '前提失败：应至少命中 1 条记忆');
  assert.equal(r2.picked.length, r1.picked.length);

  const logsDir = join(dir, 'logs');
  const injectFiles = readdirSync(logsDir).filter((f) => /^inject-\d{6}\.jsonl$/.test(f));
  assert.equal(injectFiles.length, 1, '应写出 inject-YYYYMM.jsonl');
  const injectLines = readFileSync(join(logsDir, injectFiles[0]), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

  assert.equal(
    injectLines.length,
    1,
    `同 sid + 同 query + 同 ids 连续触发不应重复落盘（实际写了 ${injectLines.length} 行）`,
  );
  assert.equal(
    typeof injectLines[0].durMs,
    'number',
    `插件注入日志缺少数值型 durMs 字段，实际键：${Object.keys(injectLines[0]).join(', ')}`,
  );
  assert.ok(Number.isFinite(injectLines[0].durMs) && injectLines[0].durMs >= 0, `非法 durMs=${injectLines[0].durMs}`);

  const ugFiles = readdirSync(logsDir).filter((f) => /^usegate-\d{6}\.jsonl$/.test(f));
  assert.equal(ugFiles.length, 1, '应写出 usegate-YYYYMM.jsonl');
  const ugLines = readFileSync(join(logsDir, ugFiles[0]), 'utf8').split('\n').filter(Boolean);
  assert.equal(ugLines.length, 1, `usegate 同步产生重复行（实际 ${ugLines.length} 行）`);
});

// ────────────────────────── T3：原文层 raw/ 最小只写不读落盘 ──────────────────────────

test('P0-3 [T3] 原文层 src/raw.mjs 落地并接入插件事件口，支持纯 append 且永不抛', async (t) => {
  const dir = makeTmpLib(t);

  // 1) 模块必须存在并导出 appendRawTurn / rawFileOf
  const rawModPath = join(ROOT_DIR, 'src', 'raw.mjs');
  assert.ok(existsSync(rawModPath), '缺少模块 src/raw.mjs');
  const rawMod = await import(`file:///${rawModPath.replace(/\\/g, '/')}`);
  assert.equal(typeof rawMod.appendRawTurn, 'function', 'src/raw.mjs 必须导出 appendRawTurn');
  assert.equal(typeof rawMod.rawFileOf, 'function', 'src/raw.mjs 必须导出 rawFileOf');

  // 2) 连续追加两条原文，验证目录 raw/YYYY-MM/<sessionId>.jsonl 与 append-only 前缀不变
  const r1 = rawMod.appendRawTurn(dir, {
    sessionId: 'sess/demo:01',
    role: 'user',
    text: '今天测试一下原文层落盘',
    ts: '2026-12-02T10:30:00+08:00',
    source: 'dsh-session',
  });
  assert.equal(r1.ok, true, `首次落盘失败：${r1.error}`);
  assert.ok(existsSync(r1.path), `落盘文件不存在：${r1.path}`);
  const snap1 = readFileSync(r1.path, 'utf8');

  const r2 = rawMod.appendRawTurn(dir, {
    sessionId: 'sess/demo:01',
    role: 'assistant',
    text: '收到，原文已只追加写入',
    ts: '2026-12-02T10:30:05+08:00',
    source: 'dsh-session',
  });
  assert.equal(r2.ok, true, `第二次落盘失败：${r2.error}`);
  assert.equal(r2.path, r1.path, '同一会话同月应追加到同一个 jsonl 文件');
  const snap2 = readFileSync(r2.path, 'utf8');
  assert.ok(snap2.startsWith(snap1), 'append-only 破坏：第二次写入修改了已有前缀');
  const parsed = snap2.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].role, 'user');
  assert.equal(parsed[1].role, 'assistant');

  // 3) 旁路永不抛：空文本或无效 root 应返回 { ok: false } 而非抛异常
  const bad = rawMod.appendRawTurn('', { sessionId: 's', role: 'user', text: 'x' });
  assert.equal(bad.ok, false);
  const empty = rawMod.appendRawTurn(dir, { sessionId: 's', role: 'user', text: '   ' });
  assert.equal(empty.ok, false);

  // 4) 端到端验证插件采集器收到 session/event 时真实写入 raw/
  const collector = pluginTest.collect.createCollector({
    root: dir,
    getLlm: () => null,
    getDefaultModel: () => null,
    log: () => {},
  });
  collector.onSessionEvent(
    { id: 'sess-e2e-raw' },
    { type: 'user/message', data: { content: '插件端到端原文落盘测试一句话' } },
  );
  const rawBase = join(dir, 'raw');
  const months = readdirSync(rawBase).filter((f) => /^\d{6}$/.test(f));
  assert.ok(months.length >= 1, '插件 onSessionEvent 未向 raw/<YYYYMM>/ 写入原文');
  const files = readdirSync(join(rawBase, months[0])).filter((f) => f.endsWith('.jsonl'));
  assert.ok(files.length >= 1, '插件 onSessionEvent 未生成会话原文 jsonl');
  const content = readFileSync(join(rawBase, months[0], files[0]), 'utf8');
  assert.match(content, /插件端到端原文落盘测试一句话/, '原文文件里未找到刚发出的对话正文');
});

// ────────────────────────── T4：叙事层接入 DSH 插件 ──────────────────────────

test('P0-4 [T4] 叙事层 narrative 必须在 DSH 插件 buildInjection 中生效（不再为 0 调用）', (t) => {
  const dir = makeTmpLib(t);
  mkdirSync(join(dir, 'narrative'), { recursive: true });
  writeFileSync(
    join(dir, 'narrative', 'nodes-narrative.jsonl'),
    [
      {
        v: 1,
        id: 'n90001',
        text: '2026-11-14 那天我们折腾了三小时排查语音合成里的尖锐哨音，最后发现是 treble 增益太高，关掉后声音柔和了很多。',
        kind: 'narrative',
        tags: ['哨音', '语音合成'],
        source: 'session:2026-11-14',
        created: '2026-11-14T22:10:00+08:00',
        weight: 0.7,
        dead: false,
      },
      {
        v: 1,
        id: 'n90002',
        text: '2026-11-20 一起把旧电脑显卡风扇清了灰，温度从 89 度降到 66 度。',
        kind: 'narrative',
        tags: ['显卡', '清灰'],
        source: 'session:2026-11-20',
        created: '2026-11-20T19:00:00+08:00',
        weight: 0.6,
        dead: false,
      },
    ]
      .map((x) => JSON.stringify(x))
      .join('\n') + '\n',
    'utf8',
  );

  const query = '上次那天我们排查语音哨音是怎么回事';
  const res = pluginTest.buildInjection(dir, query, { session: fakeSession('p0-t4', query) });
  assert.match(res.text, /【那时候】/, `插件注入未包含【那时候】叙事块，实际 text：\n${res.text}`);
  assert.match(res.text, /treble/, '叙事块未召回对应的哨音叙事条目');
});

// ────────────────────────── T5：孤岛守卫全绿（清死 import / .bak / 未接线导出） ──────────────────────────

test('P0-5 [T5] guard/check-wiring.mjs 必须全绿（零死 import、零 .bak 残留、零未豁免孤岛）', () => {
  const r = runNode(WIRING_GUARD, ['--json']);
  const report = JSON.parse(r.stdout || '{}');
  assert.equal(r.code, 0, `check-wiring 失败：\n${r.stdout}\n${r.stderr}`);
  assert.deepEqual(report.bakFiles, [], 'src/ 或 plugin/lib/ 存在残留 .bak 文件');
  assert.deepEqual(report.deadImports, [], '存在生产死 import');
  assert.deepEqual(report.unallowedTestOnly, [], '存在未接线的孤岛导出');
});

// ────────────────────────── T6：README 参数与源码单源一致 ──────────────────────────

test('P0-6 [T6] README.md 核心打分与阈值说明必须与源码默认配置一致', () => {
  const readme = readFileSync(join(ROOT_DIR, 'README.md'), 'utf8');
  assert.doesNotMatch(
    readme,
    /近邻共现\s*→\s*\+0\.05/,
    `README.md 仍写着错误的「近邻共现 → +0.05」（代码 DEFAULT_COOCCUR_BOOST=${DEFAULT_COOCCUR_BOOST}，生效值=${DEFAULT_RETRIEVE.cooccurBoost}）`,
  );
  assert.ok(readme.includes(String(DEFAULT_RETRIEVE.noiseMargin)), `README 缺少当前 noiseMargin=${DEFAULT_RETRIEVE.noiseMargin}`);
  assert.ok(readme.includes(String(DEFAULT_RETRIEVE.minScoreLexical)), `README 缺少当前 minScoreLexical=${DEFAULT_RETRIEVE.minScoreLexical}`);
  assert.ok(readme.includes(String(DEFAULT_RETRIEVE.strongScore)), `README 缺少当前 strongScore=${DEFAULT_RETRIEVE.strongScore}`);
  assert.ok(readme.includes(`bm25 + ${DEFAULT_RETRIEVE.bm25Saturation}`), `README 缺少当前 bm25Saturation=${DEFAULT_RETRIEVE.bm25Saturation}`);
});
