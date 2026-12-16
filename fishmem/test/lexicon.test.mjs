// 索引落盘与尾部重放（M1c）
// 规格：记忆核设计 §4.3.3 ②③⑥ +「M1c 开工前的定论：压缩长在读路径上」
//
// 这一组测试的判据只有一条：**重放出来的索引必须和全量重建的逐位相等**。
// 只测「查到了」是不够的 —— df/N/avgdl 偏一点，分数全体偏移，而没有任何一处会报错。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildIndex } from '../src/index.mjs';
import {
  LEXICON_VERSION,
  applyTail,
  indexFromSnapshot,
  lexiconStatus,
  readSnapshot,
  recount,
  snapshotOf,
  writeSnapshot,
} from '../src/lexicon.mjs';
import { TOKENIZER_VERSION } from '../src/text.mjs';

const NODES = [
  { id: 'n1', text: '本地出图保形用 img2img，denoise 取 0.60 左右', tags: ['出图'] },
  { id: 'n2', text: 'denoise 调到 0.75 之后背景会糊', tags: ['出图'] },
  { id: 'n3', text: '日志按月切，注入记录写进 inject-YYYYMM.jsonl' },
  { id: 'n4', text: '' }, // 空正文：没有 posting，但它是活条目 —— N 必须算它
  { id: 'n5', text: 'the of and' }, // 全是停用词：同上，而且更能说明 lens 为什么必须存
];

/** 把索引压成可比较的形状（postings 顺序也要一致，它随插入顺序决定） */
const dump = (idx) =>
  JSON.stringify({
    N: idx.N,
    avgdl: Number(idx.avgdl.toFixed(12)),
    size: idx.size,
    dead: [...idx.dead].sort((a, b) => a - b),
    lens: [...idx.lens].sort((a, b) => a[0] - b[0]),
    df: [...idx.df].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
    postings: [...idx.postings].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([t, arr]) => [t, [...arr]]),
  });

test('L1. 快照往返：postings / lens / df / N / avgdl 逐位相等', () => {
  const full = buildIndex(NODES);
  const back = indexFromSnapshot(JSON.parse(JSON.stringify(snapshotOf(full))));
  assert.equal(dump(back), dump(full));
});

test('L2. 没有 posting 的活条目不许在往返里丢掉（这就是 lens 必须存的原因）', () => {
  const full = buildIndex(NODES);
  assert.equal(full.N, 5, '五条都是活条目');
  const back = indexFromSnapshot(JSON.parse(JSON.stringify(snapshotOf(full))));
  assert.equal(back.N, 5, 'Σtf 反推 len 会把 n4/n5 丢掉，N 会变成 3');
  assert.ok(back.lens.has(4) && back.lens.has(5));
  assert.equal(back.avgdl, full.avgdl);
});

test('L3. 快照里的 N 是校验和：与自身 posting 对不上就抛，不许猜哪边对', () => {
  const snap = snapshotOf(buildIndex(NODES));
  snap.N = snap.N + 1;
  assert.throws(() => indexFromSnapshot(snap), /统计量不自洽.*快照记 N=6/);
});

test('L4. lexiconStatus 五档：missing / version / tokenizer / corrupt / ok 要分得开', () => {
  const good = snapshotOf(buildIndex(NODES));
  assert.equal(lexiconStatus(null), 'missing');
  assert.equal(lexiconStatus(good), 'ok');
  assert.equal(lexiconStatus({ ...good, v: LEXICON_VERSION + 1 }), 'version');
  assert.equal(lexiconStatus({ ...good, tokenizerVersion: TOKENIZER_VERSION + 1 }), 'tokenizer');
  assert.equal(lexiconStatus({ ...good, terms: null }), 'corrupt');
  assert.equal(lexiconStatus({ ...good, lens: undefined }), 'corrupt');
});

test('L5. 尾部新条目：重放结果与全量重建逐位相等', () => {
  const base = NODES.slice(0, 3);
  const snap = snapshotOf(buildIndex(base));
  const idx = indexFromSnapshot(JSON.parse(JSON.stringify(snap)));

  const tail = NODES.slice(3);
  const r = applyTail(idx, { rows: tail });
  assert.equal(r.added, 2);
  assert.equal(r.watermarkSeq, 5);

  assert.equal(dump(idx), dump(buildIndex(NODES)), '重放与全量重建必须一模一样');
});

test('L6. 新墓碑：死条不再计入 N/df，重放与全量重建逐位相等', () => {
  const base = NODES.slice(0, 3);
  const snap = snapshotOf(buildIndex(base));
  const idx = indexFromSnapshot(JSON.parse(JSON.stringify(snap)));

  // 墓碑不分水位线 —— 它杀的是 n2，而 n2 在快照里
  const r = applyTail(idx, { tombstones: [{ id: 'n2' }] });
  assert.equal(r.killed, 1);
  assert.equal(idx.N, 2);
  assert.ok(idx.dead.has(2));

  const full = buildIndex(NODES.map((it) => (it.id === 'n2' ? { ...it, dead: true } : it)).slice(0, 3));
  assert.equal(dump(idx), dump(full));
});

test('L7. 墓碑指向不存在的行：跳过并计数，不抛、不把 N 减成负', () => {
  const idx = buildIndex(NODES.slice(0, 2));
  const r = applyTail(idx, { tombstones: [{ id: 'n999' }, { id: 'n2' }] });
  assert.equal(r.skippedTombstones, 1);
  assert.equal(r.killed, 1);
  assert.equal(idx.N, 1);
  assert.ok(idx.dead.has(2), 'n2 在索引里，应当被杀掉');
});

test('L8. 同一行重复出现不重复累加（水位线不许被重复行推过头）', () => {
  const idx = buildIndex(NODES.slice(0, 2));
  const row = { id: 'n3', text: '日志按月切' };
  const r = applyTail(idx, { rows: [row, row, row] });
  assert.equal(r.added, 1, '三次同一行只该进一次');
  assert.equal(idx.N, 3);
  assert.equal(dump(idx), dump(buildIndex([...NODES.slice(0, 2), row])));
});

test('L9. 落盘用 tmp + rename：写出来能读回，且不残留 tmp 文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lex-'));
  try {
    const file = join(dir, 'lexicon.json');
    const snap = snapshotOf(buildIndex(NODES));
    const bytes = writeSnapshot(file, snap);
    assert.ok(bytes > 0);

    const disk = readSnapshot(file);
    assert.equal(disk.watermarkSeq, snap.watermarkSeq);
    assert.equal(dump(indexFromSnapshot(disk)), dump(buildIndex(NODES)));

    const leftovers = readdirSync(dir).filter((f) => f.includes('.tmp-'));
    assert.deepEqual(leftovers, [], 'tmp 文件必须被 rename 走，不许留在 index/ 里');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L10. readSnapshot：文件不存在返回 null（该重建了），坏 JSON 抛给调用方判 corrupt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lex-'));
  try {
    assert.equal(readSnapshot(join(dir, 'nope.json')), null);
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{"v":1,', 'utf8');
    assert.throws(() => readSnapshot(bad));
    assert.equal(lexiconStatus(null), 'missing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L11. recount 是唯一的统计口径：手改 postings 后调它，df 跟着变', () => {
  const idx = buildIndex(NODES);
  idx.postings.get('denoise').push(99, 1); // 假装新进了一条含 denoise 的
  idx.lens.set(99, 5);
  recount(idx);
  assert.equal(idx.N, 6);
  assert.equal(idx.df.get('denoise'), 3, 'n1 / n2 / 99');
});
