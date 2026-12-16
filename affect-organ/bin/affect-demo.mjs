#!/usr/bin/env node
// affect-organ / bin/affect-demo.mjs —— 3 秒双器官联动演示（memory-core/organ v1.0 + affect-organ）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openMemoryOrgan } from 'memory-core/organ';
import { createAffectOrgan } from '../src/affect.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'affect-organ-demo-'));
const memRoot = path.join(tmp, 'memory');
const affectDir = path.join(tmp, 'affect-state');

try {
  fs.mkdirSync(path.join(memRoot, 'nodes'), { recursive: true });
  fs.mkdirSync(path.join(memRoot, 'index'), { recursive: true });
  fs.mkdirSync(path.join(memRoot, 'raw', '202612'), { recursive: true });
  fs.mkdirSync(path.join(memRoot, 'logs'), { recursive: true });

  // 合成一段带精确行号的原话归档
  const rawRel = 'raw/202612/demo-affect.jsonl';
  fs.writeFileSync(
    path.join(memRoot, rawRel),
    [
      JSON.stringify({ role: 'user', text: '谢谢你昨晚一直陪我把上线故障修好，真的很靠谱，约定以后每次上线都一起守着。', ts: '2026-12-08T09:00:00+08:00' }),
      JSON.stringify({ role: 'user', text: '顺口一提今天中午路过便利店买了瓶水。', ts: '2026-12-08T12:00:00+08:00' }),
    ].join('\n') + '\n',
    'utf8',
  );

  // 1. 打开基础核心（memory-core/organ v1.0）
  const memoryOrgan = openMemoryOrgan(memRoot);
  // 2. 挂载独立的情感与关系状态器官（零内部耦合）
  const affect = createAffectOrgan({ organ: memoryOrgan, stateDir: affectDir });
  affect.attach();

  console.log('=== 机械生命双器官联动演示（memory-core/organ v1.0 × affect-organ）===\n');

  const w1 = memoryOrgan.remember({
    text: '用户感谢昨晚陪伴修复上线故障，称赞靠谱，并约定以后每次上线都一起守着',
    kind: 'life',
    tags: ['上线', '约定'],
    evidenceRefs: [{ sessionId: 'demo-affect', rawFile: rawRel, line: 1, ts: '2026-12-08T09:00:00+08:00' }],
  });
  const w2 = memoryOrgan.remember({
    text: '顺口一提今天中午路过便利店买了瓶水',
    kind: 'life',
    evidenceRefs: [{ sessionId: 'demo-affect', rawFile: rawRel, line: 2, ts: '2026-12-08T12:00:00+08:00' }],
  });

  console.log('[1] 记忆核写入完成，情感器官已自动监听并写回 salience：');
  console.log('   ', affect.buildAffectPrompt('default'));
  console.log('');

  const hist = affect.getHistory('default', { limit: 5 });
  console.log(`[2] 情感演化审计日志（共 ${hist.length} 条，每条强制绑定 sourceMemoryId + evidenceRefs）：`);
  for (const h of hist) {
    console.log(`    - ${h.entryId} | mem=${h.sourceMemoryId} | salience=${h.appliedSalience} | reason=${h.reason}`);
  }
  console.log('');

  const topShift = hist.find((h) => h.sourceMemoryId === w1.id);
  if (topShift) {
    const proof = affect.explainShift('default', topShift.entryId);
    console.log('[3] 追问「为什么信任度上升了？」—— 沿 evidenceRefs 调基础核心拿出原话实锤：');
    if (proof.ok && proof.proofs.length) {
      console.log(`    anchor: ${proof.proofs[0].rawFile}#L${proof.proofs[0].anchorLine}`);
      console.log(`    quote : "${proof.proofs[0].turns[0]?.text}"`);
    }
  }
  console.log('');

  const recalled = memoryOrgan.recall('上线故障约定便利店', { orderBy: 'relevance' });
  console.log('[4] 记忆核后续召回已自动尊重情感器官写回的 salience 权重：');
  for (const it of recalled.items) {
    console.log(`    - ${it.id} | score=${it.score.toFixed(3)} | salience=${it.salience} | ${it.text}`);
  }

  affect.detach();
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
