// test/v18-salience-organ-http.test.mjs —— v1.8.0 显著性机制（Mechanism）+ 跨语言 Organ HTTP 协议 + 独立杏仁核吃狗粮回归

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { openMemoryOrgan } from '../src/organ.mjs';
import { appendRawTurn } from '../src/raw.mjs';
import { loadLibrary, annotate, StoreError } from '../src/store.mjs';
import { maybeRunScheduledSleep, readSleepDecisionLog, writeSleepPolicy } from '../src/sleep-consolidate.mjs';
import { markInjected } from '../src/usegate.mjs';
import { createStudioServer } from '../src/studio.mjs';
import { attachAmygdalaOrgan } from '../examples/amygdala-organ.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEM_BIN = path.join(REPO_ROOT, 'bin', 'mem.mjs');

function makeTempRoot(prefix = 'mc-v18-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync(process.execPath, [MEM_BIN, 'init', '--dir', dir], { stdio: 'pipe' });
  return dir;
}

describe('v1.8.0 内核显著性机制 + 跨语言 Organ HTTP 协议 + 独立杏仁核样板', () => {
  const dirs = [];
  after(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('salience 只追加落盘、影响检索排序、非法值报错且保护高显著性记忆不被僵尸自动归档', () => {
    const root = makeTempRoot();
    dirs.push(root);
    const organ = openMemoryOrgan(root);
    const fixedNow = new Date('2026-12-08T12:00:00+08:00');

    // 两条同日期、同骨架的记忆，初始分数完全一致
    const oldDate = new Date('2026-11-20T12:00:00+08:00');
    const wA = organ.remember({ text: '项目部署检查清单甲包含灰度与回滚验证', kind: 'work' }, { now: oldDate });
    const wB = organ.remember({ text: '项目部署检查清单乙包含灰度与回滚验证', kind: 'work', stability: 'stable' }, { now: oldDate });
    assert.equal(wA.ok, true);
    assert.equal(wB.ok, true);

    // 标 B 为 core (+2)，标 A 为 irrelevant (-1)
    organ.setSalience(wB.id, 'core', { organ: 'amygdala', note: '核心上线红线', now: fixedNow });
    organ.setSalience(wA.id, 'irrelevant', { organ: 'amygdala', note: '非关键备注', now: fixedNow });

    // 非法 salience 应抛出 BAD_SALIENCE
    assert.throws(() => annotate(root, wA.id, { salience: 'not-a-level' }), (e) => e instanceof StoreError && e.code === 'BAD_SALIENCE');

    const r = organ.recall('项目部署检查清单灰度回滚验证', { orderBy: 'relevance', now: fixedNow });
    assert.equal(r.items[0].id, wB.id, 'salience=core (+2) 应稳居首位');
    assert.equal(r.items[0].salience, 2);
    assert.equal(r.items[1].id, wA.id);
    assert.equal(r.items[1].salience, -1);

    // 模拟 wB 被注入 6 次且 0 引用（原本满足僵尸自动归档条件），但因为 salience >= 1 必须受保护
    for (let i = 0; i < 6; i += 1) {
      markInjected(root, `query-${i}`, [wB.id], { now: new Date(fixedNow.getTime() - (10 - i) * 3600_000) });
    }
    writeSleepPolicy(root, { autoRun: true, autoArchiveZombies: true, zombieMinInjected: 5 });
    const sleepOut = maybeRunScheduledSleep(root, { force: true, now: fixedNow });
    assert.equal(sleepOut.ok, true);
    assert.equal(sleepOut.archivedIds.includes(wB.id), false, '高显著性记忆绝不能被自动归档为僵尸');

    const lib = loadLibrary(root);
    assert.ok(lib.live.some((it) => it.id === wB.id));
    const decisions = readSleepDecisionLog(root, { limit: 20 });
    assert.ok(decisions.some((d) => d.type === 'zombie_eval' && d.nodeId === wB.id && d.decision === 'skipped-high-salience'));
  });

  it('独立上层器官 examples/amygdala-organ.mjs 吃狗粮闭环（只依赖公开契约）', () => {
    const root = makeTempRoot();
    dirs.push(root);
    const organ = openMemoryOrgan(root);
    const { detach, stats } = attachAmygdalaOrgan(organ);

    const wLow = organ.remember({ text: '顺口一提测试环境集群日志轮转配置甲', kind: 'work' });
    const wHigh = organ.remember({ text: '生产事故核心底线测试环境集群日志轮转配置乙', kind: 'work' });
    detach();

    assert.equal(stats.evaluated, 2);
    assert.equal(stats.boosted, 1);
    assert.equal(stats.dampened, 1);

    const r = organ.recall('测试环境集群日志轮转配置', { orderBy: 'relevance' });
    assert.equal(r.items[0].id, wHigh.id);
    assert.equal(r.items[0].salience, 2);
    assert.equal(r.items.find((x) => x.id === wLow.id)?.salience, -1);
  });

  it('跨语言本地 HTTP API /api/v1/organ/* 全端点端到端验证', async () => {
    const root = makeTempRoot();
    dirs.push(root);

    const raw = appendRawTurn(root, {
      sessionId: 's-http',
      role: 'user',
      text: 'Python 感知器官实测：摄像头帧率固定为 30fps 最省电。',
      ts: '2026-12-08T10:00:00+08:00',
    });

    const srv = createStudioServer({ root, port: 0, autoSync: false });
    const addr = await srv.start();
    const base = addr.url;
    try {
      const meta = await fetch(`${base}/api/v1/organ/meta`).then((r) => r.json());
      assert.equal(meta.ok, true);
      assert.equal(meta.apiVersion, '1.0');
      assert.equal(meta.salienceLevels.core, 2);

      const rem = await fetch(`${base}/api/v1/organ/remember`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: '摄像头帧率固定为 30fps 最省电',
          kind: 'work',
          organ: 'python-vision',
          evidenceRefs: [raw.anchor],
        }),
      }).then((r) => r.json());
      assert.equal(rem.ok, true);
      assert.equal(rem.apiVersion, '1.0');

      const sal = await fetch(`${base}/api/v1/organ/salience`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: rem.id, salience: 'important', note: '硬件省电基线', organ: 'python-vision' }),
      }).then((r) => r.json());
      assert.equal(sal.ok, true);
      assert.equal(sal.row.salience, 1);

      const rec = await fetch(`${base}/api/v1/organ/recall`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: '摄像头帧率省电',
          since: '7d',
          minScore: 0.2,
          orderBy: 'time_desc',
          fidelity: 'verbatim',
        }),
      }).then((r) => r.json());
      assert.equal(rec.ok, true);
      assert.equal(rec.items[0].id, rem.id);
      assert.equal(rec.items[0].salience, 1);
      assert.equal(rec.evidenceBlocks.length, 1);
      assert.ok(rec.traceId);

      const tr = await fetch(`${base}/api/v1/organ/audit/traces/${encodeURIComponent(rec.traceId)}`).then((r) => r.json());
      assert.equal(tr.ok, true);
      assert.equal(tr.trace.traceId, rec.traceId);

      const ev = await fetch(`${base}/api/v1/organ/evidence`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ref: raw.anchor }),
      }).then((r) => r.json());
      assert.equal(ev.ok, true);
      assert.ok(ev.turns.some((t) => /30fps/.test(t.text)));

      const tomb = await fetch(`${base}/api/v1/organ/tombstone`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: rem.id }),
      }).then((r) => r.json());
      assert.equal(tomb.ok, true);
    } finally {
      await srv.stop();
    }
  });
});
