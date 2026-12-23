# MemoryCore Remote Protocol v1

`3737` 是移动端唯一入口和鉴权边界。`3743` 的 `/api/v1/im/control/*` 只接受回环请求，由 `memorycore` 通过 HTTP 调用，不跨子包静态导入。
当 `3737` 因 LAN 调试或反代而接受非回环来源时，除 `/m*` 与 `/api/remote/v1/*` 外的 Studio 路径一律返回 `403`，不会顺带暴露原有工作台。

## 配对与访问策略

- 默认只允许回环访问，`3737` 仍绑定 `127.0.0.1`。
- 在电脑打开 `/ops` 生成两分钟有效、单次消费的配对码和 QR。QR 内容为 `/m/#pair=<code>`，配对码位于 URL fragment，不进入 HTTP 请求行或日志。
- 手机兑换后获得 `HttpOnly`、`SameSite=Strict` 设备 Cookie；服务端只保存随机令牌的摘要哈希，设备可在 `/m` 设置页撤销。
- HTTPS 反代必须同时配置 `MEMORYCORE_TRUSTED_PROXIES`（逗号分隔的具体 IPv6/IPv4 地址或 IPv4 CIDR）和 `MEMORYCORE_REMOTE_ORIGIN=https://...`。只有来自受信代理且 `x-forwarded-proto: https` 的请求才被接受，Origin 固定等于配置值。
- 未经显式配置，任何 `x-forwarded-*` 请求都按不可信来源拒绝。
- 内网调试可显式设置 `ALLOW_LAN_HTTP_DEV=1`。套件入口会因此把 Studio 监听地址改为 `0.0.0.0`，并只允许回环和 RFC1918/链路本地私网地址；默认关闭。若 `3737` 由独立命令启动，还需自行传 `--host 0.0.0.0`。
- `ALLOW_LAN_HTTP_DEV=1` 且未配置外部 Origin 时，QR 会尝试使用首个私网 IPv4 地址；多网卡环境建议显式配置 `MEMORYCORE_REMOTE_ORIGIN=http://<局域网IP>:3737`。

配置示例：

```powershell
# 内网手机调试（明文 HTTP，仅限开发）
$env:ALLOW_LAN_HTTP_DEV = '1'

# 公网隧道或 HTTPS 反代
$env:MEMORYCORE_TRUSTED_PROXIES = '127.0.0.1,::1'
$env:MEMORYCORE_REMOTE_ORIGIN = 'https://memory.example.com'
```

## 移动端 API

所有路径位于 `/api/remote/v1`，除配对交换外均要求设备 Cookie。写操作要求同源 Origin 和 JSON 请求体；响应禁止缓存。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| `POST` | `/pairing/start` | 仅回环直连可调用，生成一次性配对码 |
| `POST` | `/pair` | 兑换 `{code, deviceName}` 并设置设备 Cookie |
| `GET` | `/me` | 当前设备与传输安全信息 |
| `DELETE` | `/device` | 撤销当前设备 |
| `GET` | `/sessions` | 统一 Bot/Agent 会话列表 |
| `POST` | `/sessions/:id/command` | 发送指令，支持 `Idempotency-Key` |
| `POST` | `/sessions/:id/abort` | 一键中止运行中的任务 |
| `PUT` | `/sessions/:id/memory-mode` | 切换 `shared / isolated / bypass` |
| `GET` | `/approvals` | 通用待审批列表 |
| `POST` | `/approvals/:id` | 提交 `decision`（`allow` / `deny`）与 `source` |
| `GET` | `/stream` | SSE 实时事件流 |

会话 `id` 是面向移动端的稳定不透明标识；服务端将其映射回现有 IM 绑定的平台、适配器与通道。远程指令进入现有 `handleEnvelope` 执行链，不复制另一套 Agent 调度逻辑。

## SSE 事件

每帧使用默认 `message` 事件，负载统一为：

```json
{
  "v": 1,
  "id": "128",
  "type": "thought.delta",
  "sessionId": "s1_...",
  "ts": 1790000000000,
  "data": {}
}
```

事件类型包括：

- `snapshot`：连接或事件缺口后的会话与审批快照。
- `session.updated`
- `task.started`、`task.waiting`、`task.completed`、`task.failed`、`task.aborted`
- `thought.delta`、`assistant.message`
- `approval.requested`、`approval.resolved`

每个事件带单调递增 `id`。重连携带 `Last-Event-ID` 时，网关只补发连续缓冲区中的增量；发生缺口则返回 `snapshot`。SSE 无重放持久化，不能替代会话与审批 API。

## 通用审批结构

审批源以 provider 注册，`dsh` 是首个实现；后续 Codex / 反重力可提供同一结构：

```json
{
  "approvalId": "A1B",
  "source": "dsh",
  "title": "DSH 工具调用：shell",
  "detail": "执行命令的上下文说明",
  "status": "pending",
  "createdAt": 1790000000000,
  "expiresAt": 1790000600000,
  "sessionId": "s1_..."
}
```

动作只接受 `allow` 或 `deny`。重复操作、过期操作或已结束的审批返回冲突，不会再次放行。
