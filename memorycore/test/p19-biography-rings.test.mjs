import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  approveBiographyRing,
  deleteBiographyRing,
  listBiographyRings,
  shouldInjectBiography,
  synthesizeBiographyRing,
} from '../src/biography.mjs';
import { savePersona } from '../src/personas.mjs';
import { appendRawTurn } from '../src/raw.mjs';
import { writeNode } from '../src/store.mjs';
import { assembleContext, createStudioServer } from '../src/studio.mjs';

function makeTempRoot() {
  return mkdtempSync(join(tmpdir(), 'memorycore-p19-bio-'));
}

test('P19：自传体成长年轮提炼、无溯源孤儿隔离、角色物理隔离与按需注入', async () => {
  const root = makeTempRoot();
  const studio = createStudioServer({ root, port: 0, autoSync: false });
  try {
    const addr = await studio.start();
    savePersona(root, { id: 'companion', name: '独立伴侣', shareFacts: false, pinnedText: '# 永久档\n- 独立伴侣' });

    const rRaw = appendRawTurn(root, {
      sessionId: 'sess-bio',
      personaId: 'companion',
      role: 'user',
      text: '这周我们一起把显卡散热和内存核都打磨顺了，默契越来越好了。',
      ts: '2026-12-07T18:00:00+08:00',
    });

    // 1. 写入 1 条带精确溯源锚点的节点 + 1 条无溯源自动孤儿（后者必须被年轮提炼隔离）
    writeNode(root, {
      text: '本周一起完成了记忆核双平面架构与显卡散热调优，协作非常默契。',
      kind: 'life',
      tags: ['persona:companion', '协作', '记忆核'],
      evidence: '这周我们一起把显卡散热和内存核都打磨顺了',
      evidenceRefs: [rRaw.anchor],
      source: 'proxy:auto-extract',
    });
    writeNode(root, {
      text: '孤儿假记忆：我们去了火星建基地。',
      kind: 'life',
      tags: ['persona:companion', '火星'],
      source: 'proxy:auto-extract',
    });

    // 2. 通过 Studio API 生成年轮（默认 pending，不注入；且过滤掉无溯源孤儿）
    const genRes = await fetch(`${addr.url}/api/biography/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ personaId: 'companion', lookbackDays: 7 }),
    });
    const genJson = await genRes.json();
    assert.equal(genJson.ok, true);
    assert.equal(genJson.ring.status, 'pending');
    assert.equal(genJson.ring.isolatedCount, 1);
    assert.equal(genJson.ring.evidenceRefs.length, 1);
    assert.doesNotMatch(genJson.ring.summary, /火星/);

    // 未审阅前绝不注入；默认角色也看不到独立角色的年轮
    assert.equal(shouldInjectBiography('今天天气如何', { hasWakeup: false }), false);
    assert.equal(shouldInjectBiography('最近我们一起经历了什么变化？', { hasWakeup: false }), true);
    const ctxPending = assembleContext(root, '最近我们一起经历了什么变化？', { personaId: 'companion' });
    assert.doesNotMatch(ctxPending.text, /【成长年轮】/);

    // 3. 审阅采纳后：问及近期/成长时自动注入【成长年轮】，日常无关问题 0 噪音
    const appRes = await fetch(`${addr.url}/api/biography/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ personaId: 'companion', id: genJson.ring.id }),
    });
    const appJson = await appRes.json();
    assert.equal(appJson.ok, true);
    assert.equal(appJson.ring.status, 'approved');

    const ctxApproved = assembleContext(root, '最近我们一起经历了什么变化？', { personaId: 'companion' });
    assert.match(ctxApproved.text, /【成长年轮】/);
    assert.match(ctxApproved.text, /双平面架构/);

    const ctxCasual = assembleContext(root, '帮我算一下 2+3 等于几', { personaId: 'companion' });
    assert.doesNotMatch(ctxCasual.text, /【成长年轮】/);

    // 默认角色物理隔离：看不到 companion 的年轮
    const ctxDefault = assembleContext(root, '最近我们一起经历了什么变化？', { personaId: 'default' });
    assert.doesNotMatch(ctxDefault.text, /【成长年轮】/);
    assert.equal(listBiographyRings(root, { personaId: 'default' }).length, 0);

    // 4. 删除年轮
    const del = deleteBiographyRing(root, genJson.ring.id, { personaId: 'companion' });
    assert.equal(del.ok, true);
    assert.equal(listBiographyRings(root, { personaId: 'companion' }).length, 0);
  } finally {
    await studio.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
