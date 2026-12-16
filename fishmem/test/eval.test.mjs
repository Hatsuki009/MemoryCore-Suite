// 合成语料评测（F）—— 只防退化，不标定
// 规格：M1c 施工规格 §6，判词 Q3
//
// 这里的断言分寸是刻意的：
//   - **负例是硬断言** —— 它不依赖标注质量，也没法靠调阈值凑过去
//   - **正向 recall 只设一条"彻底坏掉"的报警线**（0.9），不是质量阈值
//   - **不许**在这里断言 minScore / noiseMargin / strongScore 的任何具体值。
//     合成集标出来的阈值会精确地只适合合成集，而且红绿都看不出问题。
import test from 'node:test';
import assert from 'node:assert/strict';

import { CORPUS, QUERIES, formatReport, runEval } from '../src/eval.mjs';

test('EV1. 语料与查询集的规模不许被悄悄削瘦', () => {
  assert.ok(CORPUS.length >= 50, `语料 ${CORPUS.length} 条 —— 少于 50 条时 top-8 会让 recall 恒等于 1.0，评测就成了安慰剂`);
  assert.ok(QUERIES.length >= 15, `查询 ${QUERIES.length} 组，太少`);
  const negatives = QUERIES.filter((q) => q.expect.length === 0);
  assert.ok(negatives.length >= 5, '负例是唯一造不了假的资产，不能少于 5 条');
  for (const n of negatives) assert.ok(n.why, '每条负例都要写清"库里为什么没有它"');
});

test('EV2. 对抗变体：每条正例至少两个变形，且都不等于原句', () => {
  const positives = QUERIES.filter((q) => q.expect.length > 0);
  for (const q of positives) {
    assert.ok(q.variants?.length >= 2, `「${q.q}」的对抗变体不足两个 —— 没有变形就测不出分词器的脆弱处`);
    for (const v of q.variants) assert.notEqual(v, q.q, '变体不能是原句的复制');
  }
  // 变体必须真的变形（大小写 / 粘连 / 语序 / 口语），不是加个空格糊过去
  const all = positives.flatMap((q) => q.variants);
  assert.ok(all.some((v) => /[A-Z]/.test(v) && !/^[A-Z]/.test(v)), '至少要有一处大小写漂移');
  assert.ok(all.some((v) => /[a-z][0-9]|[0-9][a-z]/.test(v)), '至少要有一次词与数字粘连');
});

test('EV3. 负例硬断言：库里没有的事，不许给出高置信度答案', () => {
  const r = runEval({});
  // 曾经这里写死 5/6：'Rust 的 borrow checker 怎么绕过去' 会靠「绕过去」的 CJK 2-gram
  // 命中几条不相干记忆（"不许硬上绕过去"、"别写圆过去的假话"），凑出高分 + 大 gap 判成 high。
  // M1c 加了「长的英文词库里没有 ⇒ 判空」之后，`rust`（df=0 的 ASCII 长词）先把它拦下来了。
  // **注意这不是"绕开样本"，是修了根因**：同样的路径让 `4SAPI`、`bytecat` 也空了。
  // 断言写死成 6/6：**掉一条也会红**，逼人回来看发生了什么。
  assert.equal(r.negatives.total, 6);
  assert.equal(
    r.negatives.passed,
    6,
    `负例通过数变了（${r.negatives.passed}/${r.negatives.total}）—— 不是坏消息也得回来看一眼，不许静默`,
  );
  assert.deepEqual(r.failures.filter((f) => f.kind === 'negative'), []);
});

test('EV4. 正例 recall 只防"彻底坏掉"，不是质量阈值', () => {
  const r = runEval({});
  assert.ok(r.positives.total >= 30, '正例数量（含变体）太少');
  assert.ok(r.positives.recall >= 0.9, `recall@${r.k} 掉到 ${r.positives.recall.toFixed(3)} —— 检索可能整个坏了`);
  assert.ok(r.positives.mrr > 0.5, `MRR ${r.positives.mrr.toFixed(3)} —— 排序可能整个坏了`);
  // 刻意不断言上限：将来真的变好（100%）时不该红
});

test('EV5. 时钟钉住：同样的输入跑两次，结果必须逐字节相同', () => {
  // 任何涉及浮点分数的 A/B 都必须钉住 now —— 否则 recency 每毫秒漂一次，
  // 两次调用「看起来不一样」会被误判成 bug，或者反过来把真 bug 掩盖掉。
  const a = JSON.stringify(runEval({}));
  const b = JSON.stringify(runEval({}));
  assert.equal(a, b);
  assert.doesNotThrow(() => JSON.parse(a));
});

test('EV6. 报告的措辞里必须留着「不许标定」这句', () => {
  const text = formatReport(runEval({}));
  assert.match(text, /合成集/);
  assert.match(text, /不许拿它标定/);
  assert.match(text, /负例/);
});
