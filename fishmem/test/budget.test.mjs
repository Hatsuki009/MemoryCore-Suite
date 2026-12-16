// 动态预算：上下文越满给得越少（2026-11-28）
//
// 为什么这几条值得写：budgetForContext 的危险方向是**反向**——
// 分档表写错时它不会崩、不会报错，只会让"上下文越紧塞得越多"。
// 那种错误只会在账单和模型悄悄压缩历史的症状里出现，事后极难定位。
// 所以票子留在这里，不靠人记。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_BUDGET_TIERS,
  DEFAULT_QUOTA,
  budgetForContext,
} from '../src/inject.mjs';
import { ConfigError, DEFAULTS, mergeConfig } from '../src/config.mjs';

test('B1. 不给占用率 = 满额（加这个功能不改变现有行为）', () => {
  // 这条是整件事的安全底线：核不知道上下文占用率，桥接也没传时，
  // 注入预算必须与加功能之前逐字节一致 —— 默认值 1000，不是"分档表的第一档碰巧也是 1000"。
  assert.equal(budgetForContext(0), DEFAULT_QUOTA.maxChars);
  assert.equal(budgetForContext(undefined), DEFAULT_QUOTA.maxChars);
  assert.equal(budgetForContext(null), DEFAULT_QUOTA.maxChars);
  assert.equal(budgetForContext(NaN), DEFAULT_QUOTA.maxChars);
  assert.equal(budgetForContext('abc'), DEFAULT_QUOTA.maxChars);
});

test('B2. 分档是累计阈值：过 0.65 一直算半额，直到过 0.85 才再降', () => {
  const tiers = [
    { atRatio: 0, maxChars: 1000 },
    { atRatio: 0.65, maxChars: 500 },
    { atRatio: 0.85, maxChars: 300 },
  ];
  assert.equal(budgetForContext(0, tiers), 1000);
  assert.equal(budgetForContext(0.3, tiers), 1000);
  assert.equal(budgetForContext(0.649, tiers), 1000, '还没到 0.65');
  assert.equal(budgetForContext(0.65, tiers), 500, '正好 0.65 该切（含端点）');
  assert.equal(budgetForContext(0.7, tiers), 500);
  assert.equal(budgetForContext(0.849, tiers), 500);
  assert.equal(budgetForContext(0.85, tiers), 300);
  assert.equal(budgetForContext(1, tiers), 300);
});

test('B3. 单调不增：上下文越紧，预算绝不许变大', () => {
  // 对方给的 512 是 token，我们是字；照抄会出现"紧档 512 > 半额档 500"的反向激励。
  // 这条用纯函数自己的默认表跑一遍，把那个坑钉死。
  let prev = Infinity;
  for (let r = 0; r <= 1.0001; r += 0.01) {
    const b = budgetForContext(Number(r.toFixed(2)));
    assert.ok(b <= prev, `ratio ${r.toFixed(2)} 处预算反弹了：${b} > ${prev}`);
    prev = b;
  }
});

test('B4. 占用率越界按端点夹住，不返回负预算', () => {
  assert.equal(budgetForContext(-5), DEFAULT_QUOTA.maxChars);
  assert.equal(budgetForContext(9), 300, '超过 1 按 1 算（最紧的那档）');
});

test('B5. 分档表坏了不连累注入：回落到 fallback', () => {
  // 记忆少给一条的代价，比"配置写错导致整个注入挂掉"小得多（项目一贯的降级原则）
  assert.equal(budgetForContext(0.9, [], 800), 800);
  assert.equal(budgetForContext(0.9, null, 800), 800);
  assert.equal(budgetForContext(0.9, 'nope', 800), 800);
  // 表里全是脏项
  assert.equal(budgetForContext(0.9, [{ atRatio: 'x', maxChars: 'y' }], 800), 800);
  // 没有任何一档命中（第一档 atRatio > 0，说明表写错了）
  assert.equal(budgetForContext(0.1, [{ atRatio: 0.5, maxChars: 100 }], 800), 800);
});

test('B6. 分档表顺序乱着给也对（纯函数不依赖调用方纪律）', () => {
  const shuffled = [
    { atRatio: 0.85, maxChars: 300 },
    { atRatio: 0, maxChars: 1000 },
    { atRatio: 0.65, maxChars: 500 },
  ];
  assert.equal(budgetForContext(0.7, shuffled), 500);
  assert.equal(budgetForContext(0.9, shuffled), 300);
});

test('B7. 配置层：budgetTiers 必须在 DEFAULTS 里注册，且默认保守', () => {
  // 没注册的话 mergeConfig 会直接抛"未知配置键"—— 这条防的是加功能时忘了注册
  assert.ok(Array.isArray(DEFAULTS.inject.budgetTiers), 'budgetTiers 没注册进 DEFAULTS.inject');
  assert.equal(DEFAULTS.inject.budgetTiers[0].atRatio, 0, '第一档必须是 0（不知道占用率时的兜底档）');
  assert.equal(
    DEFAULTS.inject.budgetTiers[0].maxChars,
    DEFAULTS.inject.maxChars,
    '满额档必须等于 inject.maxChars，否则默认行为被静默改了',
  );
  assert.doesNotThrow(() => mergeConfig({ inject: { budgetTiers: DEFAULT_BUDGET_TIERS } }));
});

test('B8. 配置层拒绝反向分档（越紧给得越多）', () => {
  // 这是"抄 token 数字"那一类手滑的唯一拦截点：运行时不会报错，只会变贵
  assert.throws(
    () => mergeConfig({ inject: { budgetTiers: [{ atRatio: 0, maxChars: 500 }, { atRatio: 0.8, maxChars: 1000 }] } }),
    /单调不增/,
  );
  assert.throws(
    () => mergeConfig({ inject: { budgetTiers: [{ atRatio: 0, maxChars: 1000 }, { atRatio: 0.5, maxChars: 900 }, { atRatio: 0.6, maxChars: 950 }] } }),
    /单调不增/,
  );
});

test('B9. 配置层拒绝：空表 / atRatio 非 0 起 / 重复 atRatio / 越界', () => {
  assert.throws(() => mergeConfig({ inject: { budgetTiers: [] } }), ConfigError);
  assert.throws(() => mergeConfig({ inject: { budgetTiers: [{ atRatio: 0.5, maxChars: 1000 }] } }), /atRatio 必须是 0/);
  assert.throws(
    () => mergeConfig({ inject: { budgetTiers: [{ atRatio: 0, maxChars: 1000 }, { atRatio: 0, maxChars: 500 }] } }),
    /严格递增/,
  );
  assert.throws(
    () => mergeConfig({ inject: { budgetTiers: [{ atRatio: 0, maxChars: 1000 }, { atRatio: 1.5, maxChars: 500 }] } }),
    /\[0,1\]/,
  );
  assert.throws(
    () => mergeConfig({ inject: { budgetTiers: [{ atRatio: 0, maxChars: 0 }] } }),
    /maxChars 必须 > 0/,
  );
});

test('B10. 数组配置是深拷贝：改返回值不许污染 DEFAULTS', () => {
  // clone() 原来只处理普通对象、数组原样返回（= 共享引用）。
  // budgetTiers 是 DEFAULTS 里第一个数组型配置，直接踩到这个坑。
  const a = mergeConfig({});
  a.inject.budgetTiers.push({ atRatio: 0.95, maxChars: 10 });
  a.inject.budgetTiers[0].maxChars = 1;
  assert.equal(DEFAULTS.inject.budgetTiers.length, 3, 'DEFAULTS 的数组被 push 污染了');
  assert.equal(DEFAULTS.inject.budgetTiers[0].maxChars, 1000, 'DEFAULTS 数组里的对象被共享改写了');
});
