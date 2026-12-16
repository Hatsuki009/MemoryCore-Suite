// 多信号名词抽取：每个信号都要能证明自己那一票在起作用（2026-11-28）
//
// 前一版（单一 df 判据）的失败方式是"一错全错、只能整体退回去"，
// 所以这里的测试**按信号分组** —— 将来某一条判错，红的会直接指出是哪个信号，
// 而不是"名词表整体质量下降"这种没法下手的信息。
//
// ⚠ 这些用例的语料是**合成**的：够小、能一眼算清每个信号拿了几票。
//   真实库的标定不在这里（那是 tools/tune-nouns.mjs 的活，人眼选阈值）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NOUN_SCORE_THRESHOLD,
  NOUN_SIGNALS,
  extractNouns,
  hasNounPos,
  learnNouns,
  scoreNounCandidates,
} from '../src/nouns.mjs';

/** 造库：同一句话重复 n 条，source 各不相同 */
const docsOf = (text, n, sourcePrefix = 's') =>
  Array.from({ length: n }, (_, i) => ({ id: `n${i + 1}`, text, source: `${sourcePrefix}${i}.md:1` }));

const find = (rows, w) => rows.find((c) => c.w === w);
const signal = (row, name) => row?.signals.find((s) => s.name === name)?.weight;

test('N1. 词典明确标成动词/数量词的词拿负分，不靠"不是虚词"混进来', () => {
  // 这是第二版最贵的一个错误：NOT_NOUN_BITS 只列了虚词/代词，
  // 于是 `改成`(D_V) / `一条`(D_MQ) 被判成"可能是名词"，靠 df 一路冲上榜首。
  const docs = docsOf('改成 一条 默认 当前', 12);
  const rows = scoreNounCandidates(docs);
  for (const w of ['改成', '一条', '默认', '当前']) {
    const row = find(rows, w);
    assert.ok(row, `${w} 应该进候选（要能看见它被判错，而不是被静默吞掉）`);
    assert.ok(row.score < NOUN_SCORE_THRESHOLD, `${w} 得分 ${row.score}，不该过阈值`);
    assert.ok(signal(row, 'posNonNoun') < 0, `${w} 少了 posNonNoun 这一票`);
  }
});

test('N2. 词典不认识的领域术语靠"词典没有"这一票 + df 拿正分', () => {
  const docs = docsOf('鳍耳这个角色的设定', 20);
  const rows = scoreNounCandidates(docs);
  const row = find(rows, '鳍耳');
  assert.ok(row, '鳍耳 必须进候选');
  assert.equal(signal(row, 'posUnknown'), NOUN_SIGNALS.posUnknown);
  assert.ok(row.score >= NOUN_SCORE_THRESHOLD, `鳍耳 得分 ${row.score} 太低，真术语被砍了`);
});

test('N3. 技术形态判"黏着 ASCII 书写"，不是"词里含 ASCII"（原判据是死代码）', () => {
  // ⚠ segmentit 永远不把中英混排吐成一个 token：A股→["A","股"]、3D打印→["3","D","打印"]。
  //   所以"候选词里含 ASCII"这条判据一次都命中不了。改成判**粘连**：
  //   中文字符和 ASCII 中间没空格地挨着（`QQ桥接` `C盘` `音色ID`）。
  const glued = Array.from({ length: 10 }, (_, i) => ({ id: `n${i}`, text: 'QQ桥接 的配置', source: `s${i}.md:1` }));
  const spaced = Array.from({ length: 10 }, (_, i) => ({ id: `n${i}`, text: 'cfg 桥接 的配置', source: `s${i}.md:1` }));

  const a = find(scoreNounCandidates(glued), '桥接');
  const b = find(scoreNounCandidates(spaced), '桥接');
  assert.ok(signal(a, 'techShape') > 0, '黏着 ASCII 该加技术形态分');
  assert.equal(signal(b, 'techShape'), undefined, '中间有空格就不算黏着（cfg 桥接 是两件事）');
  assert.ok(a.score > b.score, '黏着写法该更被信任');

  // 纯"数字+汉字"：30秒 / 4步 是数量短语，不能因为"含数字"就算技术形态
  const qty = find(scoreNounCandidates([{ id: 'n1', text: '改完 30秒 就崩 4步 之后', source: 'a.md:1' }]), '4步');
  assert.ok(qty);
  assert.equal(signal(qty, 'techShape'), undefined, '4步 不该拿技术形态分');
  assert.ok(signal(qty, 'quantityShape') < 0, '4步 该拿数量词负分');
  assert.ok(qty.score < NOUN_SCORE_THRESHOLD);
});

test('N4. df 太高是功能词、太低不成立 —— 两端都扣，中间加分', () => {
  // 高：同一条话在 40 条记忆里出现（功能词画像）
  const high = scoreNounCandidates(docsOf('这个 场合 里 的 说明', 40));
  const candidates = high.filter((c) => ['场合'].includes(c.w));
  if (candidates.length) {
    const row = candidates[0];
    // 40/40 = 100% > high 比例 → dfTooHigh
    assert.ok(signal(row, 'dfTooHigh') < 0, '铺满全库的词该被 dfTooHigh 压');
  }

  // 低：只出现 1 次
  const low = scoreNounCandidates([{ id: 'n1', text: '鳍耳 一次', source: 'a.md:1' }]);
  const row = find(low, '鳍耳');
  assert.ok(row);
  assert.ok(signal(row, 'dfTooLow') < 0, '只见过一次的词该被 dfTooLow 压');
});

test('N5. 位置分布：出现在多条不同来源 ≫ 在同一条里重复多次', () => {
  // 甲：10 条不同来源，每条一次（真术语画像）
  // 乙：1 条里重复 10 次（某条记忆自己的写法习惯，或长文档里被切碎的片段）
  const spreadDocs = Array.from({ length: 10 }, (_, i) => ({ id: `n${i + 1}`, text: '鳍耳 的尺寸 一次', source: `src${i}.md:1` }));
  // 注意：这里必须是**一条**记忆。第一次写这个测试时给了 10 条、每条重复 10 次，
  // 结果它也是"10 个来源"，当然拿到同样的分散分 —— 测试写错了，不是代码错了。
  const repeatDocs = [{ id: 'n1', text: '鳍耳 的尺寸 一次 '.repeat(10), source: 'one.md:1' }];

  const a = find(scoreNounCandidates(spreadDocs), '鳍耳');
  const b = find(scoreNounCandidates(repeatDocs), '鳍耳');

  assert.ok(signal(a, 'spread') > 0, '分散在多个来源该加分');
  assert.equal(b.origins, 1, '乙只有 1 个来源');
  assert.equal(signal(b, 'spread'), undefined, '挤在一条里不该拿分散分');
  assert.ok(a.score > b.score, `分散的得分该更高：${a.score} vs ${b.score}`);
});

test('N6. 没有 source 的库不误伤：退化成按 id 算来源，机制不崩', () => {
  // 手写的库 / 别人给的库可能压根没 source 字段
  const docs = Array.from({ length: 10 }, (_, i) => ({ id: `n${i + 1}`, text: '鳍耳 的尺寸' }));
  const row = find(scoreNounCandidates(docs), '鳍耳');
  assert.ok(row, '没有 source 也必须能学');
  assert.ok(row.score >= NOUN_SCORE_THRESHOLD, `无 source 时鳍耳得分 ${row.score} 被误伤了`);
});

test('N7. 谓语形态（结尾/开头）扣分，且与「的」检验互斥', () => {
  const docs = docsOf('跑通 之后 就 下载 完成 拿到', 10);
  const rows = scoreNounCandidates(docs);
  const row = find(rows, '跑通');
  assert.ok(row);
  assert.ok(signal(row, 'verbShape') < 0);
  // 互斥：不该同时拿 deSuffix 把分补回来（那是"信号互相抵消"的假中性）
  assert.equal(signal(row, 'deSuffix'), undefined, '谓语形态的词不该再拿「的」分');
});

test('N8. 长词是短词的切分残余：短的那半明显更常见才扣分', () => {
  // 启桥接（5 次）vs 桥接（30 次）→ 启桥接 是「重启桥接」切出来的
  const docs = [
    ...docsOf('重启桥接 之后 生效', 5, 'a'),
    ...docsOf('桥接 的配置 好 用', 30, 'b'),
  ];
  const rows = scoreNounCandidates(docs);
  const residual = find(rows, '启桥接');
  if (residual) {
    assert.ok(signal(residual, 'cutResidual') < 0, '启桥接 该被判成切分残余');
    assert.ok(residual.score < NOUN_SCORE_THRESHOLD);
  }
  // 反例：文生图(7) vs 生图(7) —— 一样常见，不许判残余（第一版写成 >= 时判反了）
  const docs2 = [
    ...docsOf('文生图 的模型', 7, 'a'),
    ...docsOf('生图 参数', 7, 'b'),
  ];
  const rows2 = scoreNounCandidates(docs2);
  const wst = find(rows2, '文生图');
  assert.ok(wst);
  assert.equal(signal(wst, 'cutResidual'), undefined, '长短一样常见不算残余（那是正常的复合词）');
});

test('N9. 停用词 / 路径 / URL 直接排除，不占候选位', () => {
  const docs = docsOf('这个 那个 什么 怎么 C:/x/y https://a.b/c', 10);
  const rows = scoreNounCandidates(docs);
  for (const w of ['这个', '那个', '什么', '怎么']) {
    assert.equal(find(rows, w), undefined, `${w} 是停用词，不该进候选`);
  }
  assert.equal(rows.some((c) => /[/\\:]/.test(c.w)), false, '路径碎片不该进候选');
});

test('N10. learnNouns 与 scoreNounCandidates 同源：Set 就是过阈值那批', () => {
  const docs = [...docsOf('鳍耳 的设定', 20, 'a'), ...docsOf('改成 一条 默认', 20, 'b')];
  const scored = scoreNounCandidates(docs);
  const learned = learnNouns(docs);
  assert.deepEqual(
    [...learned].sort(),
    scored.filter((c) => c.score >= NOUN_SCORE_THRESHOLD).map((c) => c.w).sort(),
  );
  assert.ok(learned.has('鳍耳'));
  assert.equal(learned.has('改成'), false);
});

test('N11. 旧签名兼容：第二参数给数字仍是 df 硬下限', () => {
  const docs = [...docsOf('鳍耳 的设定', 6, 'a')];
  assert.equal(typeof learnNouns(docs, 8), 'object', '给数字不该炸');
  const strict = learnNouns(docs, { minDocs: 100 });
  const loose = learnNouns(docs, { minDocs: 1 });
  assert.ok(loose.size >= strict.size, 'minDocs 越大认出的越少');
  assert.equal(strict.size, 0, 'df 到不了硬下限就一个都不认');
});

test('N12. 阈值写清是标定值，不是推导值；信号表要能被外部读到（--why 靠它）', () => {
  assert.equal(typeof NOUN_SCORE_THRESHOLD, 'number');
  assert.ok(NOUN_SCORE_THRESHOLD > 0 && NOUN_SCORE_THRESHOLD < 10, `阈值 ${NOUN_SCORE_THRESHOLD} 超出合理范围`);
  for (const k of ['posUnknown', 'posNonNoun', 'techShape', 'dfMid', 'spread', 'verbShape']) {
    assert.equal(typeof NOUN_SIGNALS[k], 'number', `权重表缺 ${k}`);
  }
});

test('N13. extractNouns 的已知名词表接得上：学了才认得出来', () => {
  const docs = docsOf('鳍耳 的设定', 20, 'a');
  const learned = learnNouns(docs);

  // 不传 knownNouns：`鳍耳` 词典没有，抽不出来
  const bare = extractNouns('鳍耳的设定要记住');
  assert.equal(bare.some((x) => x.w === '鳍耳'), false, '词典本来就不认识它');

  const withKnown = extractNouns('鳍耳的设定要记住', { knownNouns: learned });
  assert.ok(withKnown.some((x) => x.w === '鳍耳'), '学了表之后要抽得出来');
  assert.equal(withKnown.find((x) => x.w === '鳍耳').kind, 'learned');
});

test('N14. 词典认识的名词不重复学（kind 是 dict，不是 learned）', () => {
  const docs = docsOf('角色 符号 的设定', 20, 'a');
  const rows = scoreNounCandidates(docs);
  assert.equal(find(rows, '角色'), undefined, '词典已认的名词不该进"要学的"候选');
  const nouns = extractNouns('角色符号的设定');
  assert.ok(nouns.some((n) => n.w === '角色' && n.kind === 'dict'));
});

test('N15. 空输入不崩：空库、坏行、非字符串正文', () => {
  assert.deepEqual(scoreNounCandidates([]), []);
  assert.deepEqual(scoreNounCandidates(null), []);
  assert.deepEqual(learnNouns([]).size, 0);
  assert.doesNotThrow(() => scoreNounCandidates([{ id: 'n1' }, { id: 'n2', text: null }, {}, { id: 'n3', text: 123 }]));
});

test('N16. hasNounPos 仍然按位判（老契约没变，别的模块在读）', () => {
  assert.equal(hasNounPos(1048576), true); // D_N
  assert.equal(hasNounPos(16), true); // A_NX
  assert.equal(hasNounPos(4096), false); // D_V
  assert.equal(hasNounPos(undefined), false);
  assert.equal(hasNounPos(null), false);
  assert.equal(hasNounPos(NaN), false);
});
