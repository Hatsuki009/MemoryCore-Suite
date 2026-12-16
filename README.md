# MemoryCore Suite

[打开本机项目入口](./入口.html) · [项目来源与工作区改动清单](./sources.json)

本仓库把七个项目和 Codex 适配器放在一个私有 npm 工作区。主目录为 `memorycore/`，正式包名和公开的 `memory-core/organ` 导出沿用上游协议。入口页是静态文件，直接打开即可使用本机已经启动的项目。在线状态和记忆管理由 Studio 提供。

## 运行

在本目录用 Node.js 和 npm 运行，本机验证环境为 Windows、Node.js 26.13.0。首次从 Git 还原时先执行 `npm ci --ignore-scripts`。当前交付目录已装好依赖。

| 命令 | 用途 |
|---|---|
| `npm start` | 若 3737 已有 MemoryCore Studio，显示本机入口并退出。空闲时开启共端口模式 |
| `npm run start:legacy` | 兼容仍依赖 3737 和 3739 的客户端，两个模式选其一 |
| `npm run start:hub` | 需要 DSH 兼容别名、会话绑定或脱敏时启动 3738。全新目录使用 Magpie 预设 |
| `npm start -w context-governor` | 按需开启上下文治理与看板，默认上游为 3738 |
| `npm start -w strategy-router` | 按需开启策略工作台，默认模型路径经过 3740 |
| `npm start -w channel-organ` | 按需开启通道服务，先配置 im-gateway/config.json，避免同一账号被两套进程接管 |
| `npm run service -- status` | 只读查看本机服务与监听 PID；命令完成后退出 |
| `npm run service -- start <id>` / `stop <id>` / `restart <id>` | 一次性启停指定服务；完成即退出，不新增控制端口 |
| `npm run service -- start-all` / `stop-all` / `restart-all` | 一次性按依赖顺序处理全部本机服务 |
| `npm test`、`npm run typecheck` | 依次验收全部工作区与跨项目契约，运行各包已提供的类型或静态检查 |

共端口模式只绑定回环地址。默认一个 3737 提供 Studio、`/api/v1/organ/*`、`/v1/*` 与 Responses 的 `/persona` 指令。新库上游默认是本机 Magpie 3425，优先采用显式 `MEMORYCORE_UPSTREAM`，再读取库内的代理配置。Studio 自动扫描和自动蒸馏默认关闭。情感和资料库通过 Studio「接入与组件」挂载到当前记忆库，均无需独立监听。

`MEMORYCORE_PORT` 指定共用端口，`MEMORYCORE_DIR` 指定记忆库。新库默认在本仓库的 `memorycore/memory`。本地入口页按交接环境默认端口跳转。自定义端口时使用启动输出的 Studio 地址。两个服务实例应使用各自的库。接管原有库前先备份并结束旧实例的写入。

## 本机服务控制

日常服务状态与启停位于运行中的 3737 Studio「控制首页」。`入口.html` 是静态入口，只保留直接跳转和离线提示；Studio 离线时在 `MemoryCore-Suite` 目录运行 `npm run service -- start memorycore`。`npm run service` 是一次性 CLI，完成后退出，不监听 3736，也不需要旧常驻控制命令。

离线命令默认启动本仓 `suite.mjs`，继承 `MEMORYCORE_PORT`、`MEMORYCORE_DIR` 和 `MEMORYCORE_UPSTREAM`。独立旧适配器按需通过 `npm run service -- --manifest <清单路径> status` 等命令管理。其余配套服务仍按同级安装目录定位。

服务 ID 为 `memorycore`、`modelhub`、`context-governor`、`strategy-router`、`channel-organ`。启动和停止前都会核对监听端口对应进程的命令行身份；身份无法确认或端口被其他程序占用时拒绝操作。Studio 页面保护当前 Studio 自身进程，禁止在页内停止或重启它，避免自终止。控制写请求要求同源页面与 `x-memorycore-control: 1` 请求头。

当前服务定义仍指向本机既有安装路径，生产切流前不改变其启停目标；只读隔离测试使用独立临时服务定义，不触碰真实服务。

## 模型兼容

Magpie 桌面应用管理模型账号与路由，网页链接打开本地模型目录。ModelHub 默认只请求会话绑定视图，完整管理保留在 `/?view=full`。全新 Magpie 预设将 `chat-fast` 和 `extract-cheap` 映射到 `auto/deepseek-v4.1-flash`，`chat-pro` 映射到 `auto/deepseek-v4-pro`，`dsh` 映射到 `group/dsh`。模型可用性取决于本机 Magpie 目录。既有提供商和别名按原配置解析。

已有客户端继续使用原地址。切换到共端口时，仅将需要记忆代理的客户端指向 `http://127.0.0.1:3737/v1`。普通 Responses 透传，记忆注入按原 Chat Completions 链路处理。旧适配器默认仍依赖独立 3739。旧程序、开机任务、终端设置和运行数据由原安装维护。

## 版本与恢复

`baseline-20261216` 保存整合前的源码基线和本地工作区依赖关系。首个提交与 sources.json 记录了来源版本。运行数据、真实记忆库、密钥、依赖目录及个人实验材料由原工作区保管。旧版本中的历史名称仅用于溯源。

可在空目录用 `git clone --branch suite-20261216 <bundle文件路径> recovered` 恢复整合版，或用 `baseline-20261216` 恢复基线。恢复后切换到对应目录，执行 `npm ci --ignore-scripts`。基线用于对比历史源码，运行整合版时使用 suite 标签。
