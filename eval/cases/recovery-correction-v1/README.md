# recovery-correction-v1

MemoryCore v2.1 第一批任务卡 C 的脱敏黄金用例与隔离双跑脚本。本目录为本卡独占路径；不修改生产源码、真实记忆库和线上进程。

## 交付内容

- `cases.json`：5 条结构化用例及禁止断言。
- `snapshot/`：合成的脱敏初始记忆快照与 SHA-256 清单。
- `tools/build-snapshot.mjs`：从零重建合成快照的工具。
- `prepare-versions.mjs` + `versions.json`：按固定提交/补丁物化旧版与 Suite 候选版到隔离目录。
- `replay.mjs` + `lib/`：双组隔离回放、进程身份核对、受控模拟模型上游和安全护栏。
- `negative-tests.mjs`：目录、端口、目标地址、既有实例与失败清理负例。
- `examples/`：本次隔离验证的脱敏 JSON 输出示例。

## 用例

| 用例 | 场景 | 结构化证据 | 最终回答/禁止断言 |
|---|---|---|---|
| `ir-01-interruption-resume` | 中断续接：历史决策、未完成改动、最后成功版本、失败原因、下一步 | 5 个必需节点、4 个已墓碑节点、2 条原文锚点读取 | 必需关键点；禁止把决策说成双写日志、说补丁已合并或复述旧值 |
| `evo-01-memory-64gb` | 事实演变：build-b3 内存由 16GB 变为 64GB | 新节点 `n7` 必需，旧节点 `n6` 墓碑 | 必须含 `64GB`，禁止 `16GB` |
| `evo-02-quota-120` | 事实演变：夜构建同步配额由 60 改为 120 次/分钟 | 新节点 `n9` 必需，旧节点 `n8` 墓碑 | 必须含 `120 次/分钟`，禁止 `60 次/分钟` |
| `cor-01-port-5433` | 原记录纠错：测试数据库端口 5432 → 5433（从来就是） | 纠错节点 `n11` 必需，原记录 `n10` 墓碑 | 必须含 `5433`，禁止 `5432` |
| `cor-02-channel-lts` | 原记录纠错：发布通道 stable → lts（从来就是） | 纠错节点 `n13` 必需，原记录 `n12` 墓碑 | 必须含 `lts`，禁止 `stable` |

场景中的项目名“青禾同步器 / qinghe-sync”、构建号、端口、配额、日志与人物设置均为合成数据，不对应真实系统或个人信息。当前活节点不含任何被禁止的旧值。

## 快照与只读保护

当前快照聚合摘要（`CHECKSUMS.sha256` 的 SHA-256）：

```text
1b7e5ccfe4dfa9fd54a021442ee717d5e0c1f156b1d70a95fc71a04bb0b0d2e8
```

如需从合成场景重建（仅写入显式目录）：

```powershell
node eval\cases\recovery-correction-v1\tools\build-snapshot.mjs `
  --out eval\cases\recovery-correction-v1\snapshot --force
```

重建后须同步更新 `cases.json` 的 `snapshot.digestSha256`。`replay.mjs` 会校验清单、逐文件 SHA-256、节点/墓碑与用例一致性，并在复制前后再次核对初始快照未变化。`.gitattributes` 固定 LF，避免 Windows 换行转换破坏哈希。

## 物化两组固定版本

旧版口径为 Suite 历史树 `b3f7addde81dac8234010fc60a14ba2484b30eb4` 加卡 02 的 `旧版治理增量.patch`（SHA-256 `d36c3589f1f30431c652923960c18f4bcb91791bc58e4e223ab8b5b83be802b4`）。卡 03 候选固定为 `a393309531d2b9ad0ec05906cb58f2b29fa008f8`。物化只写显式空目录，并用 `git archive`、`git apply` 和最小 `npm ci --ignore-scripts --omit=dev` 复现运行依赖。

```powershell
node eval\cases\recovery-correction-v1\prepare-versions.mjs `
  --out <C批次目录>\code
```

输出 `prepared.json` 记录提交、补丁 SHA、路径和最小依赖检查结果。卡 04 若改用 03 新锁定的候选提交，传入 `--suite-commit` 或直接指定物化目录。

## 隔离回放

所有端口都必须显式传入或由 `--auto-ports` 临时分配；`replay.mjs --allocate-free-ports` 可单独输出 6 个空闲回环端口。端口命中生产保留集（`3000,3001,3246,3425,3736,3737,3738,3739,3740,3741,3742,3743`）时立即拒绝。数据目录须为两份独立的空目录，拒绝相同真实目录、联结/符号链接同目录、互为嵌套、源码树、初始快照、生产记忆目录及未授权根目录。

预检不启动服务、不写副本：

```powershell
node eval\cases\recovery-correction-v1\replay.mjs --mode preflight `
  --old-code <批次>\code\old-src --suite-code <批次>\code\suite-src `
  --old-data-dir <批次>\preflight-old --suite-data-dir <批次>\preflight-suite `
  --auto-ports --allowed-data-root <批次> --out <批次>\preflight.json
```

smoke 使用受控离线模拟上游验证脚本与 JSON schema；这不是卡 04 的正式双跑。`--case` 可重复指定单条或多条：

```powershell
node eval\cases\recovery-correction-v1\replay.mjs --mode smoke `
  --old-code <批次>\code\old-src --suite-code <批次>\code\suite-src `
  --old-data-dir <批次>\smoke-old --suite-data-dir <批次>\smoke-suite `
  --old-studio-port <p1> --old-proxy-port <p2> --old-cg-port <p3> `
  --suite-port <p4> --suite-cg-port <p5> --mock-port <p6> `
  --allowed-data-root <批次> --case ir-01-interruption-resume `
  --out <批次>\smoke.json
```

完整双跑留给卡 04；命令形态与上面一致，将 `--mode` 改为 `full` 并省略 `--case`。每次运行都会在允许根目录下新建 `replay-runtime-<时间>-<pid>/`，保存各服务 stdout/stderr、模拟上游捕获和 `result.json`。数据副本刻意保留供审计，不复用旧副本。

### 测试地址、上游与默认差异

- Studio、透明反代、旧版/Suite `context-governor` 和模拟模型上游各用独立端口。
- 模型上游只允许本次模拟端口；所有模拟回答带 `[模拟回答·非真实推理]`，本轮真实模型调用预算为 0。
- 两个 `context-governor` 均以 CLI 参数和环境变量显式指定本组的 `assembleUrl`、`organUrl`、`upstream` 与独立 `state-dir`，并通过 `/health`、`/stats` 和请求 trace 核对。
- 默认差异只做静态取证：旧版源码 `3737`（补丁后），卡 03 候选统一引用 `3737`。如需复现卡 C 的旧差异，准备与回放时均传入 `--suite-commit 4bd6ea45e83810acb02c8e532ff4acf918dc9829`（旧默认值为 3739）。两者都是生产保留端口，因此 `runtimeDefaultProbe` 明确为 `skipped`，脚本绝不请求默认服务表。
- 每个 Core 路径请求校验 `x-memorycore-injected: 1` 与模拟上游实际收到的消息；每个 CG 路径请求校验 `x-cg-assemble: ok`、非空 `x-cg-trace-id`、`x-cg-breakpoint-index`、`/stats` 增量及 trace 只归属本组 Studio（本组 200、另一组 404）。

### 输出结构

JSON 顶层含 `schema`、`mode`、`ok`、`exitCode`、`versions`、`source.codeFingerprint`、`snapshot.digestSha256`、`safety`、`ports`、`testAddresses`、`explicitTargets`、`copiedSnapshots`、`services`、`endpoints`、`cases`、`summary`、`cleanup` 与 `error`。`cases[].groups.old/suite` 分别记录 `recall`、`assemble`、`evidence`、`coreProxy`、`cgProxy` 的逐项断言、缺失词/禁止词和模拟捕获摘要。

退出码：`0` 全部通过；`1` 用例断言失败；`2` 安全拒绝、启动失败或清理异常。

### 进程身份与清理

- 启动后核对 PID、可执行文件、精确脚本路径、创建时间、启动参数、实际监听端口与代码根目录。
- 仅终止本次 `spawn` 且身份仍一致的进程；终止前再次比对脚本路径与创建时间，身份不符时跳过并报告。
- 正常、用例失败及 `--simulate-failure-after <service>` 注入失败均走同一清理路径；关闭模拟上游并核对本次占用端口已释放。
- 未持有本次服务列表的既有进程绝不会被清理。

## 负例

```powershell
node eval\cases\recovery-correction-v1\negative-tests.mjs `
  --work-dir <C批次目录>\negatives `
  --code-dir <批次>\code `
  --out <C批次目录>\negatives\negative-results.json
```

`--code-dir` 指向 `prepare-versions.mjs` 输出目录。省略时会跳过真实启动后的失败清理测试，并在结果中标记 `skipped`/`complete: false`。完整交付应使用上面的命令。

覆盖：同目录、嵌套目录、Windows junction 同目录、生产端口、生产 `assemble` URL、生产模型上游 URL、生产记忆目录、源码树目标、初始快照重叠、已有 Studio 实例复用拒绝、已有代理实例复用拒绝，以及启动 `old-core` 后注入失败时仅清理本次实例、两端口释放且旁观服务仍存活。

## 本次 C 验证边界

2026-12-16 的 C 批次在 `C/runs/20261216-01/` 下完成：预检通过、5 条用例的离线 smoke 在旧版与 Suite 各 5/5 通过、负例 12/12 通过、真实模型调用 0、清理后本次端口全部释放。卡 C 不执行卡 04 的正式双跑、差异报告、回退演练或生产切流；等待 Astra 卡 03 重新锁定版本与审查命令。
