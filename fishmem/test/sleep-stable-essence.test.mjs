import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openMemoryOrgan } from '../src/organ.mjs';
import { runSleepConsolidation } from '../src/sleep-consolidate.mjs';
import { loadLibrary, writeNode } from '../src/store.mjs';

function makeTempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memorycore-sleep-stable-'));
}

test('sleep-consolidate: 高显著性/长期规则经睡眠整理晋升为 stability=stable，驱动 assemble_request 命中稳定前缀', () => {
  const root = makeTempRoot();
  try {
    const organ = openMemoryOrgan(root);

    // 1. 写入一条高显著性（core）规则、一条带溯源的长期规则、一条低显著性忽略项、一条 volatile 临时项
    const nCore = organ.remember({
      text: '所有技术方案回复必须结论先行并附实测数字。',
      kind: 'style',
      source: 'proxy:user-mark',
      evidence: '用户明确约定的汇报风格',
    });
    assert.ok(nCore.id);
    organ.setSalience(nCore.id, 'core', { organ: 'user-mark', note: '核心长期约定' });

    const nIgnored = organ.remember({
      text: '刚才随口聊了一句今天天气不错。',
      kind: 'life',
      source: 'proxy:user-mark',
    });
    assert.ok(nIgnored.id);
    organ.setSalience(nIgnored.id, 'irrelevant', { organ: 'user-mark', note: '降噪忽略' });

    const nVolatile = writeNode(root, {
      text: '今天下午三点临时重启了一下测试服务。',
      kind: 'work',
      stability: 'volatile',
      source: 'manual',
    });
    assert.ok(nVolatile.id);

    // 睡眠整理前：尚无 stability=stable 节点，assembleRequest 的 cache_breakpoint_at 应为 0
    const before = organ.assembleRequest({
      session_id: 'sleep-test-s1',
      turn: '技术方案回复有什么要求',
      fidelity_budget: 'essence',
      personaId: 'default',
    });
    assert.equal(before.ok, true);
    assert.equal(before.cache_breakpoint_at, 0);
    assert.equal(before.stable_prefix.content, '');

    const nodesPath = path.join(root, 'nodes', 'nodes.jsonl');
    const linesBefore = fs.readFileSync(nodesPath, 'utf8').trim().split(/\r?\n/).length;

    // 2. 执行睡眠整理：应通过只追加 + supersedes 墓碑将高显著性核心规则晋升为 stability='stable'
    const sleepRes = runSleepConsolidation(root, { personaId: 'default' });
    assert.equal(sleepRes.ok, true);
    assert.ok(
      Array.isArray(sleepRes.report.promotedStable) && sleepRes.report.promotedStable.length >= 1,
      '睡眠整理应至少晋升 1 条高显著性/长期规则节点',
    );
    assert.equal(
      sleepRes.report.promotedStable.some((p) => p.fromId === nCore.id),
      true,
      'core 显著性节点应被晋升',
    );
    assert.equal(
      sleepRes.report.promotedStable.some((p) => p.fromId === nIgnored.id || p.fromId === nVolatile.id),
      false,
      'irrelevant 与 volatile 节点绝不应被晋升为 stable',
    );

    // 3. 验证只追加 + 墓碑不变量：nodes.jsonl 行数严格增长，旧节点已进墓碑，新节点为 stable 且继承 salience
    const linesAfter = fs.readFileSync(nodesPath, 'utf8').trim().split(/\r?\n/).length;
    assert.ok(linesAfter > linesBefore, 'nodes.jsonl 必须严格只追加（行数增加）');

    const lib = loadLibrary(root);
    assert.equal(lib.live.some((it) => it.id === nCore.id), false, '被 supersedes 的旧节点应不再活跃');
    const promotedNode = lib.live.find((it) => it.stability === 'stable' && it.supersedes === nCore.id);
    assert.ok(promotedNode, '应存在新的 stability=stable 且 supersedes 指向旧节点的活跃记录');
    assert.equal(promotedNode.salience, 2, '晋升后的 stable 节点应保留原 core salience (+2)');

    // 4. 再次调用 assembleRequest：应稳定产出非空 stable_prefix.content 且 cache_breakpoint_at >= 1
    const after = organ.assembleRequest({
      session_id: 'sleep-test-s1',
      turn: '技术方案回复有什么要求',
      fidelity_budget: 'essence',
      personaId: 'default',
    });
    assert.equal(after.ok, true);
    assert.ok(after.cache_breakpoint_at >= 1, `期望 cache_breakpoint_at >= 1，实际=${after.cache_breakpoint_at}`);
    assert.ok(after.stable_prefix.content.length > 0, 'stable_prefix.content 应非空');
    assert.match(after.stable_prefix.content, /结论先行/);

    // 5. 幂等性验证：连续再跑一次睡眠整理，已晋升的 stable 节点不应重复晋升
    const sleepRes2 = runSleepConsolidation(root, { personaId: 'default' });
    assert.equal(sleepRes2.report.promotedStable.length, 0, '已晋升节点再次睡眠整理不应重复晋升');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
