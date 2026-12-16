// test/v20-sharefacts-isolation.test.mjs —— shareFactsOverride 收紧隔离 + no-promote 禁晋升 + GET /api/v1/organ/personas 零泄漏回归

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { openMemoryOrgan } from '../src/organ.mjs';
import { savePersona } from '../src/personas.mjs';
import { runSleepConsolidation } from '../src/sleep-consolidate.mjs';
import { createStudioServer } from '../src/studio.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEM_BIN = path.join(REPO_ROOT, 'bin', 'mem.mjs');

function makeTempRoot(prefix = 'mc-v20-iso-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync(process.execPath, [MEM_BIN, 'init', '--dir', dir], { stdio: 'pipe' });
  return dir;
}

describe('v2.0 shareFactsOverride 零泄漏隔离 + no-promote 禁晋升 + /api/v1/organ/personas', () => {
  const dirs = [];
  after(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('shareFactsOverride=false 彻底屏蔽全局 Canary 事实，且 shareFactsOverride=true 绝不放宽隔离角色', () => {
    const root = makeTempRoot();
    dirs.push(root);
    const organ = openMemoryOrgan(root);

    // 创建一个共享事实角色（coder）和一个硬隔离角色（guest）
    assert.equal(savePersona(root, { id: 'coder', name: '代码搭子', shareFacts: true, voicePreset: 'direct-partner' }).ok, true);
    assert.equal(savePersona(root, { id: 'guest', name: '外部访客', shareFacts: false, voicePreset: 'chat-short' }).ok, true);

    const CANARY = 'CANARY_GLOBAL_FACT_991';
    const wGlobal = organ.remember({
      text: `主人本机绝对路径包含 ${CANARY} 与私有部署秘钥`,
      kind: 'work',
      stability: 'stable',
    });
    assert.equal(wGlobal.ok, true);

    const wCoder = organ.remember(
      { text: '代码搭子专属约定：测试必须跑完再汇报', kind: 'work', stability: 'stable' },
      { personaId: 'coder' },
    );
    assert.equal(wCoder.ok, true);

    // 1. coder 默认 shareFacts=true，可查到全局 Canary
    const rNormal = organ.recall(`${CANARY} 私有部署`, { personaId: 'coder' });
    assert.ok(rNormal.items.some((it) => it.text.includes(CANARY)), '默认共享事实时应能召回全局事实');

    // 2. coder 在群聊场景传 shareFactsOverride=false，四路零泄漏断言
    const rIso = organ.recall(`${CANARY} 私有部署`, { personaId: 'coder', shareFactsOverride: false });
    assert.equal(rIso.items.filter((it) => it.text.includes(CANARY)).length, 0, 'recall 必须零泄漏全局 Canary');

    const aIso = organ.assemble(
      { query: `${CANARY} 私有部署`, personaId: 'coder', shareFactsOverride: false, render: true },
    );
    assert.equal(aIso.ok, true);
    assert.equal(String(aIso.rendered || '').includes(CANARY), false, 'assemble 必须零泄漏全局 Canary');

    const arIso = organ.assembleRequest({
      session_id: 'im:qq:g1:coder:e1',
      turn: `${CANARY} 私有部署`,
      fidelity_budget: 'balanced',
      personaId: 'coder',
      shareFactsOverride: false,
    });
    assert.equal(arIso.ok, true);
    assert.equal(String(arIso.stable_prefix?.content || '').includes(CANARY), false, 'assemble_request stable_prefix 零泄漏');
    assert.equal(String(arIso.mutable_suffix?.content || '').includes(CANARY), false, 'assemble_request mutable_suffix 零泄漏');

    const arNum = organ.assembleRequest({
      session_id: 'im:qq:g1:coder:e1',
      turn: 1,
      fidelity_budget: 'essence',
      personaId: 'coder',
      shareFactsOverride: false,
    });
    assert.equal(arNum.ok, true);
    assert.equal(String(arNum.stable_prefix?.content || '').includes(CANARY), false, 'numericTurn 兜底池必须零泄漏全局 Canary');

    // 3. guest 角色本身 shareFacts=false，请求侧传 shareFactsOverride=true 绝不允许放宽
    const rRelaxAttempt = organ.recall(`${CANARY} 私有部署`, { personaId: 'guest', shareFactsOverride: true });
    assert.equal(rRelaxAttempt.items.filter((it) => it.text.includes(CANARY)).length, 0, '严禁请求侧反向放宽隔离角色');
  });

  it('shareFacts=false 写入自动打 persona + no-promote + sessionTag，睡眠整理绝不晋升为全局 stable', () => {
    const root = makeTempRoot();
    dirs.push(root);
    const organ = openMemoryOrgan(root);
    const now = new Date('2026-12-15T16:00:00+08:00');

    const wIso = organ.remember(
      {
        text: '群聊临时测试指令 ISOLATED_SESSION_FACT_772 仅限当前窗口',
        kind: 'work',
      },
      {
        personaId: 'default',
        shareFacts: false,
        sessionTag: 'session:qq:group_123',
        now,
      },
    );
    assert.equal(wIso.ok, true);
    const savedTags = wIso.item?.tags || [];
    assert.ok(savedTags.includes('persona:default'), '即便是 default 角色，隔离写入也必须加 persona:default');
    assert.ok(savedTags.includes('no-promote'), '隔离写入必须带 no-promote 标签');
    assert.ok(savedTags.includes('session:qq:group_123'), '隔离写入应保留 sessionTag');

    // 即便被标为 core (+2) 显著性，睡眠整理也绝不能晋升为 stable
    organ.setSalience(wIso.id, 'core', { organ: 'test', now });
    const sleepRes = runSleepConsolidation(root, { personaId: 'default', now, promoteStable: true });
    assert.equal(sleepRes.ok, true);
    const promotedFromIso = (sleepRes.report?.promotedStable || []).filter((p) => p.fromId === wIso.id);
    assert.equal(promotedFromIso.length, 0, 'no-promote 条目绝不能被睡眠整理晋升为 stable');
  });

  it('HTTP /api/v1/organ/personas 与 /recall shareFactsOverride 端到端贯通', async () => {
    const root = makeTempRoot();
    dirs.push(root);
    assert.equal(savePersona(root, { id: 'ops', name: '运维助手', shareFacts: false, voicePreset: 'direct-partner' }).ok, true);
    const organ = openMemoryOrgan(root);
    const CANARY = 'CANARY_HTTP_992';
    organ.remember({ text: `全局机密锚点 ${CANARY}`, kind: 'work', stability: 'stable' });

    const srv = createStudioServer({ root, port: 0, autoSync: false });
    const addr = await srv.start();
    const base = addr.url;

    try {
      const pRes = await fetch(`${base}/api/v1/organ/personas`);
      assert.equal(pRes.status, 200);
      const pJson = await pRes.json();
      assert.equal(pJson.ok, true);
      assert.ok(Array.isArray(pJson.items));
      const ops = pJson.items.find((x) => x.id === 'ops');
      assert.ok(ops, '应返回已创建的 ops 角色');
      assert.equal(ops.shareFacts, false);

      const rRes = await fetch(`${base}/api/v1/organ/recall`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: CANARY, personaId: 'default', shareFactsOverride: false }),
      });
      assert.equal(rRes.status, 200);
      const rJson = await rRes.json();
      assert.equal((rJson.items || []).filter((it) => it.text.includes(CANARY)).length, 0);
    } finally {
      await srv.stop();
    }
  });
});
