// 测试 2、3：分词与硬标识（memory/sub/99b §4.2）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TOKENIZER_VERSION,
  splitTokens,
  tokenSet,
  isHardToken,
  extractHardTokens,
  containsWholeToken,
  hasHardHit,
  normalizeForHash,
  textFingerprint,
} from '../src/text.mjs';

test('3. CJK 2-gram 与 ASCII token 分流，混排不串味', () => {
  const { ascii, cjk } = splitTokens('本地出图 denoise 0.6 保形');

  assert.deepEqual(ascii.sort(), ['0.6', 'denoise']);
  assert.ok(cjk.includes('本地'), '应含 本地');
  assert.ok(cjk.includes('出图'), '应含 出图');
  assert.ok(cjk.includes('保形'), '应含 保形');

  // 不许跨股拼出中英混合 token
  for (const t of cjk) {
    assert.ok(!/[A-Za-z0-9]/.test(t), `CJK 股混进了 ASCII: ${t}`);
  }
  // 不许跨标点把两个字拼成一个 bigram
  assert.ok(!cjk.includes('图保'), '跨空格拼出了 图保');
  // 单字段退化为单字本身，否则单字查询永远命中不了
  const single = splitTokens('图');
  assert.deepEqual(single.cjk, ['图']);
});

test('2. 硬标识整词判定：/tmp 不命中 /tmp2；denoise 不命中 denoise0.6', () => {
  // 整词命中
  assert.equal(containsWholeToken('写在 /tmp/a.txt 里', '/tmp'), true);
  assert.equal(containsWholeToken('denoise 设成 0.6', 'denoise'), true);

  // 前后粘着字母数字 → 不算命中（这正是 v1 的错法：子串匹配）
  assert.equal(containsWholeToken('写在 /tmp2\\a.txt 里', '/tmp'), false);
  assert.equal(containsWholeToken('denoise0.6 是参数', 'denoise'), false);

  // 大小写敏感（技术词大小写有意义）
  assert.equal(containsWholeToken('用 Denoise 处理', 'denoise'), false);
});

test('2b. 硬标识识别：路径 / BV / UUID / 长数字 / 含分隔符', () => {
  assert.equal(isHardToken('/tmp'), true);
  assert.equal(isHardToken('denoise0.6'), true);
  assert.equal(isHardToken('BV1xx411c7mD'), true);
  assert.equal(isHardToken('ABCD'), true);
  assert.equal(isHardToken('12345'), true);
  assert.equal(isHardToken('graph'), false, '普通英文词不是硬标识');
  assert.equal(isHardToken('的'), false, '单个汉字不是硬标识');
});

test('2c. 从原文抽硬标识，exit code N 这种被空格切开的也要抓到', () => {
  const hard = extractHardTokens('跑完 exit code 4，数据在 /tmp/raw，看 BV1xx411c7mD');
  const list = [...hard];
  assert.ok(list.some((t) => /exit\s*code\s*4/i.test(t)), `没抓到 exit code 4：${list}`);
  assert.ok(list.some((t) => t.startsWith('/tmp')), `没抓到路径：${list}`);
  assert.ok(list.includes('BV1xx411c7mD'), `没抓到 BV：${list}`);
});

test('2d. hasHardHit：只有整词命中才给加成', () => {
  const hard = new Set(['/tmp', 'denoise']);
  assert.equal(hasHardHit('数据在 /tmp/raw', hard), true);
  assert.equal(hasHardHit('数据在 /tmp2\\raw', hard), false);
  assert.equal(hasHardHit('跟这两个词都没关系的一段话', hard), false);
});

test('归一化：全角转半角、空白折叠、不改原文大小写', () => {
  assert.equal(normalizeForHash('  ＡＢＣ   ｄｅｆ  '), 'ABC def');
  assert.equal(normalizeForHash('Denoise 0.6'), 'Denoise 0.6');
  // 只差空白/全角的两个文本，指纹必须相同
  assert.equal(textFingerprint('出图　参数'), textFingerprint('出图 参数'));
  assert.notEqual(textFingerprint('出图 参数'), textFingerprint('出图 参数了'));
});

test('tokenSet 合并两股并去重', () => {
  const s = tokenSet('出图 出图 denoise denoise');
  assert.ok(s.has('denoise'));
  assert.ok(s.has('出图'));
  assert.equal([...s].filter((t) => t === 'denoise').length, 1);
});

test('X1. 疑问词不进索引：它们是「问什么」，不是「问什么主题」', () => {
  // 真实事故：789 条记忆的库上问「denoise 设多少」，排第一的是一条讲计费的记忆
  // （正文含「付多少买到多少额度」），只靠 `多少` 命中，还把真正讲 denoise 的压下去。
  const s = tokenSet('denoise 设多少');
  assert.ok(!s.has('多少'), '`多少` 不该成为 token');
  assert.ok(s.has('denoise'), '实义词必须留着');
  // 关键：停用短语是**整词删掉再换成分隔符**，所以不会留下 `设多` 这种碎片。
  // 第一版按单个 2-gram 过滤，滤掉 `多少` 却留下 `设多`（df=0 ⇒ IDF 最高 ⇒
  // 反而成了"主题词"），把正常查询整死过。
  assert.ok(!s.has('设多'), '不许留下跨过删除处的垃圾碎片');
  assert.ok(s.has('设'), '删处变成分隔符后剩下的单字段仍可命中');
});

test('X2. 指代词与高频虚词同样处理', () => {
  for (const q of ['这个参数怎么调', '上次那个配置', '为什么是这样']) {
    const s = tokenSet(q);
    for (const stop of ['这个', '怎么', '那个', '上次', '这样', '什么']) {
      assert.ok(!s.has(stop), `「${q}」里不该留下 ${stop}`);
    }
  }
  // 有实义的词一个都不许误伤
  const keep = tokenSet('这个参数怎么调');
  assert.ok(keep.has('参数'), '`参数` 必须留下');
  // 删掉 `怎么` 之后是 `参数 调` 两段，各自 2-gram —— 不许跨过删除处拼出 `数调`
  assert.ok(!keep.has('数调'), '跨过删除处的假 token 不许出现');
});

test('X3. 单字段查询里的虚词单字也被拦，但有实义的单字要能查到', () => {
  const { cjk } = splitTokens('锁');
  assert.deepEqual(cjk, ['锁'], '单字实义词必须保留，否则「锁」这种查询永远空');
  const stopOnly = splitTokens('的');
  assert.deepEqual(stopOnly.cjk, [], '纯虚词单字不该产生 token');
});

test('X4. 动了停用词表就必须抬 tokenizerVersion（否则旧索引静默失效）', () => {
  // §4.3.3④：停用词属于「影响词表」的改动。这条测试的存在意义是提醒：
  // 改完 STOP_* 之后，这里的数字要跟着 +1，否则真实库会拿旧索引按新规则查。
  assert.equal(TOKENIZER_VERSION, 6);
  const en = tokenSet('Where did Alice buy the ceramic bowl?');
  assert.ok(!en.has('where') && !en.has('did'), '英文疑问词/助动词应被停用词过滤');
  assert.ok(en.has('alice') && en.has('ceramic') && en.has('bowl'), '英文实义词应保留');
});
