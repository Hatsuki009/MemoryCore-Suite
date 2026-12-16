# MemoryCore 架构基线与治理契约（Architecture Baseline）

> 本文档是 `memory-core` 唯一的长期架构基线，定义分层红线、双仓集成边界、隐私不变量与机械门禁。演进史与四方评审取舍见 [PROJECT-EVOLUTION.md](./PROJECT-EVOLUTION.md)。
>
> **最高宪法定位**：`memory-core` 是机械生命的**「基础核心」（海马体式记忆器官 / 操作系统内核类比），而非“中心”或全脑**——它不发号施令，不做语言生成、行动执行与完整规划，但其他一切器官默认建立在它之上并遵循其基础契约与 `evidenceRefs` 可审计证据链。下方所有红线与门禁，都是守护这一基础核心稳固不漂移的工程细则。

---

## 1. 分层与依赖方向红线

所有代码必须严格遵守**单向无环依赖**：

```text
入口层（bin/mem.mjs, bin/mem-ui.mjs, bin/mem-proxy.mjs, bin/mem-mcp.mjs, bin/memory-core.mjs）
   ↓
服务/适配层（src/studio.mjs, src/proxy.mjs, src/proxy-http.mjs, src/proxy-commands.mjs, src/organ-http.mjs, src/organ-host.mjs, plugin/）
   ↓
编排层（src/context.mjs, src/sleep-consolidate.mjs, src/onboard.mjs）
   ↓
领域核心层（src/store.mjs, src/raw.mjs, src/retrieve.mjs, src/inject.mjs, src/config.mjs, src/personas.mjs, src/habits.mjs, src/biography.mjs, src/skill-cortex.mjs）
   ↓
基础设施层（src/trace.mjs, src/time.mjs, src/lock.mjs, src/text.mjs, src/session-flags.mjs, src/write-guard.mjs, src/threats.mjs）
```

**不可协商的核心不变量**：
1. **禁止反转依赖**：`proxy.mjs`、`mem-mcp.mjs`、`mem.mjs` 与 `studio.mjs` 平级调用 `src/context.mjs`，严禁跨入口反向引用。
2. **单一数据正本**：四个入口读写同一份 `<memoryRoot>` 目录，禁止引入内存独占状态或第二份数据库。
3. **只追加 + 墓碑**：`nodes/nodes.jsonl`、`nodes/tombstones.jsonl`、`raw/*.jsonl`、`logs/*.jsonl` 一律只追加不原地改写；删除/修订必须通过墓碑或 `supersedes` 完成。
4. **旁路可观测绝不挡主流程**：`logs/trace-YYYYMM.jsonl`、`logs/write-YYYYMM.jsonl`、`logs/recall-YYYYMM.jsonl` 写入失败必须降级吞错，绝不能导致主业务抛异常。
5. **运行时零重依赖**：`package.json` 的 `dependencies` 仅保留必要轻量分词库，开发期静态检查工具（如 `typescript`）仅放 `devDependencies`，不引入编译构建产物。

---

## 2. `memory-core × ModelHub` 双仓库集成边界

`memory-core` 与附属网关 `ModelHub` 严格按职责边界解耦：

```text
CLI / MCP / Proxy / Studio / Plugin
               │
               ▼
        memory-core 编排层
         ┌─────┴──────┐
         ▼            ▼
   领域与存储核心   HTTP/OpenAI 兼容端口 ──▶ ModelHub 网关
         │                                       │
         ▼                                       ▼
   memoryRoot 正本                         上游提供商 / 密钥库
```

**跨仓不变量**：
1. **各自拥有单一正本**：记忆节点、墓碑、原话与索引归 `memory-core` 的 `memoryRoot`；提供商、API Key、路由策略与调用账本归 `ModelHub` 自己的数据根。
2. **仅经标准 HTTP 端口耦合**：`memory-core` 不导入 `ModelHub` 任何内部模块（如 `router.mjs`、`vault.mjs`），反之亦然。
3. **只读会话发现**：`ModelHub` 发现 `memory-core` Studio 会话严格保持只读，不得反向修改记忆库或会话状态。
4. **凭据与正文分离**：API Key 永不写入记忆节点、请求摘要或 Trace 日志；网关隐私遮罩不能替代最小化数据发送。
5. **故障按职责降级**：模型网关不可用时，调用模型的功能返回明确上游错误；本地检索、写入、CLI、体检等能力继续独立运行。

### 2.1 本地端口归属唯一口径（`3737` vs `3739`）

- **`127.0.0.1:3737`（Studio / `src/studio.mjs`）**：**唯一对外跨语言 Organ HTTP 协议端口**（`/api/v1/organ/*`，由 `src/organ-http.mjs` 承载，含仅限本机环回 Origin 的 CORS 预检放行）。所有外部器官与浏览器扩展（如 `context-governor`、`st-memory-bridge`、Python/Go 客户端）统一对接 `3737`。
- **`127.0.0.1:3739`（透明聊天反代 / `src/proxy.mjs`）**：**仅承载 OpenAI `/v1/*` 聊天透明反代**（严禁挂载 `/api/v1/organ/*`、严禁发送 CORS 头），专职保护明文 API Key 零落盘、执行上下文注入、`/m` 主动标识与后台自动蒸馏。

---

## 3. 机械门禁（三条封顶 + 类型棘轮）

写进文档的不算门禁，写进 `npm test` / CI 且绕不过去的才算。

### 3.1 架构测试（`test/architecture.test.mjs`）
1. **文件级零循环依赖**：静态扫描 `src/*.mjs` 相对 `import` 图禁止成环（附带“故意造环必红”负向自检，防止写出永远绿的假门禁）。
2. **基础设施层不反向引用上层**：基础设施层模块（`trace.mjs`、`time.mjs`、`lock.mjs`、`text.mjs`、`session-flags.mjs`、`write-guard.mjs`、`threats.mjs`）严禁 import 领域层、编排层或服务层模块，不设白名单破口。
3. **大文件行数棘轮（只降不升）**：锁定 `bin/mem.mjs`、`src/studio.mjs`、`ui/index.html`、`src/proxy.mjs` 当前行数上限，防止新功能继续往巨石里硬塞；不以砍行数为目的做无意义拆解。

### 3.2 渐进式类型门禁（`checkJs` 棘轮）
通过 `npm run typecheck`（`tsc -p tsconfig.typecheck.json`）在 CI 中执行静态检查：
- 零构建、不改变纯 Node ESM 运行方式；
- **新模块必须入清单**：任何新增 `src/*.mjs` 从第一天起必须纳入 `tsconfig.typecheck.json` 且 0 报错；
- **老模块碰哪锁哪**：修改既有核心模块时顺手清理过时 JSDoc 并锁定进清单，只进不出。

---

## 4. 隐私与数据红线

任何 commit / push / npm publish 之前必须满足：
1. **个人记忆永不出仓库**：`memory/`、`memory-*/`、`state/`、`logs/`、`.backups/`、`.reload-work/` 已全部列入 `.gitignore`；仓库内仅保留空骨架 `memory.example/`。
2. **Trace 摘要属隐私数据**：`logs/trace-YYYYMM.jsonl` 的 `inputSummary` 含截断后的真实用户输入（上限 140 字符），严禁作为示例或测试 fixture 提交；测试一律在 `os.tmpdir()` 隔离目录生成合成数据。
3. **源码与文档零个人信息**：不提交未脱敏内部草稿、本机用户名、绝对盘符路径或真实 API Key；本地服务地址仅以 `127.0.0.1` 回环形式出现。

---

## 5. 自动化验证与发布契约

- **CI 门禁**（[`.github/workflows/ci.yml`](../.github/workflows/ci.yml)）：Ubuntu/Windows × Node 22/24 四路矩阵必跑：
  1. `npm run typecheck`（类型门禁）
  2. `node plugin/selftest.mjs`（294 项插件契约自检）
  3. `npm test`（全量单元与架构门禁测试）
  4. `npm run repro`（离线可复现基准校验）
- **发布流水线**（[`.github/workflows/release.yml`](../.github/workflows/release.yml)）：
  - 推送 `v*` tag 后自动校验 `tag === package.json version` → 跑完上述四路验证 → 使用 `NPM_TOKEN` Secret 自动执行 `npm publish --provenance --access public` 并自动创建 GitHub Release。

---

## 6. 真实代码锚点索引

| 关注点 | 锚点文件 |
| :--- | :--- |
| 公开器官系统调用契约（`memory-core/organ` v1.0 + 跨语言 HTTP） | `src/organ.mjs`、`src/organ-http.mjs`、`docs/ORGAN-PROTOCOL-v1.md` |
| 模块结构 / JSDoc 类型契约 / 旁路降级 | `src/trace.mjs` |
| 最小回归测试（`node:test` + `os.tmpdir()` 隔离） | `test/trace.test.mjs` |
| 机械架构门禁（零环 / 分层 / 行数棘轮） | `test/architecture.test.mjs` |
| 类型门禁配置 | `tsconfig.typecheck.json` |
| 编排层埋点接入 | `src/context.mjs` |
| 领域写侧埋点接入 | `src/store.mjs` |
| CLI 回放暴露方式 | `bin/mem.mjs` (`cmdExplain`) |
| 冻结调参验证集 | `eval/tuning-gold-20.json` |
| CI 与自动发布契约 | `.github/workflows/ci.yml`、`.github/workflows/release.yml` |
