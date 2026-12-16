// 任务卡：解析 / 压缩 / 过期 / 生成
// 规格：记忆核设计 v3.3 §6（"唯一靠纪律的一环，也是最先崩的一环"）
//
// 这一组测的不是算法漂亮，是**预算**：注进 prompt 的那一小段必须 ≤5 行、≤400 字，
// 超了要砍，而且砍的次序不能错（目标和下一步比"已知坑"重要）。

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TASK_FIELDS,
  compressTaskCard,
  parseTaskCard,
  renderTaskCard,
  staleBadge,
  taskForInject,
  taskStale,
} from '../src/task.mjs';

const CARD = [
  '# 当前任务',
  '- 目标：把 M1b 第 4 步接线跑通',
  '- 当前步：写 retrieve.mjs 的编排',
  '- 下一步：跑 node --test test/',
  '- 阻塞：无',
  '- 已知坑：confidenceOf 收到过阈值的子集会把三档压成 low',
  '- 更新：2026-11-11T10:00+08:00',
  '- 备注：这行不该进注入',
].join('\n');

const len = (s) => [...s].length;

test('T1. 解析：五个字段 + 更新，认中英文冒号，不把别的行当字段', () => {
  const c = parseTaskCard(CARD);
  assert.equal(c.goal, '把 M1b 第 4 步接线跑通');
  assert.equal(c.step, '写 retrieve.mjs 的编排');
  assert.equal(c.next, '跑 node --test test/');
  assert.equal(c.block, '无');
  assert.match(c.pitfall, /confidenceOf/);
  assert.equal(c.updated, '2026-11-11T10:00+08:00');
  assert.deepEqual(c.extra, ['备注：这行不该进注入']);

  const half = parseTaskCard('- 目标: 半角冒号也行\n* 下一步：还是得填');
  assert.equal(half.goal, '半角冒号也行');
  assert.equal(half.next, '还是得填');
});

test('T2. 压缩：五行以内、总长 ≤400、每行截到 120', () => {
  const body = compressTaskCard(CARD);
  const lines = body.split('\n');
  assert.equal(lines[0], '【当前任务】');
  assert.equal(lines.length, 1 + TASK_FIELDS.length, '标题 + 五字段');
  assert.ok(len(body) <= 400, `超了：${len(body)}`);
  assert.doesNotMatch(body, /备注/, '非五字段的行不许进注入');

  const long = compressTaskCard(`- 目标：${'很长的目标'.repeat(60)}\n- 下一步：跑测试`);
  for (const l of long.split('\n').slice(1)) {
    assert.ok(len(l) <= 125, `单行太长（${len(l)}）：${l.slice(0, 20)}…`);
  }
  assert.ok(long.includes('…'), '截断要留省略号，别让读者以为是全文');

  assert.equal(compressTaskCard(''), '', '空卡不占预算');
  assert.equal(compressTaskCard('# 什么都没有\n只一句话'), '', '抽不出字段就当没有');
});

test('T3. 超预算从后往前砍：目标和下一步必须活到最后', () => {
  const fat = [
    `- 目标：${'甲'.repeat(130)}`,
    `- 当前步：${'乙'.repeat(130)}`,
    `- 下一步：${'丙'.repeat(130)}`,
    `- 阻塞：${'丁'.repeat(130)}`,
    `- 已知坑：${'戊'.repeat(130)}`,
  ].join('\n');
  const body = compressTaskCard(fat);
  assert.ok(len(body) <= 400, `超了：${len(body)}`);
  assert.match(body, /目标/, '目标第一个留');
  assert.match(body, /下一步/, '下一步必须留');
  assert.doesNotMatch(body, /已知坑/, '坑最先被砍');

  // 只剩一行也超预算时，硬砍成一行（不许因为超预算就返回空 —— 那等于失忆）
  const huge = compressTaskCard(`- 下一步：${'丙'.repeat(900)}`, { maxChars: 100 });
  assert.ok(len(huge) <= 100, `超了：${len(huge)}`);
  assert.match(huge, /下一步/);
});

test('T4. 过期判定与标注：24 小时为界，仍然注入', () => {
  const now = Date.parse('2026-11-11T12:00:00+08:00');
  assert.equal(taskStale(now - 23 * 3600e3, now), false);
  assert.equal(taskStale(now - 25 * 3600e3, now), true);
  assert.equal(taskStale(now - 30 * 3600e3, now, 48), false, 'staleHours 可配');
  assert.equal(taskStale(undefined, now), false, '没有 mtime 就当不过期（而不是当过期）');

  assert.equal(staleBadge(Date.parse('2026-11-09T10:00:00+08:00')), '[可能过期，最后更新 11-09]');

  const body = taskForInject(CARD, { mtimeMs: now - 30 * 3600e3, now });
  assert.match(body.split('\n')[0], /可能过期/, '过期标注在首行');
  assert.match(body, /【当前任务】/, '过期也照样注入 —— 丢掉整张卡是失忆');

  const fresh = taskForInject(CARD, { mtimeMs: now - 1 * 3600e3, now });
  assert.doesNotMatch(fresh, /可能过期/);
});

test('T5. 生成：下一步不许留空，其余字段有兜底', () => {
  assert.throws(() => renderTaskCard({ goal: 'x' }, 't'), /下一步/);
  assert.throws(() => renderTaskCard({ next: '   ' }, 't'), /下一步/);

  const md = renderTaskCard({ goal: '跑通 M1b', step: '第 5 步', next: '写 stat' }, '2026-11-11T10:00+08:00');
  const back = parseTaskCard(md);
  assert.equal(back.goal, '跑通 M1b');
  assert.equal(back.next, '写 stat');
  assert.equal(back.block, '无', '没填阻塞写"无"，不写空');
  assert.equal(back.pitfall, '暂无');
  assert.equal(back.updated, '2026-11-11T10:00+08:00');
  assert.ok(compressTaskCard(md), '生成出来的卡必须能被自己解析回来');
});
