// 检索主流程：索引 → 打分 → 阈值 → 置信度
// 规格：记忆核设计 v3.3 §4.3.3、§4.5
//
// R2 是这个文件里最要紧的一条：**confidenceOf 收到的是全部候选的分数，
// 不是过阈值之后的**。传错了不报错，症状是"几乎所有查询都掉 low"，
// 三档退化成永远返回空 —— 而看代码完全合理。

import test from 'node:test';
import assert from 'node:assert/strict';

import { retrieve, aboveThreshold, rankDesc, filterAlive } from '../src/retrieve.mjs';
import { minScoreFor } from '../src/score.mjs';

const NOW = Date.parse('2026-11-11T12:00:00+08:00');
const ago = (days) => new Date(NOW - days * 86400000).toISOString().replace('Z', '+00:00');

const mk = (id, text, extra = {}) => ({ v: 1, id, text, kind: 'work', created: ago(0), ...extra });

// 背景文档：不含 denoise，只用来撑 N（df 不变、N 变大 ⇒ idf 变大）
const BG = Array.from({ length: 6 }, (_, i) => mk(`n${10 + i}`, `无关的第 ${i} 条：天气、通勤、账单、睡眠、书单、洗碗`));

const SHORT = mk('n1', 'denoise 取 0.60');
const LONG = mk('n2', `denoise ${'把背景一起重绘了所以放大两倍之后整块糊掉，'.repeat(18)}`);

const LIB = [SHORT, LONG, ...BG];

test('R1. 命中的排前面、没命中的不出现、dead 永不出现', () => {
  const r = retrieve(LIB, 'denoise', {}, { now: NOW });
  assert.deepEqual(r.items.map((it) => it.id).sort(), ['n1', 'n2'], '只有含 denoise 的两条');
  assert.equal(r.mode, 'lexical', 'M1b 没有向量通道，只能是 lexical');
  assert.ok(r.items[0].score >= r.items[1].score, '必须降序');

  const withDead = [...LIB, mk('n3', 'denoise 0.60 是老参数了', { dead: true })];
  const r2 = retrieve(withDead, 'denoise', {}, { now: NOW });
  assert.ok(!r2.items.some((it) => it.id === 'n3'), 'dead 条不许进结果');
  assert.ok(!r2.scores.includes(NaN));
});

test('R2. confidenceOf 收的是全部候选的分数（不是过阈值的那些）', () => {
  const cfg = { retrieve: { minScoreLexical: 0.3 } };
  const r = retrieve(LIB, 'denoise', cfg, { now: NOW });

  assert.equal(r.candidateCount, 2, '两条都命中了查询');
  assert.equal(r.scores.length, r.candidateCount, 'scores 必须覆盖全部候选');
  assert.equal(r.items.length, 1, '过 0.3 的只有短的那条');
  assert.ok(Math.min(...r.scores) < 0.3, '低分候选的分数也必须留在 scores 里 —— 否则基线被抬到阈值附近');

  // 反过来验一次：阈值放到地板以下，两条都进注入，候选数不变
  const low = retrieve(LIB, 'denoise', { retrieve: { minScoreLexical: 0.01 } }, { now: NOW });
  assert.equal(low.candidateCount, 2);
  assert.equal(low.items.length, 2);
});

test('R3. 硬标识整词命中 +0.30，且能把近似的挤下去', () => {
  const lib = [
    mk('n1', '那个视频讲了 denoise 参数，地址是 https://b23.tv/BV1xx411c7mD'),
    mk('n2', 'denoise 参数），地址是 https://b23.tv/BV1xx411c7mD'.replace('BV1xx411c7mD', 'BV1yy411c7mE')),
  ];
  const r = retrieve(lib, 'BV1xx411c7mD', { retrieve: { minScoreLexical: 0.01 } }, { now: NOW });
  const hit = r.items.find((it) => it.id === 'n1');
  const miss = r.items.find((it) => it.id === 'n2');
  assert.ok(hit, 'n1 含该 BV 号');
  assert.equal(hit.hardHit, true);
  assert.equal(miss?.hardHit ?? false, false);
  assert.ok(hit.score - (miss?.score ?? 0) > 0.2, `硬标识加成必须显著（差 ${hit.score - (miss?.score ?? 0)}）`);
});

test('R4. low 档返回空数组（不是"少给几条"）', () => {
  const r = retrieve(LIB, '量子色动力学重整化群', {}, { now: NOW });
  assert.equal(r.candidateCount, 0);
  assert.equal(r.confidence, 'low');
  assert.deepEqual(r.items, []);

  // 有候选但分不够，也一样是空。
  // 注意 top1 必须低于 strongScore(0.60)：判定顺序里「强分直通」在「绝对下限」之前，
  // 所以 0.99 的阈值挡不住 0.60 分的条目 —— 那是规格写死的次序（生产配置里
  // config.mjs 的 validate 已经强制 minScoreLexical < strongScore，不会撞上）。
  const r2 = retrieve([LONG, ...BG], 'denoise', { retrieve: { minScoreLexical: 0.5 } }, { now: NOW });
  assert.ok(r2.scores.length > 0, '确实有候选');
  assert.ok(r2.scores[0] < 0.5 && r2.scores[0] < 0.6, `top1 要低于两条线，实际 ${r2.scores[0]}`);
  assert.equal(r2.confidence, 'low');
  assert.deepEqual(r2.items, []);
});

test('R5. topK 截断 + 阈值过滤都生效', () => {
  const lib = [
    mk('n1', 'denoise 0.6'), mk('n2', 'denoise 0.7'), mk('n3', 'denoise 0.8'),
    ...BG,
  ];
  const r = retrieve(lib, 'denoise', { retrieve: { minScoreLexical: 0.01 } }, { now: NOW, k: 2 });
  assert.equal(r.items.length, 2, 'k=2 截断');
  assert.equal(r.candidateCount, 3, '候选数不受 k 影响');
  assert.ok(r.items.every((it) => it.score >= 0.01));
});

test('R6. 空库 / 空查询 / 全 dead 都不炸', () => {
  assert.deepEqual(retrieve([], 'x', {}, { now: NOW }).items, []);
  assert.equal(retrieve([], 'x', {}, { now: NOW }).confidence, 'low');
  assert.deepEqual(retrieve(LIB, '', {}, { now: NOW }).items, []);

  const allDead = LIB.map((it) => ({ ...it, dead: true }));
  const r = retrieve(allDead, 'denoise', {}, { now: NOW });
  assert.deepEqual(r.items, []);
  assert.equal(r.candidateCount, 0);
});

test('R7. 零件函数仍然按 score 工作（别被主流程改坏）', () => {
  const xs = [{ score: 0.2 }, { score: 0.9 }, { score: 0.5 }];
  assert.deepEqual(rankDesc(xs).map((x) => x.score), [0.9, 0.5, 0.2]);
  assert.equal(aboveThreshold(xs, 0.3).length, 2);
  assert.equal(filterAlive([{ dead: true }, {}]).length, 1);
  assert.equal(minScoreFor('lexical'), 0.22);
  assert.equal(minScoreFor('full'), 0.30);
});
