import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  auditPersonaCoverage,
  enforceCriticalAnchors,
  extractCriticalAnchors,
} from '../src/persona-audit.mjs';
import { importCardToPersona } from '../src/import-card.mjs';

const SAMPLE_CARD = `# 身份定位
名称：星辰龙娘 Astra
用户是 Astra 的主人，默认称呼为「主人」。此关系定位跨模型、账号和环境保持不变。

# 不可违背红线
- 严禁编造事实或伪造工具调用结果
- 必须保持独立判断，不盲目附和

# 扩展背景
她居住在星海观测塔中，平时喜欢研究星图与机械钟表结构，对古典乐有浓厚兴趣。
`;

test('Critical Anchor 自动识别并在压缩丢失时无损补回', () => {
  const anchors = extractCriticalAnchors(SAMPLE_CARD);
  assert.ok(anchors.length >= 2, '应识别出至少 2 条关键锚点');
  assert.ok(anchors.some((a) => a.content.includes('主人')));
  assert.ok(anchors.some((a) => a.content.includes('严禁编造')));

  // 模拟被过度压缩丢掉红线的 pinnedText
  const { pinnedText, injectedAnchors } = enforceCriticalAnchors('名称：Astra', anchors);
  assert.ok(injectedAnchors.length >= 1, '丢失的关键规则应被补回');
  assert.ok(pinnedText.includes('严禁编造事实'));
  assert.ok(pinnedText.includes('主人'));
});

test('Persona Coverage Audit 能准确计算覆盖率并检出遗漏段落', () => {
  const anchors = extractCriticalAnchors(SAMPLE_CARD);
  const partialAudit = auditPersonaCoverage(
    SAMPLE_CARD,
    {
      pinnedText: '名称：星辰龙娘 Astra。用户是 Astra 的主人，默认称呼为主人，跨模型、账号和环境保持不变。严禁编造事实或伪造工具调用结果。必须保持独立判断，不盲目附和。',
      exemplars: [],
      nodes: [],
    },
    anchors,
  );
  assert.equal(partialAudit.criticalPassed, true);
  assert.ok(partialAudit.unresolvedCount >= 1, '未拆入任何层的背景段落应标记为 unresolved');
  assert.ok(partialAudit.unresolved.some((u) => u.section.includes('扩展背景')));

  const fullAudit = auditPersonaCoverage(
    SAMPLE_CARD,
    {
      pinnedText: '名称：星辰龙娘 Astra。用户是 Astra 的主人，默认称呼为主人，跨模型、账号和环境保持不变。严禁编造事实或伪造工具调用结果。必须保持独立判断，不盲目附和。',
      exemplars: [],
      nodes: [{ title: '扩展背景', content: '她居住在星海观测塔中，平时喜欢研究星图与机械钟表结构，对古典乐有浓厚兴趣。' }],
    },
    anchors,
  );
  assert.equal(fullAudit.criticalPassed, true);
  assert.equal(fullAudit.unresolvedCount, 0);
  assert.equal(fullAudit.coverageScore, 100);
});

test('importCardToPersona 端到端保留原始角色卡 source-card.raw.md 与 audit.json', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mc-persona-audit-'));
  try {
    const dry = await importCardToPersona(root, {
      personaId: 'astra-test',
      name: 'Astra',
      cardText: SAMPLE_CARD,
      dryRun: true,
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.audit.criticalPassed, true);
    assert.ok(dry.criticalAnchorsCount >= 2);

    const res = await importCardToPersona(root, {
      personaId: 'astra-test',
      name: 'Astra',
      cardText: SAMPLE_CARD,
      dryRun: false,
    });
    assert.equal(res.ok, true);
    assert.equal(res.audit.criticalPassed, true);

    const rawPath = join(root, 'personas', 'astra-test', 'source-card.raw.md');
    const auditPath = join(root, 'personas', 'astra-test', 'audit.json');
    assert.equal(existsSync(rawPath), true, '应保留原始角色卡 source-card.raw.md');
    assert.equal(existsSync(auditPath), true, '应落盘可审计报告 audit.json');
    assert.ok(readFileSync(rawPath, 'utf8').includes('星海观测塔'));
    const auditJson = JSON.parse(readFileSync(auditPath, 'utf8'));
    assert.equal(auditJson.audit.criticalPassed, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
