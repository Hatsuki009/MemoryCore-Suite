# MemoryCore 器官间系统调用协议（Organ Protocol v1.0）

**中文** | [English](./ORGAN-PROTOCOL-v1.en.md)

> `memory-core` 是机械生命的**「基础核心」（OS Kernel 类比）**。所有外部器官（感知、情感、决策、关系等）均通过本协议与记忆基础核心交互，严禁直接读取或修改 `nodes/*.jsonl` 内部文件。

---

## 1. 两种等价接入方式

| 接入方式 | 适用语言 / 场景 | 入口 |
| :--- | :--- | :--- |
| **进程内 ESM SDK** | Node.js（≥18）同进程器官 | `import { openMemoryOrgan } from 'memory-core/organ'` |
| **本地版本化 HTTP API** | Python / Rust / Go / 任意跨语言器官 | `http://127.0.0.1:3737/api/v1/organ/*`（随 `memory-core` / `mem-ui` 自动启动，仅绑定环回口） |

两者共享同一份 `apiVersion: "1.0"` 语义与单一 `memoryRoot` 数据正本。

---

## 2. 冻结端点清单（`/api/v1/organ/*`）

### `GET /api/v1/organ/meta`
返回冻结协议元信息：`apiVersion`、`fidelityLevels`、`orderModes`、`events`、`salienceLevels`。

### `POST /api/v1/organ/remember`
写入一条记忆（走唯一正本三道闸 + 锁 + 写侧审计 + Trace）。
```json
{
  "text": "Apollo-9 更换电源后满载 24 小时稳定",
  "kind": "work",
  "tags": ["Apollo-9"],
  "personaId": "default",
  "organ": "decision",
  "evidenceRefs": [{ "sessionId": "s1", "rawFile": "raw/202612/s1.jsonl", "line": 12 }]
}
```

### `POST /api/v1/organ/recall`
统一召回与保真度下钻（支持时间窗、置信度门槛、排序模式与三档保真度）：
```json
{
  "query": "Apollo-9 故障排查",
  "personaId": "default",
  "since": "7d",
  "until": null,
  "minScore": 0.25,
  "orderBy": "time_desc",
  "fidelity": "verbatim",
  "limit": 8
}
```
- `since` / `until`：支持相对简写（`'7d'`、`'24h'`、`'30m'`）、ISO-8601 字符串或毫秒时间戳。
- `orderBy`：`'relevance'`（默认）｜ `'time_desc'`（时间倒序）｜ `'time_asc'`（时间正序）。
- `fidelity`：`'essence'`（仅精炼要点，零 `raw/` 读取）｜ `'balanced'`（追问原话自动下钻）｜ `'verbatim'`（强制展开 `evidenceBlocks` 原文窗口）。

### `POST /api/v1/organ/evidence`
按单条 `evidenceRef` 锚点直接读取 `EVIDENCE` 原文窗口：
```json
{ "ref": { "rawFile": "raw/202612/s1.jsonl", "line": 12 }, "window": 1, "maxChars": 320 }
```

### `POST /api/v1/organ/salience`（或 `POST /api/v1/organ/annotate`）
**机制在内核，策略归外设**：通过只追加附注标记记忆显著性，温和影响后续召回排序（每档 ±0.06，上限 ±0.12），且 `salience >= 1` 的记忆在夜间睡眠巩固中受保护、不会被自动归档为僵尸：
```json
{ "id": "n42", "salience": "important", "note": "关键排障结论", "organ": "amygdala" }
```
- 合法取值：`-2` (`error`) ｜ `-1` (`irrelevant`) ｜ `0` (`normal`) ｜ `1` (`important`) ｜ `2` (`core`)。

### `POST /api/v1/organ/tombstone`
只追加墓碑归档（永不物理删除历史行）：
```json
{ "id": "n42" }
```

### `GET /api/v1/organ/audit/traces` & `GET /api/v1/organ/audit/traces/:traceId` & `GET /api/v1/organ/audit/health`
只读查询运行时结构化 Trace 回放与免疫体检报告。

---

## 3. 最小接入示例

- **Node.js 独立显著性器官（吃狗粮样板）**：见 [examples/amygdala-organ.mjs](../examples/amygdala-organ.mjs)
- **Python 零依赖 HTTP 客户端**：见 [examples/organ_client.py](../examples/organ_client.py)

---

## 4. `1.x` 向后兼容承诺与依赖边界

> **契约稳定性原则**：基础核心的接口稳定性是整个上层器官生态稳定的前提。以下受保护契约由 CI 契约测试（`test/organ-contract.test.mjs`、`test/v18-salience-organ-http.test.mjs`）强制阻塞校验，任何破坏性变更必须提升主版本号（`2.0`）。

### 冻结记录（2026-12-14）

`ORGAN-PROTOCOL-v1` 随 `memory-core v2.0.0` 显式冻结为 `apiVersion: "1.0"`：

- 同一主版本内只允许**增量扩展**：新增字段必须是可忽略的可选字段，不得删除、重命名或改变现有字段的类型与语义；
- 已发布字段保持双向兼容：服务端可增加可选字段，消费方必须忽略未知字段，不得因未知字段拒绝整个响应；
- 任何删除字段、改变字段含义、改变 HTTP 状态码契约或改变 1 基/0 基口径的变更，都必须升级协议主版本并使用新的版本化入口；
- `assemble_request` 的 SDK 入口与 HTTP 入口共享同一份语义，不得让两种入口产生不同字段口径。

### ✅ 可以安全依赖的稳定契约（`1.x` 承诺向后兼容）
1. **公开入口与版本号**：`import { openMemoryOrgan, ORGAN_API_VERSION } from 'memory-core/organ'`（`ORGAN_API_VERSION === '1.0'`）及本地 HTTP 路由前缀 `/api/v1/organ/*`。
2. **ESSENCE 写入最小字段集**：必填 `text`（字符串）；可选 `kind`（`work`/`life`/`style`/`skill`）、`tags[]`、`scope`、`stability`（`stable`/`normal`/`volatile`）、`evidence`、`evidenceRefs[]`、`rawRef`、`supersedes`、`personaId`。
3. **`evidenceRefs[]` 锚点格式**：数组元素对象含 `{ sessionId?, rawFile?, line?, ts?, personaId? }`，`line` 为 1-based 行号；旧 `raw/` 被清理时，`readEvidence` 必须优雅返回 `{ ok: false, missing: true }` 而不抛未捕获异常。
4. **保真度预算边界（`fidelity`）**：
   - `'essence'`：绝不读取 `raw/`，`evidenceBlocks` 恒为空数组 `[]`；
   - `'balanced'`：仅当查询包含原话/精确细节追问意图时触发下钻；
   - `'verbatim'`：无论查询句式如何，强制按锚点展开 `evidenceBlocks`。
5. **显著性机制（`salience`）**：`-2..+2`（及别名 `error`/`irrelevant`/`normal`/`important`/`core`）只追加落盘、温和微调检索分，且 `salience >= 1` 受睡眠巩固保护不被自动归档为僵尸。

### ⛔ 严禁上层器官直接依赖的内部实现（随时可能重构）
- 直接解析或写入 `nodes/nodes.jsonl`、`nodes/tombstones.jsonl`、`nodes/annotations.jsonl`、`index/*` 的内部文件布局；
- 直接 `import` 除 `memory-core/organ` 之外的任何 `src/*.mjs` 私有模块（如 `src/store.mjs`、`src/studio.mjs`、`src/context.mjs`、`src/bm25.mjs`）；
- `plugin/` 目录下的 DSH（Cordis）专属宿主绑定代码；
- Studio 前端内部非 `/api/v1/organ/*` 的管理面板私有接口。

---

## 5. 上层依赖者典型场景覆盖度声明

每一项标记为 **✅ 已覆盖** 的场景均由 CI 中的可执行测试直接锁死，拒绝口头承诺：

| 上层器官典型场景 | 覆盖状态 | 公开调用方式 | CI 契约测试锚点 |
| :--- | :--- | :--- | :--- |
| **决策器官**：查询最近 7 天与实体 X 相关、置信度 ≥ Y 的证据，按时间倒序并带原文 | ✅ 已覆盖 | `organ.recall(q, { since: '7d', minScore: Y, orderBy: 'time_desc', fidelity: 'verbatim' })` | `test/organ-contract.test.mjs` |
| **情感器官（杏仁核）**：订阅新写入记忆、计算显著性并写回影响后续排序与僵尸保护 | ✅ 已覆盖 | `organ.subscribe('write', fn)` + `organ.setSalience(id, 'core')` | `test/v18-salience-organ-http.test.mjs` |
| **跨语言感知器官（Python/Rust/Go）**：通过本地 HTTP 完成写入、显著性标注、取证、溯源与 Trace 回放 | ✅ 已覆盖 | `POST /api/v1/organ/{remember,salience,recall,evidence}` + `GET /api/v1/organ/audit/traces/:id` | `test/v18-salience-organ-http.test.mjs` |
| **审计/排障工具**：按 `traceId` 回放单次写入/召回/下钻/巩固各步骤耗时与失败归因 | ✅ 已覆盖 | `organ.audit.traceById(id)` / `mem explain --trace <id>` | `test/trace.test.mjs` |
| **跨角色细粒度共享授权**（公共事实层授权共享 + 个人叙事层严格隔离） | ⏳ 暂需上层协调 | 当前提供 persona 级 `shareFacts` 开关；细粒度授权审计留待后续版本 | — |
| **多模态二进制资产托管 / 关系图谱推理 / 任务规划决策** | ⛔ 明确不做 | 保持“记忆基础核心”宪法边界；仅接受外部器官写入文本描述 + `evidenceRefs` 外部引用 | — |

---

## 6. `assemble_request` 契约

### `POST /api/v1/organ/assemble_request`

把一轮对话请求组装成“稳定前缀 + 可变后缀”，供上层编排层直接安排 KV Cache 切点。底层 SDK 入口为 `organ.assembleRequest(input)`。

#### 冻结范围与下游交接

- 本端点是下游“请求组装器”的冻结交接面：顶层固定输出 `apiVersion`、`ok`、`session_id`、`fidelity_budget`、`trace_id`、`cache_breakpoint_at`、`stable_prefix`、`mutable_suffix`、`decisions`；既有字段只增不减。
- `stable_prefix` 固定输出 `items`、`text`、`content`、`cache_breakpoint_at`；`mutable_suffix` 固定输出 `items`、`text`、`content`、`evidence_refs`。`text` 是 `content` 的兼容别名，两者必须同值。
- `fidelity_budget` 是调用方给内核的粒度提示：`essence`、`balanced`、`verbatim` 只能影响证据锚点数量与保真粒度，不得改变顶层字段名、断点口径或空结果降级语义。
- `trace_id` 是观测字段，必须能通过 Organ Trace 审计接口回放；`mutable_suffix.evidence_refs` 是 EVIDENCE 锚点引用，不是宿主内部对象。
- 空库、弱命中或全部条目被过滤时，返回 `ok: true` 与空 `items` / 空 `content` / `cache_breakpoint_at: 0`，让消费方把这轮视为“没有稳定前缀”继续运行；只有请求字段非法时才返回 `ok: false`。
- 外设红线：只能调用 `memory-core/organ` 或 `/api/v1/organ/*`，不得直接读取 `nodes/*.jsonl`，不得反向回调宿主内部对象；外设掉线、超时或返回不可用时，编排方应静默降级为无记忆前缀，不得阻断对话主流程。

请求体：

```json
{
  "session_id": "s1",
  "turn": "Apollo-9 故障排查结论",
  "fidelity_budget": "balanced"
}
```

- `session_id`：非空字符串，原样回传，用于上层关联同一会话。
- `turn`：有限数字或非空字符串。`context-governor` 会传用户轮次数字，memory-core 将其归一化为字符串并用于 ESSENCE 召回；数字不命中稳定条目时，从同一 persona 的 ESSENCE `stability: "stable"` 条目回退生成稳定前缀，避免正常轮次被误判为降级。字符串表示本轮需要召回并组装进请求的文本。
- `fidelity_budget`：`essence` / `balanced` / `verbatim` 之一。`essence` 不返回证据锚点；`balanced` 为每个可变条目返回首个证据锚点；`verbatim` 返回可变条目的全部证据锚点。

响应体：

```json
{
  "apiVersion": "1.0",
  "ok": true,
  "session_id": "s1",
  "fidelity_budget": "balanced",
  "trace_id": "trace-...",
  "cache_breakpoint_at": 1,
  "stable_prefix": {
    "items": [
      { "id": "n1", "kind": "work", "text": "Apollo-9 故障排查固定流程", "stability": "stable" }
    ],
    "text": "- [work] Apollo-9 故障排查固定流程",
    "content": "- [work] Apollo-9 故障排查固定流程",
    "cache_breakpoint_at": 1
  },
  "mutable_suffix": {
    "items": [
      { "id": "n2", "kind": "work", "text": "Apollo-9 本轮临时排查记录", "stability": "volatile" }
    ],
    "text": "- [work] Apollo-9 本轮临时排查记录",
    "content": "- [work] Apollo-9 本轮临时排查记录",
    "evidence_refs": [
      { "sessionId": "s1", "rawFile": "raw/202612/s1.jsonl", "line": 12 }
    ]
  },
  "decisions": [
    { "id": "n1", "decision": "include", "bucket": "stable_prefix", "reason": "stable-essence" },
    { "id": "n1", "decision": "exclude", "bucket": "mutable_suffix", "reason": "already-in-stable-prefix" },
    { "id": "n2", "decision": "include", "bucket": "mutable_suffix", "reason": "mutable-recall" }
  ]
}
```

- `stable_prefix` 只取自 ESSENCE 平面的召回结果，条目必须是 `stability: "stable"`。本端点不读取 `raw/` 原文，外部器官也不得回调宿主内部对象。
- 顶层 `cache_breakpoint_at` 与 `stable_prefix.cache_breakpoint_at` 均使用 **1 基**语义：表示稳定区共有前 N 条，断点在第 N 条末尾。无稳定条目时为 `0`。`context-governor` 消费顶层断点。
- `stable_prefix.content` 是稳定区可直接注入请求前缀的文本；`text` 保留为兼容别名。`mutable_suffix.content` 是可变后缀文本；`mutable_suffix` 的 `evidence_refs` 只是锚点引用，按 `fidelity_budget` 控制数量。
- `trace_id` 对应的审计 trace 包含 `savedTokens`；装配上下文本身增加 Token 时该值为负，便于 `context-governor` 如实累计净值而不截断为 `0`。
- `decisions` 逐条记录 `include` / `exclude` 以及可审计 `reason`。稳定条目会加入稳定区，并在可变区记录 `exclude`，避免重复注入。
