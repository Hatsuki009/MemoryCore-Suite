// 测试 5、6、7、12、13：配额、重复窗口、截断、渲染（memory/sub/99f §5.1–§5.3）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyQuota,
  trimByChars,
  dedupeItems,
  filterRepeatWindow,
  recentWindowIds,
  renderBlock,
  DEFAULT_QUOTA,
} from '../src/inject.mjs';

const mk = (id, kind, score, text = `${id} 的内容`) => ({ id, kind, score, text });

test('5. 重复窗口 5 轮：给过的 id 在第 6 轮才可能再给', () => {
  const log = [
    { ids: ['A'] }, { ids: ['B'] }, { ids: ['C'] }, { ids: ['D'] }, { ids: ['E'] },
  ];

  // 第 5 轮结束时的窗口
  const w1 = recentWindowIds(log, 5);
  assert.deepEqual([...w1].sort(), ['A', 'B', 'C', 'D', 'E']);

  // 第 6 轮：A 滑出窗口
  const w2 = recentWindowIds([...log, { ids: ['F'] }], 5);
  assert.ok(!w2.has('A'), 'A 应该在窗口外了');
  assert.ok(w2.has('F'));

  const items = [mk('A', 'work', 0.9), mk('B', 'life', 0.8)];
  // A 已滑出窗口 → 该给 A；B 还在窗口里 → 拦住
  assert.deepEqual(filterRepeatWindow(items, w2).map((i) => i.id), ['A']);
});

test('6. 窗口跨进程靠日志重建；空结果的轮也占一轮', () => {
  // 「跨进程」= 没有内存状态，只从日志行算。同样输入必须给同样窗口。
  const log = [{ ids: ['A'] }, { ids: ['B'] }];
  const a = [...recentWindowIds(log, 5)].sort();
  const b = [...recentWindowIds(structuredClone(log), 5)].sort();
  assert.deepEqual(a, b, '两次独立计算必须一致');

  // 空结果（ids 为空数组）也是日志行，会挤占窗口位置
  const withEmpty = [{ ids: ['A'] }, { ids: [] }, { ids: [] }, { ids: [] }, { ids: [] }];
  assert.ok(recentWindowIds(withEmpty, 5).has('A'), '窗口还有空位，A 不该滑出');

  const pushed = [{ ids: ['A'] }, { ids: [] }, { ids: [] }, { ids: [] }, { ids: [] }, { ids: [] }];
  assert.ok(!recentWindowIds(pushed, 5).has('A'), '第 6 行进来后 A 才滑出 —— 空结果确实占了位置');
});

test('7. workFloor 只从已过阈值的里取，不足就少给（阈值优先于 floor）', () => {
  // 排序: life1 0.9, life2 0.8, work1 0.79, work2 0.78, life3 0.7
  const ranked = [
    mk('life1', 'life', 0.9), mk('life2', 'life', 0.8),
    mk('work1', 'work', 0.79), mk('work2', 'work', 0.78),
    mk('life3', 'life', 0.7),
  ];

  const picked = applyQuota(ranked, { maxItems: 3, workFloor: 2 });
  assert.equal(picked.length, 3);
  assert.equal(picked.filter((i) => i.kind === 'work').length, 2, '应补到 2 条 work');
  assert.equal(picked[0].id, 'life1', '分最高的那条不能被 floor 挤掉');

  // 只有 1 条 work 时不许硬凑
  const onlyOne = [mk('l1', 'life', 0.9), mk('l2', 'life', 0.8), mk('w1', 'work', 0.7)];
  const p2 = applyQuota(onlyOne, { maxItems: 8, workFloor: 2 });
  assert.equal(p2.filter((i) => i.kind === 'work').length, 1, '不足就是不足');
  assert.equal(p2.length, 3);

  // 一条 work 都没有时不凭空造
  const noWork = [mk('l1', 'life', 0.9), mk('l2', 'life', 0.5)];
  assert.equal(applyQuota(noWork, { maxItems: 8, workFloor: 2 }).length, 2);
});

test('12. 字数截断先砍 life 再砍 work，但绝不砍到 0 条', () => {
  const long = '字'.repeat(400);
  const items = [mk('w1', 'work', 0.9, '工作'.repeat(50)), mk('l1', 'life', 0.5, long), mk('l2', 'life', 0.4, long)];

  const kept = trimByChars(items, 600);
  assert.ok(kept.length >= 1);
  assert.ok(kept.some((i) => i.kind === 'work'), 'work 要留到最后');
  const chars = kept.reduce((s, i) => s + [...i.text].length, 0);
  assert.ok(chars <= 600, `截断后 ${chars} 字，超了`);

  // 单条超长也不砍成空
  const single = trimByChars([mk('l1', 'life', 0.5, '字'.repeat(2000))], 100);
  assert.equal(single.length, 1);

  // 本来就没超，原样返回
  const small = [mk('w1', 'work', 0.9, '短的')];
  assert.deepEqual(trimByChars(small, 1000), small);
});

test('13. 渲染：空输入不出块；某组空就不出该组标题；不出现 id', () => {
  assert.equal(renderBlock([]), '', '没有记得的事就什么都不输出');

  const workOnly = renderBlock([mk('a1', 'work', 0.9, '在建 memorycore 的测试')]);
  assert.ok(workOnly.includes('【想起·工作】'));
  assert.ok(!workOnly.includes('【想起·日常】'));

  const lifeOnly = renderBlock([mk('b1', 'life', 0.8, '他喜欢深夜干活')]);
  assert.ok(lifeOnly.includes('【想起·日常】'));
  assert.ok(!lifeOnly.includes('【想起·工作】'));

  const mixed = renderBlock([
    mk('a1', 'work', 0.9, '在建 memorycore 的测试'),
    mk('b1', 'life', 0.8, '他喜欢深夜干活'),
  ]);
  assert.ok(mixed.indexOf('【想起·工作】') < mixed.indexOf('【想起·日常】'), '工作在前');
  assert.ok(!mixed.includes('a1'), '提示词里不该出现 id');
  assert.ok(mixed.includes('不是全部'), '要有那句「这是想起来的一部分」');
});

test('去重：同 id 或同文本只留一条', () => {
  const items = [
    mk('a', 'work', 0.9, '同一条内容'),
    mk('a', 'work', 0.8, '另一条内容'),
    mk('b', 'life', 0.7, '同一条内容'),
  ];
  const out = dedupeItems(items);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'a');
});

test('默认配额与规格一致', () => {
  assert.equal(DEFAULT_QUOTA.maxItems, 8);
  assert.equal(DEFAULT_QUOTA.maxChars, 1000);
  assert.equal(DEFAULT_QUOTA.workFloor, 2);
  assert.equal(DEFAULT_QUOTA.repeatWindow, 5);
});
