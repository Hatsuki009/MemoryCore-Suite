// test/p11-deep-recall.test.mjs —— P11 双速记忆引擎（日常一级快直觉 × 工作/计划机械生命二级精确回忆）

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { mergeConfig } from '../src/config.mjs';
import { deepRecall } from '../src/deep-recall.mjs';
import { detectTurnMode } from '../src/mode.mjs';
import { appendRawTurn } from '../src/raw.mjs';
import { assembleContextAsync } from '../src/studio.mjs';
import { loadLibrary, writeNode } from '../src/store.mjs';

test('P11-1: 日常 chat 态走一级快直觉（跳过桥接/原文/LLM），计划与工作态自动触发二级精确回忆', async () => {
  // 判态检查：制定计划/复盘/核对触发 work，日常寒暄仍保持 chat
  assert.equal(detectTurnMode('帮我制定计划，下周推进咖啡馆开业').mode, 'work');
  assert.equal(detectTurnMode('复盘一下上次方案的结论').mode, 'work');
  assert.equal(detectTurnMode('今天累死了，你是不是 AI 呀').mode, 'chat');

  const root = mkdtempSync(join(tmpdir(), 'memorycore-p11-'));
  try {
    writeNode(root, { text: '小蓝搬回「青溪镇」开了一家手冲咖啡馆，计划下月试营业', kind: 'life', tags: ['青溪镇', '咖啡馆'] }, { force: true });
    writeNode(root, { text: '「青溪镇」位于杭州市临安区西部，物流快递走中通最快', kind: 'work', tags: ['青溪镇', '杭州', '物流'] }, { force: true });
    // 写入一条只有原文层才有精确参数的记录
    appendRawTurn(root, {
      sessionId: 'sess-plan',
      role: 'user',
      text: '青溪镇咖啡馆磨豆机电压定在 220V，电源线必须留 3.5 米以上。',
      ts: new Date('2026-12-01T10:00:00Z'),
    });
    const lib = loadLibrary(root);
    const cfg = mergeConfig({});

    // 1. chat 态：走一级快直觉，不触发桥接、不翻原文、不调 LLM
    const fast = await deepRecall(root, lib.items, '咖啡馆怎么样了', cfg, { turnMode: 'chat', topK: 5 });
    assert.equal(fast.tier, 'fast');
    assert.equal(fast.deepTrace.entityBridge.status, 'skipped-fast');
    assert.equal(fast.deepTrace.rawBackfill.status, 'skipped-fast');
    assert.equal(fast.rawEvidence.length, 0);

    // 2. work/计划态：自动升档二级精确回忆（档 A：1-hop 实体桥接 + raw 原文补证）
    const deep = await deepRecall(root, lib.items, '制定计划推进咖啡馆开业和进货', cfg, { turnMode: 'work', topK: 5 });
    assert.equal(deep.tier, 'deep');
    assert.ok(deep.items.some((x) => x.text.includes('杭州')), '二级回忆应通过 1-hop 桥接拉出第 2 跳（杭州/物流）');
    assert.ok(deep.rawEvidence.some((h) => h.text.includes('3.5 米')), '二级回忆应从 raw/ 原文层补回精确参数（3.5 米）');
    assert.ok(deep.rawEvidenceBlock.includes('【深层原文佐证】'));

    // 3. Studio assembleContextAsync 自动分流且保持习惯层顺序不变
    const ctxWork = await assembleContextAsync(root, '帮我制定计划推进咖啡馆开业', { sessionId: 's-plan' });
    assert.equal(ctxWork.recallTier, 'deep');
    assert.ok(ctxWork.blocks.rawEvidence.includes('3.5 米'), 'assembleContextAsync 应拼入深层原文佐证');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P11-2: 档 B 满血 LLM 二次迭代补缺追问（成功拉回无共享词第 2 跳 + 超时无感降级档 A）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-p11-llmfq-'));
  try {
    // 故意制造「零共享词、连 1-hop 实体都不重合」的隐式两跳：
    //   记忆 A 写「去师傅老家买窑」，记忆 B 写「山本健太住在金泽市」——靠 LLM 读完 A 后发起二次追问捞出 B！
    writeNode(root, { text: '准备月底去山本健太的工作室验收柴烧窑炉', kind: 'work', tags: ['窑炉'] }, { force: true });
    writeNode(root, { text: '金泽市北郊工坊负责本次所有陶器运输与清关', kind: 'work', tags: ['运输'] }, { force: true });
    const lib = loadLibrary(root);

    let llmCalled = 0;
    const mockFetchOk = async () => {
      llmCalled += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: '["金泽市 陶器 运输 清关"]' } }],
        }),
      };
    };

    const cfgB = mergeConfig({
      retrieve: {
        deepRecall: {
          enabled: true,
          autoOnWork: true,
          llmFollowup: {
            enabled: true,
            endpoint: 'http://127.0.0.1:3738/v1',
            model: 'dsh',
            timeoutMs: 2000,
            maxFollowups: 2,
          },
        },
      },
    });

    const resOk = await deepRecall(root, lib.items, '制定计划安排窑炉验收', cfgB, {
      turnMode: 'work',
      topK: 5,
      fetchFn: mockFetchOk,
    });
    assert.equal(llmCalled, 1);
    assert.equal(resOk.deepTrace.llmFollowup.status, 'ok');
    assert.ok(resOk.items.some((x) => x.text.includes('金泽市')), '档 B 二次追问应精准拉出无共享词的第 2 跳记忆');
    const hit2 = resOk.items.find((x) => x.text.includes('金泽市'));
    assert.equal(hit2.followupVia, '金泽市 陶器 运输 清关');

    // 模拟 LLM 故障：自动无感降级档 A，不抛错、不丢第 1 跳
    const mockFetchFail = async () => {
      throw new Error('simulated network down');
    };
    const resDeg = await deepRecall(root, lib.items, '制定计划安排窑炉验收', cfgB, {
      turnMode: 'work',
      topK: 5,
      fetchFn: mockFetchFail,
    });
    assert.equal(resDeg.tier, 'deep');
    assert.equal(resDeg.deepTrace.llmFollowup.status, 'network-error');
    assert.ok(resDeg.items.some((x) => x.text.includes('窑炉')), 'LLM 故障时应无感退回档 A 保留第 1 跳结果');

    // 隐私路径红线检查
    const srcCode = readFileSync('src/deep-recall.mjs', 'utf8');
    assert.doesNotMatch(srcCode, /(?<![A-Za-z])[A-Za-z]:\\|\/Users\/|\/home\/[a-z]/, 'src/deep-recall.mjs 不许硬编码本机路径');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
