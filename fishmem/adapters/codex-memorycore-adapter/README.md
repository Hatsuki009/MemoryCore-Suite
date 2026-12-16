# codex-memorycore-adapter

本地 Codex Responses API 透明适配器：让 Codex 继续使用 OpenAI Responses API，同时在进入 Magpie 之前将 `/persona` 指令零 Token 拦截并路由给 `memorycore`。

## 链路拓扑

```text
Codex -> codex-memorycore-adapter (:3741) -> Magpie (:3425) -> memorycore (:3739) -> 上游模型
```

- `/persona`、`/persona list`、`/persona reset`、`/persona <id>`：由适配器拦截并直接转发给 `memorycore`，返回标准 Responses 结构（`usage.total_tokens = 0`）。
- 其他所有 `/v1/*` 请求：原样透传给 Magpie。

---

## 快速上手

### 1. 启动适配器

在仓库目录下运行：

```powershell
# 前台启动
npm start

# 或使用后台启动脚本（自动检查 3741 端口与 /health）
.\start-adapter.ps1
```

可选环境变量：
- `ADAPTER_HOST`（默认 `127.0.0.1`）
- `ADAPTER_PORT`（默认 `3741`）
- `ADAPTER_MAGPIE_URL`（默认 `http://127.0.0.1:3425`）
- `ADAPTER_MEMORYCORE_URL`（默认 `http://127.0.0.1:3739`）
- `ADAPTER_MEMORYCORE_SESSION`（默认 `proxy-default`）

### 2. 一键配置 Codex（自动备份 + 防坑清理）

默认读取 `$env:USERPROFILE\.codex\config.toml`，修改前自动备份为 `config.toml.bak-before-memorycore-setup-<timestamp>`：

```powershell
# 先预览变更（不写文件）
.\setup-codex-config.ps1 -DryRun

# 正式写入配置
.\setup-codex-config.ps1
```

如需参考脱敏配置结构，可查看 [config.example.toml](./config.example.toml)。配置完成后请完全退出并重新打开 Codex 使配置生效。

### 3. 只读自检

验证 `config.toml`、`3741` 端口监听、`/health` 接口、`/persona list` 零 Token 拦截以及普通请求转发：

```powershell
.\check-adapter.ps1
```

如上游 Magpie 尚未启动，仅想验证配置、监听、`/health` 与 `/persona list`，可附加 `-SkipForwardCheck`。

### 4. 安全回滚

如需恢复接入前的配置：

- 如果仓库 `backup/config.toml.before-integration` 存在，可直接运行 `restore-codex-memorycore.bat` 或 `.\restore-codex-memorycore.ps1 -DryRun` 预览后再回滚；
- 也可直接将 `setup-codex-config.ps1` 生成的 `config.toml.bak-before-memorycore-setup-<timestamp>` 覆盖回 `$env:USERPROFILE\.codex\config.toml`。

回滚后同样需要完全退出并重新打开 Codex。

---

## 常见防坑说明

### 为什么不要在顶层保留 `openai_base_url`？

如果 `config.toml` 顶层残留了类似：

```toml
openai_base_url = "http://127.0.0.1:3425/v1"
```

Codex 可能会优先使用顶层 `openai_base_url`，从而**覆盖** `[model_providers.magpie-memorycore]` 的 `base_url = "http://127.0.0.1:3741/v1"`，导致所有请求直接打到 Magpie `:3425` 并绕过适配器（`/persona` 指令也会失效）。

`setup-codex-config.ps1` 默认会自动检测并清理顶层 `openai_base_url`；`check-adapter.ps1` 也会将其标记为 `FAIL` 提醒处理。

---

## 本地测试

```powershell
npm test
```
