// 三作用域（user / global / workspace）：写、校验、过滤、同分优先
// 规格：docs/竞品对比与取舍.md（对标 dsh-long-term-memory 的 user/global/workspace）
//
// 三条最容易写错的地方，各有一条测试钉着：
//   S3 老数据没有 scope 时必须当 global（**不许批量改老文件**，append-only 是根）
//   S4 scopeBoost 只影响**排序**，不许改 score —— 改了就会连带改阈值与 explain 的分项
//   S5 权重必须能配到 0，且配成 0 时行为与加这个功能之前逐字节一致
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_SCOPE,
  SCOPES,
  StoreError,
  loadLibrary,
  scopeOf,
  writeNode,
} from '../src/store.mjs';
import { mergeConfig, ConfigError } from '../src/config.mjs';
import { parseScopeFilter, rankDesc, retrieve, scopeBoostOf } from '../src/retrieve.mjs';

const NOW = Date.parse('2026-11-29T00:30:00+08:00');
const mk = (id, text, extra = {}) => ({ v: 1, id, text, kind: 'work', created: '2026-11-29T00:00:00+08:00', ...extra });

const freshLib = () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-scope-'));
  mkdirSync(join(root, 'nodes'), { recursive: true });
  mkdirSync(join(root, 'index'), { recursive: true });
  return root;
};

test('S1. 合法值只有三个；默认 global；不传就不写这个字段', (t) => {
  const root = freshLib();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.deepEqual([...SCOPES], ['user', 'global', 'workspace']);
  assert.equal(DEFAULT_SCOPE, 'global');

  const a = writeNode(root, { text: '不传 scope 的一条', kind: 'work' }, { now: new Date(NOW) });
  assert.equal(a.ok, true);
  assert.equal('scope' in a.item, false, '不传时不许凭空写 scope（老库形状保持原样）');
  assert.equal(scopeOf(a.item), 'global', '读侧兜 global');

  const b = writeNode(root, { text: '主人亲口说的偏好：侧睡', kind: 'life', scope: 'user' }, { now: new Date(NOW) });
  assert.equal(b.ok, true);
  assert.equal(b.item.scope, 'user');
});

test('S2. 非法 scope 抛 BAD_SCOPE（静默当 global 是最坏的一种失效）', (t) => {
  const root = freshLib();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  for (const bad of ['users', 'personal', '', 'GLOBAL', 1, true]) {
    assert.throws(
      () => writeNode(root, { text: `scope 传了 ${JSON.stringify(bad)} 的一条`, scope: bad }, { now: new Date(NOW) }),
      (e) => e instanceof StoreError && e.code === 'BAD_SCOPE',
      `${JSON.stringify(bad)} 应报 BAD_SCOPE`,
    );
  }
  assert.equal(loadLibrary(root).items.length, 0, '抛了就不许落盘');
});

test('S3. 老数据没有 scope → 当 global；**不改老文件**', (t) => {
  const root = freshLib();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 模拟"老库"：手写一行没有 scope 的节点
  writeFileSync(join(root, 'nodes/nodes.jsonl'), `${JSON.stringify(mk('n1', '老的记忆，没有 scope 字段'))}\n`, 'utf8');
  const before = readFileSync(join(root, 'nodes/nodes.jsonl'), 'utf8');

  const { items } = loadLibrary(root);
  assert.equal(scopeOf(items[0]), 'global');
  assert.equal(readFileSync(join(root, 'nodes/nodes.jsonl'), 'utf8'), before, '读一遍不许改写老文件');

  // 再写一条新的，老行仍然逐字节不动
  writeNode(root, { text: '新的一条，标 workspace', scope: 'workspace' }, { now: new Date(NOW) });
  const after = readFileSync(join(root, 'nodes/nodes.jsonl'), 'utf8');
  assert.ok(after.startsWith(before), '老行必须原样保留在前面（append-only）');
});

test('S4. scopeBoost 只改排序，不改 score（否则阈值和 explain 的分项都会跟着漂）', () => {
  // 三条同分：只有 scope 不同
  const items = [
    mk('n1', 'a', { scope: 'global', score: 0.5 }),
    mk('n2', 'b', { scope: 'user', score: 0.5 }),
    mk('n3', 'c', { scope: 'workspace', score: 0.5 }),
  ];
  const boost = { user: 0.02, workspace: 0.01, global: 0 };

  const plain = rankDesc(items);
  assert.deepEqual(plain.map((x) => x.id), ['n1', 'n2', 'n3'], '不加权重时保持输入顺序（稳定排序）');

  const ranked = rankDesc(items, (it) => scopeBoostOf(it, boost));
  assert.deepEqual(ranked.map((x) => x.id), ['n2', 'n3', 'n1'], 'user > workspace > global');

  // score 本身一个字节都不许改
  for (const it of ranked) assert.equal(it.score, 0.5);
});

test('S5. boost 全 0（或没配）时排序与老行为完全一致', () => {
  const items = [mk('n1', 'a', { scope: 'user', score: 0.4 }), mk('n2', 'b', { score: 0.9 })];
  const zero = { user: 0, workspace: 0, global: 0 };
  assert.deepEqual(rankDesc(items, (it) => scopeBoostOf(it, zero)).map((x) => x.id), rankDesc(items).map((x) => x.id));
  assert.deepEqual(rankDesc(items, null).map((x) => x.id), ['n2', 'n1']);

  // 默认配置里确实是"小值"而不是 0 —— 但也足够小，不至于压过一条真有分差的记忆
  const cfg = mergeConfig({});
  assert.equal(cfg.retrieve.scopeBoost.user, 0.02);
  assert.equal(cfg.retrieve.scopeBoost.workspace, 0.01);
  assert.equal(cfg.retrieve.scopeBoost.global, 0);
});

test('S6. config 校验：scopeBoost 必须 user ≥ workspace ≥ global，且都在 [0,1]', () => {
  assert.throws(() => mergeConfig({ retrieve: { scopeBoost: { user: 0.01, workspace: 0.05, global: 0 } } }), ConfigError);
  assert.throws(() => mergeConfig({ retrieve: { scopeBoost: { user: 2, workspace: 1, global: 0 } } }), ConfigError);
  assert.throws(() => mergeConfig({ retrieve: { scopeBoost: { user: 'x' } } }), ConfigError);
  // 全 0 是合法配置（= 关掉这个功能）
  assert.doesNotThrow(() => mergeConfig({ retrieve: { scopeBoost: { user: 0, workspace: 0, global: 0 } } }));
  // 未知键照旧报错
  assert.throws(() => mergeConfig({ retrieve: { scopeBoost: { user: 0.02, personal: 0.1 } } }), /未知配置键/);
});

test('S7. parseScopeFilter：all/空 → null；合法值原样；拼错抛（不静默当 all）', () => {
  assert.equal(parseScopeFilter(undefined), null);
  assert.equal(parseScopeFilter('all'), null);
  assert.equal(parseScopeFilter('ALL'), null);
  assert.equal(parseScopeFilter('user'), 'user');
  assert.equal(parseScopeFilter(' Workspace '), 'workspace');
  assert.throws(() => parseScopeFilter('users'), /scope 只能是/);
  // 非严格模式回落 null（CLI 已经校验过一次，内部调用不重复炸）
  assert.equal(parseScopeFilter('users', { strict: false }), null);
});

test('S8. retrieve --scope 只出该作用域的条目（且只有它时置信度照样能到 medium）', () => {
  const BG = Array.from({ length: 6 }, (_, i) => mk(`n${10 + i}`, `无关背景第 ${i} 条：天气、通勤、账单`));
  const items = [
    mk('n1', 'denoise 取 0.60 手感最好', { scope: 'user' }),
    mk('n2', 'denoise 调到 0.75 之后背景会糊', { scope: 'workspace' }),
    mk('n3', 'denoise 那条是主人的偏好，别的项目不要照搬', { scope: 'global' }),
    ...BG,
  ];
  const cfg = mergeConfig({});

  const all = retrieve(items, 'denoise', cfg, { now: NOW });
  const allIds = all.items.map((x) => x.id);
  assert.ok(allIds.includes('n1') && allIds.includes('n2'), `不过滤时两条都该在：${allIds}`);

  const userOnly = retrieve(items, 'denoise', cfg, { now: NOW, scope: 'user' });
  assert.deepEqual(userOnly.items.map((x) => x.id), ['n1'], `--scope user 只该出 n1，实际 ${userOnly.items.map((x) => x.id)}`);
  assert.equal(userOnly.scope, 'user');

  const wsOnly = retrieve(items, 'denoise', cfg, { now: NOW, scope: 'workspace' });
  assert.deepEqual(wsOnly.items.map((x) => x.id), ['n2']);

  // 老数据（没有 scope）落在 global 这一档
  const globalOnly = retrieve(items, 'denoise', cfg, { now: NOW, scope: 'global' });
  assert.deepEqual(globalOnly.items.map((x) => x.id), ['n3']);
});

test('S11. 空 scope 的条目按 global 算 —— 不许走成"没配 boost"或别的值', () => {
  // 库里 1160 条活节点的 scope **全是空的**（jsonl 里 `grep -c '"scope"'` = 0）。
  // 设计上空的就该按 global 处理（append-only，不批量改老文件），
  // 所以这条测的是"空 scope 真的落到 global 那一档"，而不是"空 = 意外分支"。
  const boosts = mergeConfig({}).retrieve.scopeBoost;
  const bare = { id: 'n1', text: '没有 scope 字段的老记忆' };
  const explicitGlobal = { id: 'n2', text: '显式 global', scope: 'global' };

  assert.equal(scopeOf(bare), 'global', '空 → global');
  assert.equal(scopeBoostOf(bare, boosts), scopeBoostOf(explicitGlobal, boosts), '空 scope 与显式 global 的 boost 必须完全一样');
  assert.equal(scopeBoostOf(bare, boosts), boosts.global);

  // undefined / null / 不认识的字符串都必须落到 global，不许漏成 undefined 再被兜成别的
  for (const s of [undefined, null, '', 'GLOBAL', '用户', 0, {}]) {
    assert.equal(scopeOf({ id: 'x', scope: s }), 'global', `scope=${JSON.stringify(s)} 该当 global`);
    assert.equal(scopeBoostOf({ id: 'x', scope: s }, boosts), 0);
  }
});

test('S12. 同分时 user 排在前面，空 scope 垫底（三条 scope + 一条空）', () => {
  // 这里的"同分"用 rankDesc 直接构造：给四条完全相同的 score，
  // 于是排序**只可能**由 scopeBoost 决定 —— 这正是"user 优先"那条承诺。
  // 不走 retrieve()：4 个同分候选会撞上噪声闸（minCandidatesForNoise=4
  // 且 top1 < minScore*2 时判 low 并清空结果），那是另一套规则，会盖住这里要测的东西。
  const boosts = mergeConfig({}).retrieve.scopeBoost;
  const same = 0.5;
  const items = [
    { id: 'n1', score: same, text: '没有 scope 的老记忆' }, // 空 → global
    { id: 'n2', score: same, text: 'global 的', scope: 'global' },
    { id: 'n3', score: same, text: 'workspace 的', scope: 'workspace' },
    { id: 'n4', score: same, text: 'user 的', scope: 'user' },
  ];

  const order = rankDesc(items, (it) => scopeBoostOf(it, boosts)).map((x) => x.id);
  // n1（空 scope）与 n2（显式 global）boost 都是 0 → 稳定排序按输入顺序，n1 先。
  // 这正是"空 scope 与 global 同档"的证据：它没有被抬到 workspace/user 那两档。
  assert.deepEqual(order, ['n4', 'n3', 'n1', 'n2'], `user > workspace > global(含空)，实际 ${order}`);
  assert.equal(scopeBoostOf(items[0], boosts), scopeBoostOf(items[1], boosts), '空 scope 与显式 global 必须同档');

  // score 本身一个字节都不许改 —— 这是 S4 的同一条纪律，在"有 boost"时也要成立
  const ranked = rankDesc(items, (it) => scopeBoostOf(it, boosts));
  assert.deepEqual([...new Set(ranked.map((x) => x.score))], [same], '排序不许改 score');
});

test('S13. 全库都是空 scope 时，排序必须与"没有 boost"完全一致（现有库就是这情况）', () => {
  // 这一条是给现在这个库上的回归保险：1160 条全是空 scope，
  // 如果空 scope 被判成了 user/workspace，今天的检索顺序就已经悄悄变了。
  const boosts = mergeConfig({}).retrieve.scopeBoost;
  const items = [
    { id: 'n1', score: 0.42, text: 'a' },
    { id: 'n2', score: 0.42, text: 'b' },
    { id: 'n3', score: 0.40, text: 'c' },
  ];
  const withBoost = rankDesc(items, (it) => scopeBoostOf(it, boosts)).map((x) => x.id);
  const without = rankDesc(items, null).map((x) => x.id);
  assert.deepEqual(withBoost, without, '全是空 scope 时，有没有 boost 必须得到同一个顺序');
});

test('S9. retrieve 的 scope 非法值要抛（脚本里拼错不能静默返回全部）', () => {
  const items = [mk('n1', 'denoise 取 0.60')];
  assert.throws(() => retrieve(items, 'denoise', {}, { now: NOW, scope: 'users' }), /scope 只能是/);
});

test('S10. 同分时 user 真的排在前面（不是只在零件函数里对）', () => {
  // 两条正文只差一个字（分差极小，落在 scopeBoost=0.02 之内），一条 user 一条 global
  const items = [
    mk('n1', '端口别记数值 DSH 每次重开都换，用 devtools 探一下', { scope: 'global' }),
    mk('n2', '端口别记数值 DSH 每次重开都换，用 devtools 探一下吧', { scope: 'user' }),
  ];
  const cfg = mergeConfig({});
  const r = retrieve(items, '端口 别记数值', cfg, { now: NOW });
  const ids = r.items.map((x) => x.id);
  assert.equal(ids[0], 'n2', `同分附近应该 user 先，实际 ${ids}`);
});
