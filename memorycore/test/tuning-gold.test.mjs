// test/tuning-gold.test.mjs —— 实债 ②：20 条库 + 10 查询冻结调参校验集门禁

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { retrieve } from '../src/retrieve.mjs';
import { DEFAULTS } from '../src/config.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GOLD_PATH = path.join(REPO_ROOT, 'eval', 'tuning-gold-20.json');

describe('冻结调参校验集（eval/tuning-gold-20.json：20 条库 + 10 问）', () => {
  const gold = JSON.parse(fs.readFileSync(GOLD_PATH, 'utf8'));
  const fixedNow = new Date(gold.now);

  it('校验集结构完整（20 条节点 + 10 个查询）', () => {
    assert.equal(gold.nodes.length, 20);
    assert.equal(gold.queries.length, 10);
  });

  for (const tc of gold.queries) {
    it(`${tc.id} (${tc.note}): "${tc.query}"`, () => {
      const res = retrieve(gold.nodes, tc.query, DEFAULTS, { now: fixedNow });
      const topIds = res.items.slice(0, 3).map((x) => x.id);

      if (tc.expectEmpty) {
        assert.equal(res.items.length, 0, `无关查询不应误命中，实际命中：${topIds.join(', ')}`);
        return;
      }

      if (tc.expectTop3) {
        assert.ok(
          topIds.includes(tc.expectTop3),
          `目标 ${tc.expectTop3} 掉出 Top-3（实际 Top-3：${topIds.join(', ') || '空'}）`,
        );
      }
      if (tc.expectTop1) {
        assert.equal(
          topIds[0],
          tc.expectTop1,
          `目标 ${tc.expectTop1} 未排第一（实际 Top-3：${topIds.join(', ') || '空'}）`,
        );
      }
      if (Array.isArray(tc.preferBefore) && tc.preferBefore.length === 2) {
        const [newerId, olderId] = tc.preferBefore;
        const allIds = res.items.map((x) => x.id);
        const idxNew = allIds.indexOf(newerId);
        const idxOld = allIds.indexOf(olderId);
        assert.ok(idxNew !== -1 && idxOld !== -1, `新旧条目均应命中（实际：${allIds.join(', ')}）`);
        assert.ok(idxNew < idxOld, `新条目 ${newerId} 应排在旧条目 ${olderId} 之前`);
      }
    });
  }
});
