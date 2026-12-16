// test/p10-entity-bridge.test.mjs —— P10 入库时间归一化、实体槽位增强与纯文件 1-hop 实体共现桥接契约测试

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { mergeConfig } from '../src/config.mjs';
import { enrichDraftForWrite, extractEntities, normalizeRelativeDates } from '../src/entities.mjs';
import { buildEntityIndex, expandByEntityBridge } from '../src/entity-bridge.mjs';
import { retrieve } from '../src/retrieve.mjs';
import { retrieveEnhanced } from '../src/retrieve-enhanced.mjs';

test('P10-1: 相对时间绝对化（中英与 LoCoMo 风格）及入库标签增强不改原文', () => {
  const dEn = normalizeRelativeDates('I bought a kiln yesterday and planned a trip next month.', '1:56 pm on 8 May, 2023');
  assert.ok(dEn.includes('2023-05-07'), `英文 yesterday 应归一为 2023-05-07，实际: ${JSON.stringify(dEn)}`);
  assert.ok(dEn.includes('2023-06'), `英文 next month 应归一为 2023-06，实际: ${JSON.stringify(dEn)}`);

  const dZh = normalizeRelativeDates('昨天去了「星海书店」，上周在 Kanazawa 买了茶杯', '2026-12-05');
  assert.ok(dZh.includes('2026-12-04'), '中文昨天应归一为 2026-12-04');
  assert.ok(dZh.includes('2026-11-28'), '中文上周应归一为 2026-11-28');

  const rawText = '昨天在「星海书店」和 Pottery Club 讨论了 bge-m3 方案';
  const enriched = enrichDraftForWrite({ text: rawText, kind: 'work', tags: ['笔记'] }, { referenceDate: '2026-12-05' });
  assert.equal(enriched.text, rawText, '入库增强绝不篡改原文');
  assert.ok(enriched.tags.includes('2026-12-04'), '应自动补绝对日期标签');
  assert.ok(enriched.tags.includes('星海书店'), '应自动补引号内实体标签');
  assert.ok(enriched.tags.includes('bge-m3'), '应自动补技术标识标签');
});

test('P10-2: DF 带通滤波剔除高频主角名，仅保留低频枢纽实体做 1-hop 多跳桥接', () => {
  const now = '2026-12-05T10:00:00+08:00';
  const items = [
    // 多跳记忆 A：命中 query（「咖啡馆」）且含低频枢纽实体「青溪镇」
    { id: 'n0001', text: '小蓝搬回「青溪镇」开了一家手冲咖啡馆', kind: 'life', tags: ['小蓝', '青溪镇', '咖啡馆'], created: now, weight: 0.7 },
    // 多跳记忆 B：与 query 无共享词，仅通过「青溪镇」与 A 相连，包含答案「杭州市」
    { id: 'n0002', text: '「青溪镇」位于杭州市西北部山区，离市区两小时车程', kind: 'life', tags: ['青溪镇', '杭州'], created: now, weight: 0.7 },
  ];
  // 注入 30 条含高频主角「小蓝」的无关日常记忆，验证主角名被 DF 带通彻底过滤
  for (let i = 3; i <= 32; i += 1) {
    items.push({
      id: `n${String(i).padStart(4, '0')}`,
      text: `小蓝第 ${i} 天记录了日常散步和天气情况`,
      kind: 'life',
      tags: ['小蓝'],
      created: now,
      weight: 0.5,
    });
  }

  const entIdx = buildEntityIndex(items, { maxDfRatio: 0.08, maxDfCap: 10 });
  assert.equal(entIdx.postings.has('小蓝'), false, '高频主角名「小蓝」(df=31) 必须被 DF 上限过滤');
  assert.equal(entIdx.postings.has('青溪镇'), true, '低频枢纽实体「青溪镇」(df=2) 必须保留');

  // 关掉桥接：只问「咖啡馆」，普通 BM25 捞不到 n0002（无共享词）
  const cfgOff = mergeConfig({});
  const rOff = retrieve(items, '咖啡馆在哪个地方', cfgOff, { k: 5 });
  assert.ok(rOff.items.some((x) => x.id === 'n0001'), '首轮应命中 n0001');
  assert.equal(rOff.items.some((x) => x.id === 'n0002'), false, '无桥接时捞不到无共享词的第 2 跳 n0002');

  // 开启 1-hop 实体桥接：顺着「青溪镇」把 n0002 拉进 Top-5，且不挤掉 Top-1 n0001
  const cfgOn = mergeConfig({ retrieve: { entityBridge: { enabled: true, maxDfRatio: 0.08 } } });
  const rOn = retrieve(items, '咖啡馆在哪个地方', cfgOn, { k: 5 });
  assert.equal(rOn.items[0].id, 'n0001', 'Top-1 强直接命中绝不被挤掉');
  const bridgedHit = rOn.items.find((x) => x.id === 'n0002');
  assert.ok(bridgedHit, '开启 1-hop 实体桥接后应把第 2 跳 n0002 拉进 Top-5');
  assert.equal(bridgedHit.bridged, true);
  assert.ok(bridgedHit.bridgeVia.includes('青溪镇'), '应附带可解释桥接实体 bridgeVia');
});

test('P10-3: retrieveEnhanced 在无外部模型直通与混合模式下均支持 entityBridge 且源码无硬编码私密路径', async () => {
  const now = '2026-12-05T10:00:00+08:00';
  const items = [
    { id: 'n0001', text: 'Theo fired celadon cups in a secondhand kiln from Kanazawa.', kind: 'life', tags: ['Theo', 'Kanazawa'], created: now, weight: 0.7 },
    { id: 'n0002', text: 'Kanazawa is famous for traditional ceramic crafts in Ishikawa prefecture.', kind: 'life', tags: ['Kanazawa', 'Ishikawa'], created: now, weight: 0.7 },
    { id: 'n0003', text: 'Theo watered the balcony herbs every morning.', kind: 'life', tags: ['Theo'], created: now, weight: 0.5 },
    { id: 'n0004', text: 'Theo cooked pasta for dinner tonight.', kind: 'life', tags: ['Theo'], created: now, weight: 0.5 },
    { id: 'n0005', text: 'Theo read a novel before sleep.', kind: 'life', tags: ['Theo'], created: now, weight: 0.5 },
  ];
  const cfgOn = mergeConfig({ retrieve: { entityBridge: { enabled: true, maxDfRatio: 0.5 } } });
  const res = await retrieveEnhanced('.', items, 'celadon cups kiln', cfgOn, { k: 5, topK: 5 });
  assert.ok(res.items.some((x) => x.id === 'n0001'));
  assert.ok(res.items.some((x) => x.id === 'n0002'), 'retrieveEnhanced 应通过 Kanazawa 桥接出 n0002');

  // 验证直接调用 expandByEntityBridge 与 extractEntities 边界安全
  assert.deepEqual(expandByEntityBridge([], new Map(), null, 'q'), []);
  assert.ok(extractEntities('Kanazawa workshop', []).includes('kanazawa'));

  for (const file of ['src/entities.mjs', 'src/entity-bridge.mjs']) {
    const src = readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /(?<![A-Za-z])[A-Za-z]:\\|\/Users\/|\/home\/[a-z]/, `${file} 不许硬编码本机路径`);
  }
});
