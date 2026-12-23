# MemoryCore

[![CI](https://github.com/Hatsuki009/memory-core/actions/workflows/ci.yml/badge.svg)](https://github.com/Hatsuki009/memory-core/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/memory-core)](https://www.npmjs.com/package/memory-core)
[![Release](https://img.shields.io/github/v/release/Hatsuki009/memory-core)](https://github.com/Hatsuki009/memory-core/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-amber.svg)](./LICENSE)

**中文** | [English](./README.en.md)

> **生态导航**：本仓库为 **MemoryCore 纯记忆内核底座**（MCP + Bento Studio + Organ v1.0 SDK + 物理独立隔离记忆空间）。如果你需要开箱即用的全家桶套件（整合 `MemoryCore` + `ModelHub` 网关 + `Context-Governor` + `Strategy-Router` + 多 Bot `Channel-Organ` 与无黑窗静默运维），请前往 **[Hatsuki009/MemoryCore-Suite](https://github.com/Hatsuki009/MemoryCore-Suite)**。

#本句由发布者本人标注：12月2日之前的工作99%均由deepseek v4.1 flash进行，2日以后采取gemini 4 neon统筹及发布，本人只负责整体思路及修改方向。另一个项目modelhub为本项目的附属品，不一定好用，但自己玩玩应该够了。其余内容均由AI完成。

面向长期陪伴与自主演进的 **「可审计机械生命记忆核」**——单机、纯文件可 git 的长期记忆系统。给一个长期跑着的 AI 助手用：**它写，它后来自个儿搜**。

Node 18+。整个库就是几个 `.jsonl` 加几个 `.md`，`grep` 得动、`diff` 看得懂、`git` 提得走。
换模型、换壳、换工具，记忆与灵魂仍是同一份 —— **换脑不换魂，搬家不死档**。

## ⚡ 30 秒公众一键安装与启动

已正式发布至 npm（[`memory-core`](https://www.npmjs.com/package/memory-core)），无需数据库、无需改客户端代码，Node.js 18+ 任选一种方式即可开箱：

```bash
# 3 秒零 Key 体验「防幻觉实锤」演示（跑在临时目录，用完即删，不污染本机）：
npx memory-core demo

# 方式一：免安装，30 秒直接启动（Studio 3737 + 透明反代 3739，数据落盘 ~/.memory-core/memory）
npx memory-core

# 方式二：全局安装（注册 memory-core / mem / mem-ui / mem-proxy / mem-mcp 五个命令）
npm install -g memory-core
memory-core

# 方式三：给 Claude Code / Cursor / Windsurf / Cline 一键写入 MCP 配置
npx memory-core connect claude --write
```

- 打开浏览器中枢：`http://127.0.0.1:3737/`
- 接入任意 OpenAI 兼容客户端（Cherry Studio / ChatBox / OpenWebUI 等）：将 Base URL 改为 `http://127.0.0.1:3739/v1`，原 API Key 与模型名照旧即可。

### 🖼️ 实机界面预览（Bento 中枢 & 运行时 Trace 回放）

| Bento 中枢控制台（角色/模型 0 Token 热切） | 运行时结构化 Trace 回放（全链路耗时与平面归因） |
| :---: | :---: |
| ![Bento Studio Hub](./docs/assets/studio-hub.png) | ![Runtime Trace Replay](./docs/assets/studio-trace.png) |

> **分支、版本、架构与演进**：`main` 为稳定发版分支，`dev` 为实验开发分支；完整演进见 **[CHANGELOG.md](./CHANGELOG.md)**，项目宪法与路线见 **[docs/PROJECT-EVOLUTION.md](./docs/PROJECT-EVOLUTION.md)**，架构基线与门禁见 **[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)**；外部第三方可用 `npm run repro` 一键离线验证核心基准与契约，欢迎通过 **[CONTRIBUTING.md](./CONTRIBUTING.md)** 提交 Issue 或 PR。

### 🧩 作为「基础核心」接入外部器官（`memory-core/organ` v1.0 冻结契约）

如果你在开发独立的上层器官（感知 / 情感 / 决策 / 关系），无需遍历 `nodes.jsonl` 或导入内部文件，直接通过进程内 ESM SDK 或跨语言本地 HTTP API（`/api/v1/organ/*`，完整规范见 **[docs/ORGAN-PROTOCOL-v1.md](./docs/ORGAN-PROTOCOL-v1.md)**，含 Node / Python 接入示例 [examples/](./examples/)）对接：

```js
import { openMemoryOrgan } from 'memory-core/organ';

const organ = openMemoryOrgan('./memory');
// 决策器官一行取证：最近 7 天与实体相关、置信度 >= 0.25、按时间倒序、强制展开 EVIDENCE 原文
const res = organ.recall('Apollo-9 故障排查', {
  since: '7d',
  minScore: 0.25,
  orderBy: 'time_desc',
  fidelity: 'verbatim',
});
// 显著性机制归内核、策略归外设：只追加标注 salience 温和影响后续召回排序并保护核心记忆
organ.setSalience(res.items[0].id, 'core', { organ: 'amygdala', note: '关键故障结论' });
```

## 三个核心能力（记住 · 想起 · 养成）

1. **记住（可审计 · 零黑盒）**：所有长期事实与原话落盘本机纯文件（`.jsonl` + `.md`），写侧保留决策审计日志与精确行号锚点，随时可 `git` 备份或一键回滚。
2. **想起（省 95% Token · 原话可下钻）**：默认 0 云端 Token 词法检索，可选本机 `bge-m3` 混合融合（LoCoMo 全量 1,536 题 **78.91%**）；日常只注精炼要点，追问原话时自动沿锚点下钻 `raw/` 原文。
3. **养成（多角色隔离 · 夜间自洁）**：超长角色卡一键三层无损拆分，聊天内 0 Token `/persona` `/model` `/skill` 热切，夜间自动整理待确认建议与成长年轮。

## 五个入口（任意平台与外部器官 1 分钟无感接入）

| 入口 | 是什么 | 怎么起 |
|---|---|---|
| **`memory-core/organ`** | **冻结器官系统调用契约（`v1.0`）**：进程内 ESM SDK + 跨语言本地 HTTP API（`/api/v1/organ/*`），含时间窗/置信度/排序/三档保真度下钻、只追加 `salience` 显著性机制与事件订阅（见 [ORGAN-PROTOCOL-v1.md](./docs/ORGAN-PROTOCOL-v1.md)） | `import { openMemoryOrgan } from 'memory-core/organ'` |
| **`mem-mcp`** | **MCP server**（10 工具：检索、写入、原话反查、习惯、专业技能、会话开关 + 服务端角色硬锁）。一键接入并可 `--check` 实测握手 | `node bin/mem.mjs connect claude --write` |
| **`mem-proxy`** | **透明 OpenAI 反代**（非流式/SSE 流式 + 路径硬隔离 + `/persona`、`/model`、`/skill` 0 Token 会话级热切 + 精确行号原话溯源）。Key 零落盘 | `node bin/mem-proxy.mjs --upstream https://api.deepseek.com/v1` |
| **`mem`** | **CLI**：检索、写入、诊断、运行时 Trace 回放（`explain --traces/--trace`）、夜间整理（`sleep`）、习惯（`habit`）、专业技能（`skill`）、超长角色拆卡（`import-card`）、LoRA 导出与一键快照 | `node bin/mem.mjs search --dir ./memory "denoise 调多少"` |
| **`mem-ui`** | **Bento Studio 中枢控制台**（默认伴随拉起透明反代 `3739`，三套主题一键切换）：一屏热切角色 / 会话模型 / 采集与注入开关 / 习惯层，内置拖拽 0 Token 拆卡、运行时 Trace 回放、夜间整理、成长年轮与一键快照回滚 | `node bin/mem-ui.mjs --dir ./memory` |

五者读写同一份 `<memoryRoot>` 正本，没有第二份状态。`mem-proxy` 与 Studio 均默认仅绑定 `127.0.0.1` 环回口，不对外暴露。

> **移动远程控制台**：Studio `3737` 提供 `/m` Mobile-First PWA，可在 `/ops` 生成一次性配对码后远程查看会话思考流、发送指令、中止任务、审批 DSH 工具调用并切换三档记忆模式。默认仍只允许回环；HTTPS 隧道与内网开发开关见 [REMOTE-PROTOCOL-v1.md](./docs/REMOTE-PROTOCOL-v1.md)。

> **Codex Responses API 适配器**：如需在 Codex 中保留 OpenAI Responses API 并支持 `/persona` 零 Token 拦截与一键配置/自检/回滚，参见内置适配器 **[adapters/codex-memorycore-adapter/](./adapters/codex-memorycore-adapter/README.md)**（默认监听 `127.0.0.1:3741`，附带 `setup-codex-config.ps1`、`check-adapter.ps1` 与 `config.example.toml`）。

```bash
node bin/mem.mjs onboard --src ~/.dsh/sessions --dir ./memory   # 从你的会话建库
node bin/mem.mjs search --dir ./memory "denoise 调多少"
node bin/mem.mjs inject --dir ./memory "denoise 调多少"
```

`search` 给你带分数的候选；`inject` 给你一段能直接拼进 prompt 的中文记忆块（任务卡在块首），并把这次注入记进日志。

## 🧩 四器官开源生态矩阵（Modular Organ Ecosystem）

`memory-core` 定位为**基础记忆核心（海马体）**，刻意不吞并上层策略；所有独立器官均通过公开冻结契约 `memory-core/organ` v1.0 或 `/api/v1/organ/*` 零耦合协作：

| 器官 / 配套项目 | 角色定位 | 核心能力 | GitHub 仓库 |
| :--- | :--- | :--- | :--- |
| **`memory-core`**（本仓库） | 海马体内核 | 长期记忆、原话行号溯源、`salience` 显著性、睡眠 `stable` 晋升、`init` 向导 | [Hatsuki009/memory-core](https://github.com/Hatsuki009/memory-core) |
| **`context-governor`** | 前额叶治理层 | 静态前缀锁死保 KV Cache、滑动短窗、工具输出去噪去重、硬 Token 预算三级兜底、MCP 工作记忆 | [Hatsuki009/context-governor](https://github.com/Hatsuki009/context-governor) |
| **`affect-organ`** | 杏仁核外设 | 独立只追加情感与关系轨迹、自动筛选写回 `salience`、输出极简心境块 | [Hatsuki009/affect-organ](https://github.com/Hatsuki009/affect-organ) |
| **`corpus-organ`** | 外置知识资料库 | 文献物理隔离、三档参与粒度（`exclude`/`summary`/`full`）、默认休眠零污染、带行号引用 | [Hatsuki009/corpus-organ](https://github.com/Hatsuki009/corpus-organ) |
| **`ModelHub`** | 本地模型统一网关 | 多上游别名路由与故障自动降级（与记忆核仅经标准 HTTP 解耦） | [Hatsuki009/ModelHub](https://github.com/Hatsuki009/ModelHub) |

## 它解决什么

社区里对「给模型加记忆」的抱怨，翻来覆去就这四条。逐条对着看：

| 抱怨 | 这里怎么办的 |
|---|---|
| **污染上下文** —— 一轮塞三十条，全是废话 | **按需检索**，不是按习惯注入。预算还随上下文占用率分档收缩（`--context-ratio`） |
| **靠向量瞎猜** —— 给了一条错的，不如不给 | **可解释的词法闸门**：BM25 + 主题过滤。分数怎么算的、某条为什么没召回，`mem explain` 逐项摊开给你看 |
| **换模型就断档** —— 记忆绑死在某个框架或某个向量库里 | **纯文件**：`.jsonl` + `.md`。`git` 提得走、`diff` 看得懂、`grep` 搜得到。换什么模型都读同一份库 |
| **记脏了没法撤** —— 写错一条，越用越脏 | **只追加 + 墓碑**：改一条记忆 = 写新的 + 一条墓碑，不原地改。Studio 里**一键快照 / 回滚** |

## 它是什么，不是什么

**是**：机械生命的 **「基础核心」（海马体式记忆器官 / 操作系统内核类比）**——不是发号施令的中心，更不是全脑，而是其他上层器官（感知 / 情感 / 决策 / 关系）默认依赖的稳定记忆地基（ESSENCE ↔ EVIDENCE 双平面架构 + 冻结 `memory-core/organ` v1.0 系统调用契约）：
- **ESSENCE 平面**（`nodes.jsonl`）：倒排索引 + BM25F-lite（英文词干 + CJK 2-gram + tags 2x 加权）+ 波动性感知时序打分（`stable` / `normal` / `volatile`）+ 可选本地 `bge-m3` RRF 混合融合 + 证据胶囊（`evidence`）与精确行号锚点（`evidenceRefs[]`）；
- **EVIDENCE 平面**（`raw/` 与单角色物理隔离 `personas/<id>/raw/`）：只归档不嵌入；日常聊天 0 额外开销，当追问「原话 / 当时怎么说 / 精确数值」时**自动沿锚点按需下钻**捞取邻轮原文（旧 `raw/` 清理后优雅降级不报错）；
- **免疫与睡眠自洁（P14 / P15）**：写侧决策审计流水（`logs/write-YYYYMM.jsonl`）+ 30 天零引用僵尸体检切除 + 无溯源自动蒸馏孤儿隔离 + 0 Token 睡眠反刍（`review/sleep-YYYYMMDD.json` 待人眼确认，绝不静默篡改主库）。

**不是**：云端黑盒向量库或臃肿的全能 Agent 编排框架。零数据库依赖，不绑死任何厂商或网关；默认纯词法 0 Token 即可运行，配本地小模型即可解锁 RRF 混合召回。

设计上最反直觉的一条：**搜不到的时候它返回空，不返回"最像的几条"**。宁可这次不给，也不给一条错定的。

## 证据：自己跑，别信嘴说

「我们有记忆」这句话没有信息量。仓库里带两个能自己跑的**评测**，离线那一档不用 key、不联网：

| 脚本 | 量的是什么 | 离线怎么跑 |
|---|---|---|
| `eval/locomo-adapter.mjs` | **LoCoMo** 公开集上的 **Recall@K**：事实层与原文层各自能不能把证据捞进 Top-K，外加对抗题（本来就无答案的题）的**弃答率** | `node eval/locomo-adapter.mjs --sample --json` |
| `eval/run-persona-blind.mjs` | **人设盲评**：同一批探针，注入记忆 / 不注入记忆各出一份答案，混洗去标签后交人打分 | `node eval/run-persona-blind.mjs --dry-run --json` |
| `eval/bench-multidim.mjs` | **多维离线回归**：关键事实 / 显式年份 / 状态变更召回、`stable_prefix` 跨轮字节级一致性、1 基 `cache_breakpoint_at`、Token 近似开销与保真预算优雅降级 | `npm run bench:multidim` |

想看真数就把全量数据集拉下来，自己跑一遍：

```bash
node eval/locomo-adapter.mjs --download      # 拉 LoCoMo 全量到 eval/datasets/（已 gitignore）
node eval/locomo-adapter.mjs --file eval/datasets/locomo10.json --json
```

**多基准实测基线**（2026-12-07 实测，所有脚本均在 `eval/` 目录可一键复现，完整分项消融明细见 **[eval/BENCHMARKS.md](./eval/BENCHMARKS.md)**）：

| 基准集 | 规模与语言 | 检索层原生实测（`K=5`） | 本地延迟 |
|---|---|---|---|
| **ACL LoCoMo** (`locomo10.json`) | 英文 · 10 段超长对话（1,536 可答题） | Baseline `57.29%` → 零向量（词干 + 2-turn + P10 桥接）**67.90% (+10.61pt)** → + 本机 `bge-m3` RRF 混合融合 **78.91% (+21.62pt)**（时间类 82.24%，单跳 82.76%，0 云端 Token） | ~13 ms（零向量） |
| **ICLR 2025 LongMemEval_S** | 英文 · 500 题（均 47.7 会话 / 115k tokens） | Session 级严格全证据 **Recall@5 = 85.69%**（nDCG@5 **0.8406**）；Round 级 **68.95%**（nDCG@5 **0.6270**） | ~48 ms |
| **CLongEval LCvMem** (`small.jsonl`) | **中文** · 358 题（均 15,205 字长对话） | Round 级 **Recall@5 = 67.04%**（Recall@10 **72.07%**，MRR **0.4485**）；原文压缩 **96.61%**（仅注 515 字） | **6.3 ms** |

**同模型 4 路端到端 QA 实测**（`eval/e2e-qa-benchmark.mjs`，同一模型 `deepseek-v4.1-flash`，零向量 Top-5 注入 vs 普通滑动窗口 vs 全量硬塞）：

- **中文长对话（CLongEval `≥8K` 字，25 题）**：裸模型 `0%` → 滑动窗口 20 轮 `0%`（1,271 tok）→ **`memorycore-top5` `72.0%`（仅 391 tok，比全量硬塞 9,049 tok 省 95.68%）** → 全量硬塞 `100%`
- **英文跨会话（LoCoMo，25 题，2026-12-07 新版复测）**：裸模型 `4%` → 滑动窗口 20 轮 `8%`（995 tok）→ 旧版单句词法 `40.0%`（310 tok）→ 全量硬塞 `52.0%`（13,365 tok）→ **新版（2-turn + 邻轮原话展开，零向量 18.9 ms）`64.0%`（16/25，995 tok，比旧版 +24.0pt、反超全量硬塞 +12.0pt 且省 92.55% Token）**
- **超长角色卡（21,800 字）三层拆卡 + `mem-proxy` 反代 A/B 实测（16 题匿名盲评，同模型 `deepseek-v4.1-flash`）**：
  - 总输入 Token 从 `236,241`（均 14,765/轮）降至 `16,096`（均 1,006/轮），**输入直降 93.19%**；即便把 DeepSeek 90% 折扣 Prefix Cache 算满连续 16 轮，仍**净省 63.69%** 费用；
  - 匿名盲评 **11 胜 · 3 平 · 2 负**（专项细则命中 **5.00/5.00** vs 整卡 `4.19/5.00`；破功次数 **0 次** vs 整卡 2 次）。

### 多维离线回归基线（`multidim-v1`，2026-12-14 实测）

合成小样本，只验证确定性回归，不替代 LoCoMo / LongMemEval / CLongEval 公开集结论；Token 为内核 `estimateUnits` 近似口径，不是特定模型 tokenizer 的精确计数。耗时受机器负载影响，准确率、切点、内容哈希与预算降级结果可重复。

| 维度 | 实测值 |
|---|---:|
| 合成语料 / 召回用例 | 13 条 / 6 题，**6/6（100%）**（关键事实 3/3、显式年份 2/2、状态变更 1/1） |
| `stable_prefix` 跨轮一致性与 1 基切点 | 两轮字节级一致，`cache_breakpoint_at = 5`，UTF-8 **310 bytes**，SHA-256 `c8003a…43ab07` |
| 平均注入开销 | 180 字符 / 89 估算 Token（稳定前缀） |
| 空结果降级 | `ok: true`、空 `content`、`cache_breakpoint_at: 0`、`decisions: []` |
| 保真预算降级 | 优雅降级率 `1.0`：`verbatim` 2 条证据锚点 → `balanced` 1 条 → `essence` 0 条 |
| 本地组装耗时 | 12 样本：中位 `2.0 ms`、P95 `2.6 ms` |

一键复现：`npm run bench:multidim`。
- *说明*：`--sample` / `--dry-run` 仅作离线功能自检不作基准引用；下载的数据集与结果默认落盘 `.gitignore` 忽略的 `eval/datasets/` 与 `eval/results/`。

## 1 分钟把超长角色卡省 90% Token（`import-card` + `/persona` 热切）

几千到两万字的超长角色卡直接硬塞系统提示既烧钱又容易注意力漂移。两条命令无损拆入三层（`≤900 字` 永久档 + 言行示范 + 按话题 BM25 召回的原子细则）：

```bash
# 1. 一键拆进独立隔离角色（支持 Markdown / TXT / JSON / SillyTavern 卡片；默认纯本地零费用，也可加 --upstream/--model 让大模型精拆）
node bin/mem.mjs import-card ./my-20k-card.md --persona my-role --name "我的角色"

# 2. 启动透明反代，把客户端 Base URL 改为 http://127.0.0.1:3739/v1（Key 与模型名照旧）
node bin/mem-proxy.mjs --upstream https://api.deepseek.com/v1 --port 3739 --persona my-role
```

接入反代后，在**任意聊天客户端对话框**直接发指令即可 **0 Token 本地热切换角色或模型**（不发上游、兼容 SSE 流式、重启反代仍记住）：
- `/persona` / `/persona <id>` / `/persona reset` —— 查看、瞬间切换或恢复缺省角色（独立隔离角色绝不串入默认库任务卡与跨会话记录）
- `/model` / `/model list [关键词]` / `/model <模型ID>` / `/model reset` —— 实时同步上游 `/v1/models`，为当前会话独立切换或重置路由模型（网关无关，任意 OpenAI 兼容上游通用）
- `/skill` / `/skill <id>` / `/skill off` —— 按需热挂载 / 卸载专业技能皮层

## 两层记忆

2026-11-28 加的。事实和叙事分开存，因为问法不同：

| 层 | 文件 | 一条多长 | 回答什么 | 怎么查 |
|---|---|---|---|---|
| **事实层** | `nodes/nodes.jsonl` | 约 100 字 | 「参数是多少」「路径在哪」 | BM25 |
| **叙事层** | `narrative/nodes-narrative.jsonl` | 约 200 字 | 「我们那天做到哪了」「怎么回事」 | BM25 + 时间轴 |

**为什么要分**：实测拿 103 条真实提问去事实库里找答案，**0 条能对上**。因为真实提问多半问"当时状态怎么样"，事实库存的是"长期知识"，两者本就不重叠。

叙事层不常驻。只有问题里出现叙事词（`那天`/`之前`/`怎么回事`/`后来`…）时才去查，避免挤占上下文。

## 命令

| 命令 | 干什么 |
|---|---|
| **`onboard --src <会话目录> [--dir PATH] [--days N]`** | **从你自己的会话建私有库**（见下节） |
| **`import-card <文件> --persona <id> [--name <名>]`** | **超长角色卡一键三层无损导入**（永久档 + 言行示范 + 原子细则，默认独立隔离） |
| **`connect <客户端> [--write]` / `connect --check`** | **一键接入 MCP 客户端**（claude/cursor/windsurf/cline/claude-code）并实测握手 |
| **`export-md [--out <目录>] [--persona <id>]`** | **只读导出 Obsidian Markdown 视图**（带 `[[双链]]`，正本一字不动） |
| `init [--dir PATH] [--force]` | 建空库（从 `memory.example/` 拷骨架） |
| `write [--kind work\|life\|style\|skill] [--tags a,b] [--weight 0.8] [--source STR] [--supersedes ID] [--force-merge] [--force] [--] <text>` | 写一条记忆 |
| `search <query> [--k 8] [--json]` | 检索，带分数 |
| `inject <query> [--max-chars 1000] [--max-items 8] [--no-task] [--context-ratio 0..1]` | 出注入块（任务卡在块首，写注入日志）；`--context-ratio` 让预算随上下文占用率变小 |
| `explain <query> --id <nodeId> [--k 8] [--json]` | 说清某条记忆**为什么（没）被召回**：切词、词法分、各分项算式、排名、结论 |
| `usegate [--list] [--json] [--min N]` | 使用证据：注入过几次、被引用过几次、哪些从没被引用 |
| `layers hot` / `layers demote --ids n0100,n0200` / `layers cold [--month 202611]` | 热/冷分层：看热层、把条目挪进冷层（只搬位置，节点仍在库里）、列某月冷层 |
| `read-task` / `task set --goal T --step S --next N [--block E] [--pitfall P]` | 任务卡读 / 写 |
| `stat` | 各层条数、体积、最后写入、下一个 id |
| `doctor [--fix]` | 体检五项 |
| `config` / `reindex` / `archive` / `eval` | 配置 / 重建索引 / 归档死行 / 合成语料评测 |
| `--version` / `--help` | 自报家门 |

三个运维命令的分工：**`search` 自己会收敛**（重放到一定量就把索引原子落盘），`reindex` 是你想手动压一次才用，`archive` 让节点文件不无限长（只搬**已死且够老**的行，文本一字不改）。

`eval` 跑的是**造的**语料，不是你的记忆，也不读库目录。用处只有一个：改了分词或打分后看有没有塌。**别拿它调阈值** —— 合成集上调出来的数只适合合成集。阈值只认真实标注的查询。

任务卡是唯一靠纪律而不是算法的一环：`mem task set` 写 `work/current-task.md`，`inject` 每轮把它五行摘要拼在块首（独立预算，不占 8 条 / 1000 字）。超过 24 小时没更新会带一行 `[可能过期，最后更新 MM-DD]` —— **仍然注入**，因为丢掉整张卡是失忆，标注过期只是"知道自己可能记错"。新建的库不会替你造卡。

### 上下文快满时少塞一点（`--context-ratio`）

```bash
mem inject "denoise 参数" --context-ratio 0.7
```

注入预算是**动态**的：`inject.budgetTiers` 是张分档表（默认 `0→满额 / 0.65→半额 / 0.85→300 字`），占用率越高给得越少。理由很直接：上下文已经九成满还塞 1000 字，模型要么压缩掉旧历史、要么把这次注入也压掉，两头都是白花检索的钱。

三条要知道的：
- **不传 = 0 = 满额**，行为和加这个功能之前逐字节一致。核不知道上下文占用率，那个数只有桥接那边看得到，得由它传进来。
- 单位是**字**不是 token。抄别人的 512 token 会得到「紧档 512 > 半额档 500」的反向激励，所以配置层会直接拒绝"越紧给得越多"的表。
- 显式 `--max-chars` 压过动态预算：人写下的数字是命令，动态预算是建议。

### 热层 / 冷层（`layers`）

```
work/hot.md                  这几条每轮都在眼前（markdown：能 git diff、能 grep）
cold/YYYY-MM/YYYY-MM-DD.md   搬下来的，按天一个文件
```

```bash
mem layers hot                              # 看热层（超限按整行截，不砍半个句子）
mem layers demote --ids n0032 --dry-run     # 先看会搬什么
mem layers demote --ids n0032               # 真搬
mem layers cold --month 202611              # 列某月冷层
```

**这一层只搬位置，不淘汰**：下沉的条目还在 `nodes.jsonl` 里，检索照样以原来的分数命中，变的只是"每轮是否默认摆到眼前"。所以 `demote` 不会让你的记忆消失，放心挪。

现在**没有**自动下沉。判据应该是「注入过很多次、被引用过 0 次」——那是 `usegate` 的数据。在那之前任何"自动挑该沉下去的"都只能退回按时间/按分数猜，而按分数猜正是检索本来就在做的事，拿同源信号决策不会有新信息。

### 调参时问「它为什么没被召回」（`explain`）

```bash
mem explain "denoise 参数" --id n0128
```

结论那句话先回答「为什么」，再摊证据（切词表 / bm25 的 k1·b / 每一项的算式和数值 / 全库排名 / 前 K 是什么）。它分五种情况，措辞刻意不同 —— 因为**下一步该动的东西不同**：

| 结论 | 意思 | 该动什么 |
|---|---|---|
| 一个词都没命中 | 压根没进候选集 | 改词、补别名。**调阈值不会有任何变化** |
| 主题闸门筛掉 / 整轮判死 | 命中了，但没命中主题词（或查询里有库里没有的标识） | 看 `gate` 那段；这是防假阳性的，别急着关 |
| 分数没过下限 | 证据不够 | `minScoreLexical` |
| 整轮判 low | 头部与噪声尾部分不开 | `noiseMargin` / `strongScore` |
| 排在前 K 之外 | 分够了，被别人压过 | `topK`，或者接受它 |

它是**只读**的：不改 items、不写盘、不影响检索。而且它重算完之后会真跑一次 `retrieve()` 逐项对账，不一致就在输出第一行打 `⚠ 自检失败` —— 改了 `retrieve.mjs` 忘了同步 `explain.mjs` 会被抓出来，不会静默给出过期数字。

### 「检索对了」不等于「用上了」（`usegate`）

```bash
mem usegate          # 统计摘要
mem usegate --list   # 注入过、但一次都没被引用过的 id（按注入次数降序）
```

每次 `inject` 真的注入非空记忆时会往 `logs/usegate-YYYYMM.jsonl` 追加一行 `inject`；后来某条被引用时由适配器调 `markReferenced(root, refId, usedIds)` 补一行 `referenced`。

两条读法上的陷阱，写在代码里也写在这里：

- **「没被引用」≠「没用」**。模型可能读完了、用上了，只是没显式回指。`neverReferenced` 是**嫌疑名单**，不是判决 —— 拿它去 `archive` 之前得人看一眼。
- 今天注入的还没到被引用的窗口，所以这份名单天然偏向老记忆。判据要配「注入次数」：注入过 8 次还没一次引用，比注入过 1 次有说服力得多（所以排序按次数，不按 id）。

这份日志是**旁路观测**：写失败一律静默（`MEMORYCORE_USEGATE_DEBUG=1` 时才吐 stderr），日志坏了绝不挡住注入。注入空集的轮次不写 —— 分母只算「真摆到模型眼前的」，否则被引用比例永远上不去。要查「这轮为什么没注入」看 `inject-*.jsonl`，那边每轮一条不少。

## 从你的会话建库（`onboard`）

不预置任何示例数据。你自己的会话就是原料。

```bash
mem onboard --src ~/.dsh/sessions --dir ./memory --days 30
```

四步：

```
[1/4] 扫会话 → CIF      2692 条消息 / 71 个会话 / 11-02 ~ 11-28
[2/4] 建库骨架
[3/4] 从会话生成叙事    59 条（跳过 4 个自动化会话）
[4/4] 建自召回基线      Top-1 87.9%  Top-5 100.0%
```

**这一步不需要模型**：只做「解析会话 → 转中间格式 → 建叙事 → 建基线」。

**抽「事实」需要模型**，这里刻意不做 —— 每个人的 key、模型、预算都不同，不该替他们决定。接法：

1. 读 `memory/cif/conversations.jsonl`（干净的对话，见下节）
2. 用 `memory-extract` 的 prompt 让模型抽事实
3. `mem write` 写进库

**`onboard` 产出的叙事质量是及格线，不是终版。** 三个已知局限写在 `src/onboard.mjs` 顶部：时间倒挂（跨天会话）、混机器内容（机器人 Inbox、工具 JSON）、"结论"只是"最像结论的那条"。它的定位是**让你几分钟内看到"我的库长什么样、能搜出东西"**，真要高质量叙事还得用模型过一遍。

## 会话中间格式（CIF）

抽记忆的代码只认 CIF，不认任何平台的原始格式。规格见 [docs/CIF-会话中间格式.md](docs/CIF-会话中间格式.md)。

```json
{"role":"user","text":"...","time":"2026-11-02T14:53:00+08:00","session":"session-xxx","cwd":"...","origin":"user"}
```

现在只有一个转换器：

| 平台 | 脚本 | 状态 |
|---|---|---|
| DSH（DeepSeek Harness） | `tools/cif-from-dsh.mjs` | ✅ |
| Claude Code / Codex / 其他 | — | 未实现 |

要支持新平台，只需再写一个「原始 → CIF」的转换器，核心代码不动。转换器负责所有脏活：解压、丢系统注入、丢工具调用、时间统一时区。

**过滤器写在转换器里而不是核心代码里**，因为每个平台的注入格式都不同，核心代码不该知道那些细节。

## 基线（改东西之前先跑一遍）

三套，可信度不同，别混着看：

| 层 | 命令 | 规模 | 当前 |
|---|---|---|---|
| **L2 自召回** | `tools/derive-baseline.mjs` | 1102 条 | Top-1 **82.8%** |
| **L3 变体** | `tools/measure-expanded.mjs` | 1820 条 | Top-1 74.1%（mixed 类 87.3%） |
| **L1 真人标注** | `tools/baseline-live.mjs satOn` | 21 条 | 15/21 |

**使用规矩**：任何改动，先看 L2 有没有跌 → 再看 L3-mixed → 最后才谈 L1。只看 L3 会自欺（它本身有噪声），只看 L1 太贵（要人标）。

试过但做不出来的第四套（「真实提问 × 自动判定答案」）的结论也记在 `tools/baseline-guide.mjs` 里 —— **那条路走不通，别再试**。

## v1.3 新能力一览（证据胶囊 + 波动性时序打分 + RRF 混合融合）

- **证据胶囊（`evidence`）+ 认知谱系锚点（`rawRef` / `supersedes`）**：写入与自动/手动蒸馏时顺手留存触发事实的 1–2 句原话胶囊（≤180 字）与原文会话锚点；`chat` 态默认隐藏省 Token，`work`/二级深回忆按需展开 `↳ 原话：…`，缓解有损蒸馏丢失细节。
- **波动性感知时序打分**：节点支持 `stability`（`stable` 半衰期 ×10 / `normal` ×1 / `volatile` ×0.25）；`detectTemporalIntent(query)` 纯规则识别查询时态意图，问历史/具体年份时拉平时间衰减，问当前/最新时拉陡衰减曲线，不破坏置信度阈值。
- **英文词干归一 + P8 RRF 混合融合（LoCoMo 实测 +21.62pt）**：`src/text.mjs` 零依赖英文词形归一（不动硬标识与代码标识符）；`src/retrieve-enhanced.mjs` 升级为 `0.50` 线性 + `0.50` 倒数排名 RRF 融合，0 云端 Token 实测将 LoCoMo 全量 1,536 题从 `57.29%` 提升至 **`67.90%`**（零向量 2-turn + P10 桥接）→ **`78.91%`**（+ 本地 `bge-m3` RRF，Cat1 多跳 `73.05%`、Cat2 时间 `82.24%`、Cat4 单跳 `82.76%`）。

## v1.2 新能力一览（P10–P13 + 物理隔离原文与三档蒸馏）

- **P10 · 时间绝对化 + 1-hop 实体桥接**（`src/entities.mjs`、`src/entity-bridge.mjs`）：入库自动将「昨天/上周」换算为绝对日期；纯文件 DF 带通实体共现桥接，零向量也能捞起跨条目的第 2 跳关联。
- **P11 · 双速记忆引擎**（`src/deep-recall.mjs`）：`chat` 态走毫秒级一级快直觉，零多跳噪音；`work`/计划态自动升档二级精确回忆（1-hop 实体桥接 + 原文层交叉补证 + 可选 LLM 二次补缺追问，超时无感降级）。
- **P12 · LoRA 微调数据套件**（`src/lora-kit.mjs`、`mem lora`）：一键脱敏导出、`openai` / `alpaca` / `sharegpt` 三格式无损互转、云端与本地 LoRA 端点一键切换。
- **P13 · 单大脑 × 可热插拔专业皮层**（`src/skill-cortex.mjs`、`/skill`、`memorycore_skill`）：日常聊天 0 挂载保持纯个人大脑，工作态或发 `/skill coding+paper` 0 Token 热挂专业规则/知识包并自动路由专长模型；支持角色画像 `defaultSkills` 绑定专属世界观。
- **单角色物理隔离原文通道 + 三档蒸馏粒度**：
  - 非默认角色对话原文独立落盘 `personas/<id>/raw/`，默认检索互不串台，隔离角色二级深回忆可安全反查自己的原文；
  - 每个角色可独立配置 `distillMode`：**`strict`**（严格事实 ≤300 字）/ **`narrative`**（叙事与情绪事件 ≤500 字）/ **`verbatim`**（原话留痕 ≤600 字）。
- **Studio 可视化热切与本地一键拆卡**：在 `http://127.0.0.1:3737/` 的「角色设置」弹窗可直接点选热切 `3739` 反代生效角色（无需重启、免敲 `/persona`），并支持拖拽 `.md/.txt/.json` 或粘贴整段设定 0 Token 本地自动拆卡建角。

## 库长什么样

```
memory/
  config.json          只写与默认值不同的键（未知键直接报错）
  nodes/nodes.jsonl    事实，一行一条，只追加，永不重写
  nodes/tombstones.jsonl  失效记录
  raw/YYYYMM/*.jsonl   default 公共原文层（按月/会话分片）
  personas/<id>/       多角色独立目录（profile.json / pinned.md / exemplars.jsonl / habits.json / raw/）
  skills/<id>/         可热插拔专业皮层（skill.json / rules.md / nodes.jsonl）
  narrative/nodes-narrative.jsonl  叙事（onboard 或模型生成）
  cif/conversations.jsonl          干净的对话（onboard 产出，可喂给模型抽事实）
  work/current-task.md 任务卡（`mem task set` 才生成）
  work/hot.md          热层：这几条每轮都在眼前（`mem layers hot` 读，markdown 可 git/grep）
  cold/YYYY-MM/YYYY-MM-DD.md  冷层：`mem layers demote` 搬下来的，按天一个文件
  logs/inject-YYYYMM.jsonl         每次注入一行，按月分文件
```

规矩：**节点文件只追加**。改一条记忆 = 写新的 + 一条墓碑，不是原地改。这样每次写入都有历史，`git diff` 就是记忆的演化史。

## 退出码

| 码 | 含义 |
|---|---|
| `0` | 成功（**搜不到也是 0** —— 空结果是正常答案） |
| `1` | 参数错误、配置错误、写入被闸拦下 |
| `2` | 数据损坏（坏 JSON 行、回读对不上） |
| `3` | 缺依赖（显式要求了走不通的能力） |
| `4` | 资源争用（拿不到 `nodes/.lock`） |

判据一句话：**自动降级不算错，显式要求没兑现才算。**

## 写入的四道闸

按顺序，任何一道拦下都是退出 `1`，且**不消耗 id**：

1. **sha1 完全重复** → 拒（`--force` 也跳不过）
2. **只差数字**（`denoise 0.60` → `denoise 0.75`）→ 放行。这是修正
3. **2-gram Jaccard ≥ 0.80** → 拒（疑似同一条的改写；`--force-merge` 抬到 `2`）
4. **超过 300 字** → 放行但警告（该拆了）

## 配置

`config.json` **只覆盖，不发明**：默认值只在 `src/config.mjs` 的 `DEFAULTS` 里写一份，出现未知键直接报错。启动时失败，不是跑到一半失败。

## 分数怎么算

```
lexical:  0.75·bm25s + 0.125·recency + 0.125·weight
full:     0.40·cos + 0.40·bm25s + 0.10·recency + 0.10·weight
两模式都:  整词命中硬标识 → +0.30 × 通用度折扣，封顶 1.0
          近邻共现 → 默认生效 0（关，实测有害；模块默认上限 0.18，见 src/cooccur.mjs）
```

`bm25s = bm25 / (bm25 + 5)`，`recency = 0.5^(Δ天 / 半衰期)`。

**通用度折扣**（2026-11-28 加）：硬标识的加成不再一刀切。`factor = 2^(-(df/N)/0.02)` —— 越常见的词加成越小。`BV1k7nm` 拿满额，`2000`（每月额度那种）只拿 77%，高频中文词接近 0。

**跨查询比分数绝对值没有意义**：`N`/`df`/`avgdl` 只统计活条目，加一条新记忆，老条目的分数就会动一点。同一条记忆、同一个查询，隔一个月给出不同分数是设计好的。

## 置信度（决定给不给）

一次查询内按顺序判（实现见 `src/score.mjs` 的 `confidenceOf()`，**以代码为准**）：

1. **没有候选** → `low`。
2. **最高分 ≥ `strongScore`（默认 0.60）且首名命中了 ≥ `highCoverageMin`（默认 2）个不同查询词 → `high`。这是 `high` 唯一的一条路。** 覆盖面门限是 2026-12-11 加的：分数够高但证据全压在一个词上（别的一堆词只是凑巧在场），不给 `high`，往下落 `medium`。原先还有一条「最高分 ≥ 口子×1.5 → `high`」，已删除：门槛算下来只有 0.33，等于把「刚过下限两倍」也叫成定论，身份证号（0.589）、北京天气（0.590）这类靠罕见词凑分的假阳性全从这条路走了 `high`；现在它们落 `medium`，适配器会带一句「（以下记忆不太确定，可能对不上，别当定论用）」—— 降断言，不判空。如需关闭这条覆盖面门限，可在检索配置里把 `highCoverageMin` 设为 `0`；最高分仍需达到 `strongScore` 才会判 `high`。
3. **最高分 < 口子 → `low`。**
4. **候选 ≥ `minCandidatesForNoise`（默认 4）条时看噪声基线**：把候选按分数降序，取**尾部一半**（低分那半）求平均当作噪声区，**两个条件同时成立才判 `low`** —— `最高分 − 尾半均值 < noiseMargin`（默认 **0.08**）**且** `最高分 < 口子×2`（`levelTooLow`）。只看 gap 小不够：「那个哨音」那轮四条候选 0.561/0.599/0.561/0.563，gap 只有 0.037，但它们全都真的在讲哨音，单看 gap 会把正确答案扔掉。
5. 其余 → `medium`。

口径两个：「口子」指**当前模式**的绝对下限 —— `lexical` 用 `minScoreLexical`（0.22），`full` 用 `minScoreFull`（0.30）；噪声基线吃的分数是**参与打分的全部候选**，不是过了下限的那批。主题闸门拦下时整轮直接判 `low`，不走上面任何一步。另外 `minScoreLexical` 必须小于 `strongScore`，否则 `medium` 档永远到不了，`src/config.mjs` 启动时就报错。

**`low` 返回空数组**，不是"少给几条"。它仍然写一行注入日志 —— 那是"该给没给"的唯一证据来源。

## 状态

M1a–M1c 全部落地，测试全绿（条数以 `node --test test/` 输出为准）。

**做过的三层检索改造，两层的实测结果是否定的**，理由都写在代码注释里：

| 层 | 结论 |
|---|---|
| 通用度衰减 | ✅ 有效，默认开 |
| 近邻共现 | ❌ 实测有害（MRR 0.5397 → 0.4216），默认关，代码保留 |
| 词性分级 | ⚠️ 只喂给共现，随它一起下线（依赖 `segmentit` 仍在，随时可开） |

**改之前先读 `tools/baseline-guide.mjs`** —— 那里记着今天试过但失败的东西，别重走。

设计全文在 `99-记忆核设计.md`，里面不只结论，还有被推翻的结论和推翻它的理由。

## 许可

MIT。
