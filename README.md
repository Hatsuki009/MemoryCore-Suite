# MemoryCore Suite

[![CI](https://github.com/Hatsuki009/MemoryCore-Suite/actions/workflows/ci.yml/badge.svg)](https://github.com/Hatsuki009/MemoryCore-Suite/actions/workflows/ci.yml)

本地优先的 AI 记忆底座、多端模型路由网关、上下文治理与多 Bot IM 通道一体化工作区。

> 全组件仅绑定本机回环地址 `127.0.0.1`，私人记忆、会话状态与凭据默认由 `.gitignore` 严格隔绝，不入库、不上云。
>
> **独立组件仓库**：如果你只需要单独复用某个核心组件，可按需访问 [memory-core](https://github.com/Hatsuki009/memory-core)（纯记忆内核）、[ModelHub](https://github.com/Hatsuki009/ModelHub)（多端 LLM 网关）或 [context-governor](https://github.com/Hatsuki009/context-governor)（上下文预算治理）。

---

## 核心架构与端口

| 服务 | 默认端口 | 模块目录 | 核心职责 |
| :--- | :---: | :--- | :--- |
| **MemoryCore Studio** | `3737` | `memorycore/` | 本地记忆底座（MCP + Organ v1 HTTP）、Persona 2.0 角色卡审计/预算控制、**物理独立隔离记忆空间**（`memory/isolated/<id>/`）与一键清空、`/ops` 后台实时日志中心 |
| **ModelHub 网关** | `3738` | `modelhub/` | 多端统一 OpenAI/Anthropic API 网关、三级绑定路由、内嵌 **Context-Governor** 上下文治理、零依赖 CDP 官方网页端桥接（Gemini / ChatGPT / DeepSeek）、Antigravity (`agy`) 虚拟上游 |
| **Strategy-Router** | `3742` | `strategy-router/` | 多手协同策略工作台与高危确认门禁，上游直连 `3738/v1` |
| **Channel-Organ (IM-Gateway)** | `3743` | `im-gateway/` | QQ 官方多 Bot 并发 + 微信 iLink 多开 + OneBot；双轨意图分流（日常网页端 / 工作台 Codex / 反重力 / DSH）、三档记忆模式（共享 / 物理完全隔离 / 纯净直通）、带来源标识的可搜索模型选择器、引用原文解析、智能分段发送、10 分钟长任务闭环（`/结果`）与实时思考过程弹窗 |
| **Context-Governor** | 内嵌 `3738` | `context-governor/` | 静态前缀保真缓存、长会话滑动折叠与工具输出瘦身、按请求头 `x-mh-governor: 0/1` 单会话精准开关 |
| **扩展器官** | 挂载 `3737` | `affect-organ/` · `corpus-organ/` | 情感共振与本地资料库扩展（无需独立监听端口） |

---

## 核心特性

### 1. MemoryCore 记忆底座与物理隔离空间
- **Persona System 2.0**：支持 Critical Anchor 保护、Coverage Audit 覆盖率审计、分层预算控制与角色卡 Diff；支持角色代号修改与中文 `/角色` `/persona` 本地零 Token 热切。
- **三档记忆反代模式**：
  - `🧠 共享记忆`：共享主库事实、习惯与跨会话回忆；
  - `🔒 完全隔离`：独立角色卡 + 物理独立目录 `memory/isolated/<角色ID>/`，与主库零交叉、零污染，支持前端一键新建隔离角色与二次确认一键清空记忆（保留角色卡设定）；
  - `🔌 纯净直通`：跳过 MemoryCore 召回、角色卡注入与 Governor 治理，原生直连模型或客户端。

### 2. Channel-Organ 多 Bot 双轨与深度交互
- **双轨协同**：每个 Bot / 群聊可独立指定「工作轨（反重力 / Codex / DSH / WorkBuddy / Qoder）」+「初始云端模型」+「客户端文件权限（只读 / 工作区可写 / 跨目录完全权限）」与「日常轨（Gemini / ChatGPT / DeepSeek 官方网页端或任意 ModelHub 供应商模型）」。
- **来源标识与模糊搜索**：模型选择器按 `Codex 官方`、`反重力官方`、`网页端官方`、`Magpie 路由组`、`供应商 · <名称>` 彩色归类，支持多关键词即时搜索。
- **强锁定网页端与图文双向传输**：官方网页端（Gemini / ChatGPT / DeepSeek）会话关系落盘持久化、三级找回原对话（除非显式 `/new` 否则绝不新建空白会话）；支持 QQ 图片/文件以附件直传网页端，以及抓取网页端生成大图（单轮最多 12 张）图文合并直发 QQ。
- **无打扰连贯回复与无限续页闭环**：原生解析 QQ 官方 `msg_elements` 引用原文（支持跨 Bot 引用）；已取消 8 秒加载中提示保持聊天连贯性；单条字数放宽至 2,800 字（QQ 官方 5 条 ≈ 14,000 字直出，OneBot/微信单次最高 20 条），超长文本或多图自动转入分页队列，发 `/继续` 或 `/结果` 无限续取不漏字、不漏图；本地 Agent 超时放宽至 10 分钟，支持 4 分半提醒及控制台点击指示灯实时查看思考过程与一键中止任务。

### 3. 无黑窗静默常驻与 `/ops` 实时日志中心
- 通过 `scripts/service-launcher.mjs` 在 Windows 下以 `Win32_Process.Create (ShowWindow=0)` 静默拉起 4 个核心服务，桌面零黑窗，支持 TCP 端口级幂等防重拉。
- 打开 `http://127.0.0.1:3737/ops`（或 `/logs`）即可实时查看 4 个服务的在线状态、彩色高亮日志流、关键字过滤与单服务一键静默重启。

---

## 快速启动

环境要求：Node.js 22+（本机验证环境 Windows / Node.js 26.13.0）。

```bash
# 首次克隆还原依赖
npm ci --ignore-scripts

# 零凭据 1 分钟沙盒体验（不依赖任何 QQ/微信/API Key，自动演示共享 vs 物理隔离）
npm run demo

# 一键无黑窗静默拉起全套服务（3737 / 3738 / 3742 / 3743，幂等跳过已运行端口）
node scripts/service-launcher.mjs start all

# 套件级架构护栏与跨语言互操作测试（跨包边界门禁 + Python 纯 HTTP 外部器官烟测）
npm run test:suite

# 也可独立运行零依赖 Python 外部器官接入示例（连本机 3737）
python examples/python-organ-client.py --base-url http://127.0.0.1:3737

# 按模块运行回归测试
npm test -w context-governor
npm test -w strategy-router
npm test -w channel-organ
```

### 常用本地入口
- **MemoryCore Studio**：`http://127.0.0.1:3737/`
- **Bot 通道中心 (Channel-Organ)**：`http://127.0.0.1:3737/ext/im-gateway/`
- **后台服务与实时日志中心**：`http://127.0.0.1:3737/ops`
- **移动远程控制台 (PWA)**：`http://127.0.0.1:3737/m`（先在本机 `/ops` 生成一次性配对码）
- **ModelHub 网关与治理台**：`http://127.0.0.1:3738/`

### 移动远程控制台
- `/m` 是 Mobile-First PWA：支持多 Bot/Agent 会话、实时思考流、指令发送、一键中止、DSH 通用审批（同意/拒绝）和三档记忆模式切换。
- 设备通过 `/ops` 生成的两分钟单次配对码配对；Cookie 为 `HttpOnly + SameSite=Strict`，设备令牌只保存摘要并可从手机端撤销。
- 默认只允许回环。HTTPS 隧道/反代必须显式配置 `MEMORYCORE_TRUSTED_PROXIES` 与 `MEMORYCORE_REMOTE_ORIGIN`，且只接受受信代理送来的 `x-forwarded-proto: https`。
- 内网手机调试可显式设置 `ALLOW_LAN_HTTP_DEV=1`；该开关默认关闭，开启后仅放行回环与私网来源，并由套件入口将 Studio 绑定到 `0.0.0.0`。
- 协议与原生桥接约定见 `memorycore/docs/REMOTE-PROTOCOL-v1.md`、`memorycore/docs/JSBRIDGE-v1.md`。本阶段不包含 Android / iOS / HarmonyOS 工程。

---

## 安全与隐私边界
- 所有服务默认仅监听 `127.0.0.1`。
- 移动入口不绕过既有 IM 绑定与 Agent 执行链；`3743` 控制面仅接受回环请求，跨子包只走 HTTP。
- 二维码不携带长期令牌；配对成功前不设置 Cookie，配对码位于 URL fragment 且不进入请求日志。
- 真实记忆库（`memorycore/memory/`）、通道运行态与凭据（`im-gateway/state/`、`logs/`）、模型供应商加密库（`modelhub/data/`）均位于本地 `.gitignore` 范围，严禁提交到远程仓库。
- 网页端 CDP 桥接遇登录页或人机验证（CAPTCHA）严格中断并提示人工处理，绝不绕过。

---

## 演进路线（Roadmap）
- **移动远程控制台（Android / iOS / HarmonyOS NEXT）**：已完成 Phase 2 的统一远程协议、`/m` Mobile-First PWA 与可选 `window.MemoryCoreNativeBridge` 探测钩子；后续三端极薄原生壳只需按 `JSBRIDGE-v1` 接入扫码、推送和角标。
- **记忆自演化审阅队列**：定时睡眠整理自动发现矛盾与重复记忆，提供极简「批准 / 否决」审阅视图，保证长期记忆库越用越准。
