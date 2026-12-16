// 首轮整块注入：marker 分档、防重复的三层保险、清理、静默降级（2026-11-29）
//
// 测的是**判断**，不是文采：给不给、为什么给、为什么不给、给了多长。
// 内容只测三件硬事：任务卡在、叙事按 created 倒序取最近 N 条、预算不超。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  BRIDGE_MARK,
  DEFAULT_KEEP_DAYS,
  OPENED_REL,
  OPENING_MARK,
  isOpened,
  libraryTag,
  listOpened,
  loadOpeningCfg,
  markOpened,
  openedPath,
  openingBlock,
  openingMarker,
  openingStatus,
  pruneOpened,
  readOpened,
  renderOpening,
  resetOpened,
  writeOpened,
} from '../src/opening.mjs';
import { mergeConfig } from '../src/config.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'memorycore-opening-'));

/** 造一个「有内容」的库：任务卡 + 3 条叙事。owner 默认给 plugin（要测的就是它做的情况） */
function makeLib(root, opts = {}) {
  mkdirSync(join(root, 'work'), { recursive: true });
  mkdirSync(join(root, 'narrative'), { recursive: true });
  mkdirSync(join(root, 'nodes'), { recursive: true });
  mkdirSync(join(root, 'logs'), { recursive: true });

  if (opts.task !== false) {
    writeFileSync(
      join(root, 'work/current-task.md'),
      ['# 当前任务', '', '- 目标：把首轮注入搬进核', '- 当前步：写 opening.mjs',
        '- 下一步：接 CLI', '- 阻塞：无', '- 已知坑：别双注入', ''].join('\n'),
      'utf8',
    );
  }
  if (opts.narrative !== false) {
    const rows = [
      { id: 'n90001', text: '11-20 最早那一条', created: '2026-11-20T10:00:00+08:00' },
      { id: 'n90002', text: '11-22 中间那一条', created: '2026-11-22T10:00:00+08:00' },
      { id: 'n90003', text: '11-25 比较近的', created: '2026-11-25T10:00:00+08:00' },
      { id: 'n90004', text: '11-28 最近的', created: '2026-11-28T10:00:00+08:00' },
    ];
    writeFileSync(join(root, 'narrative/nodes-narrative.jsonl'),
      `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  }
  const cfg = mergeConfig({ opening: { owner: 'plugin', ...(opts.opening ?? {}) } });
  writeFileSync(join(root, 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  return root;
}

const withLib = (fn, opts) => async (t) => {
  const root = makeLib(tmp(), opts);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await fn(root, t);
};

// ── marker 的设计 ────────────────────────────────────────────────────

test('O1. marker 四段：会话 / 角色 / 库指纹，且带版本前缀（换格式要能自动失配）', () => {
  const m = openingMarker('/lib', 'private:1', { role: '鲸鱼', libTag: 'abc123' });
  assert.equal(m, 'v1|session|private:1|role:鲸鱼|lib:abc123');
  assert.match(m, /^v1\|session\|/, '版本与类型前缀不是仪式：换结构后老标记必须自动失配');

  // 会话 id 里的分隔符与控制字符要清掉，否则 marker 的分段会被 id 打乱
  assert.equal(openingMarker('/lib', 'a|b\tc', { role: '', libTag: 'x' }), 'v1|session|a_b_c|role:|lib:x');
  // 角色名同理
  assert.equal(openingMarker('/lib', 's', { role: 'a|b', libTag: 'x' }), 'v1|session|s|role:a_b|lib:x');
});

test('O2. 库指纹认「换了库」，不认「库变长」（增量不该触发重注入）', (t) => {
  const root = tmp();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'nodes'), { recursive: true });
  writeFileSync(join(root, 'nodes/nodes.jsonl'), '{"id":"n00001","text":"第一条"}\n', 'utf8');

  const a = libraryTag(root);
  assert.equal(libraryTag(root), a, '同一个库两次指纹必须一样');

  // 变长 —— 不翻页（否则每写一条记忆就重发 800 字）
  writeFileSync(join(root, 'nodes/nodes.jsonl'),
    '{"id":"n00001","text":"第一条"}\n{"id":"n00002","text":"新加的"}\n', 'utf8');
  assert.equal(libraryTag(root), a, '库只是变长，不该翻页');

  // 整体换掉 —— 翻页
  writeFileSync(join(root, 'nodes/nodes.jsonl'), '{"id":"n00500","text":"另一个库"}\n', 'utf8');
  assert.notEqual(libraryTag(root), a, '首条 id 变了必须翻页（这是"换了库"的唯一可靠信号）');

  // 路径不同 → 不同库
  assert.notEqual(libraryTag(join(root, 'other')), libraryTag(root));
  // 空库也要有个稳定的指纹（不能是空串：空串会让所有空库撞成同一个）
  assert.match(libraryTag(join(root, 'empty')), /^[0-9a-f]{12}$/);
});

// ── 首轮判断 ────────────────────────────────────────────────────────

test('O3. 第一次有块、第二次没有、reset 之后又有（这就是"首轮"的全部含义）', withLib((root) => {
  const a = openingBlock(root, 'private:1', { role: 'A' });
  assert.equal(a.first, true, a.reason);
  assert.equal(a.reason, 'inject');
  assert.ok(a.block.startsWith(OPENING_MARK), '块首必须是固定标记（防重复检测靠它）');
  assert.ok(a.chars > 0);

  const b = openingBlock(root, 'private:1', { role: 'A' });
  assert.equal(b.first, false);
  assert.equal(b.reason, 'already-opened');
  assert.equal(b.block, '', '不是首轮就不许有块 —— 空字符串，不是空段落');

  const r = resetOpened(root, 'private:1');
  assert.deepEqual(r.removed, ['private:1']);
  assert.equal(openingBlock(root, 'private:1', { role: 'A' }).first, true);
}));

test('O4. 换会话 / 换角色 / 换库 → 各自翻页；同会话同角色同库 → 不翻', withLib((root) => {
  assert.equal(openingBlock(root, 'private:1', { role: 'A' }).first, true);
  assert.equal(openingBlock(root, 'private:1', { role: 'A' }).first, false, '完全没变，不该再来一次');
  assert.equal(openingBlock(root, 'private:2', { role: 'A' }).first, true, '换会话要翻页');
  // 换角色也翻页：桥接那侧会因为换角色重新给角色卡，两边必须同时翻，
  // 否则会出现「一边说这是首轮、另一边说不是」的半开状态（迁移期最难查的那种）
  assert.equal(openingBlock(root, 'private:1', { role: 'B' }).first, true, '换角色要翻页');
}));

test('O5. 空库：无话可说 → 不给块，而且**不写标记**（否则以后有内容也永远不给了）', withLib((root) => {
  const r = openingBlock(root, 's1', { role: 'A' });
  assert.equal(r.first, false);
  assert.equal(r.reason, 'empty');
  assert.equal(isOpened(root, 's1'), false, '空库不许写标记 —— 写了就把唯一的补救路堵死了');

  // 补上叙事：因为上次没写标记，这次应该给
  writeFileSync(join(root, 'narrative/nodes-narrative.jsonl'),
    '{"id":"n90001","text":"补一条","created":"2026-11-29T00:00:00+08:00"}\n', 'utf8');
  assert.equal(openingBlock(root, 's1', { role: 'A' }).first, true);
}, { task: false, narrative: false }));

test('O6. 没给 sessionId → 明确说 no-session，不猜', withLib((root) => {
  const r = openingBlock(root, '', { role: 'A' });
  assert.equal(r.first, false);
  assert.equal(r.reason, 'no-session');
  assert.equal(readOpened(root).sessions[''], undefined, '空会话 id 不许落盘');
}));

// ── 防重复：配置 / 运行时证据 / 日志 ─────────────────────────────────

test('O7. owner 三档：plugin 做、bridge 不做、both 做但警告', withLib((root) => {
  const setOwner = (owner) => writeFileSync(join(root, 'config.json'),
    `${JSON.stringify(mergeConfig({ opening: { owner } }), null, 2)}\n`, 'utf8');

  setOwner('bridge');
  let r = openingBlock(root, 's1', { role: 'A' });
  assert.equal(r.first, false);
  assert.equal(r.reason, 'owner-bridge', 'bridge 是默认：插件让路，行为与加这个功能之前一致');
  assert.equal(isOpened(root, 's1'), false, 'bridge 档下不许写标记（插件什么都没做）');

  setOwner('plugin');
  r = openingBlock(root, 's1', { role: 'A' });
  assert.equal(r.first, true, 'plugin 档要真的给');
  assert.equal(r.warn, undefined);

  setOwner('both');
  resetOpened(root, 's1');
  r = openingBlock(root, 's1', { role: 'A' });
  assert.equal(r.first, true, 'both 也要给');
  assert.match(r.warn ?? '', /both/, 'both 必须自报"会双注入"—— 这是对比测试专用档');
}));

test('O8. enabled=false 压过 owner=plugin（关掉就是全关）', withLib((root) => {
  writeFileSync(join(root, 'config.json'),
    `${JSON.stringify(mergeConfig({ opening: { enabled: false, owner: 'plugin' } }), null, 2)}\n`, 'utf8');
  const r = openingBlock(root, 's1', { role: 'A' });
  assert.equal(r.first, false);
  assert.equal(r.reason, 'disabled');
}));

test('O9. 运行时证据：上下文里有桥接【开工包】就让路（与配置无关，force 也越不过）', withLib((root) => {
  const bridgeCtx = `${BRIDGE_MARK}下面这些只在这个会话开头给一次……\n\n【对话要求】……\n`;
  const r = openingBlock(root, 's1', { role: 'A', context: bridgeCtx });
  assert.equal(r.first, false);
  assert.equal(r.reason, 'bridge-in-context');
  assert.equal(isOpened(root, 's1'), false, '让路时不许写标记（下轮还要再判一次）');

  // force 越得过配置闸，越不过"我已经看见了"这个事实
  assert.equal(openingBlock(root, 's1', { role: 'A', context: bridgeCtx, force: true }).reason, 'bridge-in-context');

  // 我们自己的标记同理（会话被复用/重放时不要再来一遍）
  assert.equal(
    openingBlock(root, 's1', { role: 'A', context: `${OPENING_MARK}……\n` }).reason,
    'already-in-context',
  );
}));

test('O10. 防重复只认**行首**的标记：散文里提到【开工包】不算证据', withLib((root) => {
  // 这条是实测打出来的：本项目叙事库里真有一条写着「见【开工包】就让路」。
  // 用 includes() 的话，凡是引用过那段历史的上下文都会永久让路 —— 而记忆库
  // 讲的就是记忆注入本身，这种自指是常态，不是边角情况。
  const prose = '他问：那套「加了防重复检测，见【开工包】就让路」的做法能不能抄？\n';
  const r = openingBlock(root, 's1', { role: 'A', context: prose });
  assert.equal(r.first, true, '句子中间提到这四个字不算"有人注入过"');

  // 行首（允许前导空格）才算
  assert.equal(openingBlock(root, 's2', { role: 'A', context: `  ${BRIDGE_MARK}x` }).reason, 'bridge-in-context');
}));

test('O11. 每一步都写一行日志（成功也写）——迁移期要能回答"这轮到底谁注入了"', withLib((root) => {
  openingBlock(root, 's1', { role: 'A' });          // inject
  openingBlock(root, 's1', { role: 'A' });          // already-opened
  const p = join(root, 'logs', `opening-${new Date().getFullYear()}${String(new Date().getMonth() + 1).padStart(2, '0')}.jsonl`);
  assert.ok(existsSync(p), 'opening-YYYYMM.jsonl 该被建出来');
  const rows = readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(rows.length >= 2);
  assert.equal(rows[0].action, 'inject');
  assert.equal(rows[0].reason, 'inject');
  assert.equal(rows[1].action, 'skip');
  assert.equal(rows[1].reason, 'already-opened');
  for (const row of rows) {
    assert.ok(row.ts && row.session === 's1' && typeof row.chars === 'number' && row.marker);
  }

  // log:false 一个字节都不写（CLI 之外的调用方可能自己有日志）
  const before = rows.length;
  openingBlock(root, 's3', { role: 'A', log: false });
  const after = readFileSync(p, 'utf8').split('\n').filter(Boolean).length;
  assert.equal(after, before, 'log:false 不该写');
}));

// ── 内容 ────────────────────────────────────────────────────────────

test('O12. 块内容是任务卡 + 最近 3 条叙事，按 created 倒序取；不含角色卡与对话要求', withLib((root) => {
  const r = renderOpening(root, { sessionId: 's', role: 'A' });
  assert.match(r.block, /【当前任务】/);
  assert.match(r.block, /- 下一步：接 CLI/);
  assert.match(r.block, /【上次做到】/);

  assert.equal(r.narration.length, 3, '默认 3 条');
  assert.deepEqual(r.narration.map((x) => x.id), ['n90004', 'n90003', 'n90002'], '取的是最近 3 条（倒序）');
  // 渲染时按时间正序排（旧的在上）—— 读起来是"我们怎么走到这一步"
  const lines = r.block.split('【上次做到】')[1].trim().split('\n');
  assert.deepEqual(lines.map((l) => l.slice(2, 7)), ['11-22', '11-25', '11-28']);

  // 不抢壳的活：角色卡与对话要求都不该出现在这里
  assert.doesNotMatch(r.block, /角色/, '角色卡是桥接/壳的事，核不该抢');
  assert.doesNotMatch(r.block, /对话要求/);
}));

test('O13. 叙事正文里重复的行首日期会被剥掉（但区间「11-25 到 11-26」不剥）', withLib((root) => {
  writeFileSync(join(root, 'narrative/nodes-narrative.jsonl'), [
    '{"id":"n90001","text":"11-28 他问共现分该不该调大","created":"2026-11-28T10:00:00+08:00"}',
    '{"id":"n90002","text":"11-25 到 11-26 调两根管道","created":"2026-11-25T10:00:00+08:00"}',
    '',
  ].join('\n'), 'utf8');
  const r = renderOpening(root, { sessionId: 's' });
  assert.match(r.block, /- 11-28 · 他问共现分该不该调大/, '重复的日期该剥掉');
  assert.match(r.block, /- 11-25 · 11-25 到 11-26 调两根管道/, '区间的一端不能剥（剥了就变成"截止日期"）');
}));

test('O14. 预算：maxChars 是硬上限，超了从后往前砍（先丢最老的叙事）', withLib((root) => {
  const wide = renderOpening(root, { sessionId: 's', maxChars: 2000 });
  assert.ok(wide.chars <= 2000);

  for (const mc of [80, 120, 160, 200, 300, 800]) {
    const r = renderOpening(root, { sessionId: 's', maxChars: mc });
    assert.ok(r.chars <= mc, `maxChars=${mc} 却出了 ${r.chars} 字`);
  }

  // 紧到只剩几行时，任务卡还在、叙事先掉（"下一步"比"上次的细节"重要）
  const tight = renderOpening(root, { sessionId: 's', maxChars: 160 });
  assert.match(tight.block, /【当前任务】/);
  assert.ok(tight.narration.length < wide.narration.length, '紧预算时叙事该先被砍');
}));

test('O15. 叙事读不到/坏行不影响任务卡（IO 失败静默降级）', withLib((root) => {
  writeFileSync(join(root, 'narrative/nodes-narrative.jsonl'),
    'not json\n{"id":"n90002","text":"好的那条","created":"2026-11-28T10:00:00+08:00"}\n{"oops":\n', 'utf8');
  const r = renderOpening(root, { sessionId: 's' });
  assert.match(r.block, /【当前任务】/, '坏行不许让整块消失');
  assert.deepEqual(r.narration.map((x) => x.id), ['n90002']);
}));

// ── 落盘与清理 ──────────────────────────────────────────────────────

test('O16. 标记落在 <库根>/work/opening.json，结构是 { v, sessions }', withLib((root) => {
  assert.equal(openedPath(root), join(root, OPENED_REL));
  openingBlock(root, 's1', { role: 'A' });
  assert.ok(existsSync(join(root, 'work/opening.json')));
  const raw = JSON.parse(readFileSync(join(root, 'work/opening.json'), 'utf8'));
  assert.equal(raw.v, 1);
  assert.equal(typeof raw.sessions.s1.marker, 'string');
  assert.match(raw.sessions.s1.at, /^\d{4}-\d{2}-\d{2}T/);
}));

test('O17. 清理：超过 keepDays（默认 7）的记录在**写入时**被清掉', withLib((root) => {
  assert.equal(DEFAULT_KEEP_DAYS, 7);
  const day = 86400000;
  const at = (n) => new Date(Date.now() - n * day).toISOString();
  writeOpened(root, {
    'old-8': { marker: 'm', at: at(8) },
    'old-30': { marker: 'm', at: at(30) },
    fresh: { marker: 'm', at: at(1) },
  });

  // 读路径**不清**：`--status` 只是看一眼，不该顺手写盘
  assert.equal(Object.keys(readOpened(root).sessions).length, 3);

  const r = markOpened(root, 'new-one', 'v1|session|new-one|role:|lib:x');
  assert.equal(r.ok, true, r.error);
  assert.deepEqual([...r.dropped].sort(), ['old-30', 'old-8']);

  const left = Object.keys(readOpened(root).sessions).sort();
  assert.deepEqual(left, ['fresh', 'new-one']);
}));

test('O18. pruneOpened 是纯函数：at 解析不出来的按过期清（留在筛里的代价不对称）', () => {
  const now = Date.parse('2026-11-29T00:00:00+08:00');
  const { kept, dropped } = pruneOpened({
    ok: { marker: 'a', at: '2026-11-28T00:00:00+08:00' },
    'bad-at': { marker: 'b', at: '不是时间' },
    'no-at': { marker: 'c', at: '' },
  }, 7, now);
  assert.deepEqual(Object.keys(kept), ['ok']);
  assert.deepEqual(dropped.sort(), ['bad-at', 'no-at']);

  // keepDays=0 → 一律清掉（"这次之后谁都不许算开过"，重测用）。
  // 注意它清的是**所有比 now 早的记录**，不是"只清 30 天前" —— 0 天的意思就是没有宽限期。
  assert.deepEqual(pruneOpened({ a: { marker: 'm', at: '2026-11-28T00:00:00+08:00' } }, 0, now).dropped, ['a']);
});

test('O19. 标记文件坏了当作"没有标记"，不抛（多注入一次 < 把人挡在外面）', withLib((root) => {
  writeFileSync(join(root, 'work/opening.json'), '{ 坏 JSON', 'utf8');
  const r = readOpened(root);
  assert.equal(r.ok, false);
  assert.deepEqual(r.sessions, {});
  // 仍然能正常工作
  assert.equal(openingBlock(root, 's1', { role: 'A' }).first, true);
}));

test('O20. 裸映射（没有 v/sessions 两层）也认 —— 手改过的文件不该把人挡住', withLib((root) => {
  writeFileSync(join(root, 'work/opening.json'),
    `${JSON.stringify({ s1: { marker: 'x', at: '2026-11-29T00:00:00+08:00' } }, null, 2)}\n`, 'utf8');
  assert.deepEqual(Object.keys(readOpened(root).sessions), ['s1']);
  assert.equal(isOpened(root, 's1'), true);
}));

test('O21. reset：给 session 只清那一个；不给就清全部（重测时人记不住用过哪些 id）', withLib((root) => {
  openingBlock(root, 'a', { role: 'r' });
  openingBlock(root, 'b', { role: 'r' });
  assert.deepEqual(resetOpened(root, 'a').removed, ['a']);
  assert.deepEqual(Object.keys(readOpened(root).sessions), ['b']);
  assert.deepEqual(resetOpened(root, '').removed, ['b']);
  assert.deepEqual(Object.keys(readOpened(root).sessions), []);
}));

test('O22. listOpened / openingStatus 给出 ageDays 与 expired，且配置三档原样带出', withLib((root) => {
  const day = 86400000;
  writeOpened(root, {
    old: { marker: 'm', at: new Date(Date.now() - 9 * day).toISOString() },
    fresh: { marker: 'm2', at: new Date(Date.now() - 1 * day).toISOString() },
  });
  const st = openingStatus(root);
  assert.equal(st.ok, true);
  assert.equal(st.cfg.owner, 'plugin');
  assert.equal(st.cfg.enabled, true);
  assert.equal(st.cfg.maxChars, 800);
  assert.equal(st.cfg.keepDays, 7);
  const old = st.sessions.find((s) => s.session === 'old');
  assert.ok(old.ageDays >= 8 && old.ageDays <= 10, `ageDays=${old.ageDays}`);
  assert.equal(old.expired, true);
  assert.equal(st.sessions.find((s) => s.session === 'fresh').expired, false);
}));

test('O23. loadOpeningCfg：配置坏了回默认值，不抛（这是每次会话开头都调的路径）', (t) => {
  const root = tmp();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'config.json'), '{ "opening": { "owner": "bridg" } }', 'utf8');
  const cfg = loadOpeningCfg(root);
  assert.equal(cfg.opening.owner, 'bridge', '坏配置回默认，不是抛异常挡住聊天');
  // 已经加载好的配置优先（CLI 那条路径：配置错由 CLI 报，不该在这里又判一次）
  const passed = mergeConfig({ opening: { owner: 'plugin' } });
  assert.equal(loadOpeningCfg(root, passed).opening.owner, 'plugin');
});

test('O24. markOpened 写不进去时仍然把块给出去，但带 warn（否则人会以为内核坏了）', withLib((root) => {
  // 用目录占住 opening.json 的位置 → 写入必失败
  rmSync(join(root, 'work/opening.json'), { force: true });
  mkdirSync(join(root, 'work/opening.json'), { recursive: true });
  const r = openingBlock(root, 's1', { role: 'A' });
  assert.equal(r.first, true, '标记写不进去不该连块也不给');
  assert.match(r.warn ?? '', /mark-failed/);
  // 下一轮会重复注入 —— 那是这个降级方向的已知代价，写在这里防后来的人以为是 bug
  assert.equal(openingBlock(root, 's1', { role: 'A' }).first, true);
}));

test('O25. opening.enabled 是布尔、owner 是枚举：写在 DEFAULTS 里而且被校验', () => {
  const cfg = mergeConfig({});
  assert.equal(cfg.opening.enabled, true);
  assert.equal(cfg.opening.owner, 'bridge', '默认必须是 bridge：加这个功能之前的行为要逐字节保住');
  assert.equal(cfg.opening.maxChars, 800);
  assert.equal(cfg.opening.keepDays, 7);

  for (const bad of ['bridg', 'Plugin', true, 'BOTH']) {
    assert.throws(() => mergeConfig({ opening: { owner: bad } }), /opening\.owner/);
  }
  for (const bad of ['true', 1, 'false']) {
    assert.throws(() => mergeConfig({ opening: { enabled: bad } }), /opening\.enabled/);
  }
  assert.throws(() => mergeConfig({ opening: { maxChars: 0 } }), /opening\.maxChars/);
  assert.throws(() => mergeConfig({ opening: { keepDays: -1 } }), /opening\.keepDays/);
});
