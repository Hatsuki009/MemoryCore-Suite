// test/p14-p15-immune-sleep.test.mjs —— P14 记忆免疫体检 + 写侧决策日志 + P15 睡眠整理反刍引擎契约测试

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { listHabits } from '../src/habits.mjs';
import {
  applySleepSuggestion,
  buildImmuneReport,
  readSleepReport,
  rejectSleepSuggestion,
  runSleepConsolidation,
} from '../src/sleep-consolidate.mjs';
import { loadLibrary, readWriteLog, writeNode } from '../src/store.mjs';
import { markInjected } from '../src/usegate.mjs';

function makeTmpRoot() {
  return mkdtempSync(join(tmpdir(), 'memorycore-p14-p15-'));
}

test('P14：写侧决策日志记录 write/reject + buildImmuneReport 聚合谱系、僵尸与 digest', () => {
  const root = makeTmpRoot();
  const now = new Date('2026-12-07T14:00:00+08:00');
  try {
    const w1 = writeNode(root, {
      text: '默认测试端口先设为 3000 跑实验',
      kind: 'work',
      stability: 'volatile',
      evidence: '用户说：先临时用 3000 端口跑',
      rawRef: { sessionId: 's1', ts: '2026-12-01T10:00:00+08:00' },
      source: 'test',
    }, { now: new Date('2026-12-01T10:00:00+08:00') });
    assert.equal(w1.ok, true);

    // 重复写入应被拒并记录 reject 流水
    const dup = writeNode(root, { text: '默认测试端口先设为 3000 跑实验', kind: 'work', source: 'test' }, { now });
    assert.equal(dup.ok, false);

    // 写入替代新节点
    const w2 = writeNode(root, {
      text: '默认测试端口先设为 3739 跑实验',
      kind: 'work',
      stability: 'stable',
      evidence: '用户说：定死 3739 端口',
      supersedes: w1.id,
      source: 'test',
    }, { now });
    assert.equal(w2.ok, true);

    // 制造一条注入 2 次但 0 引用的僵尸条目
    const z = writeNode(root, { text: '这是一条从未被引用的僵尸测试记录', kind: 'work', source: 'test' }, { now });
    assert.equal(z.ok, true);
    markInjected(root, '查询1', [z.id], { now });
    markInjected(root, '查询2', [z.id], { now });

    const wlog = readWriteLog(root, { limit: 10 });
    assert.ok(wlog.some((e) => e.action === 'write' && e.id === w2.id && e.hasEvidence === true));
    assert.ok(wlog.some((e) => e.action === 'reject' && e.reason === 'duplicate'));

    const immune = buildImmuneReport(root, { now });
    assert.equal(immune.ok, true);
    assert.equal(immune.summary.withEvidence, 1);
    assert.equal(immune.summary.withSupersedes, 1);
    assert.ok(immune.zombies.some((item) => item.id === z.id));
    assert.ok(immune.recentProvenance.some((p) => p.id === w2.id && p.supersedes === w1.id));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P15：睡眠整理产出习惯候选/冲突替代/阶段叙事草稿，零静默改动，支持采纳与否决', () => {
  const root = makeTmpRoot();
  const now = new Date('2026-12-07T14:00:00+08:00');
  try {
    const oldNode = writeNode(root, {
      text: '缓存超时阈值设为 30 秒',
      kind: 'work',
      source: 'test',
    }, { now: new Date('2026-12-05T10:00:00+08:00') });
    const newNode = writeNode(root, {
      text: '缓存超时阈值设为 90 秒',
      kind: 'work',
      source: 'test',
    }, { now: new Date('2026-12-06T10:00:00+08:00') });
    writeNode(root, {
      text: '以后所有代码评审都必须先给实测数字再给结论',
      kind: 'style',
      evidence: '用户说：以后评审先给实测数字',
      source: 'test',
    }, { now: new Date('2026-12-06T12:00:00+08:00') });

    const beforeNodes = loadLibrary(root).live.length;
    const beforeHabits = listHabits(root).items.length;

    const { ok, report } = runSleepConsolidation(root, { now, lookbackDays: 7 });
    assert.equal(ok, true);
    assert.ok(report.suggestions.length >= 3);

    // 纪律：运行睡眠整理绝不静默篡改主库或习惯
    assert.equal(loadLibrary(root).live.length, beforeNodes);
    assert.equal(listHabits(root).items.length, beforeHabits);
    assert.equal(readSleepReport(root, report.date).date, report.date);

    // 采纳习惯候选
    const habSug = report.suggestions.find((s) => s.type === 'habit_candidate');
    assert.ok(habSug);
    const a1 = applySleepSuggestion(root, report.date, habSug.id, { now });
    assert.equal(a1.ok, true);
    assert.equal(listHabits(root).items.length, beforeHabits + 1);

    // 采纳冲突替代建议
    const supSug = report.suggestions.find((s) => s.type === 'supersede_candidate');
    assert.ok(supSug);
    const a2 = applySleepSuggestion(root, report.date, supSug.id, { now });
    assert.equal(a2.ok, true);
    const afterLib = loadLibrary(root);
    assert.equal(afterLib.items.find((x) => x.id === oldNode.id).dead, true);
    assert.equal(afterLib.items.find((x) => x.id === oldNode.id).supersededBy, newNode.id);

    // 否决阶段叙事草稿
    const narSug = report.suggestions.find((s) => s.type === 'narrative_draft');
    assert.ok(narSug);
    const rj = rejectSleepSuggestion(root, report.date, narSug.id, { now });
    assert.equal(rj.ok, true);
    assert.equal(rj.item.status, 'rejected');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
