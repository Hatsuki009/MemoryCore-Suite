import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  applyPersonaBudget,
  buildPersonaManifest,
  diffPersonaVersions,
  readPersonaManifest,
  writePersonaManifest,
} from '../src/persona-v2.mjs';
import { importCardToPersona } from '../src/import-card.mjs';

const CARD_V1 = `# 身份定位
名称：Astra
用户是 Astra 的主人，默认称呼为主人。

# 不可违背红线
- 严禁编造事实

# 扩展背景
居住在星海观测塔，喜欢古典乐。
`;

const CARD_V2 = `# 身份定位
名称：Astra
用户是 Astra 的主人，默认称呼为主人。

# 不可违背红线
- 严禁编造事实
- 严禁伪造工具调用结果

# 工作规范
优先提供可执行方案，区分事实与推测。
`;

test('Persona Budget Controller 在极高压力下保全 L0/L1 并裁剪 L2/L3', () => {
  const resLow = applyPersonaBudget(
    {
      l0Text: '身份核心：Astra，主人关系不可变。',
      l1Text: '行为规范：自然交流，优先准确性。',
      l2Items: ['示例1：主人你好', '示例2：这里我有不同看法', '示例3：技术方案如下'],
      l3Items: ['扩展1：星海观测塔背景设定资料'],
    },
    { totalBudget: 1800, pressure: 'low' },
  );
  assert.equal(resLow.l2Items.length, 3);
  assert.equal(resLow.l3Items.length, 1);
  assert.equal(resLow.omitted.length, 0);

  const resCrit = applyPersonaBudget(
    {
      l0Text: '身份核心：Astra，主人关系不可变。',
      l1Text: '行为规范：自然交流，优先准确性。',
      l2Items: ['示例1', '示例2'],
      l3Items: ['扩展1'],
    },
    { totalBudget: 1800, pressure: 'critical' },
  );
  assert.ok(resCrit.l0Text.includes('主人关系不可变'), 'L0 必须无条件保全');
  assert.equal(resCrit.l2Items.length, 0, 'critical 压力下应停止非必要 L2');
  assert.equal(resCrit.l3Items.length, 0, 'critical 压力下应停止非必要 L3');
  assert.ok(resCrit.omitted.length >= 2);
});

test('Persona Diff 准确识别新增/修改/删除章节及 Critical 规则变更', () => {
  const diff = diffPersonaVersions(CARD_V1, CARD_V2);
  assert.ok(diff.added.some((a) => a.section.includes('工作规范')), '应识别新增章节');
  assert.ok(diff.modified.some((m) => m.section.includes('不可违背红线')), '应识别修改章节');
  assert.ok(diff.removed.some((r) => r.section.includes('扩展背景')), '应识别删除章节');
  assert.equal(diff.criticalChanged, true, '红线改动应触发 criticalChanged 告警');
});

test('importCardToPersona 端到端落盘 manifest.json 并在二次覆盖时产出 Diff', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mc-persona-v2-'));
  try {
    const r1 = await importCardToPersona(root, {
      personaId: 'astra-v2',
      name: 'Astra',
      cardText: CARD_V1,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.diff, null);
    assert.equal(existsSync(join(root, 'personas', 'astra-v2', 'manifest.json')), true);

    const m = readPersonaManifest(root, 'astra-v2');
    assert.equal(m.schema_version, '2.0');
    assert.equal(m.layers.L0.stable_prefix, true);
    assert.equal(m.audit.critical_rules_passed, true);

    const r2 = await importCardToPersona(root, {
      personaId: 'astra-v2',
      mode: 'overwrite',
      name: 'Astra',
      cardText: CARD_V2,
    });
    assert.equal(r2.ok, true);
    assert.ok(r2.diff, '二次导入应自动生成版本 Diff');
    assert.equal(r2.diff.criticalChanged, true);
    assert.ok(r2.diff.added.some((a) => a.section.includes('工作规范')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
