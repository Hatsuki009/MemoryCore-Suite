# dsh-memorycore

> **宿主绑定边界声明**：`plugin/` 目录是 **DSH（DeepSeek Harness / Cordis）专属宿主绑定层，不可直接移植到其他客户端或框架**。如需在其他平台（Claude Code / Cursor / Cherry Studio / OpenWebUI / SillyTavern 等）使用 `memory-core`，请直接接入跨平台入口 `mem-mcp`、`mem-proxy` 或 `mem` CLI，它们与本插件读写同一份本地 `memoryRoot` 正本。

把 [memorycore](../README.md) 这个本地记忆核接进 **DSH（DeepSeek Harness）** ——
七个工具 + 每轮自动注入任务卡与相关记忆 + 会话窗口的「采集 / 注入」两个开关。

依赖只有一个：`segmentit`（纯 JS 中文分词 + 词性标注，无原生编译）。记忆核为词性分级引入它，插件层不再加任何东西；记忆坏了不挡聊天。

---

## 它给 DSH 加了什么

### 七个工具

| 工具 | 什么时候用 |
|---|---|
| `memorycore_recall(query, k?, kind?)` | **会话开头 / 接手新任务之前**。用一句描述诉求的话当 query，把以前记下的事实、约定、参数、路径捞上来。返回带分数（0–1）的清单。 |
| `memorycore_remember(text, kind?, tags?)` | 过程中遇到值得长期留着的事 —— 用户的偏好、定下来的决定、硬性约束、踩过的坑。**一条只装一件事**，当场记，不用等用户提醒。 |
| `memorycore_explain(query, id)` | **只在 recall 结果不符合预期时用** —— 「我知道库里有这条，怎么就搜不出来」。逐项拆开：切词、df/idf、BM25 贡献、时间衰减、硬标识加成、排名、结论。只读诊断。 |
| `memorycore_task_get()` | **接着做多步任务之前**。读任务卡五行（目标/当前步/下一步/阻塞/已知坑）。它每轮也会自动注入，这个工具用于确认"注入的是不是最新的"。 |
| `memorycore_task_set(goal, step, next, block?, pitfall?)` | **多步任务每推进一步就更新**，尤其是 `next`。历史会被压缩，任务卡不会。`next` 不能为空。 |
| `memorycore_status()` | **recall 说"没找到"、或任何工具报错之后先调它**。分清"库里真没有"和"库/索引坏了所以搜不出来"——这两种情况下一步该做的事完全相反。也是唯一会明确指出配置错在哪儿的工具。 |
| `memorycore_session_flags(action, collect?, inject?, sessionId?)` | **只想在这个会话里闭嘴或闭耳时用**。`collect` 管「本会话内容能不能写进库」，`inject` 管「本会话要不要自动注入回忆」——两个互不牵连（关采集照样注入，关注入照样能手动记）。`action` 取 `get`/`set`/`clear`（`clear` = 删掉本会话记录、恢复两个都开）。跟会话窗口 composer 右边那两个开关读写同一份状态，任一处改另一处即时跟着变，下一轮起生效。 |

每个工具的职责说明都写清了「什么时候用它、而不是用别的那个」，末尾还挂了一段统一的提示
（`MEMORYCORE_USAGE_HINT`）—— 因为模型的默认行为是**不主动想起记忆工具**，只写"检索记忆"
是在描述功能，写"重要工作之前先检索"才是在给时机。

这七个名字的唯一出处是 `plugin/lib/index.js` 的 `buildTools()`（`plugin/selftest.mjs`
按整份名单断言「七个工具都在，顺序一致」）。加工具时两处一起改，别只改代码。

### 每轮自动注入

```
【当前任务】            ← 任务卡，每轮都给（成本固定 ≤400 字，过期会标出来）
- 目标：…
- 下一步：…

【想起·工作】           ← 相关记忆，只在"该翻记忆"的轮次给
- denoise 参数固定用 0.6…
（细节在 work/ 与 life/ 分册，要展开就翻）
```

两条分开的理由：

- **任务卡**回答「我们现在在干什么」，对**每一轮**都成立，包括闲聊 —— 所以常给。
- **记忆**回答「这件事以前怎么样」，闲聊轮次翻记忆纯属浪费上下文 —— 所以要先过
  `src/gate.mjs` 那道门，闲聊轮次**零检索开销**。

注入块里有三层降级，任何一层都只影响"这次没内容"，不会让请求失败：
库读不出来 → 空；索引建不出来 → 退纯内存重建 → 还不行就空；配置坏了 → 用默认值。

---

## 装

在 DSH 的 profile 里装（用哪个 profile 就写哪个）：

```bash
dsh plugin --profile tobs-merged add "link:/path/to/memorycore/plugin"
```

包还没发布时用 `link:`（本地目录直连，改代码即时生效，适合自己用）。
发布之后可以是包名。

装完**把包名加进 profile 的 `dsh.profile.bundles`**（`cordis.patch.yml` 那一层才会生效）：

```json
"dsh": {
  "profile": {
    "bundles": [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "...",
      "dsh-memorycore"
    ]
  }
}
```

然后重启 DSH。

### 验证装上了

```bash
# 1. 不装进 DSH 也能先自测（不依赖运行时）
node plugin/selftest.mjs

# 2. 装了之后在 DSH 里问它一句
#    "用 memorycore_status 看下记忆库状态"
```

---

## 配

全部走环境变量，**不写进 cordis.patch.yml**。理由：patch 层会随包发布、也会被 profile 的
`--patch` 覆盖、被插件管理器重写 —— 把"记忆库在哪儿"这种本机事实写进随包文件里，换台机器就是错的，
而且错得很安静。

| 环境变量 | 默认 | 干什么 |
|---|---|---|
| `MEMORYCORE_DIR` | `<本包>/../memory` | 记忆库根目录。指向已有库就用已有库。 |
| `MEMORYCORE_INJECT` | 开 | 设 `0` / `off` / `false` 关掉自动注入。**工具照常可用** —— 只是想自己控制什么时候翻记忆时用。 |

记忆库本身的行为（检索阈值、注入预算、任务卡上限、写入闸的相似度阈值……）
全在库根的 `config.json` 里，跟 CLI 共用同一份。改法见
[memory.example/config.json](../memory.example/config.json) 与 `mem config`。

```bash
node bin/mem.mjs config --dir ./memory    # 打印生效配置（默认值 + config.json 覆盖）
```

---

## 跟 CLI 怎么共存

**共用同一个库，互不冲突。** 插件不是另一套实现 —— 它 `import` 的就是 `../src/*.mjs`，
跟 `bin/mem.mjs` 用的是**同一份代码、同一个库目录**。

| 想干什么 | 用哪个 |
|---|---|
| 会话里自然地问「我们上次那个参数定的多少」 | 插件（自动注入 + `memorycore_recall`） |
| 从历史会话批量建库 | CLI：`node bin/mem.mjs onboard --src ~/.dsh/sessions` |
| 跑基线回归、看召回率 | CLI：`node bin/mem.mjs eval` |
| `git diff` 看记忆库变了什么 | 直接看文件 —— 全是 `.jsonl` 和 `.md` |
| 把一条记忆挪进冷层 | CLI：`node bin/mem.mjs layers demote --ids n0100` |

并发安全：库的写路径用 `src/lock.mjs` 的目录锁。CLI 在写时插件写会拿到 `busy` 并明确告诉你
等几秒 —— 不会写坏。

---

## 它不做什么

- **不做向量检索。** 这个版本只有词法（BM25 + 时间衰减 + 硬标识加成）。语义近义搜不到就是搜不到。
- **不做自动摘要/自动抽取。** 什么时候记什么由模型判断（所以工具描述里那几句"什么时候用"很关键）。
- **不按会话分库。** 一份记忆，全机共用。要分库就设不同的 `MEMORYCORE_DIR` 起不同 profile。
- **不改 `src/`。** 插件只 import 已导出的 API，一行核代码都不动 —— 核自己的 355 条测试独立跑，与插件无关。

---

## 结构

```
plugin/
├── package.json        type/module + version + dsh.client + exports["./client"]
├── cordis.patch.yml    一行 insert，把插件挂进 bundle
├── lib/index.js        插件入口：apply / inject / name + 七个工具 + 注入
├── client.js           客户端半边：会话窗口 composer 那「采集 / 注入」两个开关
├── selftest.mjs        不依赖 DSH 运行时的自测（294 项）
└── README.md
```

注意 `plugin/package.json` 里**没有** `dsh.bundle` —— bundle 属于打包视图，声明在仓库根的
`package.json`（`patch` 指向 `./plugin/cordis.patch.yml`）。但 `dsh.client` 和
`exports["./client"]` 必须写在**这一份**里：宿主扫客户端入口时读的是离 `lib/index.js`
最近的那个同名 manifest，不是根那份。写在根上，`client.js` 会被静默丢弃（详情见该文件的 `_note`）。

发布到 npm 时 `src/` 必须一起带上（`package.json` 的 `files` 里加 `../src` 是不行的 ——
npm 不能打包父目录）。**两个办法**：

1. **推荐：不发 npm，直接 `link:` 本地目录。** 自己用最省事，改代码即时生效。
2. 要发 npm，就把 `src/` 复制进 `plugin/`，并把 `lib/index.js` 里的 `../../src/` 改成 `./src/`。
   代价是核有两份、会漂移 —— 所以只有在确实要发布时才这么做。

---

## 排错

| 现象 | 先看 |
|---|---|
| 工具列表里没有 `memorycore_*` | 包名有没有加进 `dsh.profile.bundles`；重启过没有 |
| 工具在，但注入块不出现 | 库存在吗（`memorycore_status` 的「库」那行）；`MEMORYCORE_INJECT` 是不是被设成 0 了 |
| `memorycore_recall` 老说没找到 | `memorycore_status` 看索引是否自洽；`memorycore_explain` 看某条为什么落选 |
| 配置改了没生效 | 配置在**库根**的 `config.json`，不是包里的 |
| 写入老是被拒 | 那是四道闸在拦重复（⓪ 威胁扫描 → ① 指纹重复 → ② 近重复 → ③ 超长警告）。看返回里"跟哪条像、像多少" —— 真新事实就改写法 |

任何一个工具报错都会带上「下一步：…」，照着做就行。
