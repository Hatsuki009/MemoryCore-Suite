// 读路径：快照 → 重放 → 压缩（M1c）
// 规格：记忆核设计 §4.3.3④⑥ +「M1c 开工前的定论：压缩长在读路径上」
//
// 判据仍然是「重放出来的索引必须和全量重建逐位相等」—— 只测「能查到」会漏掉
// df/N/avgdl 的一点偏移，而那种偏移不会报错，只会让分数慢慢变得不可比。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildIndex } from '../src/index.mjs';
import { lexiconPathOf, loadIndex, readSnapshot, snapshotOf } from '../src/lexicon.mjs';
import { TOKENIZER_VERSION } from '../src/text.mjs';

const TS = '2026-11-11T12:00:00+08:00';

/** 直接写 nodes.jsonl 的行 —— 这一组测的是读路径，不想被写入侧的校验挡路 */
function makeLib(rows) {
  const dir = mkdtempSync(join(tmpdir(), 'lib-'));
  mkdirSync(join(dir, 'nodes'), { recursive: true });
  mkdirSync(join(dir, 'index'), { recursive: true });
  appendRows(dir, rows, 0);
  return dir;
}

function appendRows(dir, n, from) {
  const lines = [];
  for (let i = 1; i <= n; i++) {
    const seq = from + i;
    lines.push(
      JSON.stringify({
        v: 1,
        id: `n${seq}`,
        text: `第 ${seq} 条：denoise 取 ${(seq % 100) / 100} 左右，出图保形用 img2img`,
        kind: 'work',
        created: TS,
      }),
    );
  }
  writeFileSync(join(dir, 'nodes', 'nodes.jsonl'), lines.join('\n') + '\n', { flag: 'a' });
}

const itemsOf = (n, from = 0) =>
  Array.from({ length: n }, (_, i) => ({
    id: `n${from + i + 1}`,
    text: `第 ${from + i + 1} 条：denoise 取 ${((from + i + 1) % 100) / 100} 左右，出图保形用 img2img`,
    kind: 'work',
    created: TS,
  }));

/** 只比较影响分数的部分（postings 顺序也一致，它由插入顺序决定） */
const dump = (idx) =>
  JSON.stringify({
    N: idx.N,
    avgdl: Number(idx.avgdl.toFixed(12)),
    df: [...idx.df].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    postings: [...idx.postings].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([t, a]) => [t, [...a]]),
  });

const clean = (dir) => rmSync(dir, { recursive: true, force: true });

test('M1. 小库（低于落盘门槛）不落盘：每次重建，不污染 index/', (t) => {
  const dir = makeLib(0);
  appendRows(dir, 3, 0);
  t.after(() => clean(dir));

  const r = loadIndex(dir, {}, { persistThreshold: 100 });
  assert.equal(r.source, 'rebuild');
  assert.equal(r.reason, 'missing');
  assert.equal(r.index.N, 3);
  assert.equal(existsSync(lexiconPathOf(dir)), false, '没到门槛就不许写文件');
});

test('M2. 落盘后重启走快照，只重放尾部，结果与全量重建逐位相等', (t) => {
  const dir = makeLib(0);
  appendRows(dir, 60, 0);
  t.after(() => clean(dir));

  const first = loadIndex(dir, {}, { persistThreshold: 10 });
  assert.equal(first.source, 'rebuild');
  assert.equal(first.compacted, true, '过了门槛就该落盘');
  const snap = readSnapshot(lexiconPathOf(dir));
  assert.equal(snap.watermarkSeq, 60);

  appendRows(dir, 5, 60); // 只有 n61–n65 是新行
  const second = loadIndex(dir, {}, { persistThreshold: 10 });
  assert.equal(second.source, 'snapshot');
  assert.equal(second.replayed.added, 5, '重放只该看见新行');
  assert.equal(second.watermarkSeq, 65);
  assert.equal(second.compacted, false, '尾巴只有 5 条，不到压缩线');

  assert.equal(dump(second.index), dump(buildIndex(itemsOf(65))), '重放与全量重建必须一模一样');
});

test('M3. 尾巴够长就压缩：写回水位线推进，且不影响后续重放', (t) => {
  const dir = makeLib(0);
  appendRows(dir, 60, 0);
  t.after(() => clean(dir));

  loadIndex(dir, {}, { persistThreshold: 10 });
  appendRows(dir, 20, 60);

  const r = loadIndex(dir, {}, { persistThreshold: 10, compactFloor: 5 });
  assert.equal(r.compacted, true);
  assert.equal(readSnapshot(lexiconPathOf(dir)).watermarkSeq, 80);

  // 压缩之后再写，仍然只剩新的那部分
  appendRows(dir, 3, 80);
  const again = loadIndex(dir, {}, { persistThreshold: 10, compactFloor: 5 });
  assert.equal(again.from, 80);
  assert.equal(again.replayed.added, 3);
  assert.equal(dump(again.index), dump(buildIndex(itemsOf(83))));
});

test('M4. 墓碑：被取代的条目在重放后不再计入 N，且与全量重建相等', (t) => {
  const dir = makeLib(0);
  appendRows(dir, 10, 0);
  t.after(() => clean(dir));

  loadIndex(dir, {}, { persistThreshold: 5 });
  writeFileSync(
    join(dir, 'nodes', 'tombstones.jsonl'),
    JSON.stringify({ v: 1, id: 'n3', dead: true, created: TS }) + '\n',
    { flag: 'a' },
  );

  const r = loadIndex(dir, {}, { persistThreshold: 5 });
  assert.equal(r.source, 'snapshot');
  assert.equal(r.replayed.killed, 1);
  assert.equal(r.index.N, 9);
  assert.ok(r.index.dead.has(3));

  const full = buildIndex(itemsOf(10).map((it) => (it.id === 'n3' ? { ...it, dead: true } : it)));
  assert.equal(dump(r.index), dump(full));
});

test('M5. 快照坏了 / 版本不对 / 分词规则升级：一律重建，各自报得出原因', (t) => {
  const dir = makeLib(0);
  appendRows(dir, 20, 0);
  t.after(() => clean(dir));

  loadIndex(dir, {}, { persistThreshold: 5 });
  const good = readSnapshot(lexiconPathOf(dir));

  const write = (obj) => writeFileSync(lexiconPathOf(dir), JSON.stringify(obj), 'utf8');

  write({ ...good, v: 99 });
  assert.equal(loadIndex(dir, {}, { persistThreshold: 5 }).reason, 'version');

  write({ ...good, tokenizerVersion: TOKENIZER_VERSION + 1 });
  assert.equal(loadIndex(dir, {}, { persistThreshold: 5 }).reason, 'tokenizer');

  write({ ...good, N: good.N + 3 }); // 统计量不自洽
  assert.equal(loadIndex(dir, {}, { persistThreshold: 5 }).reason, 'inconsistent');

  writeFileSync(lexiconPathOf(dir), '{"v":1,"terms":', 'utf8'); // 写到一半崩了
  assert.equal(loadIndex(dir, {}, { persistThreshold: 5 }).reason, 'corrupt');

  // 坏快照在重建时就被一份好的覆盖掉了，所以下一次自然又走回快照 ——
  // 「重建」不是终点，它顺手把缓存修好了。这里要钉的是**答案对不对**，不是 source。
  const last = loadIndex(dir, {}, { persistThreshold: 5 });
  assert.equal(last.source, 'snapshot', '重建时已写好新快照，下一次不该再重建');
  assert.equal(last.replayed.added, 0);
  assert.equal(dump(last.index), dump(buildIndex(itemsOf(20))));
});

test('M6. 落盘的快照本身就是自洽的：写出去立刻读回来能过校验', (t) => {
  const dir = makeLib(0);
  appendRows(dir, 30, 0);
  t.after(() => clean(dir));

  const r = loadIndex(dir, {}, { persistThreshold: 5 });
  const snap = snapshotOf(r.index);
  writeFileSync(lexiconPathOf(dir), JSON.stringify(snap), 'utf8');
  const back = loadIndex(dir, {}, { persistThreshold: 5 });
  assert.equal(back.source, 'snapshot');
  assert.equal(back.replayed.added, 0, '水位线正好在末尾，没有尾巴可放');
  assert.equal(dump(back.index), dump(r.index));
});
