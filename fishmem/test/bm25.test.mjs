// BM25 本体（M1b 的算分核心）：参数、口径、合并语义
// 规格：记忆核设计 §4.3「BM25 本体参数」/ §4.3.1「查询侧怎么合并」
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  idf,
  termsOf,
  indexDoc,
  buildStats,
  bm25,
  queryTokens,
  scoreAll,
  BM25_DEFAULTS,
} from '../src/bm25.mjs';

const D = (id, text, tags) => indexDoc({ id, text, tags });

test('B1. IDF 恒正：df 从 1 到 N 全为正，df = N 时接近 0 但不为负', () => {
  const N = 100;
  for (const df of [1, 10, 50, 99, 100]) {
    const w = idf(N, df);
    assert.ok(w > 0, `df=${df} 的 IDF 不为正：${w}`);
  }
  // 常见词的 IDF 必须趋近 0，而不是穿到负数（那会让总分互抵）
  assert.ok(idf(N, 100) < idf(N, 99));
  assert.ok(idf(N, 100) < 0.01);
  // 边界不炸
  assert.equal(idf(0, 5), 0);
  assert.equal(idf(10, 0), 0);
});

test('B2. 命中就得分、无关就是 0（OR 语义：任一 token 命中即入选）', () => {
  const docs = [D('a', '本地出图用 denoise 0.6 保形'), D('b', '造型基准是他定的')];
  const stats = buildStats(docs);
  const hit = bm25(docs[0], queryTokens('denoise'), stats);
  const miss = bm25(docs[1], queryTokens('denoise'), stats);
  assert.ok(hit > 0, `命中却 0 分：${hit}`);
  assert.equal(miss, 0);

  const all = scoreAll(docs, 'denoise 保形', stats);
  assert.equal(all.filter((x) => x.bm25 > 0).length, 1);
});

test('B3. 词频饱和：tf 10 远不到 tf 1 的 10 倍', () => {
  const one = D('a', 'denoise 一次');
  const many = D('b', 'denoise denoise denoise denoise denoise denoise denoise denoise denoise denoise');
  const docs = [one, many, D('c', '无关的日常记录')];
  const stats = buildStats(docs);
  const qt = queryTokens('denoise');
  const s1 = bm25(one, qt, stats);
  const s10 = bm25(many, qt, stats);
  assert.ok(s10 > s1, 'tf 高的应当更高');
  assert.ok(s10 < s1 * 10, `饱和失效：${s10} vs ${s1}`);
  // k1=1.5 的理论上限是 (k1+1)=2.5 倍（tf→∞）
  assert.ok(s10 < s1 * 2.5);
});

test('B4. 长文档惩罚（b=0.75）：同样 tf，长度翻倍分数更低', () => {
  const filler = '填充词 '.repeat(20);
  const short = D('a', 'denoise');
  const long = D('b', `denoise ${filler}`);
  const docs = [short, long, D('c', '无关')];
  const stats = buildStats(docs);
  const qt = queryTokens('denoise');
  assert.ok(bm25(long, qt, stats) < bm25(short, qt, stats));
});

test('B5. tags 走加权：查 tag 词能命中，正文同长时带 tag 的那条分更高', () => {
  const withTag = D('a', '本地出图设定', ['保形', 'denoise']);
  const without = D('b', '本地出图设定');
  const docs = [withTag, without];
  const stats = buildStats(docs);

  assert.ok(bm25(withTag, queryTokens('保形'), stats) > 0, 'tag 里的词没进索引');
  assert.equal(bm25(without, queryTokens('保形'), stats), 0);

  // 同一批查询词，带 tag 的更相关
  const qt = queryTokens('保形 denoise');
  assert.ok(bm25(withTag, qt, stats) > bm25(without, qt, stats));
});

test('B6. tf 与长度同口径：tagTfWeight 设 0 时带 tag 与不带 tag 分数一致', () => {
  // 这条防的是「tf 加了 tag、长度没加」或反过来的半截实现：
  // 半截实现下两条文档的分数会不一致，而且没有任何报错。
  const a = indexDoc({ id: 'a', text: '本地出图设定', tags: ['保形'] }, { tagTfWeight: 0 });
  const b = indexDoc({ id: 'b', text: '本地出图设定', tags: [] }, { tagTfWeight: 0 });
  const docs = [a, b];
  const stats = buildStats(docs);
  assert.equal(a.len, b.len);
  assert.equal(bm25(a, queryTokens('出图'), stats), bm25(b, queryTokens('出图'), stats));
});

test('B7. tags 也接受逗号分隔的字符串', () => {
  const fromStr = indexDoc({ id: 'a', text: 'x', tags: 'denoise, 保形' });
  const fromArr = indexDoc({ id: 'b', text: 'x', tags: ['denoise', '保形'] });
  assert.deepEqual([...fromStr.tf.keys()].sort(), [...fromArr.tf.keys()].sort());
});

test('B8. 查询侧去重：重复写同一个词不刷分', () => {
  const docs = [D('a', 'denoise 0.6'), D('b', '无关')];
  const stats = buildStats(docs);
  const once = bm25(docs[0], queryTokens('denoise'), stats);
  const thrice = bm25(docs[0], queryTokens('denoise denoise denoise'), stats);
  assert.equal(thrice, once);
  // 去重后顺序是「ASCII 股在前、CJK 股在后」（splitTokens 的分股结果），
  // 不是原文顺序 —— BM25 求和与顺序无关，但别指望它能用来做别的。
  assert.deepEqual(queryTokens('保形 denoise 保形').sort(), ['denoise', '保形']);
  assert.equal(queryTokens('保形 denoise 保形').length, 2);
});

test('B9. df 用全库 N：加进更多无关条目后，同一条命中的分数按 IDF 上升', () => {
  const target = D('a', 'denoise 0.6 保形');
  const few = [target, D('b', '无关一')];
  const many = [target, ...Array.from({ length: 30 }, (_, i) => D(`x${i}`, `无关记录 ${i}`))];
  const qt = queryTokens('denoise');
  const sFew = bm25(target, qt, buildStats(few));
  const sMany = bm25(target, qt, buildStats(many));
  assert.ok(sMany > sFew, `N 变大后 IDF 没上升：${sMany} vs ${sFew}`);
});

test('B10. 边界：空查询 / 空库 / 零长文档都不炸', () => {
  const docs = [D('a', 'denoise')];
  const stats = buildStats(docs);
  assert.equal(bm25(docs[0], [], stats), 0);
  assert.equal(bm25(docs[0], queryTokens(''), stats), 0);
  assert.equal(bm25(null, queryTokens('x'), stats), 0);
  assert.deepEqual(buildStats([]).df, new Map());
  assert.equal(buildStats([]).N, 0);
  assert.equal(buildStats([]).avgdl, 0);
  assert.equal(buildStats([]).dfOf('x'), 0);

  const empty = indexDoc({ id: 'z', text: '' });
  const s = buildStats([empty, docs[0]]);
  assert.equal(s.avgdl, 0.5); // (0 + 1) / 2
  assert.ok(Number.isFinite(bm25(empty, queryTokens('denoise'), s)));
});

test('B11. 分量索引直接吃到 BM25：denoise0.6 的文档能被 denoise 0.6 的查询命中', () => {
  // 区别于 gaps.test.mjs 的 G1（那只验 token 集）：这里验真的产出了分
  const docs = [D('a', '本地出图用 denoise0.6 生成'), D('b', '无关的日常')];
  const stats = buildStats(docs);
  assert.ok(bm25(docs[0], queryTokens('denoise 0.6'), stats) > 0);
  assert.ok(bm25(docs[0], queryTokens('denoise 0.6'), stats) > bm25(docs[1], queryTokens('denoise 0.6'), stats));
});

test('B12. 默认参数就是文档里写死的那三个；k1 只放大「tf 高的优势」', () => {
  assert.deepEqual(BM25_DEFAULTS, { k1: 1.5, b: 0.75, tagTfWeight: 2 });

  // k1 与分数饱和常数同名同值但互不相干。k1 的作用不是「整体提分」——
  // 当 tf == norm 时它正好被约掉，单文档分数不随 k1 变；它放大的是高 tf 相对低 tf 的优势。
  const lo = D('lo', 'denoise');
  const hi = D('hi', 'denoise denoise denoise denoise');
  const docs = [lo, hi, D('x', '无关的日常')];
  const stats = buildStats(docs);
  const qt = queryTokens('denoise');

  const ratio = (k1) => bm25(hi, qt, stats, { k1 }) / bm25(lo, qt, stats, { k1 });
  assert.ok(ratio(3.0) > ratio(1.5), `k1 变大没放大词频优势：${ratio(3.0)} vs ${ratio(1.5)}`);
  assert.ok(ratio(0.5) < ratio(1.5));

  // tf == norm 时 k1 被约掉（这条最容易在改公式时被无声破坏）
  const same = [D('s', 'denoise'), D('x', '无关')]; // 两条 len 都 = 1 = avgdl → norm = 1 = tf
  const st2 = buildStats(same);
  assert.equal(bm25(same[0], qt, st2, { k1: 1.5 }), bm25(same[0], qt, st2, { k1: 9 }));
});

test('B13. 边界值不抛、不 NaN：空库 / 空查询 / 纯标点 / 查询词全不在库里', () => {
  const docs = [D('a', 'denoise 0.6'), D('b', '')];
  const stats = buildStats(docs);

  // 空库：N = 0，idf 全 0 ⇒ 分数全 0，不除零
  const empty = buildStats([]);
  assert.equal(empty.N, 0);
  assert.equal(empty.avgdl, 0);
  assert.equal(idf(0, 0), 0);
  for (const r of scoreAll([], 'denoise')) assert.fail(`空库不该有结果：${r.id}`);

  // avgdl 兜底：一条空 + 一条有词 ⇒ avgdl = 0.5 > 0，不触发兜底；只有空条目才 avgdl = 0
  assert.ok(bm25(docs[1], queryTokens('denoise'), stats) === 0, '空正文条目不该命中');

  // 空查询 / 纯标点：零 token ⇒ 全 0，且不是「全库命中」
  for (const q of ['', '   ', '，。！']) {
    const hits = scoreAll(docs, q, stats).filter((r) => r.bm25 > 0);
    assert.deepEqual(hits, [], `查询 ${JSON.stringify(q)} 不该有非零命中`);
  }

  // 查询词全部 df = 0：不抛、全 0，其余逻辑不受影响
  const none = scoreAll(docs, '这个词库里没有', stats);
  assert.ok(none.every((r) => r.bm25 === 0));
  assert.ok(none.every((r) => Number.isFinite(r.bm25)));
});
