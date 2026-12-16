# affect-organ

机械生命的第二个独立器官：**情感与关系状态器官**（Emotion & Relationship State Organ）。

它**完全独立于 `memory-core` 仓库之外**，100% 仅通过冻结的公开契约 `import { openMemoryOrgan } from 'memory-core/organ'`（`ORGAN_API_VERSION = '1.0'`）与记忆基础核心交互，不读取 `nodes.jsonl`，不导入 `memory-core` 任何内部文件。

## 核心设计

1. **机制在内核，策略在外设**：
   - `affect-organ` 订阅基础核心的 `write` 事件，用独立的规则策略（`src/scorer.mjs`，可随时替换为自定义模型）评估每条新记忆的情感效价（`valence`）、唤醒度（`arousal`）、信任度（`trust`）与亲密度（`intimacy`）；
   - 将高情绪/高唤醒记忆通过 `organ.setSalience()` 反哺写回 `memory-core` 内核，影响后续召回排序并保护核心记忆免于僵尸自动归档。
2. **自有状态正本 + 强制 `evidenceRefs` 溯源**：
   - 情感演化日志只追加落盘于自有目录 `<stateDir>/<personaId>/affect-log.jsonl`；
   - 瞬时心境按 24 小时半衰期自然平复，长期关系按 60 天极缓回归（情绪会平复，关系沉淀会留下）；
   - 每条状态变动绑定 `sourceMemoryId` 与 `evidenceRefs[]`，调用 `affect.explainShift(personaId, entryId)` 可一键经基础核心拿出导致心境变化的原话实锤。

## 快速运行

```bash
npm install
npm run demo   # 3 秒双器官联动演示
npm test       # 运行全量端到端联动单测
```
