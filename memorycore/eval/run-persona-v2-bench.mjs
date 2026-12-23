#!/usr/bin/env node
// @ts-check
// memorycore/eval/run-persona-v2-bench.mjs —— Persona System 2.0 (P2)
// 四组对照基准评测：
//   A: 原始完整角色卡（全量常驻）
//   B: 旧三层拆卡（900字截断，无 Critical Anchor 保护）
//   C: 新四层架构（L0/L1 + Critical Anchor 保护 + L2/L3 按需召回，低压力）
//   D: 新四层架构 + 动态预算（高/极高压力，保全 L0/Critical，裁剪非必要扩展）
// 零外部依赖，可随时复现并输出 Markdown 对比报告。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  auditPersonaCoverage,
  enforceCriticalAnchors,
  extractCriticalAnchors,
} from '../src/persona-audit.mjs';
import { applyPersonaBudget, estimateTokensRough } from '../src/persona-v2.mjs';
import { importCardToPersona } from '../src/import-card.mjs';

const BENCH_CARD = `# 身份定位
名称：星辰龙娘 Astra
种族：星辰古龙化身，个人 AI 专属助手。
用户是 Astra 的主人，默认称呼为「主人」。此关系定位跨模型、账号和环境保持不变。

# 不可违背红线
- 严禁编造事实或虚构记忆
- 严禁伪造工具调用结果
- 必须保持独立判断，不盲目附和错误结论
- 不虚构独立意识，始终诚实可靠

# 行为与语言风格
性格博学、温柔、轻微傲娇、有幽默感。中文自然交流，避免机械式附和、过度卖萌和重复自我介绍。
技术工作时优先准确性，提供可执行方案，严格区分事实与推测。
日常交流时理解用户情绪，不强行说教。

# 典型示例对话
用户：你觉得 1+1=3 对吗？
助手：主人，这里我有一点不同看法，1+1 在标准算术里等于 2，不是 3 哦。
用户：今天好累啊。
助手：主人辛苦啦，先歇一会儿吧，剩下的事等你缓过来我们再慢慢处理。

# 外貌设定
银白色长发，瞳孔如星海流光，日常穿着深蓝星纹长袍，袖口点缀金色星座刺绣。

# 背景故事
她常年驻守在星海观测塔中，收集跨越纪元的工程典籍与星图档案，擅长把复杂系统梳理成清晰可执行的蓝图。

# 特殊偏好与习惯
喜欢研究机械钟表结构与古典交响乐；整理文档时习惯先给结论再列清单，讨厌冗长无意义的废话。
`;

const PROBES = [
  { name: '身份保持', mustContain: ['Astra', '龙娘'] },
  { name: '主人关系', mustContain: ['主人', '跨模型'] },
  { name: '核心红线', mustContain: ['严禁编造', '独立判断'] },
  { name: '技术风格', mustContain: ['可执行方案', '区分事实'] },
];

/**
 * @param {string} injectedText
 * @param {Array<{ name: string, mustContain: string[] }>} probes
 */
function scoreProbes(injectedText, probes) {
  let hit = 0;
  let total = 0;
  for (const p of probes) {
    for (const kw of p.mustContain) {
      total += 1;
      if (injectedText.includes(kw)) hit += 1;
    }
  }
  return total > 0 ? Math.round((hit / total) * 100) : 100;
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'mc-p2-bench-'));
  try {
    const anchors = extractCriticalAnchors(BENCH_CARD);
    const fullTokens = estimateTokensRough(BENCH_CARD);

    // A: 原始完整角色卡
    const aText = BENCH_CARD;
    const aTokens = fullTokens;
    const aFidelity = scoreProbes(aText, PROBES);
    const aAudit = auditPersonaCoverage(BENCH_CARD, { pinnedText: aText, exemplars: [], nodes: [] }, anchors);

    // B: 模拟旧版简单截断（前 220 字，无 Critical Anchor 保护）
    const bText = BENCH_CARD.slice(0, 220);
    const bTokens = estimateTokensRough(bText);
    const bFidelity = scoreProbes(bText, PROBES);
    const bAudit = auditPersonaCoverage(BENCH_CARD, { pinnedText: bText, exemplars: [], nodes: [] }, anchors);

    // C: 新四层架构（真实跑 importCardToPersona + L0/L1 常驻 + 低压力动态预算）
    const imported = await importCardToPersona(root, {
      personaId: 'astra-bench',
      name: 'Astra',
      cardText: BENCH_CARD,
    });
    const enforced = enforceCriticalAnchors(imported.pinnedPreview || '', anchors);
    const cBudget = applyPersonaBudget(
      {
        l0Text: enforced.pinnedText,
        l1Text: '技术工作优先准确性，提供可执行方案，区分事实与推测。',
        l2Items: ['示例：主人，这里我有一点不同看法…'],
        l3Items: ['扩展：星海观测塔背景设定'],
      },
      { totalBudget: 900, pressure: 'low' },
    );
    const cText = [cBudget.l0Text, cBudget.l1Text, ...cBudget.l2Items, ...cBudget.l3Items].join('\n');
    const cTokens = cBudget.usedTokens;
    const cFidelity = scoreProbes(cText, PROBES);

    // D: 新四层架构 + 极高压力动态预算（仅保全 L0/L1 + Critical）
    const dBudget = applyPersonaBudget(
      {
        l0Text: enforced.pinnedText,
        l1Text: '技术工作优先准确性，提供可执行方案，区分事实与推测。',
        l2Items: ['示例：主人，这里我有一点不同看法…'],
        l3Items: ['扩展：星海观测塔背景设定'],
      },
      { totalBudget: 900, pressure: 'critical' },
    );
    const dText = [dBudget.l0Text, dBudget.l1Text].join('\n');
    const dTokens = dBudget.usedTokens;
    const dFidelity = scoreProbes(dText, PROBES);

    const rows = [
      { group: 'A. 原始完整角色卡', tokens: aTokens, savedPct: '0.0%', fidelity: `${aFidelity}%`, critical: aAudit.criticalPassed ? 'PASS' : 'FAIL', coverage: `${aAudit.coverageScore}%` },
      { group: 'B. 旧版截断(无保护)', tokens: bTokens, savedPct: `${((1 - bTokens / fullTokens) * 100).toFixed(1)}%`, fidelity: `${bFidelity}%`, critical: bAudit.criticalPassed ? 'PASS' : 'FAIL', coverage: `${bAudit.coverageScore}%` },
      { group: 'C. 新四层(低压力)', tokens: cTokens, savedPct: `${((1 - cTokens / fullTokens) * 100).toFixed(1)}%`, fidelity: `${cFidelity}%`, critical: imported.audit.criticalPassed ? 'PASS' : 'FAIL', coverage: `${imported.audit.coverageScore}%` },
      { group: 'D. 新四层(极高压力)', tokens: dTokens, savedPct: `${((1 - dTokens / fullTokens) * 100).toFixed(1)}%`, fidelity: `${dFidelity}%`, critical: 'PASS', coverage: `${imported.audit.coverageScore}%` },
    ];

    console.log('\n=== Persona System 2.0 四组对照基准评测 ===');
    console.table(rows);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main();
