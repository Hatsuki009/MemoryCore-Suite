// 记忆整理中间层：日报 → 隔天确认 → 补入（+ 快照）
//
// 这一套测试的重点**不是**"功能能跑"，而是**三道闸真的挡得住**。
// 所以每条闸都有一个"如果闸坏了，这条会失败"的用例，而不是只测 happy path。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildDigest,
  dateKey,
  digestPathOf,
  formatDigest,
  parseDateKey,
  readDigest,
  writeDigest,
} from '../src/digest.mjs';
import { applyDigest, checkGateOne, checkGateThree, checkGateTwo, rejectItem, rollbackBatch } from '../src/apply.mjs';
import { loadLibrary } from '../src/store.mjs';
import {
  isoWeekKey,
  listSnapshots,
  makeSnapshot,
  parseSnapshotName,
  pruneSnapshots,
  restoreSnapshot,
  snapshotSummary,
  verifySnapshot,
} from '../src/snapshot.mjs';
import { mergeConfig, DEFAULTS, ConfigError } from '../src/config.mjs';

// ─────────────────────────── 造库 ───────────────────────────

/**
 * 造一个最小可用的库。
 *
 * 为什么老要自己造：真实库太大（1151 条），而这一层要测的是"某条建议执行后
 * 库变成什么样"—— 用小库才能把预期写死成断言，不然只能断言"没崩"。
 */
function makeLib({ nodes = [], tombstones = [], config = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'digest-'));
  mkdirSync(join(dir, 'nodes'), { recursive: true });
  mkdirSync(join(dir, 'review'), { recursive: true });
  const lines = nodes.map((n) => JSON.stringify({ v: 1, kind: 'work', created: '2026-11-01T10:00:00+08:00', ...n }));
  writeFileSync(join(dir, 'nodes', 'nodes.jsonl'), lines.length ? `${lines.join('\n')}\n` : '', 'utf8');
  if (tombstones.length) {
    writeFileSync(
      join(dir, 'nodes', 'tombstones.jsonl'),
      `${tombstones.map((t) => JSON.stringify({ v: 1, dead: true, created: '2026-11-02T10:00:00+08:00', ...t })).join('\n')}\n`,
      'utf8',
    );
  }
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ dataDir: '.', ...config }, null, 2), 'utf8');
  return dir;
}

const REV = (date) => {
  // 把 YYYYMMDD 变成 Date（本地）
  const d = parseDateKey(date);
  return d;
};

// ────────────────────────── 闸一：日落 ──────────────────────────

test('G1a. 当天生成的日报，当天 --apply 必须被拒绝（这是整套设计的地基）', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '端口 3100 是控制台' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = new Date(2026, 10, 29, 10, 0, 0); // 2026-11-29 10:00 本地
  const digest = buildDigest(dir, { now });
  writeDigest(dir, digest);
  assert.equal(digest.date, '20261129');

  const r = applyDigest(dir, '20261129', { now, snapshot: false });
  assert.equal(r.ok, false);
  assert.equal(r.refused, 'gate1', '当天应用必须被闸一拒绝');
  assert.match(r.reason, /必须隔一天/);
  // 拒绝 == 一个字节都没动：库里不能出现 annotations/tombstones
  assert.equal(existsSync(join(dir, 'annotations.jsonl')), false, '被拒绝时不许写标注');
  assert.equal(existsSync(join(dir, 'nodes', 'tombstones.jsonl')), false, '被拒绝时不许写墓碑');
  assert.equal(existsSync(join(dir, 'review', 'applied.jsonl')), false, '被拒绝时不许写执行流水');
});

test('G1b. 昨天生成的，今天可以应用', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '一句话，端口记 3100 吧' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const made = new Date(2026, 10, 28, 10, 0, 0);
  const digest = buildDigest(dir, { now: made });
  // 造一条确定可执行的建议（真实库里不一定有可执行的项）
  digest.items = [{
    id: 'orph-001', type: 'orphan', action: 'annotate', targets: ['n1'], keep: null,
    patches: { n1: { source: 'orphan:x.md（原来源已失）' } },
    reason: 'test', needsReview: false, status: 'pending',
  }];
  writeDigest(dir, digest);

  const today = new Date(2026, 10, 29, 9, 0, 0);
  const r = applyDigest(dir, '20261128', { now: today, snapshot: false });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.applied, 1);
  const { items } = loadLibrary(dir);
  assert.equal(items[0].source, 'orphan:x.md（原来源已失）');
});

test('G1c. 未来日期的日报一律拒绝；非法日期拒绝', () => {
  const now = new Date(2026, 10, 29, 10, 0, 0);
  assert.equal(checkGateOne('20261130', now).ok, false);
  assert.equal(checkGateOne('20261129', now).ok, false);
  assert.equal(checkGateOne('20261128', now).ok, true);
  assert.equal(checkGateOne('2026-11-28', now).ok, false);
  assert.equal(checkGateOne('20260231', now).ok, false, '2 月 31 号不是合法日期');
});

// ────────────────────────── 闸二：人工否决 ──────────────────────────

test('G2a. --reject 之后 --apply 跳过那一项，其余照常执行', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '条目一，端口 3100' }, { id: 'n2', text: '条目二，路径 /a' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const made = new Date(2026, 10, 28, 10, 0, 0);
  const digest = buildDigest(dir, { now: made });
  digest.items = [
    { id: 'orph-001', type: 'orphan', action: 'annotate', targets: ['n1'], needsReview: false, status: 'pending', patches: { n1: { source: 'orphan:a' } }, reason: 'a' },
    { id: 'orph-002', type: 'orphan', action: 'annotate', targets: ['n2'], needsReview: false, status: 'pending', patches: { n2: { source: 'orphan:b' } }, reason: 'b' },
  ];
  writeDigest(dir, digest);

  const rej = rejectItem(dir, '20261128', 'orph-001');
  assert.equal(rej.ok, true);
  assert.equal(readDigest(dir, '20261128').items[0].status, 'rejected');

  const today = new Date(2026, 10, 29, 9, 0, 0);
  const r = applyDigest(dir, '20261128', { now: today, snapshot: false });
  assert.equal(r.applied, 1, '只应执行 1 项');
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0].reason, /被否决/);

  const { items } = loadLibrary(dir);
  const n1 = items.find((x) => x.id === 'n1');
  const n2 = items.find((x) => x.id === 'n2');
  assert.equal(n1.source, undefined, '被否决的那一项绝不能被执行');
  assert.equal(n2.source, 'orphan:b', '没被否决的那一项要执行');
});

test('G2b. 整份 rejected: true → 一项都不执行', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '条目一，端口 3100' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const digest = buildDigest(dir, { now: new Date(2026, 10, 28, 10, 0, 0) });
  digest.items = [{ id: 'orph-001', type: 'orphan', action: 'annotate', targets: ['n1'], needsReview: false, status: 'pending', patches: { n1: { source: 'orphan:a' } }, reason: 'a' }];
  writeDigest(dir, digest);
  rejectItem(dir, '20261128', null, { all: true });

  const r = applyDigest(dir, '20261128', { now: new Date(2026, 10, 29, 9, 0, 0), snapshot: false });
  assert.equal(r.applied, 0);
  assert.match(r.reason, /闸二|否决/);
});

test('G2c. needsReview 的项 --apply 永远不碰（这是"不硬判"落成机制的地方）', () => {
  const digest = { items: [], rejected: false };
  assert.equal(checkGateTwo(digest, { id: 'noise-001', status: 'pending', needsReview: true }).ok, false);
  assert.equal(checkGateTwo(digest, { id: 'noise-001', status: 'pending', needsReview: false }).ok, true);
  assert.equal(checkGateTwo(digest, { id: 'x', status: 'applied' }).ok, false);
  assert.equal(checkGateTwo(digest, { id: 'x', status: 'rolledBack' }).ok, false);
  assert.equal(checkGateTwo({ rejected: true }, { id: 'x', status: 'pending' }).ok, false);
});

// ────────────────────────── 闸三：体检不变差 ──────────────────────────

test('G3a. 基线掉超过容差 → 判定为退化', () => {
  const ok = (top1, warns = 0, fails = 0) => ({ ok: true, top1, warns, fails });
  const h = (warns, fails = 0) => ({ ok: true, warns, fails });

  assert.equal(
    checkGateThree({ health: h(3), baseline: ok(83.5) }, { health: h(3), baseline: ok(83.2) }, 0.5).regressed,
    false,
    '掉 0.3 点在容差内，不算退化',
  );
  assert.equal(
    checkGateThree({ health: h(3), baseline: ok(83.5) }, { health: h(3), baseline: ok(82.0) }, 0.5).regressed,
    true,
    '掉 1.5 点必须判退化',
  );
  assert.equal(
    checkGateThree({ health: h(3), baseline: ok(80) }, { health: h(4), baseline: ok(80) }, 0.5).regressed,
    true,
    '提醒项变多也算退化',
  );
  // 基线算不出来 ≠ 0 分：不能判成退化（否则一次读失败就把正常操作回滚掉）
  const unk = checkGateThree({ health: h(3), baseline: { ok: false, top1: Number.NaN } }, { health: h(3), baseline: ok(83) }, 0.5);
  assert.equal(unk.regressed, false, '不知道不能当成变差');
  assert.equal(unk.unknown, true, '但要如实标成"没验成"');
});

test('G3b. 造一条会掉基线的假建议 → apply 自动整批回滚，并记 rolledBack', (t) => {
  // 库：一条独特答案（n1），加上几条噪音。
  // 假建议：把 n1 标死 —— 它的自召回马上掉，Top-1 必然掉 1/4 = 25 个点。
  const nodes = [
    { id: 'n1', text: 'alpha 端口的真实取值是 3100，别记错' },
    { id: 'n2', text: 'bravo 目录在 D 盘下的某个位置' },
    { id: 'n3', text: 'charlie 脚本负责发图到 QQ' },
    { id: 'n4', text: 'delta 模型是 deepseek 那一个' },
  ];
  const dir = makeLib({ nodes });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const digest = buildDigest(dir, { now: new Date(2026, 10, 28, 10, 0, 0) });
  // 覆盖成一条"看起来合理但会掉基线"的建议：把正确答案标死
  digest.items = [{
    id: 'dup-001', type: 'duplicate', action: 'markDead', targets: ['n1'], keep: null,
    reason: '假建议：把一条正确记忆当成重复', needsReview: false, status: 'pending',
  }];
  writeDigest(dir, digest);

  const today = new Date(2026, 10, 29, 9, 0, 0);
  const r = applyDigest(dir, '20261128', { now: today, snapshot: false });

  assert.equal(r.ok, false, '闸三必须拦下');
  assert.equal(r.rolledBack, true, '必须自动回滚');
  assert.match(r.reason, /闸三/);
  assert.ok(r.verdict.deltas.top1 < -0.5, `Top-1 应当掉超过 0.5 点，实际 ${r.verdict.deltas.top1}`);

  // ── 回滚真的生效：n1 必须活过来 ──
  const { items } = loadLibrary(dir);
  const n1 = items.find((x) => x.id === 'n1');
  assert.equal(n1.dead, false, '回滚之后 n1 必须重新活着');
  assert.equal(n1.supersededBy, null);

  // ── 流水里要有 rolledBack 那一行 ──
  const log = readFileSync(join(dir, 'review', 'applied.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(log.some((x) => x.kind === 'applied' && x.itemId === 'dup-001'), '执行本身要有记录');
  const rb = log.find((x) => x.kind === 'rolledBack');
  assert.ok(rb, '必须有 rolledBack 记录');
  assert.deepEqual(rb.revived, ['n1']);

  // ── 日报里那一项要标成 rolledBack（否则明天 apply 会再跑一遍）──
  const after = readDigest(dir, '20261128');
  assert.equal(after.items[0].status, 'rolledBack');
  const again = applyDigest(dir, '20261128', { now: today, snapshot: false });
  assert.equal(again.applied ?? 0, 0, '被回滚过的项不许自动重试');
});

test('G3c. 基线没变差时正常通过，并把项标成 applied', (t) => {
  const nodes = [
    { id: 'n1', text: 'alpha 端口的真实取值是 3100，别记错' },
    { id: 'n2', text: 'bravo 目录在 D 盘下的某个位置' },
  ];
  const dir = makeLib({ nodes });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const digest = buildDigest(dir, { now: new Date(2026, 10, 28, 10, 0, 0) });
  // annotate 不改"活不活"，所以基线不受影响
  digest.items = [{
    id: 'orph-001', type: 'orphan', action: 'annotate', targets: ['n2'], keep: null,
    patches: { n2: { source: 'orphan:x' } }, reason: 'test', needsReview: false, status: 'pending',
  }];
  writeDigest(dir, digest);

  const r = applyDigest(dir, '20261128', { now: new Date(2026, 10, 29, 9, 0, 0), snapshot: false });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.rolledBack, undefined);
  assert.equal(readDigest(dir, '20261128').items[0].status, 'applied');
});

// ────────────────────────── 回滚材料 ──────────────────────────

test('R1. 每项执行前都把受影响节点原样落到 review/rollback/<date>-<itemId>.jsonl', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '条目一，端口 3100' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const digest = buildDigest(dir, { now: new Date(2026, 10, 28, 10, 0, 0) });
  digest.items = [{ id: 'orph-001', type: 'orphan', action: 'annotate', targets: ['n1'], needsReview: false, status: 'pending', patches: { n1: { source: 'o' } }, reason: 'a' }];
  writeDigest(dir, digest);
  applyDigest(dir, '20261128', { now: new Date(2026, 10, 29, 9, 0, 0), snapshot: false });

  const p = join(dir, 'review', 'rollback', '20261128-orph-001.jsonl');
  assert.ok(existsSync(p), '回滚材料必须存在');
  const rows = readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'n1');
  assert.equal(rows[0].deadBefore, false);
  assert.ok(rows[0].node, '要存整条原样节点');
});

test('R2. 回滚不碰"本来就死的"条目（否则回滚会把该死的标活）', (t) => {
  const dir = makeLib({
    nodes: [{ id: 'n1', text: '已经死了的条目' }],
    tombstones: [{ id: 'n1' }],
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = new Date(2026, 10, 29, 9, 0, 0);
  // 手工造一条"批量里有一项确实动过 n1"的记录，然后回滚
  const applied = [{
    date: '20261128', itemId: 'dup-001', action: 'markDead',
    before: [{ id: 'n1', missing: false, deadBefore: true, sourceBefore: null, staleBefore: false, node: { id: 'n1' } }],
  }];
  const rb = rollbackBatch(dir, applied, { now });
  assert.deepEqual(rb.revived, [], '执行前就是死的 → 不该被 revive');
  assert.equal(loadLibrary(dir).items[0].dead, true, '它必须还是死的');
});

// ────────────────────────── 日报内容 ──────────────────────────

test('D1. 完全重复（sha1 相同）→ duplicate 建议，保留最全那条，needsReview:false', (t) => {
  const dir = makeLib({
    nodes: [
      { id: 'n1', text: '端口 3100 是控制台，需要 console token' },
      { id: 'n2', text: '端口 3100 是控制台，需要 console token' },
    ],
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const d = buildDigest(dir);
  const dup = d.items.filter((x) => x.type === 'duplicate');
  assert.equal(dup.length, 1);
  assert.equal(dup[0].action, 'markDead');
  assert.equal(dup[0].keep, 'n1', '同长时保留序号小的（它先被记下来）');
  assert.deepEqual(dup[0].targets, ['n1', 'n2'], 'targets 是整组，执行时靠 keep 排除');
  assert.equal(dup[0].needsReview, false);
  assert.equal(d.stats.dupGroups, 1);
});

test('D2. stale：同一句话只差数字 → 标旧的 stale（不标死）', (t) => {
  const dir = makeLib({
    nodes: [
      { id: 'n1', text: 'denoise 固定在 0.75，背景会糊', created: '2026-11-01T10:00:00+08:00' },
      { id: 'n2', text: 'denoise 固定在 0.60，背景会糊', created: '2026-11-05T10:00:00+08:00' },
    ],
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const d = buildDigest(dir);
  const stale = d.items.filter((x) => x.type === 'stale');
  assert.equal(stale.length, 1);
  assert.deepEqual(stale[0].targets, ['n1'], '标旧的那条');
  assert.equal(stale[0].keep, 'n2', '新的那条是依据');
  assert.equal(stale[0].action, 'annotate', '过期只标注，绝不标死');
  assert.equal(stale[0].patch.stale, true);
});

test('D3. 时间分不清先后时不判 stale（宁可少报，不许标错方向）', (t) => {
  const dir = makeLib({
    nodes: [
      { id: 'n1', text: 'denoise 固定在 0.75，背景会糊', created: '2026-11-01T10:00:00+08:00' },
      { id: 'n2', text: 'denoise 固定在 0.60，背景会糊', created: '2026-11-01T10:00:00+08:00' },
    ],
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(buildDigest(dir).items.filter((x) => x.type === 'stale').length, 0);
});

test('D4. orphan：按文件归组（去行号），patch 按节点分开给', (t) => {
  const dir = makeLib({
    nodes: [
      { id: 'n1', source: 'sub/gone.md:6' },
      { id: 'n2', source: 'sub/gone.md:7' },
      { id: 'n3', source: 'sub/gone.md:8' },
    ],
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const d = buildDigest(dir);
  const orph = d.items.filter((x) => x.type === 'orphan');
  assert.equal(orph.length, 1, '同一个文件的三行必须归成一条');
  assert.deepEqual(orph[0].targets.sort(), ['n1', 'n2', 'n3']);
  assert.match(orph[0].reason, /sub\/gone\.md/);
  // 每条的 source 各不相同，所以必须是 patches（一个共用 patch 会把三条写成同一个值）
  assert.equal(orph[0].patch, undefined);
  assert.equal(orph[0].patches.n1.source, 'orphan:sub/gone.md:6（原来源已失）');
  assert.equal(orph[0].patches.n3.source, 'orphan:sub/gone.md:8（原来源已失）');
});

test('D5. 已标过 orphan 的不再重复报（否则每天日报都是同一批）', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', source: 'orphan:sub/gone.md:6（原来源已失）' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(buildDigest(dir).items.filter((x) => x.type === 'orphan').length, 0);
});

test('D6. URL / BV 号 / 人话不是"本地路径"，不算孤儿', (t) => {
  const dir = makeLib({
    nodes: [
      { id: 'n1', source: 'https://example.com/a.md' },
      { id: 'n2', source: 'BV1xx411c7mD' },
      { id: 'n3', source: '主人某天说的' },
    ],
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(buildDigest(dir).items.filter((x) => x.type === 'orphan').length, 0);
});

test('D6b. sourceRoots 下能找到的 source 不许生成 orphan patch —— 那会主动写坏数据', (t) => {
  // 这是 2026-11-29 那个假阳性的**真正代价**：doctor 只是报个数字，
  // 而这里每一条建议都带着 `patch: {source: 'orphan:…（原来源已失）'}`。
  // 判据错一次，点一次 apply 就把本来正确的出处改写成"已失"。
  // 实测真实库上会改写 432 条 —— 所以这条测试钉的是"判据必须与 doctor 一致"。
  const dir = makeLib({ nodes: [{ id: 'n1', source: 'sub/moved.md:6' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 库根下没有这个文件；只有一个额外根下有 —— 模拟"树搬走了"
  const roots = ['.', '/moved-tree'];
  const d = buildDigest(dir, {
    sourceRoots: roots,
    // 把"存在性"也一起注入不了，所以这里改走真实路径：造一个真存在的文件
  });
  // 上面那次是"真判"：/moved-tree 在磁盘上不存在 → 仍是孤儿，这是对的
  assert.equal(d.items.filter((x) => x.type === 'orphan').length, 1, '真找不到时仍要报（不能矫枉过正）');

  // 现在造一个真的能命中的额外根
  const moved = mkdtempSync(join(tmpdir(), 'moved-tree-'));
  t.after(() => rmSync(moved, { recursive: true, force: true }));
  mkdirSync(join(moved, 'sub'), { recursive: true });
  writeFileSync(join(moved, 'sub', 'moved.md'), '# 源文件还在\n', 'utf8');

  const d2 = buildDigest(dir, { sourceRoots: ['.', moved] });
  const orph = d2.items.filter((x) => x.type === 'orphan');
  assert.equal(orph.length, 0, '在别的根下找到了就不该生成 orphan 建议');
  assert.equal(d2.items.some((x) => JSON.stringify(x).includes('原来源已失')), false, '更不许带上"原来源已失"的 patch');
});

test('D7. noise 只报明显到不会错的，且一律 needsReview:true（永不自动执行）', (t) => {
  const dir = makeLib({
    nodes: [
      { id: 'n1', text: '好的' },
      { id: 'n2', text: '已改好' },
      { id: 'n3', text: '接着我把那个参数改成了 0.6，然后重启验证通过' },
      { id: 'n4', text: '端口是 3100，这个是真知识' },
    ],
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const d = buildDigest(dir);
  const noise = d.items.filter((x) => x.type === 'noise');
  assert.ok(noise.length >= 2, `应当报出"好的"和"已改好"，实际 ${noise.map((x) => x.targets).join('|')}`);
  for (const n of noise) {
    assert.equal(n.needsReview, true, 'noise 的处置不可逆，必须留给人');
    assert.equal(n.action, 'markDead');
  }
  assert.ok(!noise.some((n) => n.targets.includes('n4')), '有具体对象的真知识不该被当噪声');
});

test('D8. 空库给出空日报，不硬凑（"不要为了凑数硬判"）', (t) => {
  const dir = makeLib({ nodes: [] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const d = buildDigest(dir);
  assert.equal(d.items.length, 0);
  assert.equal(d.v, 1);
  assert.equal(d.stats.nodes, 0);
  const text = formatDigest(d);
  assert.match(text, /空日报是正常的/);
});

test('D9. 日报结构必须能被 apply 读懂（字段齐全）', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '好的' }, { id: 'n2', text: '端口 3100' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const d = buildDigest(dir);
  for (const it of d.items) {
    assert.equal(typeof it.id, 'string');
    assert.ok(['duplicate', 'stale', 'orphan', 'noise'].includes(it.type), `type 不认识：${it.type}`);
    assert.ok(['markDead', 'annotate'].includes(it.action), `action 不认识：${it.action}`);
    assert.ok(Array.isArray(it.targets) && it.targets.length);
    assert.equal(typeof it.reason, 'string');
    assert.equal(typeof it.needsReview, 'boolean');
    assert.equal(it.status, 'pending');
  }
  // 写盘再读回来，必须一模一样（apply 走的是读回来的那份）
  writeDigest(dir, d);
  assert.deepEqual(readDigest(dir, d.date), d);
});

// ────────────────────────── 快照 ──────────────────────────

test('S1. 快照落盘 + MANIFEST + --list + --verify', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '端口 3100' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const r = makeSnapshot(dir, { computeBaselineScore: false });
  assert.equal(r.ok, true, r.error);
  assert.match(r.name, /^\d{8}-\d{6}$/);

  const m = r.manifest;
  assert.equal(m.v, 1);
  assert.equal(m.why, 'manual');
  const nodesEntry = m.files.find((f) => f.rel === 'nodes/nodes.jsonl');
  assert.equal(nodesEntry.present, true);
  assert.equal(nodesEntry.lines, 1);
  assert.equal(nodesEntry.sha256.length, 40);
  assert.equal(m.counts.nodes, 1);

  const list = listSnapshots(dir);
  assert.equal(list.length, 1);
  assert.equal(list[0].name, r.name);

  const v = verifySnapshot(dir, r.name);
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  assert.equal(v.checked >= 1, true);
});

test('S2. 24 小时内重复调用直接跳过（三个触发路径会撞在一起）', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '端口 3100' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = new Date(2026, 10, 29, 10, 0, 0);
  const a = makeSnapshot(dir, { now, computeBaselineScore: false });
  assert.equal(a.ok, true);
  const b = makeSnapshot(dir, { now: new Date(2026, 10, 29, 11, 0, 0), computeBaselineScore: false });
  assert.equal(b.skipped, true);
  assert.match(b.reason, /24 小时内|刚打过/);
  // force 能越过
  const c = makeSnapshot(dir, { now: new Date(2026, 10, 29, 11, 0, 0), force: true, computeBaselineScore: false });
  assert.equal(c.ok, true);
  assert.notEqual(c.name, a.name);
});

test('S3. 校验能抓出被改坏的文件', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '端口 3100' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const r = makeSnapshot(dir, { computeBaselineScore: false });
  assert.equal(verifySnapshot(dir, r.name).ok, true);
  // 手改快照里的节点文件
  writeFileSync(join(r.dir, 'nodes', 'nodes.jsonl'), '{"v":1,"id":"n1","text":"被改过了"}\n', 'utf8');
  const v = verifySnapshot(dir, r.name);
  assert.equal(v.ok, false);
  assert.match(v.problems[0].rel, /nodes\.jsonl/);
});

test('S4. restore：不给 --yes 只 dry-run，一个字节都不动', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '原始内容 3100' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const snap = makeSnapshot(dir, { computeBaselineScore: false });
  writeFileSync(join(dir, 'nodes', 'nodes.jsonl'), '{"v":1,"id":"n1","text":"坏掉的内容"}\n', 'utf8');

  const dry = restoreSnapshot(dir, snap.name, { yes: false });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.ok(dry.willWrite.length >= 1);
  assert.match(readFileSync(join(dir, 'nodes', 'nodes.jsonl'), 'utf8'), /坏掉的内容/, 'dry-run 不许动库');
});

test('S5. restore --yes：先存 before-restore，再覆盖，恢复后 search 正常', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '端口 3100 是控制台' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const snap = makeSnapshot(dir, { computeBaselineScore: false });
  // 改坏：删掉整行正文（模拟手抖）
  writeFileSync(join(dir, 'nodes', 'nodes.jsonl'), '{"v":1,"id":"n1"}\n', 'utf8');

  const r = restoreSnapshot(dir, snap.name, { yes: true, computeBaselineScore: false });
  assert.equal(r.ok, true, r.error);
  assert.ok(r.beforeSnapshot?.name, '恢复前必须先给当前状态打一份');
  assert.match(r.beforeSnapshot.name, /before-restore/);

  const { items } = loadLibrary(dir);
  assert.equal(items[0].text, '端口 3100 是控制台');
  assert.equal(verifySnapshot(dir, snap.name).ok, true, '恢复后快照本身仍然完好');

  // before-restore 那份能退回"恢复之前（坏的）"状态 —— 恢复本身可撤销
  const back = restoreSnapshot(dir, r.beforeSnapshot.name, { yes: true, computeBaselineScore: false });
  assert.equal(back.ok, true);
  assert.equal(loadLibrary(dir).items[0].text, undefined, '应当退回坏掉的那份');
});

test('S6. restore 拒绝 sha256 对不上的快照（用坏数据覆盖好库不可逆）', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '端口 3100' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const snap = makeSnapshot(dir, { computeBaselineScore: false });
  writeFileSync(join(snap.dir, 'nodes', 'nodes.jsonl'), '{"v":1,"id":"n1","text":"坏"}\n', 'utf8');

  const r = restoreSnapshot(dir, snap.name, { yes: true });
  assert.equal(r.ok, false);
  assert.match(r.error, /校验没过/);
  assert.match(readFileSync(join(dir, 'nodes', 'nodes.jsonl'), 'utf8'), /端口 3100/, '拒绝时库里原样不动');
});

test('S7. 名字解析：非法名不认（防止把人的目录当快照删掉）', () => {
  assert.ok(parseSnapshotName('20261129-102300'));
  assert.equal(parseSnapshotName('20261129-102300').date, '20261129');
  assert.equal(parseSnapshotName('20261129-102300-before-apply').suffix, 'before-apply');
  assert.equal(parseSnapshotName('README'), null);
  assert.equal(parseSnapshotName('20261329-102300'), null, '13 月');
  assert.equal(parseSnapshotName('20261129-250000'), null, '25 点');
});

test('S8. 保留策略：不会删光，且 keepDays 内的全都留', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '端口 3100' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 造 40 天、每天一份
  const today = new Date(2026, 10, 29, 10, 0, 0);
  for (let d = 39; d >= 0; d -= 1) {
    const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - d, 10, 0, 0);
    makeSnapshot(dir, { now: day, force: true, prune: false, computeBaselineScore: false });
  }
  const before = listSnapshots(dir);
  assert.equal(before.length, 40);

  const removed = pruneSnapshots(dir, { keepDays: 30, keepWeekly: 8, now: today });
  const after = listSnapshots(dir);
  assert.ok(after.length >= 1, '**至少留一份**（绝不许删光）');
  assert.equal(before.length - removed.length, after.length);

  // 最近 30 天的必须全在
  for (const s of before) {
    const ageDays = Math.floor((new Date(today.getFullYear(), today.getMonth(), today.getDate()) - new Date(s.stamp.getFullYear(), s.stamp.getMonth(), s.stamp.getDate())) / 86_400_000);
    if (ageDays < 30) assert.ok(after.some((x) => x.name === s.name), `${s.name} 在 30 天内，不该被删`);
  }
  // 周保留把那 10 天里的一部分捞回来了 → 总数应当 > 30
  assert.ok(after.length > 30, `周保留应当多留几份，实际 ${after.length}`);
  assert.ok(removed.length < before.length, '不该把所有快照都删掉');
});

test('S9. 保留策略：全都很老时仍留最新那份（清空是绝对不允许的）', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '端口 3100' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const old = new Date(2026, 0, 1, 10, 0, 0); // 很久以前
  for (let i = 0; i < 5; i += 1) {
    makeSnapshot(dir, { now: new Date(2026, 0, 1 + i, 10, 0, 0), force: true, prune: false, computeBaselineScore: false });
  }
  const removed = pruneSnapshots(dir, { keepDays: 1, keepWeekly: 1, now: new Date(2026, 10, 29) });
  const after = listSnapshots(dir);
  assert.ok(after.length >= 1, `必须至少留一份，实际 ${after.length}（删了 ${removed.length}）`);
  assert.equal(after[0].name, '20260105-100000', '留下的是最新那份');
});

test('S10. 危险操作前的快照（带 suffix）永不删', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '端口 3100' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const old = new Date(2026, 0, 5, 10, 0, 0);
  makeSnapshot(dir, { now: old, force: true, suffix: 'before-apply', prune: false, computeBaselineScore: false });
  // 再堆一批更新的普通快照，让那份 before-apply 变成"很老"
  for (let i = 0; i < 3; i += 1) {
    makeSnapshot(dir, { now: new Date(2026, 10, 20 + i, 10, 0, 0), force: true, prune: false, computeBaselineScore: false });
  }
  pruneSnapshots(dir, { keepDays: 2, keepWeekly: 1, now: new Date(2026, 10, 29) });
  const after = listSnapshots(dir);
  assert.ok(after.some((x) => x.suffix === 'before-apply'), 'before-apply 快照不该被保留策略删掉');
});

test('S11. ISO 周键：字符串排序 = 时间排序', () => {
  const a = isoWeekKey(new Date(2026, 0, 1)); // 2026-01-01 属于 2026-W01
  const b = isoWeekKey(new Date(2026, 10, 29));
  assert.match(a, /^\d{4}-W\d{2}$/);
  assert.ok(a < b, `${a} 应当排在 ${b} 前面`);
  // 同一周的周一和周日必须是同一个键
  assert.equal(isoWeekKey(new Date(2026, 10, 23)), isoWeekKey(new Date(2026, 10, 29)));
});

test('S12. apply 前会自动打一份 before-apply 快照', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: 'alpha 端口 3100 是真的' }, { id: 'n2', text: 'bravo 路径在 D 盘' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const digest = buildDigest(dir, { now: new Date(2026, 10, 28, 10, 0, 0) });
  digest.items = [{ id: 'orph-001', type: 'orphan', action: 'annotate', targets: ['n2'], needsReview: false, status: 'pending', patches: { n2: { source: 'o' } }, reason: 'a' }];
  writeDigest(dir, digest);

  applyDigest(dir, '20261128', { now: new Date(2026, 10, 29, 9, 0, 0) });
  const snaps = listSnapshots(dir);
  assert.ok(snaps.length >= 1, '必须打过快照');
  assert.ok(snaps.some((s) => s.suffix === 'before-apply'), `实际：${snaps.map((s) => s.name).join('、')}`);
});

// ────────────────────────── 配置 ──────────────────────────

test('C1. snapshot / review 默认值已注册，且拼错的键会报错', () => {
  const cfg = mergeConfig({});
  assert.equal(cfg.snapshot.enabled, true);
  assert.equal(cfg.snapshot.keepDays, 30);
  assert.equal(cfg.snapshot.keepWeekly, 8);
  assert.equal(cfg.snapshot.minIntervalHours, 24);
  assert.equal(cfg.review.top1Tolerance, 0.5);
  assert.throws(() => mergeConfig({ snapshot: { keepDay: 30 } }), ConfigError);
  assert.throws(() => mergeConfig({ review: { top1Tolerence: 1 } }), ConfigError);
});

test('C2. snapshot 的三个数字不许写成会让"删光"或"失效"的值', () => {
  assert.throws(() => mergeConfig({ snapshot: { keepDays: 0 } }), /keepDays/);
  assert.throws(() => mergeConfig({ snapshot: { keepWeekly: 0 } }), /keepWeekly/);
  assert.throws(() => mergeConfig({ snapshot: { keepDays: '30' } }), /keepDays/);
  assert.throws(() => mergeConfig({ snapshot: { enabled: 'false' } }), /enabled/);
  assert.doesNotThrow(() => mergeConfig({ snapshot: { minIntervalHours: 0 } }));
});

test('C3. DEFAULTS 里有 snapshot/review，且与 config.example.json 一致', () => {
  assert.ok(DEFAULTS.snapshot);
  assert.ok(DEFAULTS.review);
  const example = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(example, JSON.parse(JSON.stringify(DEFAULTS)));
});

// ────────────────────────── CLI 契约 ──────────────────────────

test('K1. dateKey / parseDateKey 是本地日期口径（不是 UTC）', () => {
  // 2026-11-29 00:30 本地 —— toISOString 会给 2026-11-28，那是错的
  const d = new Date(2026, 10, 29, 0, 30, 0);
  assert.equal(dateKey(d), '20261129');
  assert.equal(parseDateKey('20261129').getDate(), 29);
  assert.equal(parseDateKey('x'), null);
});

test('K2. 没有日报时 apply 明确拒绝，不静默成功', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '端口 3100' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = applyDigest(dir, '20261101', { now: new Date(2026, 10, 29), snapshot: false });
  assert.equal(r.ok, false);
  assert.equal(r.refused, 'nodigest');
});

test('K3. digestPathOf 就在 review/<date>.json（apply 靠它找文件）', (t) => {
  const dir = makeLib({ nodes: [] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(digestPathOf(dir, '20261129'), join(dir, 'review', '20261129.json'));
});

test('K4. dry-run 只报会做什么，不写任何文件', (t) => {
  const dir = makeLib({ nodes: [{ id: 'n1', text: '端口 3100' }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const digest = buildDigest(dir, { now: new Date(2026, 10, 28, 10, 0, 0) });
  digest.items = [{ id: 'orph-001', type: 'orphan', action: 'annotate', targets: ['n1'], needsReview: false, status: 'pending', patches: { n1: { source: 'o' } }, reason: 'a' }];
  writeDigest(dir, digest);

  const r = applyDigest(dir, '20261128', { now: new Date(2026, 10, 29), dryRun: true, snapshot: false });
  assert.equal(r.dryRun, true);
  assert.equal(r.wouldApply.length, 1);
  assert.equal(existsSync(join(dir, 'annotations.jsonl')), false, 'dry-run 不许写标注');
  assert.equal(readDigest(dir, '20261128').items[0].status, 'pending', 'dry-run 不许改日报状态');
});
