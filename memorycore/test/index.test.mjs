// 倒排索引：口径与等价性
// 规格：记忆核设计 v3.3 §4.3.3（统计按活条算、posting 不删、索引是派生缓存）
//
// 这里最重要的一条不是"能不能搜到"，而是 I3：
// **倒排版与逐条版必须给出完全相同的分数**。否则索引就不是加速，是第二套算法 ——
// 而两套算法会各自"看起来对"，最后谁都不知道线上跑的是哪一套。

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildIndex, candidatesOf, scoreFromIndex, verifyIndex, TOKENIZER_VERSION } from '../src/index.mjs';
import { buildStats, indexDoc, scoreAll } from '../src/bm25.mjs';

const item = (id, text, extra = {}) => ({ id, text, kind: 'work', ...extra });

const LIB = [
  item('n1', '本地出图保形用 img2img，denoise 0.60 左右'),
  item('n2', 'denoise 调到 0.75 之后背景会糊'),
  item('n3', '晚上睡不着，凌晨三点还在改 prompt'),
  item('n4', 'img2img 的 prompt 要写清楚材质'),
  item('n5', 'denoise 0.60 是个老参数了（这条已被取代）', { dead: true }),
];

test('I1. posting 是扁平数字数组；N / df / avgdl 只算活条', () => {
  const idx = buildIndex(LIB);

  assert.equal(idx.N, 4, '五条里有一条 dead，N 必须是 4');
  assert.equal(idx.dead.size, 1);

  const arr = idx.postings.get('denoise');
  assert.ok(arr, 'denoise 应当有 posting');
  assert.ok(Array.isArray(arr));
  assert.equal(arr.length % 2, 0, 'posting 必须 [seq, tf, ...] 成对');

  // denoise 出现在 n1/n2/n5，但 df 只数活的 → 2
  assert.equal(idx.df.get('denoise'), 2, 'df 必须排除 dead');
  assert.equal(arr.length / 2, 3, 'posting 里必须留着死的 n5');

  // avgdl 只由活条贡献
  const liveLens = [1, 2, 3, 4].map((s) => idx.lens.get(s));
  const avg = liveLens.reduce((a, b) => a + b, 0) / 4;
  assert.ok(Math.abs(idx.avgdl - avg) < 1e-9, `avgdl 应是活条均值 ${avg}，实际 ${idx.avgdl}`);

  assert.equal(idx.tokenizerVersion, TOKENIZER_VERSION);
  assert.deepEqual(verifyIndex(idx), [], '建出来的索引必须自洽');
});

test('I2. dead 条留在 posting 里，但查询结果里不许出现', () => {
  const idx = buildIndex(LIB);
  const hit = scoreFromIndex(idx, 'denoise 0.60');
  assert.ok(!hit.has(5), 'dead 的 n5 不许进结果');
  assert.ok(hit.has(1) && hit.has(2), '活条要能命中');

  const cands = candidatesOf(idx, 'denoise');
  assert.deepEqual(cands.map((c) => c.seq).sort((a, b) => a - b), [1, 2], '只有活条');
  for (let i = 1; i < cands.length; i += 1) {
    assert.ok(cands[i - 1].bm25 >= cands[i].bm25, '必须按分数降序');
  }
});

test('I3. 倒排版与逐条版同分（等价性，这条错了整个索引都不算数）', () => {
  const live = LIB.filter((x) => !x.dead);
  const docs = live.map((x) => indexDoc(x));
  const stats = buildStats(docs);

  const idx = buildIndex(LIB);
  const fromIndex = scoreFromIndex(idx, 'denoise img2img prompt');
  const byDoc = scoreAll(docs, 'denoise img2img prompt', stats);

  for (const d of byDoc) {
    const seq = Number(String(d.id).slice(1));
    const a = fromIndex.get(seq) ?? 0;
    assert.ok(Math.abs(a - d.bm25) < 1e-12, `${d.id}: 倒排 ${a} ≠ 逐条 ${d.bm25}`);
  }
  // 反向：不许有逐条版没有、倒排版却冒出来的条目
  assert.equal(fromIndex.size, byDoc.filter((d) => d.bm25 > 0).length);
});

test('I4. OR 语义 + 查询去重', () => {
  const idx = buildIndex(LIB);

  // OR：任意一个 token 命中就入选
  const or = scoreFromIndex(idx, 'denoise 睡不着');
  assert.ok(or.has(1) && or.has(2) && or.has(3), '命中任一 token 即入选，不许要求全中');

  // 查询去重：刷查询词不许提分
  const once = scoreFromIndex(idx, 'denoise');
  const thrice = scoreFromIndex(idx, 'denoise denoise denoise');
  assert.deepEqual([...thrice.entries()], [...once.entries()], '查询词频不是证据');
});

test('I5. 空库 / 空查询 / 坏 id 都不许炸', () => {
  assert.deepEqual(verifyIndex(buildIndex([])), []);
  assert.equal(buildIndex([]).N, 0);
  assert.equal(buildIndex([]).avgdl, 0, '空库 avgdl 给 0，不许 NaN');

  const idx = buildIndex([item('bad-id', '这条 id 不合法'), item('n7', '正常一条')]);
  assert.equal(idx.N, 1, '坏 id 不进索引，也不许把 avgdl 算进去');

  assert.equal(scoreFromIndex(idx, '').size, 0);
  assert.equal(scoreFromIndex(idx, '  ').size, 0);
  assert.equal(scoreFromIndex(null, 'x').size, 0);
  assert.equal(scoreFromIndex(buildIndex([]), 'x').size, 0);
});

test('I6. verifyIndex 对篡改过的索引必须报出来（doctor 靠它）', () => {
  const idx = buildIndex(LIB);

  // ① df 被改错
  const bad1 = { ...idx, df: new Map(idx.df).set('denoise', 1) };
  assert.ok(verifyIndex(bad1).some((p) => p.includes('df=')), 'df 与实算不符要报');

  // ② posting 长度成奇数
  const bad2 = { ...idx, postings: new Map(idx.postings).set('denoise', [1, 2, 3]) };
  assert.ok(verifyIndex(bad2).some((p) => p.includes('奇数')), '步长不是 2 要报');

  // ③ 引用了没有长度的 doc
  const bad3 = { ...idx, postings: new Map(idx.postings).set('幽灵词', [999, 1]) };
  assert.ok(verifyIndex(bad3).some((p) => p.includes('没有长度')), '孤儿 posting 要报');
});
