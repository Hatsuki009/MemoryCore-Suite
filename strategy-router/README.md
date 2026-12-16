# strategy-router

`strategy-router`（`v0.4.0`）是本地“一句话输入、后台全自动规划/调度/原生客户端执行/结果汇总与记忆回流、界面纯粹用于对话与查看（并预留手机端远程接入能力）”的统一工作台。

## 核心能力（v0.4.0）

1. **自动规划与选型大脑（`src/planner.mjs`）**
   - 简单问答/日常起草直走快路径（`fast-http`），零冗余拆解开销。
   - 复杂工程/多步协同任务结合会话历史与 `memory-core` 轻量召回背景，自动拆解子任务并按强项选择执行端（`codex-cli`、`qoder-cli`、`fast-http`、`deep-http`、`workbuddy-app`、`antigravity-app`），原汁原味透传原始意图；规划失败时自动降级为单路执行。
2. **统一任务信箱与混合执行手（`src/handoff.mjs` + `src/hands/native-app-hand.mjs`）**
   - 在状态目录下持久化标准异步任务信箱（`.handoff/<taskId>/`：`task.json`、`status.json`、`result.json`），支持断线重连按序号（`afterSeq`）拉取增量进度与手机端可读结果摘要。
   - 新增桌面原生客户端驱动 `native-app-hand.mjs`（支持通过 `STRATEGY_ROUTER_WORKBUDDY_BIN` / `STRATEGY_ROUTER_ANTIGRAVITY_BIN` 配置桌面端启动命令）：未配置全自动注入钩子时，优雅降级为「自动拉起窗口 + 写入信箱与剪贴板提示 + 等待回执确认」，绝不阻塞整体流水线。
3. **跨端远程接入预留（`src/server.mjs`）**
   - 可选 Bearer Token 鉴权中间件：配置 `ROUTER_ACCESS_TOKEN`（或 `--access-token`）时对 `/api/*` 强制校验；未配置时默认保持本地回环免密兼容。
   - 新增持久化任务信箱接口：`GET /api/v1/tasks`、`GET /api/v1/tasks/:taskId?afterSeq=N`、`POST /api/v1/tasks/:taskId/ack`，便于鸿蒙/安卓/iOS 网页或快捷入口断线重连并查看可读结果摘要。
4. **极简“交流 + 查看”工作台（`src/ui.html` + `src/sessions.mjs` + `src/fs-actions.mjs`）**
   - 主界面聚焦自然对话与结论查看；后台规划、执行端切换与思考过程以紧凑可折叠卡片实时展示，完成后自动收起。
   - 左侧会话栏持久化对话、`cwd` 与交付文件清单；右侧「交付成果」栏支持单击打开、拖入输入框与路径复制；小屏设备自动切换为抽屉式响应式布局。
5. **全链路记忆联动（`src/memory-feedback.mjs`）**
   - 任务前经 `POST /api/v1/organ/recall` 静默检索轻量相关背景；收口后过滤过程噪声，仅将最终结论、关键决策与产物摘要经 `POST /api/v1/organ/remember` 回流 `memory-core`。

## 架构边界

- 纯 Node.js 原生 ESM（Node `>= 18.17`），**零外部 npm 依赖**，核心 `.mjs` 模块全面启用 `// @ts-check`。
- 不存第二份长期记忆（记忆读写仅走 `memory-core` `/api/v1/organ/*`）、不做窗口裁剪（归 `context-governor`）、不维护第二份模型配置（归 `ModelHub`）。
- API Key 与访问令牌仅从进程环境读入内存，不写入磁盘、不输出到日志。

## 启动

```powershell
node bin/strategy-router.mjs --port 3742 `
  --fast-url http://127.0.0.1:3740/v1 --fast-model chat-fast `
  --deep-url http://127.0.0.1:3740/v1 --deep-model chat-pro `
  --organ-url http://127.0.0.1:3737
```

单条指令直出模式：

```powershell
node bin/strategy-router.mjs --once "总结这份方案的三个风险" `
  --fast-url http://127.0.0.1:3740/v1 --fast-model chat-fast
```

## HTTP 接口

- `GET /`：极简“交流 + 查看”桌面与移动端自适应工作台
- `GET /health`：服务健康状态（含 `version`、`hands`、`sessions`、`authRequired`）
- `GET /api/v1/hands`：列出可用执行手
- `POST /api/v1/dispatch`：同步派发任务并返回结果信封
- `POST /api/v1/dispatch/stream`：SSE 流式派发（推送 `status` / `thought` / `content` / `done`）
- `GET/POST/DELETE /api/v1/sessions`：会话列表、历史详情、新建/切换/重命名/更新/追加/删除
- `GET /api/v1/tasks`、`GET /api/v1/tasks/:taskId?afterSeq=N`、`POST /api/v1/tasks/:taskId/ack`：任务信箱查询、断线增量拉取与原生客户端回执确认
- `POST /api/v1/fs/open`、`/api/v1/fs/reveal`、`/api/v1/fs/pick`：本机交付文件动作

## 测试与类型检查

```powershell
npm test
npm run typecheck
```
