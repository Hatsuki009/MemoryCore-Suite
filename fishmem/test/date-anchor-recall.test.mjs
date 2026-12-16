// test/date-anchor-recall.test.mjs —— 显式年月查询不误杀 created 元数据年份 + 年月锚点精准加权

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { extractExplicitYearMonth, retrieve } from '../src/retrieve.mjs';
import { DEFAULTS } from '../src/config.mjs';

describe('显式年月查询与 created 时间元数据召回', () => {
  it('extractExplicitYearMonth 准确解析中英文年月与纯年份，无年份返回 null', () => {
    assert.deepEqual(extractExplicitYearMonth('What project in January 2023?'), { year: 2023, month: 1 });
    assert.deepEqual(extractExplicitYearMonth('2023年1月在做什么项目'), { year: 2023, month: 1 });
    assert.deepEqual(extractExplicitYearMonth('2023-07 性能报告'), { year: 2023, month: 7 });
    assert.deepEqual(extractExplicitYearMonth('Which career-high in 2023?'), { year: 2023, month: null });
    assert.equal(extractExplicitYearMonth('denoise 参数调多少'), null);
  });

  it('正文不含年份字符串时，查询中的 2023 命中 created 元数据年份，不被 missingHardTokens 误杀且精准置顶目标月份', () => {
    const items = [
      {
        id: 'n1',
        kind: 'work',
        text: 'Jolene is working on an electricity engineering project for the campus grid',
        created: '2023-01-05T10:00:00+08:00',
      },
      {
        id: 'n2',
        kind: 'work',
        text: 'Jolene is working on a garden photography project with friends',
        created: '2023-09-18T10:00:00+08:00',
      },
      {
        id: 'n3',
        kind: 'work',
        text: 'Jolene is working on a mobile app design project',
        created: '2024-03-10T10:00:00+08:00',
      },
    ];

    const res = retrieve(items, 'What project was Jolene working on in January 2023?', DEFAULTS, {
      now: new Date('2024-06-01T00:00:00+08:00').getTime(),
      k: 5,
    });

    assert.ok(res.items.length >= 1, '不应因正文不含 2023 字面量而被硬标识闸门误杀清空');
    assert.equal(res.items[0].id, 'n1', '2023-01 目标月份的条目应排第一');
  });
});
