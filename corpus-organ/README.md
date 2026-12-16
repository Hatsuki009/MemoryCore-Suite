# corpus-organ

可插拔的外置知识与资料库器官。它把论文草稿、调研笔记与技术资料留在独立目录里，
按需参与上下文装配，并始终附带可核对的文档与行号引用。

零外部数据库、零重型依赖：只用 Node.js 原生 ESM、`manifest.json` 与 `chunks.jsonl`。
不读写 `memory-core` 的 `memory/`，不修改 `nodes.jsonl`，不依赖任何现有服务端口。

## 规划目的

长周期研究会积累大量文献与草稿。把这些碎片直接塞进长期记忆，会稀释海马体检索精度，
也会让上下文预算与 KV Cache 变得不可控。`corpus-organ` 的定位是：

- 资料库与长期记忆物理隔离，只有人工确认的核心结论才回流长期记忆；
- 与会话解耦，未激活作用域的日常聊天 0 检索、0 注入；
- 需要精读时能拿出高保真原文与准确行号，而不是模糊印象。

## 四条服务核心

1. **独立存储**：`<corpusDir>/manifest.json` 记录文档清单，`<corpusDir>/chunks.jsonl`
   记录分段索引；与 `memory-core` 的目录完全分离。
2. **三档粒度**：每份资料独立维护 `exclude` / `summary` / `full`，随时切换。
3. **默认休眠与作用域隔离**：只有命中已激活 `scope` 或消息显式包含 `/ref <关键词>`
   时才检索；普通日常会话直接得到空结果。
4. **双向静默降级**：目录缺失、清单损坏、无匹配或运行时异常都返回安全空结果，
   不向宿主抛未捕获异常，也不阻塞主对话。

## 三档上下文参与粒度

| 粒度 | 行为 | 典型场景 |
| :--- | :--- | :--- |
| `exclude` | 从检索与上下文装配中彻底移除 | 过时草稿、当前无关资料 |
| `summary` | 仅输出标题与核心句摘要（默认） | 日常调研、控制上下文体积 |
| `full` | 输出高保真原文片段与行号坐标 | 细节核对、深度改写 |

每条检索结果都带统一引用标识：

```text
[doc-1a2b3c4d5e | summary | L12-L38]
[doc-6f7a8b9c0d | full | L45-L62]
```

## 安装与运行

需要 Node.js 18 及以上。项目没有第三方依赖，无需联网安装。

```bash
npm test          # 隔离临时目录中的全量单测（含 MCP 闭环）
npm run typecheck # 零依赖语法与相对导入自检
npm run mcp -- --dir <corpusDir>
```

## 存储布局

```text
<corpusDir>/
├── manifest.json   # docId / title / sourcePath / mode / scope / hash / updatedAt
└── chunks.jsonl    # chunkId / docId / heading / summaryText / fullText / lineRange / hash
```

`ingest` 按文件内容 SHA-256 判定变更：相同哈希直接跳过，内容变化时只替换该文档的切块，
不会累积旧片段，并保留清单中的既有 `mode`。切块与摘要均在本地完成，不上传任何内容。

`search` 默认总预算为 1200 字符；候选中存在 `full` 资料时自动放宽至 2800 字符；
显式传入的 `maxChars` 优先。

## 核心 API

```js
import { createCorpus } from 'corpus-organ';

const corpus = createCorpus({ corpusDir: '<corpusDir>' });

corpus.ingest('<docsDir>', { scope: 'paper-edu-geo', mode: 'summary' });
corpus.setMode('<docId>', 'full');

const result = corpus.search('潮汐能选址 生态约束', {
  scope: 'paper-edu-geo',
  topK: 5,
  maxChars: 1200,
});
```

`search()` 的返回结构：

```js
{
  ok: true,
  query: '...',
  scope: 'paper-edu-geo',
  topK: 5,
  maxChars: 1200,
  totalChars: 986,
  items: [
    {
      docId: 'doc-1a2b3c4d5e',
      title: '潮汐能选址笔记',
      scope: 'paper-edu-geo',
      mode: 'summary',
      heading: '生态约束',
      lineRange: 'L12-L38',
      citation: '[doc-1a2b3c4d5e | summary | L12-L38]',
      text: '...',
      score: 18,
      chunkId: 'doc-1a2b3c4d5e-c002'
    }
  ]
}
```

## 入口 A：Organ 外设适配器

```js
import { createCorpusOrgan } from 'corpus-organ/organ-adapter';

const organ = createCorpusOrgan({
  corpusDir: '<corpusDir>',
  scopes: ['paper-edu-geo'],
  maxChars: 1200,
});

const block = organ.buildContext({
  scope: 'paper-edu-geo',
  message: '帮我核对生态红线',
});

if (block.activated && block.chars > 0) {
  // 仅在激活时拼接 block.text
}
```

未激活作用域且没有 `/ref` 时，`buildContext()` 返回：

```js
{ ok: true, activated: false, items: [], text: '', chars: 0, reason: 'inactive' }
```

宿主也可直接调用 `organ.search()`、`organ.ingest()`、`organ.setMode()`。
目录不存在、清单损坏或检索异常时，这些方法全部静态降级为空结果或结构化失败对象。

热插拔只需在宿主的器官清单中加入条目（示例使用占位路径，不写入任何真实机器路径）：

```json
{
  "id": "corpus-organ",
  "enabled": true,
  "module": "<repo>/src/organ-adapter.mjs",
  "export": "createCorpusOrgan",
  "options": {
    "corpusDir": "<corpusDir>",
    "scopes": ["paper-edu-geo"]
  }
}
```

摘除条目即卸载，资料库目录可整体保留或迁移。

## 入口 B：标准 MCP Server

```bash
node bin/corpus-mcp.mjs --dir <corpusDir>
```

传输层为 stdio 逐行 JSON-RPC，兼容标准 MCP 客户端。也可用环境变量指定目录：

```bash
CORPUS_DIR=<corpusDir> node bin/corpus-mcp.mjs
```

标准 MCP 客户端配置示例（占位路径，不包含真实机器路径）：

```json
{
  "mcpServers": {
    "corpus-organ": {
      "command": "node",
      "args": ["<repo>/bin/corpus-mcp.mjs", "--dir", "<corpusDir>"]
    }
  }
}
```

暴露三个工具：

| 工具 | 参数 | 功能 |
| :--- | :--- | :--- |
| `corpus_ingest` | `path`, `scope?`, `mode?`, `sourceRoot?` | 增量入库文件或目录 |
| `corpus_set_mode` | `docId`, `mode` | 切换 `exclude` / `summary` / `full` |
| `corpus_search` | `query`, `scope?`, `topK?`, `maxChars?` | 按粒度返回带引用坐标的片段 |

`corpus_search` 严格过滤 `exclude` 文档，并保证 `totalChars <= maxChars`。

## 安全与隐私边界

- 全部索引与检索在本地完成，无网络请求、无遥测、无外部数据库。
- 仓库内不包含真实论文正文、私人资料或机器绝对路径。
- 测试只在 `os.tmpdir()` 创建隔离目录，并在结束后清理。
- 资料库目录已在 `.gitignore` 中以 `corpus-data/` 示例排除；实际使用时请把
  `<corpusDir>` 指向仓库之外或未被跟踪的目录。

## 目录结构

```text
corpus-organ/
├── bin/corpus-mcp.mjs        # 标准 MCP stdio 入口
├── src/corpus.mjs            # 存储、切块、摘要、检索引擎
├── src/organ-adapter.mjs     # Organ 外设适配入口
├── scripts/typecheck.mjs     # 零依赖语法与导入自检
├── test/corpus.test.mjs      # 隔离单测与 MCP 闭环
└── .github/workflows/ci.yml  # 最小跨平台 CI
```

---

# corpus-organ (English)

A pluggable external knowledge corpus organ for long-running research, document review
and cross-document fact checking. It keeps source material, chunk indexes and granularity
state in an independent `<corpusDir>`, never inside `memory-core`'s memory directory.

Zero external databases and zero heavy dependencies: Node.js native ESM only, with
`manifest.json` and `chunks.jsonl` as the entire persistence layer.

## Positioning

Large research corpora should not be poured into long-term memory. `corpus-organ` keeps
them physically separate, activates retrieval only for an explicit `scope` or `/ref`
trigger, and returns exact document and line references when deep reading is required.

## Four service cores

1. **Independent storage**: `<corpusDir>/manifest.json` holds the document registry and
   `<corpusDir>/chunks.jsonl` holds chunk indexes. Nothing is written to `nodes.jsonl`.
2. **Three participation modes**: every document has its own `exclude` / `summary` /
   `full` state, switchable at any time with `setMode()`.
3. **Dormant by default**: without an active `scope` or an explicit `/ref <query>`,
   the adapter returns an empty result with zero injected characters.
4. **Silent degradation**: missing directories, corrupt manifests, empty indexes,
   no matches and runtime errors all return safe empty results instead of throwing.

## Three granularity modes

| Mode | Retrieval output | Typical use |
| :--- | :--- | :--- |
| `exclude` | Removed from retrieval and context assembly | Obsolete drafts, unrelated material |
| `summary` (default) | `summaryText` only | Daily research with a small context budget |
| `full` | High-fidelity `fullText` fragments | Close reading, rewriting, fact checking |

Every hit carries a `[docId | mode | lineRange]` citation, for example
`[doc-1a2b3c4d5e | full | L45-L62]`. The default total budget is 1200 characters,
automatically relaxed to 2800 when eligible `full` documents exist. An explicit
`maxChars` always wins.

## Scope isolation

The adapter activates retrieval only when:

- the request `scope` is listed in `scopes` / `activeScopes`, or `isScopeActive()`
  returns `true`; or
- the message contains `/ref <query>`.

Everyday chat in an inactive scope returns
`{ activated: false, text: '', chars: 0, items: [] }` and never disturbs the host prompt.

## Storage layout

```text
<corpusDir>/
├── manifest.json   # docId / title / sourcePath / mode / scope / hash / updatedAt
└── chunks.jsonl    # chunkId / docId / heading / summaryText / fullText / lineRange / hash
```

`ingest()` hashes file content with SHA-256. Unchanged files are skipped without rewriting
the manifest. Changed files replace only that document's chunks, and the existing `mode`
is preserved. `lineRange` is a string such as `"L12-L38"`; `summaryText` is extracted
locally and never leaves the machine.

## Quick start

```bash
npm test          # isolated tests in os.tmpdir(), including an MCP child-process loop
npm run typecheck # zero-dependency syntax and relative-import check
npm run mcp -- --dir <corpusDir>
```

No `npm install` is required because there are no third-party dependencies.

## Core API

```js
import { createCorpus } from 'corpus-organ';

const corpus = createCorpus({ corpusDir: '<corpusDir>' });

corpus.ingest('<docsDir>', { scope: 'paper-edu-geo', mode: 'summary' });
corpus.setMode('<docId>', 'full');

const result = corpus.search('tidal siting ecological constraints', {
  scope: 'paper-edu-geo',
  topK: 5,
  maxChars: 1200,
});
```

`setMode()` throws a clear `TypeError` for an invalid mode. `search()` strictly filters
`exclude` documents, honors `topK`, and guarantees `totalChars <= maxChars`.

## Entry A: Organ adapter

```js
import { createCorpusOrgan } from 'corpus-organ/organ-adapter';

const organ = createCorpusOrgan({
  corpusDir: '<corpusDir>',
  scopes: ['paper-edu-geo'],
});

const block = organ.buildContext({
  scope: 'paper-edu-geo',
  message: 'check the ecological red lines',
});
```

Host registration example (placeholder paths only):

```json
{
  "organs": [
    {
      "id": "corpus-organ",
      "enabled": true,
      "module": "<repo>/src/organ-adapter.mjs",
      "export": "createCorpusOrgan",
      "options": {
        "corpusDir": "<corpusDir>",
        "scopes": ["paper-edu-geo"]
      }
    }
  ]
}
```

## Entry B: MCP server

```bash
node bin/corpus-mcp.mjs --dir <corpusDir>
```

The transport is newline-delimited stdio JSON-RPC. The directory can also be supplied
with `CORPUS_DIR`. Exposed tools: `corpus_ingest`, `corpus_set_mode`, `corpus_search`.

```json
{
  "mcpServers": {
    "corpus-organ": {
      "command": "node",
      "args": ["<repo>/bin/corpus-mcp.mjs", "--dir", "<corpusDir>"]
    }
  }
}
```

## Security and privacy

- Indexing and retrieval are fully local: no network, telemetry, vector database or Docker.
- The repository contains no real private documents and no machine-specific absolute paths.
- Tests create isolated directories under `os.tmpdir()` and remove them afterwards.
- `<corpusDir>` should point outside the repository, or to a directory excluded by
  `.gitignore` such as `corpus-data/`.
