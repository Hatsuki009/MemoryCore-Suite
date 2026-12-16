// examples/amygdala-organ.mjs —— 最小独立上层器官样板（「杏仁核」显著性策略）
//
// 演示“机制归内核、策略归外设”：
// 本文件不导入 memory-core 任何内部私有模块，仅依赖冻结公开契约 `memory-core/organ`。
// 它订阅 `write` 事件，按简单规则评估显著性，并通过 `organ.setSalience()` 写回内核。

import { openMemoryOrgan } from '../src/organ.mjs';

const HIGH_SALIENCE_RE = /(?:底线|绝不|千万别|核心|关键|救命|故障|崩溃|生产事故|承诺|约定)/;
const LOW_SALIENCE_RE = /(?:随便|无所谓|顺口一提|路过)/;

/**
 * 将极简显著性策略挂载到任意 `memory-core/organ` 句柄上。
 * @param {ReturnType<typeof openMemoryOrgan>} organ
 * @returns {{ detach: () => void, stats: { evaluated: number, boosted: number, dampened: number } }}
 */
export function attachAmygdalaOrgan(organ) {
  organ.registerType({
    name: 'amygdala:salience',
    organ: 'amygdala',
    kind: 'life',
    description: '基于情绪/重要性策略写回的显著性标注',
  });

  const stats = { evaluated: 0, boosted: 0, dampened: 0 };

  const detach = organ.subscribe('write', (evt) => {
    stats.evaluated += 1;
    const hit = organ.recall(String(evt.id || ''), { limit: 1, trace: false });
    const text = String(evt.text || hit.items?.[0]?.text || '');
    if (!text) return;

    if (HIGH_SALIENCE_RE.test(text)) {
      organ.setSalience(evt.id, 'core', { organ: 'amygdala', note: '命中高显著性关键信号' });
      stats.boosted += 1;
    } else if (LOW_SALIENCE_RE.test(text)) {
      organ.setSalience(evt.id, 'irrelevant', { organ: 'amygdala', note: '命中低显著性弱信号' });
      stats.dampened += 1;
    }
  });

  return { detach, stats };
}
