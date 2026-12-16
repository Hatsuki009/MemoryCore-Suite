// 评审补测（2026-11-10 第三轮）：35 条断言测不到的地方
// 每条对应评审里的一处「会静默失效」，编号 Gx 与评审报告一致。
import test from 'node:test';
import assert from 'node:assert/strict';

import { splitTokens, tokenSet, extractHardTokens } from '../src/text.mjs';
import { jaccard, checkWrite } from '../src/write-guard.mjs';
import { scoreItem, confidenceOf } from '../src/score.mjs';
import { dedupeItems, trimByChars, renderBlock, UNCERTAIN_NOTE } from '../src/inject.mjs';

const NOW = Date.UTC(2026, 10, 10);
const mk = (id, kind, score, text = `${id} 的内容`) => ({ id, kind, score, text });

test('G1. 复合 token 的分量进倒排：denoise0.6 与 denoise 0.6 必须能互相命中', () => {
  // 这条是「BM25 静默为 0」的根：文本写 denoise0.6、查询写 denoise 0.6 时，
  // 两边的 token 集原本完全不相交，检索不报错、只是永远想不起来。
  const inText = tokenSet('本地出图用 denoise0.6 生成');
  const inQuery = tokenSet('本地出图用 denoise 0.6 生成');

  assert.ok(inText.has('denoise'), '文本侧没索引出 denoise');
  assert.ok(inText.has('0.6'), '文本侧没索引出 0.6');

  const shared = [...inText].filter((t) => inQuery.has(t));
  assert.ok(shared.includes('denoise') && shared.includes('0.6'), `共享 token 不足：${shared}`);

  // 反方向：查询写复合、文本写分开
  const back = [...tokenSet('denoise0.6')].filter((t) => tokenSet('denoise 0.6').has(t));
  assert.ok(back.length >= 2);

  // 分量不许把主 token 重复计一遍（否则词频虚高，BM25 跟着偏）
  assert.deepEqual(splitTokens('denoise').ascii, ['denoise']);
  assert.deepEqual(splitTokens('0.6').ascii, ['0.6']);
});

test('G1b. 日期两种写法也要接通：2026-11-10 与 11-10', () => {
  const a = tokenSet('写于 2026-11-10 晚上');
  const b = tokenSet('11-10 那天说的');
  const shared = [...a].filter((t) => b.has(t));
  assert.ok(shared.length > 0, '日期写法不同就完全对不上，等于静默漏检');
});

test('G1c. 度量层面认得出这对：jaccard 不再把 denoise0.6 与 denoise 0.6 判成无关', () => {
  // 修复前 J = 0（两边 token 集不相交），修复后交集是 {denoise, 0.6}
  const j = jaccard('denoise 0.6', 'denoise0.6');
  assert.ok(j > 0, `J 仍是 0：${j}`);
  assert.ok(j >= 0.6, `J 偏低，分量没接上：${j}`);
});

test('G3. 纯中文查询不产硬标识，也不抛', () => {
  assert.deepEqual([...extractHardTokens('上次那个保形参数怎么设的')], []);
  assert.equal(extractHardTokens('').size, 0);
  assert.equal(extractHardTokens(undefined).size, 0);
  assert.equal(extractHardTokens(null).size, 0);
});

test('G4. dedupeItems 不靠「入参已降序」这个注释约定', () => {
  // 误传未排序数组时，修复前会留下低分副本并丢掉高分那条
  const dupId = [mk('a', 'work', 0.50, '同一段话'), mk('a', 'work', 0.90, '同一段话')];
  const outId = dedupeItems(dupId);
  assert.equal(outId.length, 1);
  assert.equal(outId[0].score, 0.90, '留下了低分副本');

  const dupText = [mk('x', 'work', 0.30, '文本甲'), mk('y', 'work', 0.80, '文本甲')];
  const outText = dedupeItems(dupText);
  assert.equal(outText.length, 1);
  assert.equal(outText[0].score, 0.80);

  assert.deepEqual(dedupeItems([]), []);
  assert.deepEqual(dedupeItems(undefined), []);
});

test('G5. 字数超限时 work 也会被砍，但绝不砍到 0 条', () => {
  // 现有测试只走到「砍完 life 就够了」，work 那一档从没被执行过
  const long = '保'.repeat(400);
  const items = [mk('w1', 'work', 0.90, long), mk('w2', 'work', 0.80, long), mk('w3', 'work', 0.70, long)];
  const out = trimByChars(items, 500);
  assert.equal(out.length, 1, `应只剩 1 条，实际 ${out.length}`);
  assert.equal(out[0].id, 'w1', '应保留分数最高的那条');

  // 单条就超限时也不许砍空
  const single = trimByChars([mk('w1', 'work', 0.9, '保'.repeat(2000))], 500);
  assert.equal(single.length, 1);
});

test('G6. lexical 降级模式同样吃硬标识加成（这条从没被测过）', () => {
  const item = { bm25: 0.5, createdAt: NOW, weight: 0.5, kind: 'work' };
  const plain = scoreItem(item, 'lexical', NOW, false);
  const hard = scoreItem(item, 'lexical', NOW, true);
  assert.ok(Math.abs(hard - plain - 0.30) < 1e-9, `加成不是 0.30：${hard - plain}`);
  assert.ok(plain < 0.5, `基线已经不是低分对话：${plain}`);
});

test('G7. scoreItem 的缺省值：weight 缺省 0.5，未知 kind 退回 life 半衰期', () => {
  const noWeight = scoreItem({ bm25: 0, createdAt: NOW }, 'lexical', NOW, false);
  assert.ok(Number.isFinite(noWeight));

  const unknown = scoreItem({ bm25: 0, weight: 0.5, kind: 'zzz', createdAt: NOW }, 'lexical', NOW, false);
  const life = scoreItem({ bm25: 0, weight: 0.5, kind: 'life', createdAt: NOW }, 'lexical', NOW, false);
  assert.equal(unknown, life);

  assert.throws(() => scoreItem({ bm25: 0 }, 'nope', NOW, false), /unknown mode/);
});

test('G8. 空文本与纯空白拒绝写入（否则会写进零信息碎片）', () => {
  assert.equal(checkWrite('').ok, false);
  assert.equal(checkWrite('').reason, 'empty');
  assert.equal(checkWrite('   \n\t  ').ok, false);
  assert.equal(checkWrite('   \n\t  ').reason, 'empty');
  assert.equal(checkWrite('一条正经的记忆').ok, true);
});

test('G9. medium 档必须在渲染结果里标出来，high 档不许标', () => {
  const items = [mk('a', 'work', 0.50, '本地出图保形用 img2img')];
  const medium = renderBlock(items, 'medium');
  assert.ok(medium.includes(UNCERTAIN_NOTE), 'medium 没带不确定标注');
  assert.ok(medium.indexOf(UNCERTAIN_NOTE) < medium.indexOf('- '), '标注要压在条目之前');

  const high = renderBlock(items, 'high');
  assert.ok(!high.includes('不太确定'), 'high 档不该有不确定语气');

  // 空结果整段不输出，任何档都一样（不许输出「没有相关记忆」）
  assert.equal(renderBlock([], 'medium'), '');
  assert.equal(renderBlock([], 'high'), '');
});

test('G10. 块尾那句目录名可被覆盖（铁律：代码里不写死路径）', () => {
  const items = [mk('a', 'life', 0.40, '造型基准是他定的')];
  const custom = renderBlock(items, 'high', { tail: '（细节在 notes/ 分册）' });
  assert.ok(custom.endsWith('（细节在 notes/ 分册）'), custom);
});

test('G11. 候选定义：confidenceOf 吃的是「全部打分条目」，不是过阈值子集', () => {
  // 全部高分 = 记得好，不是噪声：强分直通必须先于噪声基线
  assert.equal(confidenceOf([0.75, 0.72, 0.70, 0.68], { minScore: 0.38 }), 'high');

  // 把强分直通抬高，让噪声基线单独说话：尾部（后一半）确实是高分 → low 才对
  assert.equal(confidenceOf([0.55, 0.53, 0.52, 0.50], { minScore: 0.28, strongScore: 0.80 }), 'low');

  // 典型「一条真命中 + 一堆噪声」→ 尾部很低 → 过得了强分线才算 high
  assert.equal(confidenceOf([0.65, 0.12, 0.10, 0.09], { minScore: 0.28 }), 'high');

  // 若调用方只传「过阈值」的子集，尾均值被抬到下限附近，几乎全判 low —— 这条注释是给 M1b 的
  assert.equal(confidenceOf([], { minScore: 0.28 }), 'low');
  assert.throws(() => confidenceOf([0.5], {}), /minScore is required/);
});
