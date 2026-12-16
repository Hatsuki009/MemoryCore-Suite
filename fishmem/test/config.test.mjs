// 配置层：默认值单一来源、未知键报错、示例文件与代码不许漂移
// 规格：记忆核设计 §10「config 与代码的双源问题」
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

import {
  DEFAULTS,
  ConfigError,
  RESERVED_KEYS,
  mergeConfig,
  parseConfig,
  serializeConfig,
  bm25Options,
} from '../src/config.mjs';

const EXAMPLE = new URL('../config.example.json', import.meta.url);

test('C1. config.example.json 与代码默认值逐项一致（两处都写同一件事，只能靠断言捆住）', () => {
  const example = JSON.parse(readFileSync(EXAMPLE, 'utf8'));
  assert.deepEqual(example, JSON.parse(JSON.stringify(DEFAULTS)));
});

test('C2. 未知键直接报错，并把路径报出来', () => {
  // 这是最典型的静默失效：`minScorefull` 拼错，程序照跑，调参永远不生效
  assert.throws(() => mergeConfig({ retrieve: { minScorefull: 0.5 } }), ConfigError);
  try {
    mergeConfig({ retrieve: { minScorefull: 0.5 } });
  } catch (e) {
    assert.match(e.message, /retrieve\.minScorefull/);
  }
  assert.throws(() => mergeConfig({ retrieve: { noiseMargin: 0.1, bogus: 1 } }), ConfigError);
  assert.throws(() => mergeConfig({ nope: true }), ConfigError);
});

test('C3. 权重和必须是 1', () => {
  assert.throws(
    () => mergeConfig({ retrieve: { weightsLexical: { bm25: 0.75, recency: 0.1, weight: 0.1 } } }),
    /权重和必须为 1/,
  );
  assert.doesNotThrow(() => mergeConfig({ retrieve: { weightsLexical: { bm25: 0.7, recency: 0.15, weight: 0.15 } } }));
});

test('C4. embedding.mode 只认 off/auto/on，字符串布尔不算', () => {
  for (const bad of ['true', 'false', true, 'ON', 1]) {
    assert.throws(() => mergeConfig({ embedding: { mode: bad } }), /embedding\.mode/);
  }
  for (const ok of ['off', 'auto', 'on']) {
    assert.equal(mergeConfig({ embedding: { mode: ok } }).embedding.mode, ok);
  }
});

test('C5. 阈值顺序：minScoreLexical 必须小于 strongScore（否则 medium 永远到不了）', () => {
  assert.throws(
    () => mergeConfig({ retrieve: { minScoreLexical: 0.65, strongScore: 0.6 } }),
    /medium 档永远到不了/,
  );
});

test('C9. sourceRoots 必须是非空字符串数组（空数组 = 全部判成孤儿）', () => {
  // 空数组不会崩、不会写坏数据，但会让 doctor 把每一条 source 都报成孤儿，
  // 于是所有人学会无视这一项 —— 与"配错就启动失败"同一条纪律。
  // 默认值必须是**任何机器都成立**的 —— 2026-11-29 改：原断言要求长度 2、第二个是
  // '../../qq-bridge/state/agents/memory'，那是这台机器的路径，别人 clone 不存在。
  // 改成只钉默认含库根、且不含任何绝对/上跳路径，本机需要多根就写进自己的 config.json。
  assert.ok(mergeConfig({}).sourceRoots.length >= 1, '默认至少要有库根');
  assert.equal(mergeConfig({}).sourceRoots[0], '.', '第一个必须是库根：库内 source 是绝大多数');
  for (const r of mergeConfig({}).sourceRoots) {
    assert.ok(!r.startsWith('..'), );
  }
  assert.equal(mergeConfig({}).sourceRoots[0], '.', '第一个必须是库根：库内 source 是绝大多数');
  for (const bad of [[], ['ok', ''], ['ok', 1], [null], 'x', {}]) {
    assert.throws(() => mergeConfig({ sourceRoots: bad }), ConfigError, `该拒：${JSON.stringify(bad)}`);
  }
  assert.doesNotThrow(() => mergeConfig({ sourceRoots: ['.'] }));
});


test('C6. 合并是深拷贝：改返回值不会污染 DEFAULTS', () => {
  const a = mergeConfig({});
  a.retrieve.weightsFull.bm25 = 0.99;
  a.retrieve.halfLifeDays.work = 1;
  assert.equal(DEFAULTS.retrieve.weightsFull.bm25, 0.4);
  assert.equal(DEFAULTS.retrieve.halfLifeDays.work, 60);
});

test('C7. 只覆盖给出的那一项，同块其它值保留（不是整块替换）', () => {
  const cfg = mergeConfig({ retrieve: { topK: 20 } });
  assert.equal(cfg.retrieve.topK, 20);
  assert.equal(cfg.retrieve.minScoreLexical, 0.22);
  assert.equal(cfg.guard.jaccardThreshold, 0.8);
});

test('C8. 非法 JSON 与非法类型都报 ConfigError，不返回半个配置', () => {
  assert.throws(() => parseConfig('{ "retrieve": '), ConfigError);
  assert.throws(() => parseConfig('[]'), /顶层必须是对象/);
  assert.throws(() => parseConfig('"x"'), ConfigError);
});

test('C9. serializeConfig 能回环：写出去再读回来是同一份配置', () => {
  const cfg = mergeConfig({ retrieve: { topK: 12 }, embedding: { mode: 'off' } });
  assert.deepEqual(parseConfig(serializeConfig(cfg)), cfg);
});

test('C10. bm25Options 从 cfg 取参数，缺省时回落到模块默认', () => {
  assert.deepEqual(bm25Options({ retrieve: { bm25K1: 2, bm25B: 0.5, tagTfWeight: 3 } }), {
    k1: 2,
    b: 0.5,
    tagTfWeight: 3,
  });
  assert.deepEqual(bm25Options(undefined), { k1: 1.5, b: 0.75, tagTfWeight: 2 });
});

test('C11. 预留键清单不许过期：DEFAULTS 里真有它，且确实没有读者', () => {
  // 这条钉的是 §10.2 那条判据本身：预留键与黑洞的唯一区别是「说得清为什么现在不生效」。
  // 清单一旦过期（M3 把 embedding.model 接上了却忘了改 RESERVED_KEYS），这里红。
  const leaf = (obj, prefix = '') =>
    Object.entries(obj).flatMap(([k, v]) => {
      const p = prefix ? `${prefix}.${k}` : k;
      return v && typeof v === 'object' && !Array.isArray(v) ? leaf(v, p) : [p];
    });
  const all = leaf(DEFAULTS);

  const names = readdirSync(new URL('../src/', import.meta.url)).filter(
    (f) => f.endsWith('.mjs') && f !== 'config.mjs',
  );
  const files = [
    ...names.map((f) => ['src/' + f, new URL('../src/' + f, import.meta.url)]),
    ['bin/mem.mjs', new URL('../bin/mem.mjs', import.meta.url)],
  ];

  for (const key of RESERVED_KEYS) {
    assert.ok(all.includes(key), `${key} 不在 DEFAULTS 里 —— 预留键清单写错了路径`);

    const short = key.split('.').pop();
    const re = new RegExp(`\b${short}\b`);
    const readers = files.filter(([, url]) => re.test(readFileSync(url, 'utf8'))).map(([n]) => n);
    assert.deepEqual(
      readers,
      [],
      `${key} 已经有人读了（${readers.join(', ')}）—— 说明它接上了，把它从 RESERVED_KEYS 里删掉`,
    );
  }
});
