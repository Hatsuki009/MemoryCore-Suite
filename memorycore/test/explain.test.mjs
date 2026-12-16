// 可解释召回：结论要说对，算式要自洽，而且要证明它**没改检索行为**
// 规格：docs/竞品对比与取舍.md §4（对标 noema_explain）、主人 2026-11-28 的要求
//
// 这组测试最要紧的两条：
//   E1 —— 各项加起来必须等于总分。explain 的全部价值在于"数字可信"，
//         一个算错的分解比没有分解更糟：人会拿它去调参。
//   E5 —— 重算的流水线一旦和 retrieve 漂移，consistent=false。
//         这是唯一能自动发现"改了 retrieve 忘了改 explain"的东西。
import test from 'node:test';
import assert from 'node:assert/strict';

import { explainRecall, formatExplain } from '../src/explain.mjs';
import { retrieve } from '../src/retrieve.mjs';

const NOW = Date.parse('2026-11-11T12:00:00+08:00');
const ago = (days) => new Date(NOW - days * 86400000).toISOString().replace('Z', '+00:00');
const mk = (id, text, extra = {}) => ({ v: 1, id, text, kind: 'work', created: ago(0), ...extra });

// 背景：不含 denoise，只撑 N（让 idf 有意义）
const BG = Array.from({ length: 8 }, (_, i) => mk(`n${20 + i}`, `无关的第 ${i} 条：天气、通勤、账单、睡眠、书单、洗碗`));
const SHORT = mk('n1', 'denoise 取 0.60 手感最好');
const LONG = mk('n2', `denoise ${'把背景一起重绘了所以放大两倍之后整块糊掉，'.repeat(18)}`);
const LIB = [SHORT, LONG, ...BG];

const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}：${a} ≠ ${b}`);

test('E1. 各分项加起来必须等于总分（分解算错比没有分解更糟）', () => {
  const r = explainRecall(LIB, 'denoise', 'n1', {}, { now: NOW });
  const c = r.components;

  close(c.cosine.weighted + c.bm25.weighted + c.recency.weighted + c.weight.weighted, c.base.value, 'base');
  close(c.bm25.weighted, c.weights.bm25 * c.bm25.sat, 'bm25 加权');
  close(c.bm25.sat, c.bm25.raw / (c.bm25.raw + c.bm25.saturation), '饱和');
  close(c.base.value + c.hardToken.value, c.clamped.value, 'base + 硬标识');
  close(c.clamped.value + c.cooccur.value, c.final.value, 'clamped + 共现');
  close(c.final.value, r.final.score, 'final');

  // 每项都必须带算式文本 —— 人读的就是它
  for (const k of ['cosine', 'bm25', 'recency', 'weight', 'base', 'hardToken', 'clamped', 'cooccur', 'final']) {
    assert.equal(typeof c[k].formula, 'string', `${k} 缺算式`);
    assert.ok(c[k].formula.length > 8, `${k} 的算式太短，像是占位`);
  }
});

test('E2. 命中词的 tf / 各词 bm25 贡献要和总 bm25 对得上', () => {
  const r = explainRecall(LIB, 'denoise', 'n1', {}, { now: NOW });
  assert.equal(r.tokens.length, 1);
  const [t] = r.tokens;
  assert.equal(t.token, 'denoise');
  assert.equal(t.tf, 1, 'n1 正文里 denoise 只出现一次');
  assert.ok(t.df >= 2, 'n1/n2 都有 denoise，df 至少 2');
  assert.ok(t.idf > 0);
  close(t.contribution, r.bm25.value, '只有一个 token 时，它的贡献就是整个 bm25');
  // k1/b 实际取值必须报出来（调参的人第一眼看的就是它们）
  assert.equal(r.bm25.k1, 1.5);
  assert.equal(r.bm25.b, 0.75);
});

test('E3. 一个词都没命中 → 结论是「没进候选」，不是「分不够」', () => {
  const r = explainRecall(LIB, 'denoise', 'n20', {}, { now: NOW }); // n20 是背景，不含 denoise
  assert.equal(r.verdictCode, 'no-token-hit');
  assert.equal(r.final.score, 0 + r.components.recency.weighted + r.components.weight.weighted);
  assert.equal(r.rank.inPool, false);
  assert.ok(!r.picked.some((p) => p.id === 'n20'));
  // 措辞必须点明「调阈值没用」——否则人会去调 minScoreLexical 白忙
  assert.match(r.verdict, /没被召回/);
  assert.match(r.verdict, /阈值|minScore/);
  const text = formatExplain(r);
  assert.match(text, /没命中任何查询词/, '人读版要把"底分不是排名分"说清');
});

test('E4. explain 是只读的：跑完 items 和 retrieve 结果不许变', () => {
  const snapshot = JSON.stringify(LIB);
  const before = retrieve(LIB, 'denoise', {}, { now: NOW, k: 8 });
  explainRecall(LIB, 'denoise', 'n1', {}, { now: NOW });
  const after = retrieve(LIB, 'denoise', {}, { now: NOW, k: 8 });

  assert.equal(JSON.stringify(LIB), snapshot, 'items 被改了');
  assert.equal(after.confidence, before.confidence);
  assert.deepEqual(after.items.map((i) => [i.id, i.score]), before.items.map((i) => [i.id, i.score]));
});

test('E5. 自检：重算的流水线必须与 retrieve 一致（漂移不许静默）', () => {
  for (const id of ['n1', 'n2', 'n20', 'n999']) {
    const r = explainRecall(LIB, 'denoise', id, {}, { now: NOW });
    assert.equal(r.consistent, true, `${id} 的 explain 与 retrieve 结果不一致 —— 多半是 retrieve.mjs 改了没同步`);
  }
  // 覆盖到「排名」也要一致
  const r = explainRecall(LIB, 'denoise', 'n1', {}, { now: NOW });
  assert.deepEqual(r.picked.map((p) => p.id), r.real.ids);
});

test('E6. 没这个 id / dead：两种都要说准，不许都归成「没命中」', () => {
  const missing = explainRecall(LIB, 'denoise', 'n999', {}, { now: NOW });
  assert.equal(missing.verdictCode, 'not-in-library');
  assert.equal(missing.target.inLibrary, false);

  const withDead = [...LIB, mk('n3', 'denoise 0.60 是老参数了', { dead: true })];
  const dead = explainRecall(withDead, 'denoise', 'n3', {}, { now: NOW });
  assert.equal(dead.verdictCode, 'dead');
  assert.equal(dead.target.dead, true);
  assert.match(dead.verdict, /失效/);
});

test('E7. 过了下限但被前 K 挤出去 → 结论是「被压过」，并报出第 K 名是谁', () => {
  const r = explainRecall(LIB, 'denoise', 'n2', {}, { now: NOW, k: 1 });
  assert.equal(r.verdictCode, 'rank-cutoff');
  assert.equal(r.final.passedThreshold, true, '它本身是过下限的');
  assert.equal(r.rank.position, 2);
  assert.equal(r.rank.topK, 1);
  assert.equal(r.rank.cutoffId, 'n1');
  assert.match(r.verdict, /n1/);
});

test('E8. 分数没过下限 → 结论必须指向阈值，不是指向排名', () => {
  // minScore 抬到 0.85、strongScore 0.95：两条都过不去
  const cfg = { retrieve: { minScoreLexical: 0.85, strongScore: 0.95 } };
  const r = explainRecall(LIB, 'denoise', 'n2', cfg, { now: NOW });
  assert.equal(r.verdictCode, 'below-threshold');
  assert.equal(r.final.passedThreshold, false);
  assert.equal(r.final.minScoreKey, 'minScoreLexical');
  assert.match(r.verdict, /没过下限/);
  assert.match(r.verdict, /差 /);
});

test('E9. 整轮判 low → 结论要说是置信度的事，不是它自己的分', () => {
  // 造法（第一版写错过，记下来）：四条长度完全一样 ⇒ 分数一模一样 ⇒ 尾部噪声压不下来 ⇒ low。
  // 但默认 weight=0.5 时底分只有 0.203，连 minScoreLexical(0.22) 都过不去，
  // 那样结论会正确地说"没过下限"，测不到 confidence-low 这条路。
  // 所以必须把 weight 抬到 1.0（+0.0625）把底分顶到下限之上，才隔离出"分够了、但整轮判 low"。
  const lib = [
    mk('n1', 'denoise 一档的设置', { weight: 1 }),
    mk('n2', 'denoise 两档的设置', { weight: 1 }),
    mk('n3', 'denoise 三档的设置', { weight: 1 }),
    mk('n4', 'denoise 四档的设置', { weight: 1 }),
  ];
  const r = explainRecall(lib, 'denoise', 'n1', {}, { now: NOW });
  assert.equal(r.final.confidence, 'low');
  assert.equal(r.final.passedThreshold, true, '它的分必须过下限，否则测的是另一条路');
  assert.equal(r.verdictCode, 'confidence-low');
  assert.match(r.verdict, /置信度|low/);
});

test('E10. 目标被主题闸门筛掉 → 结论要说「不是分不够」', () => {
  // 造法（第一版也写错过）：闸门严格集要 ≥2 条才生效，所以必须有够多"命中主题词"的条目；
  // 而目标得命中**别的**词（进候选）又不在严格集里。
  // 这里主题词恰好是 设置/配置/接口（含虚字的 2-gram 被排除，denoise/参数 被挤到 k=3 之外），
  // n7 只命中 denoise ⇒ 严格集里没有它。
  const lib = [
    mk('n1', 'denoise 用于出图'),
    mk('n2', 'denoise 用于出图'),
    mk('n3', 'denoise 用于出图'),
    mk('n4', 'denoise 用于出图'),
    mk('n5', 'denoise 用于出图'),
    mk('n6', 'denoise 用于出图'),
    mk('n20', '参数 A 是 3'),
    mk('n21', '参数 B 是 4'),
    mk('n22', '设置 走这条路'),
    mk('n23', '配置 在这'),
    mk('n24', '接口 是 https'),
    mk('n7', 'denoise 调高一点'),
  ];
  const r = explainRecall(lib, 'denoise 参数 设置 配置 接口', 'n7', {}, { now: NOW });
  assert.equal(r.gate.blocked, false, '整轮没死，是单条被筛');
  assert.equal(r.rank.inPool, false, 'n7 应被严格集筛掉');
  assert.equal(r.verdictCode, 'gate-strict');
  assert.equal(r.final.passedThreshold, true, '它分是够的 —— 结论必须说清这点');
  assert.match(r.verdict, /主题词/);
  assert.match(r.verdict, /不是|不在其中/);
});

test('E11. 硬标识命中要算进加成，并报出折扣', () => {
  const lib = [
    mk('n1', 'BV1k7nm6ze12 这条视频讲的是灯带'),
    mk('n2', '灯带大概多少钱一条'),
    ...BG,
  ];
  const r = explainRecall(lib, 'BV1k7nm6ze12', 'n1', {}, { now: NOW });
  assert.equal(r.components.hardToken.hit, true);
  assert.ok(r.components.hardToken.value > 0, '整词命中必须有加成');
  assert.ok(r.components.hardToken.scale > 0);
  assert.match(r.components.hardToken.formula, /硬标识/);
  assert.equal(r.verdictCode, 'included');
});

test('E12. 人读版：该有的段落都在，且不许吐原始 JSON', () => {
  const text = formatExplain(explainRecall(LIB, 'denoise', 'n1', {}, { now: NOW }));
  for (const seg of ['结论：', '查询切词', '词法分 bm25', '分数构成', '竞争：', '本轮实际召回']) {
    assert.ok(text.includes(seg), `缺段落 ${seg}`);
  }
  assert.doesNotMatch(text, /^\{/, '默认输出不许是 JSON');
  assert.ok(text.split('\n').length > 10);
});
