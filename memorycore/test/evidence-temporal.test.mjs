// test/evidence-temporal.test.mjs —— 证据胶囊（evidence）+ 认知谱系锚点（rawRef/supersedes）+ 波动性感知时序打分契约测试

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildMemoryExtractionPrompt, validateCandidates } from '../plugin/lib/extract.js';
import { renderBlock } from '../src/inject.mjs';
import { retrieve } from '../src/retrieve.mjs';
import { detectTemporalIntent, recencyScore } from '../src/score.mjs';
import { loadLibrary, writeNode } from '../src/store.mjs';

function makeTmpRoot() {
  return mkdtempSync(join(tmpdir(), 'memorycore-evidence-temporal-'));
}

test('writeNode：持久化 evidence 证据胶囊、stability 波动性与 rawRef/supersedes 谱系锚点', () => {
  const root = makeTmpRoot();
  try {
    const w1 = writeNode(root, {
      text: '默认构建端口曾经是 3000',
      kind: 'work',
      stability: 'volatile',
      evidence: '原话：先临时挂在 3000 端口跑一下，下周再迁。',
      rawRef: { sessionId: 'sess-01', ts: '2026-12-01T10:00:00+08:00', personaId: 'maomao' },
    });
    assert.equal(w1.ok, true);

    const w2 = writeNode(root, {
      text: '生产端口固定为 3739 不可随意更改',
      kind: 'work',
      stability: 'stable',
      evidence: '原话：3739 是契约里钉死的号，改它会打断所有客户端。',
      supersedes: w1.id,
      rawRef: { sessionId: 'sess-02', ts: '2026-12-07T08:00:00+08:00' },
    });
    assert.equal(w2.ok, true);

    const { items } = loadLibrary(root);
    const n1 = items.find((x) => x.id === w1.id);
    const n2 = items.find((x) => x.id === w2.id);

    assert.equal(n1.stability, 'volatile');
    assert.ok(n1.evidence.includes('3000 端口'));
    assert.equal(n1.rawRef.sessionId, 'sess-01');
    assert.equal(n1.rawRef.personaId, 'maomao');

    assert.equal(n2.stability, 'stable');
    assert.equal(n2.supersedes, w1.id);
    assert.ok(n2.evidence.includes('3739'));

    // renderBlock：chat 态默认不展开原话（省 Token），work/deep 态 includeEvidence=true 展开原话胶囊
    const blockChat = renderBlock([n2], 'high');
    assert.ok(!blockChat.includes('↳ 原话：'));
    const blockDeep = renderBlock([n2], 'high', { includeEvidence: true });
    assert.ok(blockDeep.includes('↳ 原话：原话：3739 是契约里钉死的号'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('validateCandidates + prompt：抽取链路支持 evidence 与 stability 透传且过滤非法值', () => {
  const prompt = buildMemoryExtractionPrompt([{ speaker: '用户', text: '端口定在 3739 了' }]);
  assert.ok(prompt.includes('"evidence"'));
  assert.ok(prompt.includes('"stability"'));

  const { accepted } = validateCandidates([
    {
      text: 'memorycore 反代默认绑定 127.0.0.1:3739 端口',
      kind: 'work',
      tags: ['3739'],
      evidence: '用户说：3739 端口钉死在回环口，别绑 0.0.0.0',
      stability: 'stable',
    },
    {
      text: '临时测试任务跑在本地 9090 端口',
      kind: 'work',
      tags: ['9090'],
      stability: 'invalid-level',
    },
  ]);

  assert.equal(accepted.length, 2);
  assert.equal(accepted[0].stability, 'stable');
  assert.ok(accepted[0].evidence.includes('回环口'));
  assert.equal(accepted[1].stability, undefined);
});

test('波动性感知时序打分：stable 远慢于 volatile 衰减，且查询时态意图动态调权', () => {
  const now = Date.parse('2026-12-07T08:00:00+08:00');
  const days90Ago = now - 90 * 86400000;

  const rStable = recencyScore(days90Ago, now, 'work', undefined, 'stable');
  const rNormal = recencyScore(days90Ago, now, 'work', undefined, 'normal');
  const rVolatile = recencyScore(days90Ago, now, 'work', undefined, 'volatile');
  assert.ok(rStable > 0.85, `stable 90天后应几乎不衰减，实测=${rStable}`);
  assert.ok(rStable > rNormal && rNormal > rVolatile, `应满足 stable(${rStable}) > normal(${rNormal}) > volatile(${rVolatile})`);
  assert.ok(rVolatile < 0.05, `volatile 90天后应大幅衰减，实测=${rVolatile}`);

  assert.equal(detectTemporalIntent('现在模型代理用哪个端口'), 'recent');
  assert.equal(detectTemporalIntent('2024年当时我们用什么方案'), 'historical');
  assert.equal(detectTemporalIntent('以前最早的端口号是多少'), 'historical');
  assert.equal(detectTemporalIntent('memorycore 的四道写入闸是什么'), 'neutral');

  // 端到端 retrieve：历史查询不让旧年份真相被时间衰减压过近期条目
  const items = [
    {
      id: 'n0001',
      text: '2024年最早使用旧版网关端口 8080 跑实验',
      kind: 'work',
      tags: ['网关', '2024'],
      stability: 'stable',
      created: '2024-05-01T10:00:00+08:00',
    },
    {
      id: 'n0002',
      text: '当前网关端口已经切换到新版 3738 稳定运行',
      kind: 'work',
      tags: ['网关', '2026'],
      stability: 'volatile',
      created: '2026-12-06T10:00:00+08:00',
    },
  ];
  const rHist = retrieve(items, '2024年最早网关端口', {}, { now });
  assert.equal(rHist.items[0].id, 'n0001');

  const rNow = retrieve(items, '现在最新网关端口', {}, { now });
  assert.equal(rNow.items[0].id, 'n0002');
});
