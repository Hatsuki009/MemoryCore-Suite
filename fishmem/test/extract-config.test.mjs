// 常驻层与采集的配置项（2026-12-01 加）
//
// 这两个键组是这一轮新长出来的：
//   memory.pinned / memory.pinnedMaxChars —— 常驻注入（永久档）的两道配置闸
//   extract.*                             —— 自动采集（写通道）的参数
//
// 为什么要单独一组断言，而不是"mergeConfig 能用就行"：
//   ① 采集会在**后台调模型**（花钱）。一个 `"everyTurns": "4"`（字符串）会让比较
//      `b.turns < cfg.everyTurns` 变成 `4 < "4" === false` —— 现象只是"记忆库不再增长"，
//      没有任何报错。所以类型必须在这一层就拦下，而不是等到线上"怎么不抽了"。
//   ② `pinned` 写成字符串 "false" 时 `!== false` 判定会把它当"开"，一个想关掉的人
//      写错引号，结果每轮照旧注入 —— 这是"配置看着改了、行为没改"的典型。
//   ③ 阈值之间的关系（minMessages ≤ maxMessages）错了会让 takeWindow 永远返回 null：
//      同样只有"库不增长"这一个现象。
import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULTS, ConfigError, mergeConfig, parseConfig, serializeConfig } from '../src/config.mjs';

test('E1. 常驻层的默认值：pinned 开、上限 1000 字（与桥接同名同义）', () => {
  assert.equal(DEFAULTS.memory.pinned, true);
  assert.equal(DEFAULTS.memory.pinnedMaxChars, 1000);
  // 与它并存但语义不同：injectOwner 回答"归谁注"，pinned 回答"这层在不在"
  assert.equal(DEFAULTS.memory.injectOwner, 'auto');
});

test('E2. 采集的默认值：4 轮 / 8 条 / 1200 字（每一条都有来历，见 config.mjs 注释）', () => {
  const e = DEFAULTS.extract;
  assert.equal(e.enabled, true);
  assert.equal(e.everyTurns, 4);
  assert.equal(e.minMessages, 8);
  assert.equal(e.maxMessages, 60);
  assert.equal(e.minChars, 1200);
  assert.equal(e.minIntervalMs, 120000);
  // provider/model 留空 = 用会话自己的路由（插件不替主人挑模型）
  assert.equal(e.provider, '');
  assert.equal(e.model, '');
  assert.equal(e.source, 'plugin:auto-extract');
});

test('E3. 改这两个键组不改别的：不污染默认值对象', () => {
  const a = mergeConfig({ extract: { everyTurns: 7 }, memory: { pinned: false } });
  assert.equal(a.extract.everyTurns, 7);
  assert.equal(a.memory.pinned, false);
  // 返回值的嵌套对象不能与 DEFAULTS 共享引用
  a.extract.minChars = 99;
  a.memory.pinnedMaxChars = 5;
  assert.equal(DEFAULTS.extract.minChars, 1200);
  assert.equal(DEFAULTS.memory.pinnedMaxChars, 1000);
});

test('E4. 类型写错必须报错（字符串/浮点/布尔当数字）', () => {
  assert.throws(() => mergeConfig({ extract: { everyTurns: '4' } }), ConfigError);
  assert.throws(() => mergeConfig({ extract: { minChars: 1200.5 } }), ConfigError);
  assert.throws(() => mergeConfig({ extract: { maxTokens: 0 } }), ConfigError);
  assert.throws(() => mergeConfig({ extract: { enabled: 'true' } }), ConfigError);
  assert.throws(() => mergeConfig({ memory: { pinned: 'false' } }), ConfigError);
  assert.throws(() => mergeConfig({ memory: { pinnedMaxChars: '1000' } }), ConfigError);
  assert.throws(() => mergeConfig({ memory: { pinnedMaxChars: 0 } }), ConfigError);
});

test('E5. 阈值之间的关系错了要报错（否则一次都不抽，还没有任何现象）', () => {
  assert.throws(
    () => mergeConfig({ extract: { minMessages: 80, maxMessages: 60 } }),
    /minMessages.*不能大于.*maxMessages/,
  );
  // 相等是允许的：一次只看 min==max 条
  assert.equal(mergeConfig({ extract: { minMessages: 60, maxMessages: 60 } }).extract.minMessages, 60);
});

test('E6. temperature 的边界：[0,2]，越界报错', () => {
  assert.equal(mergeConfig({ extract: { temperature: 0 } }).extract.temperature, 0);
  assert.equal(mergeConfig({ extract: { temperature: 2 } }).extract.temperature, 2);
  assert.throws(() => mergeConfig({ extract: { temperature: 2.5 } }), ConfigError);
  assert.throws(() => mergeConfig({ extract: { temperature: -0.1 } }), ConfigError);
});

test('E7. 旧配置（没有 extract / 没有 pinned）照旧能读 —— 升级不该让已有库启动失败', () => {
  // 这台机器上真实在跑的那份 config.json 就只有 memory.injectOwner 一个键
  const legacy = JSON.stringify({ schema: 1, memory: { injectOwner: 'plugin' } });
  const cfg = parseConfig(legacy);
  assert.equal(cfg.memory.injectOwner, 'plugin');
  assert.equal(cfg.memory.pinned, true); // 缺省 = 开（等于加这个键之前的行为）
  assert.equal(cfg.extract.enabled, true);
  assert.equal(cfg.extract.everyTurns, 4);
});

test('E8. 序列化 → 解析 往返一致（写回去的配置下次能读）', () => {
  const cfg = mergeConfig({ extract: { everyTurns: 6, provider: 'deepseek-official', model: 'deepseek-chat' }, memory: { pinned: false } });
  const back = parseConfig(serializeConfig(cfg));
  assert.deepEqual(back, cfg);
});
