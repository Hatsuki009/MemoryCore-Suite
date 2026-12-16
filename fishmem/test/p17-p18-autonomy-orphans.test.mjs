import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { appendRawTurn } from '../src/raw.mjs';
import {
  buildImmuneReport,
  healUngroundedNodes,
  maybeRunScheduledSleep,
  readSleepDecisionLog,
  readSleepPolicy,
  writeSleepPolicy,
} from '../src/sleep-consolidate.mjs';
import { loadLibrary, writeNode } from '../src/store.mjs';
import { createStudioServer } from '../src/studio.mjs';
import { markInjected } from '../src/usegate.mjs';

function makeTempRoot() {
  return mkdtempSync(join(tmpdir(), 'memorycore-p17-p18-'));
}

test('P17：夜间自动代谢调度、防重跳过与低风险高置信僵尸分级自治', () => {
  const root = makeTempRoot();
  try {
    const t0 = new Date('2026-12-07T02:00:00+08:00');
    const nHi = writeNode(root, { text: '高置信僵尸条目：从不被引用但反复注入', kind: 'work', tags: ['test'] }, { now: t0 });
    const nLo = writeNode(root, { text: '低频僵尸条目：仅注入两次', kind: 'work', tags: ['test'] }, { now: t0 });
    for (let i = 0; i < 5; i += 1) markInjected(root, `q-hi-${i}`, [nHi.id], { now: t0 });
    for (let i = 0; i < 2; i += 1) markInjected(root, `q-lo-${i}`, [nLo.id], { now: t0 });

    // 默认策略：autoRun=true, autoArchiveZombies=false
    const defPol = readSleepPolicy(root);
    assert.equal(defPol.autoRun, true);
    assert.equal(defPol.autoArchiveZombies, false);

    // 首次到期运行：产出简报但不自动归档僵尸
    const r1 = maybeRunScheduledSleep(root, { now: t0 });
    assert.equal(r1.ran, true);
    assert.equal(r1.archivedIds.length, 0);

    // 1 小时后未到期：应跳过
    const t1 = new Date('2026-12-07T03:00:00+08:00');
    const r2 = maybeRunScheduledSleep(root, { now: t1 });
    assert.equal(r2.ran, false);
    assert.equal(r2.reason, 'not-due');

    // 开启低风险高置信僵尸自动归档（≥5次）且 25 小时后到期：只归档 nHi，保留 nLo
    writeSleepPolicy(root, { autoArchiveZombies: true, zombieMinInjected: 5 });
    const t2 = new Date('2026-12-08T03:00:00+08:00');
    const r3 = maybeRunScheduledSleep(root, { now: t2 });
    assert.equal(r3.ran, true);
    assert.deepEqual(r3.archivedIds, [nHi.id]);

    const lib = loadLibrary(root);
    assert.equal(lib.live.some((n) => n.id === nHi.id), false);
    assert.equal(lib.live.some((n) => n.id === nLo.id), true);

    // 验证决策特征审计日志 logs/sleep-decisions-YYYYMM.jsonl 完整记录输入特征与决策结果
    const dlog = readSleepDecisionLog(root, { limit: 20 });
    assert.ok(dlog.some((e) => e.type === 'run_summary' && e.archivedCount === 1));
    assert.ok(dlog.some((e) => e.type === 'zombie_eval' && e.nodeId === nHi.id && e.decision === 'archived' && e.features.injected === 5));
    assert.ok(dlog.some((e) => e.type === 'zombie_eval' && e.nodeId === nLo.id && e.decision === 'skipped-below-threshold'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P18：双平面 /api/evidence/read 原话按锚读取 + 历史孤儿回填/转正/切除闭环', async () => {
  const root = makeTempRoot();
  const studio = createStudioServer({ root, port: 0, autoSync: false });
  try {
    const addr = await studio.start();
    const raw1 = appendRawTurn(root, {
      sessionId: 'sess-p18',
      role: 'user',
      text: '显卡散热曲线我手动改成了 65 度风扇拉满 85% 转速',
      ts: '2026-12-07T10:00:00+08:00',
    });

    // 写入 3 条无溯源自动蒸馏孤儿
    const o1 = writeNode(root, {
      text: '显卡散热曲线配置为 65 度风扇 85% 转速',
      kind: 'work',
      tags: ['显卡', '散热'],
      source: 'proxy:auto-extract',
    });
    const o2 = writeNode(root, {
      text: '周末固定去公园跑步五公里',
      kind: 'life',
      tags: ['运动'],
      source: 'proxy:auto-extract',
    });
    const o3 = writeNode(root, {
      text: '一条无用的旧自动噪音节点',
      kind: 'work',
      tags: ['噪音'],
      source: 'proxy:auto-extract',
    });

    const im0 = buildImmuneReport(root);
    assert.equal(im0.summary.ungroundedAutoCount, 3);
    assert.equal(im0.ungroundedNodes.length, 3);

    // 1. /api/evidence/read 按精确锚点读取原话
    const evRes = await fetch(`${addr.url}/api/evidence/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ref: raw1.anchor, window: 1 }),
    });
    const evJson = await evRes.json();
    assert.equal(evJson.ok, true);
    assert.equal(evJson.turns.length, 1);
    assert.match(evJson.turns[0].text, /85% 转速/);

    // 2. backfill 反查 raw/ 自动回填 o1 的精确锚点并替代旧节点
    const bfRes = await fetch(`${addr.url}/api/immune/orphans/heal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [o1.id], mode: 'backfill' }),
    });
    const bfJson = await bfRes.json();
    assert.equal(bfJson.healedCount, 1);
    assert.equal(bfJson.healed[0].action, 'backfilled');
    assert.ok(bfJson.healed[0].anchor.rawFile);

    // 3. verify 人工转正 o2；kill 切除 o3
    const vf = healUngroundedNodes(root, { ids: [o2.id], mode: 'verify' });
    assert.equal(vf.healedCount, 1);
    const kl = healUngroundedNodes(root, { ids: [o3.id], mode: 'kill' });
    assert.equal(kl.healedCount, 1);

    // 最终孤儿归零、新回填节点具备 evidenceRefs
    const im1 = buildImmuneReport(root);
    assert.equal(im1.summary.ungroundedAutoCount, 0);
    assert.equal(im1.summary.withEvidenceRefs, 1);

    // 4. P17 Studio policy API 读写
    const polPost = await fetch(`${addr.url}/api/sleep/policy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ intervalHours: 12, autoArchiveZombies: true }),
    });
    const polJson = await polPost.json();
    assert.equal(polJson.ok, true);
    assert.equal(polJson.policy.intervalHours, 12);
    assert.equal(polJson.policy.autoArchiveZombies, true);
  } finally {
    await studio.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
