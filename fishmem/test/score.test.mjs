// 测试 1、8、9、10、11：打分、阈值与三档置信度（memory/sub/99b §4.3–§4.5）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  saturateBm25,
  recencyScore,
  scoreItem,
  weightsSum,
  WEIGHTS,
  HALF_LIFE_DAYS,
  confidenceOf,
  minScoreFor,
} from '../src/score.mjs';

test('1. bm25s 单调递增且严格落在 [0,1)', () => {
  let prev = -1;
  for (const x of [0, 0.1, 0.5, 1, 2, 5, 10, 100, 1000, 1e6]) {
    const s = saturateBm25(x);
    assert.ok(s >= 0 && s < 1, `bm25s(${x}) = ${s} 越界`);
    assert.ok(s > prev, `bm25s 在 ${x} 处不单调`);
    prev = s;
  }
  assert.equal(saturateBm25(0), 0);
  assert.equal(saturateBm25(-5), 0, '负分当 0 处理');
});

test('11. 两套权重各自归一到 1.0（降级模式必须重归一）', () => {
  for (const mode of ['full', 'lexical']) {
    assert.ok(Math.abs(weightsSum(mode) - 1) < 1e-9, `${mode} 权重和 = ${weightsSum(mode)}`);
  }
  assert.equal(WEIGHTS.lexical.cosine, 0, '降级模式没有 cosine 项');
});

test('recency 半衰期：work 60 天，一年后接近 0', () => {
  const now = Date.UTC(2026, 10, 10);
  const day = 86400000;
  assert.ok(Math.abs(recencyScore(now, now, 'work') - 1) < 1e-12);
  assert.ok(Math.abs(recencyScore(now - 60 * day, now, 'work') - 0.5) < 1e-9);
  assert.ok(recencyScore(now - 365 * day, now, 'work') < 0.02);
  assert.ok(recencyScore(now - 365 * day, now, 'life') > 0.49, 'life 一年才半衰');
  assert.equal(HALF_LIFE_DAYS.work, 60);
});

test('打分：full 模式余弦权重生效，lexical 模式忽略余弦', () => {
  const now = Date.now();
  const item = { cosine: 1, bm25: 1e6, createdAt: now, weight: 1, kind: 'work' };

  const full = scoreItem(item, 'full', now, false);
  const lexical = scoreItem(item, 'lexical', now, false);
  assert.ok(full > 0.89 && full <= 1, `full = ${full}`);
  assert.ok(lexical > 0.99 && lexical <= 1, `lexical = ${lexical}`);

  // 余弦为 0 时 full 模式仍能靠其他三项给出分数
  const noCos = scoreItem({ ...item, cosine: 0 }, 'full', now, false);
  assert.ok(noCos > 0.59 && noCos < 0.61, `full 无余弦 = ${noCos}`);
});

test('打分：硬标识加成 +0.30 且 clamp 到 1', () => {
  const now = Date.now();
  const item = { cosine: 0.5, bm25: 1, createdAt: now, weight: 0.5, kind: 'work' };
  const plain = scoreItem(item, 'full', now, false);
  const boosted = scoreItem(item, 'full', now, true);
  assert.ok(Math.abs(boosted - (plain + 0.3)) < 1e-9 || boosted === 1);

  const maxed = scoreItem({ cosine: 1, bm25: 1e9, createdAt: now, weight: 1 }, 'full', now, true);
  assert.equal(maxed, 1, '加成后必须 clamp 到 1');
});

test('8. 同分多条全返回：三条都 0.85 时不能被判 low（v2 的 gap 条件会全拒）', () => {
  const scores = [0.85, 0.85, 0.85, 0.1, 0.1];
  assert.equal(confidenceOf(scores, { minScore: 0.28 }), 'high');
});

test('8b. 十条都高分（库里只有这些且都相关）也不能被相对条件误拒', () => {
  const scores = Array(10).fill(0.8);
  assert.equal(confidenceOf(scores, { minScore: 0.28 }), 'high');
});

test('9. 三档 confidence 边界各一例', () => {
  const opt = { minScore: 0.28 };

  // high：强分直通
  assert.equal(confidenceOf([0.72], opt), 'high', '绝对分够高 → high');
  // high：过下限、裕度够，**且到得了强分线**（high 现在只有这一条路）
  assert.equal(confidenceOf([0.65, 0.5, 0.48, 0.1, 0.1, 0.1], opt), 'high', '0.65 对噪声 0.1 裕度够');
  // medium：裕度够但没过强分线 —— 断言强度只到"可能对"，不配当定论
  assert.equal(confidenceOf([0.52, 0.5, 0.48, 0.1, 0.1, 0.1], opt), 'medium', '0.52 裕度够但不够硬');
  // medium：刚过下限
  assert.equal(confidenceOf([0.35, 0.1, 0.1, 0.1], opt), 'medium', '0.35 过线但没到强分线');
  // low：没过绝对下限
  assert.equal(confidenceOf([0.2, 0.1, 0.1, 0.1], opt), 'low');
  // low：过了下限但和噪声分不开
  assert.equal(confidenceOf([0.3, 0.3, 0.3, 0.3], opt), 'low', '全 0.3 分不开 → 不确定');
  // low：没有候选
  assert.equal(confidenceOf([], opt), 'low');
});

test('9b. 候选太少时跳过噪声条件，只靠绝对下限', () => {
  const opt = { minScore: 0.28 };
  assert.equal(confidenceOf([0.3], opt), 'medium', '单条候选：过线即注入但标不确定');
  assert.equal(confidenceOf([0.1], opt), 'low');
});

test('10. 无关条目再多也不改变判定（噪声只取候选尾部，不扫全库）', () => {
  const core = [0.52, 0.5, 0.48];
  const small = [...core, 0.1, 0.1, 0.1];
  const big = [...core, ...Array(200).fill(0.1)];

  assert.equal(
    confidenceOf(small, { minScore: 0.28 }),
    confidenceOf(big, { minScore: 0.28 }),
    '库体积不该影响判定',
  );
});

test('阈值按模式取绝对下限', () => {
  assert.equal(minScoreFor('full'), 0.30);
  assert.equal(minScoreFor('lexical'), 0.22);
  assert.equal(minScoreFor('lexical', { minScoreLexical: 0.2 }), 0.2);
});

test('12. 四个可调键真的接上了（配置里改了必须影响分数）', () => {
  const now = Date.parse('2026-11-11T12:00:00+08:00');
  const day = 86400000;
  const it = { bm25: 2, createdAt: now - 30 * day, kind: 'work' };
  const base = scoreItem(it, 'lexical', now);
  assert.ok(base > 0.3, `基线分数看起来不对：${base}`);

  // saturation 变大 → bm25 分量变小（分母变大）
  const lazy = scoreItem(it, 'lexical', now, false, { saturation: 100 });
  assert.ok(lazy < base, `saturation 没生效：${lazy} 不小于 ${base}`);
  assert.equal(
    scoreItem(it, 'lexical', now, false, { saturation: 5 }),
    base,
    '显式传默认值必须与不传完全一致（默认值只能有一个来源）',
  );

  // hardTokenBoost：加成从默认 0.30 变成 0.9 要看得出来；给 0 等于没命中
  assert.equal(
    scoreItem(it, 'lexical', now, true, { hardTokenBoost: 0 }),
    base,
    'hardTokenBoost:0 时硬命中不该有任何加成',
  );
  assert.ok(
    scoreItem(it, 'lexical', now, true, { hardTokenBoost: 0.9 }) >
      scoreItem(it, 'lexical', now, true),
    'hardTokenBoost 没生效',
  );

  // defaultWeight：条目没有 weight 字段时用的那个缺省
  assert.ok(
    scoreItem(it, 'lexical', now, false, { defaultWeight: 0.95 }) > base,
    'defaultWeight 没生效',
  );

  // halfLifeDays：把 work 的半衰期拉长，30 天前的条目 recency 应该更高
  assert.ok(
    scoreItem(it, 'lexical', now, false, { halfLifeDays: { work: 6000 } }) > base,
    'halfLifeDays 没生效',
  );

  // 反过来：半衰期缩短，分数必须下降
  assert.ok(
    scoreItem(it, 'lexical', now, false, { halfLifeDays: { work: 5 } }) < base,
    'halfLifeDays 缩短也没生效',
  );
});

// ── 覆盖面门限（highCoverageMin）+ 满分豁免（2026-12-11）──────────────────
// 背景：high 原来是"过 strongScore 就直通"，单个稀有词就能堆出高分，假阳性全走 high。
// 门限要求首名同时命中 >=2 个不同查询词（opts.coverage）。满分（>=0.95）不查覆盖——
// 那是分词把词切碎，不是证据薄。下面把这三个方向钉住。

const M = { minScore: 0.22 };

test('置信度：过 strongScore 但只命中 1 个词 → 不发 high（掉 medium）', () => {
  assert.equal(confidenceOf([0.68, 0.2], { ...M, coverage: 1 }), 'medium');
});

test('置信度：过 strongScore 且命中 >=2 个词 → high', () => {
  assert.equal(confidenceOf([0.68, 0.2], { ...M, coverage: 2 }), 'high');
});

test('置信度：满分（>=0.95）即使只命中 1 个词也发 high（分词切碎的豁免）', () => {
  // 回归点：「QQ 发图走哪个端口」这类短查询，实词被 BM25 切碎、coverage 只有 1-2，
  // 但 top1 打满。门限不该把满分命中摁成 medium。
  assert.equal(confidenceOf([1.0, 0.3], { ...M, coverage: 1 }), 'high');
  assert.equal(confidenceOf([0.95, 0.3], { ...M, coverage: 1 }), 'high');
  // 边界钉死：0.94 就不豁免了，以后别被人随手往下挪
  assert.equal(confidenceOf([0.94, 0.3], { ...M, coverage: 1 }), 'medium');
});

test('置信度：highCoverageMin=0 关掉门限，回到旧行为（过线即 high）', () => {
  assert.equal(confidenceOf([0.68, 0.2], { ...M, coverage: 1, highCoverageMin: 0 }), 'high');
});

test('置信度：不传 coverage 的调用方不被门限误伤（覆盖率未知 = 不判覆盖面）', () => {
  assert.equal(confidenceOf([0.68, 0.2], M), 'high');
});
