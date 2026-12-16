import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  REL,
  StoreError,
  issueId,
  loadLibrary,
  markDead,
  readJsonl,
  readMeta,
  scanNodes,
  writeMeta,
  writeNode,
} from '../src/store.mjs';

const NOW = new Date('2026-11-11T06:00:00+08:00');

function freshLib() {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-store-'));
  mkdirSync(join(root, 'nodes'), { recursive: true });
  mkdirSync(join(root, 'index'), { recursive: true });
  return root;
}

const W = (root, input, opts = {}) => writeNode(root, input, { now: NOW, ...opts });
const rawNodes = (root) => (existsSync(join(root, REL.nodes)) ? readFileSync(join(root, REL.nodes), 'utf8') : '');

test('S1. 第一条写进去：id n1、created 带偏移、回读校验通过、meta 已前推', () => {
  const root = freshLib();
  const r = W(root, { text: '本地出图保形用 img2img，denoise 0.60', kind: 'work', tags: ['出图', 'img2img'] });
  assert.equal(r.ok, true);
  assert.equal(r.id, 'n1');
  assert.match(r.item.created, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  assert.equal(Date.parse(r.item.created), NOW.getTime());
  assert.equal(r.item.v, 1);

  const lines = rawNodes(root).split('\n').filter(Boolean);
  assert.equal(lines.length, 1);
  const onDisk = JSON.parse(lines[0]);
  assert.deepEqual(onDisk, r.item);
  assert.equal(readMeta(root).lastSeq, 1);
});

test('S2. 连写三条：n1/n2/n3，meta 单调，loadLibrary 全在', () => {
  const root = freshLib();
  assert.equal(W(root, { text: '第一条：探针用 8100 端口' }).id, 'n1');
  assert.equal(W(root, { text: '第二条：日志按天切片' }).id, 'n2');
  assert.equal(W(root, { text: '第三条：备份走 restic 而不是 rsync' }).id, 'n3');
  assert.equal(readMeta(root).lastSeq, 3);

  const { items, live } = loadLibrary(root);
  assert.equal(items.length, 3);
  assert.equal(live.length, 3);
  assert.deepEqual(live.map((i) => i.id), ['n1', 'n2', 'n3']);
});

test('S3. 一模一样的内容 → 拒，且**不消耗 id**（闸在发号之前）', () => {
  const root = freshLib();
  W(root, { text: '探针用 8100 端口' });
  const before = readMeta(root).lastSeq;

  const r = W(root, { text: '探针用 8100 端口' }); // 同一句话
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'duplicate');
  assert.equal(r.nearest.jaccard, 1);
  assert.equal(r.nearest.item.id, 'n1', '要告诉人是哪条撞了');
  assert.equal(readMeta(root).lastSeq, before, '被闸拦下不该跳号');
  assert.equal(loadLibrary(root).items.length, 1);
});

test('S4. 五十字改一个字 → 近重复拒；改了数值 → 必须放行', () => {
  const root = freshLib();
  const base = '本地出图的时候用 img2img 保持构图，denoise 取 0.60 左右，再配合 tile 分块处理大图才不会爆显存。';
  W(root, { text: base });

  const oneCharChanged = base.replace('分块', '分快'); // 改一个字
  const r = W(root, { text: oneCharChanged });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'near-duplicate');
  assert.ok(r.nearest.jaccard >= 0.8, `J=${r.nearest.jaccard} 应该 >= 0.8`);

  // 改了数值 = 新事实，必须过（规格 v3.1 明确钉过）
  const changedNumber = base.replace('0.60', '0.70');
  const r2 = W(root, { text: changedNumber });
  assert.equal(r2.ok, true, `改了数值必须放行，实际：${JSON.stringify(r2)}`);
});

test('S5. 短文本（< 30 字）跳过近重复，但精确重复仍然拒', () => {
  const root = freshLib();
  W(root, { text: '端口 8100' });
  assert.equal(W(root, { text: '端口 8101' }).ok, true, '14 字以下改数字是新事实');
  const dup = W(root, { text: '端口 8100' });
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, 'duplicate');
});

test('S6. 超过 300 字只警告不拒，照样写进去', () => {
  const root = freshLib();
  const long = '长条目测试。'.repeat(60); // 360 字
  const r = W(root, { text: long });
  assert.equal(r.ok, true);
  assert.equal(r.warn, 'too-long');
  assert.equal(loadLibrary(root).items.length, 1);
});

test('S7. force 跳过全部闸；forceMerge 只放近重复、仍拦一模一样', () => {
  const root = freshLib();
  const base = '本地出图用 img2img 保形，denoise 0.60，再配合 tile 分块避免爆显存，这条专门写长一点方便近重复检测。';
  W(root, { text: base });

  assert.equal(W(root, { text: base }).ok, false); // 精确
  assert.equal(W(root, { text: base }, { forceMerge: true }).ok, false, 'forceMerge 不该放过一模一样的');
  assert.equal(W(root, { text: base + '（补一句）' }, { forceMerge: true }).ok, true, 'forceMerge 应放过近重复');
  assert.equal(W(root, { text: base }, { force: true }).ok, true, 'force 跳过全部闸');
  assert.equal(loadLibrary(root).items.length, 3);
});

test('S8. 非法输入一律抛，且库与 meta 一个字节都不动', () => {
  const root = freshLib();
  const cases = [
    [{ text: '' }, 'EMPTY'],
    [{ text: '   ' }, 'EMPTY'],
    [{ text: '正常文字', kind: 'unknown-kind' }, 'BAD_KIND'],
    [{ text: '正常文字', weight: 1.5 }, 'BAD_WEIGHT'],
    [{ text: '正常文字', tags: [1, 2] }, 'BAD_TAGS'],
  ];
  for (const [input, code] of cases) {
    assert.throws(() => W(root, input), (e) => e instanceof StoreError && e.code === code, `${JSON.stringify(input)} 应报 ${code}`);
  }
  assert.equal(rawNodes(root), '');
  assert.equal(existsSync(join(root, REL.meta)), false);
});

test('S9. supersedes：旧条读侧变 dead，nodes **一行不改**，墓碑可追溯', () => {
  const root = freshLib();
  const a = W(root, { text: '保形用 img2img，denoise 0.60' });
  const beforeBytes = rawNodes(root);
  const beforeLines = beforeBytes.split('\n').filter(Boolean).length;

  const b = W(root, { text: '保形改用控制网，denoise 0.60 不吃构图', supersedes: a.id });
  assert.equal(b.ok, true);

  assert.equal(rawNodes(root).split('\n').filter(Boolean).length, beforeLines + 1, 'nodes 只增不改');
  assert.ok(rawNodes(root).startsWith(beforeBytes), '旧行必须原样保留在前面');

  const { items, live } = loadLibrary(root);
  assert.equal(items.length, 2);
  assert.deepEqual(live.map((i) => i.id), [b.id]);
  const old = items.find((i) => i.id === a.id);
  assert.equal(old.dead, true);
  assert.equal(old.supersededBy, b.id);

  const tomb = readJsonl(root, REL.tombstones).rows.map((r) => r.data);
  assert.equal(tomb.length, 1);
  assert.equal(tomb[0].id, a.id);
  assert.equal(tomb[0].supersededBy, b.id);
});

test('S10. supersedes 指向不存在的 id → 抛，但新条已经写进去了（不回滚，只报错）', () => {
  const root = freshLib();
  assert.throws(
    () => W(root, { text: '有效内容一条', supersedes: 'n999' }),
    (e) => e instanceof StoreError && e.code === 'BAD_SUPERSEDES',
  );
  assert.equal(loadLibrary(root).items.length, 1, '内容本身合法，已落盘');
  assert.equal(readJsonl(root, REL.tombstones).rows.length, 0);
});

test('S11. meta 缺失或被手改 → 从 nodes 的 max 接管，只往前推', () => {
  const root = freshLib();
  writeFileSync(join(root, REL.nodes), '{"v":1,"id":"n37","text":"别人给的库","kind":"work","created":"2026-11-01T00:00:00+08:00"}\n');

  assert.equal(readMeta(root).lastSeq, 37);
  assert.equal(readMeta(root).rebuilt, true);
  const { id } = issueId(root);
  assert.equal(id, 'n38');
  assert.equal(readMeta(root).lastSeq, 38);

  // 手工塞一个比实际小的 lastSeq（被 git checkout 回退、或从旧备份恢复）→ 不许发重号
  writeMeta(root, { lastSeq: 5 });
  const next = issueId(root);
  assert.equal(next.id, 'n38', `meta 被改小也不许发重号，实际发了 ${next.id}`);
  assert.equal(readMeta(root).lastSeq, 38);
});

test('S12. 坏行容错：一行坏 JSON 不让读失败，也不挡后续写入', () => {
  const root = freshLib();
  W(root, { text: '第一条好行' });
  writeFileSync(join(root, REL.nodes), '{ 坏行不是 json\n', { flag: 'a' });
  W(root, { text: '第三条好行' });

  const { items, bad } = loadLibrary(root);
  assert.equal(items.length, 2);
  assert.equal(bad.length, 1);
  assert.equal(bad[0].no, 2);

  const scan = scanNodes(root);
  assert.equal(scan.maxSeq, 2, '坏行解析不出 id，不该把它算成已用号');
  assert.deepEqual(items.map((i) => i.id), ['n1', 'n2']);
});

test('S13. markDead：幂等、不存在报错、不动 nodes', () => {
  const root = freshLib();
  const a = W(root, { text: '待标死的条目' });
  const bytes = rawNodes(root);

  assert.deepEqual(markDead(root, a.id, { now: NOW }), { ok: true, id: a.id, already: false });
  assert.deepEqual(markDead(root, a.id, { now: NOW }), { ok: true, id: a.id, already: true });
  assert.equal(rawNodes(root), bytes, '标死不许改 nodes');
  assert.equal(loadLibrary(root).live.length, 0);

  assert.throws(() => markDead(root, 'n404'), (e) => e instanceof StoreError && e.code === 'NOT_FOUND');
  assert.throws(() => markDead(root, 'bad-id'), (e) => e instanceof StoreError && e.code === 'BAD_ID');
});

test('S14. 库被别的进程锁着 → writeNode 返回 busy，不抛也不写', () => {
  const root = freshLib();
  mkdirSync(join(root, 'nodes', '.lock'), { recursive: true });
  writeFileSync(join(root, 'nodes', '.lock', 'owner.json'), JSON.stringify({ pid: process.pid, host: 'whatever', ts: 'x', cmd: 'write' }));

  const r = writeNode(root, { text: '锁着的时候别写' }, { now: NOW, timeoutMs: 100 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'busy');
  assert.equal(r.error.name, 'LockBusyError');
  assert.equal(rawNodes(root), '');
});
