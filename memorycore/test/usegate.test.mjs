// 使用证据（usegate）：注入 → 被引用 → 统计，以及「坏了也不能挡住主流程」
// 规格：docs/竞品对比与取舍.md §2（对标 flymemory 的 usegate.jsonl）
//
// 这组测试的重心是**失败路径**，因为这份日志的全部价值都建立在一个前提上：
// 它挂了的时候，注入/聊天必须照常。所以 U3/U4 比 U1 重要。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  Q_MAX,
  clipQuery,
  formatSummary,
  markInjected,
  markReferenced,
  readUsegate,
  refKeyOf,
  summarizeUsegate,
} from '../src/usegate.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'memorycore-usegate-'));

test('U1. 注入 → 引用 → 汇总，三段能对上', (t) => {
  const root = tmp();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const a = markInjected(root, 'denoise 调多少', ['n1', 'n2'], { ts: '2026-11-28T10:00:00+08:00' });
  assert.equal(a.ok, true);
  assert.ok(a.refId, '要回一个 refId，否则以后没法回指');
  markInjected(root, 'TTS 用哪个', ['n2'], { ts: '2026-11-28T10:05:00+08:00' });

  // 第一次注入被引用，用的只有 n1
  assert.equal(markReferenced(root, a.refId, ['n1'], { ts: '2026-11-28T10:10:00+08:00' }).ok, true);

  const s = summarizeUsegate(root);
  assert.equal(s.injects, 2);
  assert.equal(s.references, 1);
  assert.equal(s.referencedInjects, 1);
  assert.equal(s.referencedRatio, 0.5);
  assert.equal(s.memoriesInjected, 2, 'n1/n2 两条不同的记忆');
  assert.equal(s.memoriesReferenced, 1);
  assert.deepEqual(s.neverReferenced, ['n2'], 'n2 注入两次都没被引用');

  // byId：n1 注入 1 用 1；n2 注入 2 用 0
  assert.deepEqual(s.byId.n1, { injected: 1, used: 1 });
  assert.deepEqual(s.byId.n2, { injected: 2, used: 0 });
  // 按月分文件
  assert.ok(readdirSync(join(root, 'logs')).some((f) => /^usegate-\d{6}\.jsonl$/.test(f)));
});

test('U2. 引用事件自己说得清：q / injected 从原行回填（跨月也读得到）', (t) => {
  const root = tmp();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const a = markInjected(root, '接口地址是什么', ['n7', 'n8'], { ts: '2026-11-30T23:59:00+08:00' });
  markReferenced(root, a.refId, ['n8'], { ts: '2026-12-01T00:03:00+08:00' });

  const { events } = readUsegate(root);
  const ref = events.find((e) => e.event === 'referenced');
  assert.equal(ref.q, '接口地址是什么', 'q 要回填，否则读的人得回头 join');
  assert.deepEqual(ref.injected, ['n7', 'n8']);
  assert.deepEqual(ref.used, ['n8']);
  assert.equal(ref.refId, a.refId);
});

test('U3. 注入空集不写（分母只算"真摆到模型眼前的"）', (t) => {
  const root = tmp();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const r = markInjected(root, '随便问点什么', []);
  assert.equal(r.ok, true);
  assert.equal(r.skipped, 'empty');
  assert.equal(summarizeUsegate(root).injects, 0, '空注入不许进分母');
});

test('U4. 日志坏了不许抛：只读盘 / 根不存在 / 半截文件都要静默降级', (t) => {
  const root = tmp();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // ① 根不存在（比如库还没建）—— 要么成功建目录，要么返回 ok:false，反正不许抛
  const r1 = markInjected(join(root, 'nope', 'deeper'), 'q', ['n1']);
  assert.equal(typeof r1.ok, 'boolean');

  // ② 半截 / 坏 JSON：坏行计数跳过，不能整份统计报废
  mkdirSync(join(root, 'logs'), { recursive: true });
  writeFileSync(join(root, 'logs', 'usegate-202611.jsonl'), '{"event":"inject","injected":["n1"]}\n{ 坏行 \n', 'utf8');
  const s = summarizeUsegate(root);
  assert.equal(s.badLines, 1);
  assert.equal(s.injects, 1, '好行照样统计');

  // ③ 重名目录挡住写入：markInjected 必须返回失败而不是抛
  const root2 = tmp();
  t.after(() => rmSync(root2, { recursive: true, force: true }));
  writeFileSync(join(root2, 'logs'), 'not a dir', 'utf8'); // logs 是个文件
  const r2 = markInjected(root2, 'q', ['n1']);
  assert.equal(r2.ok, false, '写不进去要如实报失败（调用方据此静默）');
  assert.ok(r2.error);
  // 总结也要能活下来
  assert.equal(summarizeUsegate(root2).injects, 0);

  // ④ 空 refKey 不许写
  assert.equal(markReferenced(root, '', ['n1']).ok, false);
});

test('U5. 查询截断 80 字，refId 由 ts+q 决定（同样的输入同键）', () => {
  const long = '查'.repeat(200);
  assert.equal([...clipQuery(long)].length, Q_MAX);
  assert.equal(clipQuery('短'), '短');

  const k1 = refKeyOf('2026-11-28T10:00:00+08:00', 'denoise');
  const k2 = refKeyOf('2026-11-28T10:00:00+08:00', 'denoise');
  const k3 = refKeyOf('2026-11-28T10:00:01+08:00', 'denoise');
  assert.equal(k1, k2, '同 ts 同 q 必须同键');
  assert.notEqual(k1, k3, '同一句话不同秒要分开（重复注入是真的两次注入）');
  assert.match(k1, /^[0-9a-f]{16}$/);
});

test('U6. neverReferenced 按注入次数降序 —— 清单要能行动', (t) => {
  const root = tmp();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // n3 注入 3 次、n1 注入 1 次、n2 注入 2 次，全都没被引用
  for (let i = 0; i < 3; i += 1) markInjected(root, `q${i}`, ['n3'], { ts: `2026-11-28T1${i}:00:00+08:00` });
  markInjected(root, 'q9', ['n1'], { ts: '2026-11-28T09:00:00+08:00' });
  for (let i = 0; i < 2; i += 1) markInjected(root, `r${i}`, ['n2'], { ts: `2026-11-28T0${i}:00:00+08:00` });

  const s = summarizeUsegate(root);
  assert.deepEqual(s.neverReferenced, ['n3', 'n2', 'n1'], '注入次数多的先看');

  // --min 阈值：只看注入过 ≥2 次的
  const s2 = summarizeUsegate(root, { minInjections: 2 });
  assert.deepEqual(s2.neverReferenced, ['n3', 'n2']);
});

test('U7. 空库摘要说人话，不吐一堆 0', () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-usegate-empty-'));
  try {
    const s = summarizeUsegate(root);
    assert.equal(s.injects, 0);
    assert.deepEqual(s.neverReferenced, []);
    const text = formatSummary(s);
    assert.match(text, /还没有 usegate 记录/);
    assert.doesNotMatch(text, /0\.0%/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('U8. 摘要里的比例算得对（别把分母算成"引用事件数"）', (t) => {
  const root = tmp();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const a = markInjected(root, 'q1', ['n1'], { ts: '2026-11-28T10:00:00+08:00' });
  markInjected(root, 'q2', ['n2'], { ts: '2026-11-28T10:01:00+08:00' });
  // 同一次注入被引用两次：引用事件 2 条，但"被引用过的注入"只有 1 次
  markReferenced(root, a.refId, ['n1'], { ts: '2026-11-28T10:05:00+08:00' });
  markReferenced(root, a.refId, ['n1'], { ts: '2026-11-28T10:06:00+08:00' });

  const s = summarizeUsegate(root);
  assert.equal(s.references, 2);
  assert.equal(s.referencedInjects, 1);
  assert.equal(s.referencedRatio, 0.5);

  const text = formatSummary(s);
  assert.match(text, /注入轮次：2/);
  assert.match(text, /50\.0%/);
});

test('U9. 追加是只追加：新事件不许改写已有行', (t) => {
  const root = tmp();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  markInjected(root, 'q1', ['n1'], { ts: '2026-11-28T10:00:00+08:00' });
  const f = readdirSync(join(root, 'logs')).find((x) => x.startsWith('usegate-'));
  const first = readFileSync(join(root, 'logs', f), 'utf8');

  markInjected(root, 'q2', ['n2'], { ts: '2026-11-28T10:01:00+08:00' });
  const second = readFileSync(join(root, 'logs', f), 'utf8');
  assert.ok(second.startsWith(first), '老内容必须原样在前面（日志是审计凭据）');
  assert.equal(second.trim().split('\n').length, 2);
});
