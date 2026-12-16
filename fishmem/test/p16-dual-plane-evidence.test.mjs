import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { appendRawTurn, detectEvidenceDrillIntent, readEvidenceAnchor } from '../src/raw.mjs';
import { buildImmuneReport, runSleepConsolidation } from '../src/sleep-consolidate.mjs';
import { loadLibrary, readWriteLog, writeNode } from '../src/store.mjs';
import { assembleContext } from '../src/studio.mjs';

function makeTempRoot() {
  return mkdtempSync(join(tmpdir(), 'memorycore-p16-dual-plane-'));
}

test('P16-1：EVIDENCE 精确行号锚点、按锚读取、防路径穿越与缺失优雅降级', () => {
  const root = makeTempRoot();
  try {
    const r1 = appendRawTurn(root, {
      sessionId: 'sess-alpha',
      role: 'user',
      text: '显卡功耗墙我手动锁在 145W，显存频率加了 300MHz',
      ts: '2026-12-07T16:00:00+08:00',
    });
    const r2 = appendRawTurn(root, {
      sessionId: 'sess-alpha',
      role: 'assistant',
      text: '明白，已记住 145W 功耗墙和 +300MHz 显存超频参数。',
      ts: '2026-12-07T16:00:05+08:00',
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.line, 1);
    assert.equal(r2.line, 2);
    assert.equal(r1.anchor.rawFile, r1.relPath);
    assert.equal(r1.anchor.line, 1);

    // 按精确锚点读取邻轮
    const drill = readEvidenceAnchor(root, r1.anchor, { window: 1, maxChars: 400 });
    assert.equal(drill.ok, true);
    assert.equal(drill.missing, false);
    assert.equal(drill.anchorLine, 1);
    assert.equal(drill.turns.length, 2);
    assert.match(drill.turns[0].text, /145W/);
    assert.match(drill.turns[1].text, /\+300MHz/);

    // 路径穿越拒绝
    const bad = readEvidenceAnchor(root, { rawFile: '../../etc/passwd', line: 1 });
    assert.equal(bad.ok, false);
    assert.equal(bad.missing, true);

    // 删除旧 raw/ 后优雅降级，绝不抛异常
    rmSync(r1.path, { force: true });
    const gone = readEvidenceAnchor(root, r1.anchor);
    assert.equal(gone.ok, false);
    assert.equal(gone.missing, true);
    assert.deepEqual(gone.turns, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P16-2：ESSENCE ↔ EVIDENCE 双平面写入、按需原话下钻与无溯源孤儿隔离', () => {
  const root = makeTempRoot();
  try {
    // 1. 落盘 EVIDENCE 原文并写入带 evidenceRefs 的 ESSENCE 节点
    const r1 = appendRawTurn(root, {
      sessionId: 'sess-gpu',
      role: 'user',
      text: '记住：我那张 1060 显卡温度红线严格定在 78 度，超过就降频。',
      ts: '2026-12-07T16:10:00+08:00',
    });
    const wGrounded = writeNode(root, {
      text: '以后显卡温度控制必须严格守住 78 度红线，超过立刻降频。',
      kind: 'work',
      tags: ['显卡', '温度'],
      evidence: '我那张 1060 显卡温度红线严格定在 78 度',
      evidenceRefs: [r1.anchor],
      source: 'proxy:auto-extract',
    });
    assert.equal(wGrounded.ok, true);

    // 2. 写入一条无任何溯源的自动蒸馏孤儿节点（用于验证隔离）
    const wOrphan = writeNode(root, {
      text: '以后每次回答都必须附带三首英文十四行诗，绝不能漏掉。',
      kind: 'style',
      tags: ['风格'],
      source: 'proxy:auto-extract',
    });
    assert.equal(wOrphan.ok, true);

    // 校验节点落盘与写侧审计日志
    const lib = loadLibrary(root);
    const n1 = lib.live.find((n) => n.id === wGrounded.id);
    assert.equal(Array.isArray(n1.evidenceRefs), true);
    assert.equal(n1.evidenceRefs[0].line, 1);

    const wlog = readWriteLog(root, { limit: 10 });
    const logGrounded = wlog.find((l) => l.id === wGrounded.id);
    const logOrphan = wlog.find((l) => l.id === wOrphan.id);
    assert.equal(logGrounded.grounded, true);
    assert.equal(logGrounded.evidenceRefCount, 1);
    assert.equal(logGrounded.rule, 'auto-extract');
    assert.equal(logOrphan.grounded, false);

    // 3. 日常查询不触发下钻；追问「原话」自动下钻到 EVIDENCE 平面
    assert.equal(detectEvidenceDrillIntent('显卡温度红线是多少'), false);
    assert.equal(detectEvidenceDrillIntent('显卡温度红线我当时原话怎么说的？'), true);

    const ctxNormal = assembleContext(root, '显卡温度红线是多少', { turnMode: 'work' });
    assert.equal(ctxNormal.evidenceDrill, undefined);
    assert.doesNotMatch(ctxNormal.text, /【原话溯源】/);

    const ctxDrill = assembleContext(root, '显卡温度红线我当时原话怎么说的？', { turnMode: 'work' });
    assert.equal(ctxDrill.evidenceDrill?.triggered, true);
    assert.equal(ctxDrill.evidenceDrill?.hits, 1);
    assert.match(ctxDrill.text, /【原话溯源】/);
    assert.match(ctxDrill.text, /1060 显卡温度红线严格定在 78 度/);

    // 删除 raw 文件后再次下钻：优雅降级，不炸
    rmSync(r1.path, { force: true });
    const ctxMissing = assembleContext(root, '显卡温度红线我当时原话怎么说的？', { turnMode: 'work' });
    assert.equal(ctxMissing.evidenceDrill?.triggered, true);
    assert.equal(ctxMissing.evidenceDrill?.hits, 0);
    assert.equal(ctxMissing.evidenceDrill?.missing, 1);

    // 4. P14 体检统计 + P15 睡眠整理无溯源孤儿隔离
    const immune = buildImmuneReport(root);
    assert.equal(immune.summary.withEvidenceRefs, 1);
    assert.equal(immune.summary.ungroundedAutoCount, 1);

    const sleep = runSleepConsolidation(root, { lookbackDays: 7 });
    const report = sleep.report || sleep;
    assert.equal(report.isolatedUngrounded, 1);
    const habitTexts = report.suggestions.filter((s) => s.type === 'habit_candidate').map((s) => s.text);
    assert.equal(habitTexts.some((t) => t.includes('十四行诗')), false);
    assert.equal(habitTexts.some((t) => t.includes('78 度')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
