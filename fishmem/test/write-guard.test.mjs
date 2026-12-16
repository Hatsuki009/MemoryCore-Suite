// 写入侧：Jaccard 近重复、长度比跳过、短文本豁免（memory/sub/99c §9）
import test from 'node:test';
import assert from 'node:assert/strict';
import { jaccard, checkWrite, lengthRatioSkipped, GUARD_DEFAULTS } from '../src/write-guard.mjs';

const base = '本地出图流程是先把分镜拆成镜头，再用 denoise 0.6 生成底图，最后统一保形放大到目标尺寸。';
const typoOnly = '本地出图流程是先把分镜拆成镜头，再用 denoise 0.6 生成底图，最后统一保形缩放到目标尺寸。'; // 改2字
const newFact = '本地出图流程是先把分镜斩成镜头，再用 denoise 0.7 生成底图，最后统一保形缩放到目标尺寸。'; // 改3字，含新参数
const unrelated = '他喜欢深夜干活，安静，没人打扰。';

test('近重复：只改了错字/近义词 → 拒；改了数值（新事实）→ 放行', () => {
  const near = jaccard(base, typoOnly);
  assert.ok(near >= GUARD_DEFAULTS.jaccardThreshold, `改动过小未被拦下，J=${near}`);

  const r1 = checkWrite(typoOnly, [base]);
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'near-duplicate');

  // 最关键的一条：denoise 0.6 → 0.7 是新参数，必须能写进去
  const r2 = checkWrite(newFact, [base]);
  assert.equal(r2.ok, true, `改了参数反而被拦下了，J=${jaccard(base, newFact)}`);

  assert.equal(checkWrite(unrelated, [base]).ok, true);
});

test('阈值 0.80 是靠实测定的，不许随手调高到 0.85（那只能拦住改一个字）', () => {
  assert.equal(GUARD_DEFAULTS.jaccardThreshold, 0.80);
});

test('精确重复：只差空白/全角也算同一条（不分长短）', () => {
  const r = checkWrite('本地出图　流程是先把分镜拆成镜头', ['本地出图 流程是先把分镜拆成镜头']);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'duplicate');

  // 短文本也查指纹
  const s = checkWrite('denoise 0.6', ['denoise　0.6']);
  assert.equal(s.ok, false);
  assert.equal(s.reason, 'duplicate');
});

test('短文本不做近重复：14 字改 1 个字常常就是改了意思', () => {
  const a = '出图用 denoise 0.6';
  const b = '出图用 denoise 0.7';
  assert.ok(jaccard(a, b) < GUARD_DEFAULTS.jaccardThreshold, '这个例子 J 本来就低');
  assert.equal(checkWrite(b, [a]).ok, true, '参数不同的短句必须能写');

  // 长度不够时，即使 J 很高等同于换了个说法也放行
  const short1 = '出图先拆分镜再生成';
  const short2 = '出图先拆分镜再生成层';
  assert.equal(checkWrite(short2, [short1]).ok, true);
});

test('长度比 2:1 以上不比（粒度差太多，不算重复）', () => {
  const short = '本地出图';
  assert.equal(lengthRatioSkipped(short, base), true);
  assert.equal(lengthRatioSkipped(base, typoOnly), false);

  const r = checkWrite(short, [base]);
  assert.equal(r.ok, true, '短句不该被长文以「近重复」名义拦下');
});

test('超过 300 字只警告不拒（建议拆成两条）', () => {
  const longText = '记忆核' + '写'.repeat(400);
  const r = checkWrite(longText, []);
  assert.equal(r.ok, true);
  assert.equal(r.warn, 'too-long');
});

test('空库时任何文本都能写', () => {
  assert.equal(checkWrite('随便一条', []).ok, true);
});
