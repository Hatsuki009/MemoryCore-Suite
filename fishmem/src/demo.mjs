// @ts-check
// memory-core / src/demo.mjs —— 3 秒零 API Key「防幻觉实锤」交互演示
//
// 目的：用 30 秒可看懂的真实运行输出替代 2000 字架构概念：
//   当 Agent 声称「你上次同意了这个方案」，一条命令让它亮出原话与精确行号；
//   拿不出原话锚点的，当场暴露为 [UNGROUNDED] 孤儿并在睡眠自检中被隔离。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openMemoryOrgan } from './organ.mjs';
import { appendRawTurn } from './raw.mjs';
import { formatTraceReplay } from './trace.mjs';
import { runSleepConsolidation } from './sleep-consolidate.mjs';

/**
 * 在隔离临时目录运行完整 4 幕防幻觉实锤演示，结束后自动清理临时目录。
 * @param {{ lang?: 'zh' | 'en', write?: (line: string) => void }} [opts]
 * @returns {{ ok: true, groundedId: string, ungroundedId: string, traceId: string, lines: string[] }}
 */
export function runAntiHallucinationDemo(opts = {}) {
  const isEn = opts.lang === 'en';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-core-demo-'));
  /** @type {string[]} */
  const lines = [];
  const emit = (s = '') => {
    lines.push(s);
    if (typeof opts.write === 'function') opts.write(`${s}\n`);
  };

  try {
    fs.mkdirSync(path.join(root, 'nodes'), { recursive: true });
    fs.mkdirSync(path.join(root, 'index'), { recursive: true });
    fs.mkdirSync(path.join(root, 'raw'), { recursive: true });
    fs.mkdirSync(path.join(root, 'logs'), { recursive: true });

    const organ = openMemoryOrgan(root);
    const now = new Date('2026-12-08T14:30:00+08:00');

    emit(
      isEn
        ? '=== MemoryCore 3-Second Anti-Hallucination Demo (0 API keys, isolated temp dir) ==='
        : '=== MemoryCore 3 秒「防幻觉实锤」演示（零 API Key · 隔离临时目录）===',
    );
    emit('');

    // Act 1: 写入 1 条带精确行号锚点的真实决策 + 1 条无原话溯源的疑似编造孤儿
    emit(
      isEn
        ? '[Act 1] Writing 2 memories: 1 grounded with raw line anchor vs 1 ungrounded orphan'
        : '[第 1 幕] 写入两条记忆：1 条带原话行号实锤 vs 1 条无溯源的疑似编造孤儿',
    );

    const raw = /** @type {Record<string, any>} */ (appendRawTurn(root, {
      sessionId: 'demo-arch',
      role: 'user',
      text: isEn
        ? 'User exact quote: Keep the database plain append-only JSONL files. Never migrate to a closed cloud vector DB.'
        : '用户原话：存储坚持用纯追加 JSONL 文件，绝不迁到黑盒云端向量库。',
      ts: '2026-12-07T20:15:00+08:00',
    }));

    const wReal = /** @type {Record<string, any>} */ (
      organ.remember(
        {
          text: isEn
            ? 'Architecture decision: keep plain append-only JSONL files, never use a closed cloud vector DB'
            : '架构决策：存储坚持用纯追加 JSONL 文件，绝不迁到黑盒云端向量库',
          kind: 'work',
          tags: ['architecture', 'storage'],
          source: 'proxy:auto-extract',
          evidenceRefs: [raw.anchor],
        },
        { now: new Date('2026-12-07T20:15:05+08:00') },
      )
    );

    const wFake = /** @type {Record<string, any>} */ (
      organ.remember(
        {
          text: isEn
            ? 'Always migrate all architecture storage to a proprietary cloud vector database'
            : '以后默认把架构存储全部迁到闭源云端向量库',
          kind: 'style',
          tags: ['architecture', 'storage'],
          source: 'proxy:auto-extract',
          // 故意不给 evidenceRefs / evidence，模拟 Agent 幻觉或记忆投毒
        },
        { now: new Date('2026-12-08T09:00:00+08:00') },
      )
    );

    emit(`  + ${wReal.id} [GROUNDED]   anchor=${raw.anchor.rawFile}#L${raw.anchor.line}`);
    emit(`  + ${wFake.id} [UNGROUNDED] anchor=NONE (no raw transcript proof)`);
    emit('');

    // Act 2: 防幻觉实锤对比 —— 追问原话，Verbatim 档位强制核验原话行号
    emit(
      isEn
        ? '[Act 2] "Prove it!" — Recalling with fidelity="verbatim" (exact raw-line verification)'
        : '[第 2 幕] 「拿出原话证明给我看！」—— fidelity="verbatim" 精确行号下钻核验',
    );

    const rec = organ.recall(
      isEn ? 'architecture storage vector database decision' : '架构存储云端向量库决策原话',
      {
        since: '7d',
        orderBy: 'relevance',
        fidelity: 'verbatim',
        now,
      },
    );

    const blockByNode = new Map(rec.evidenceBlocks.map((b) => [b.nodeId, b]));
    for (const item of rec.items) {
      const ev = blockByNode.get(item.id);
      if (ev) {
        const quote = ev.turns.map((t) => t.text).join(' / ');
        emit(`  [VERIFIED]   ${item.id} (score=${item.score.toFixed(3)}) -> ${ev.rawFile}#L${ev.anchorLine}`);
        emit(`               quote: "${quote}"`);
      } else {
        emit(`  [UNGROUNDED] ${item.id} (score=${item.score.toFixed(3)}) -> NO RAW EVIDENCE FOUND (suspect hallucination)`);
      }
    }

    const sleepRes = runSleepConsolidation(root, { now, promoteStable: false });
    emit(
      isEn
        ? `  -> Nightly sleep audit isolated ${sleepRes.report.isolatedUngrounded} ungrounded auto-extracted node(s) from becoming permanent habits.`
        : `  -> 睡眠自检自动隔离了 ${sleepRes.report.isolatedUngrounded} 条无溯源自动提取孤儿，禁止升格为常驻习惯。`,
    );
    emit('');

    // Act 3: 显著性机制（Mechanism in kernel, policy in external organs）
    emit(
      isEn
        ? '[Act 3] Kernel Salience Mechanism — marking verified decision as "core" (+2) & fake as "error" (-2)'
        : '[第 3 幕] 内核显著性机制 —— 将实锤决策标为 core (+2)，将无据条目抑权为 error (-2)',
    );
    organ.setSalience(wReal.id, 'core', { organ: 'demo-auditor', note: 'verified against raw log', now });
    organ.setSalience(wFake.id, 'error', { organ: 'demo-auditor', note: 'ungrounded claim', now });

    const recAfter = organ.recall(
      isEn ? 'architecture storage vector database decision' : '架构存储云端向量库决策原话',
      { since: '7d', orderBy: 'relevance', fidelity: 'essence', now },
    );
    for (let i = 0; i < recAfter.items.length; i += 1) {
      const it = recAfter.items[i];
      emit(`  #${i + 1} ${it.id}  score=${it.score.toFixed(3)}  salience=${it.salience > 0 ? `+${it.salience}` : it.salience}`);
    }
    emit('');

    // Act 4: 结构化运行时 Trace 回放
    emit(
      isEn
        ? '[Act 4] Structured Runtime Trace Replay (zero black-box)'
        : '[第 4 幕] 结构化运行时 Trace 回放（每步耗时与命中平面全透明）',
    );
    const traced = organ.audit.traceById(rec.traceId || '');
    if (traced.trace) {
      for (const l of formatTraceReplay(traced.trace).split('\n')) {
        emit(`  ${l}`);
      }
    }
    emit('');
    emit(
      isEn
        ? 'Done. Start the full local Studio + Proxy with: npx memory-core'
        : '演示结束（临时目录已自动清理）。启动完整本地控制台与透明反代请运行：npx memory-core',
    );

    return {
      ok: true,
      groundedId: String(wReal.id),
      ungroundedId: String(wFake.id),
      traceId: String(rec.traceId || ''),
      lines,
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
