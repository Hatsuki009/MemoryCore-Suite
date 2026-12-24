# MemoryCore Mobile Thin Native Shells

三端极薄原生壳参考脚手架，严格遵循 `memorycore/docs/JSBRIDGE-v1.md` 与「一套远程协议 + 一套 Mobile-First PWA 内核 + 三端极薄原生壳」原则。

## 目录结构

- `harmonyos-next/RemoteConsolePage.ets` — HarmonyOS NEXT（ArkTS + `ArkWeb` `javaScriptProxy`）
- `android/RemoteConsoleActivity.kt` — Android（Kotlin + `WebView` `@JavascriptInterface`）
- `ios/RemoteConsoleViewController.swift` — iOS（Swift + `WKWebView` `WKUserScript` / `WKScriptMessageHandler`）

## 统一桥接契约（`window.MemoryCoreNativeBridge`）

| 方法 | 用途 |
| :--- | :--- |
| `scanPairing()` | 拉起系统扫码，返回配对码或 `#pair=<code>` |
| `registerPush()` | 向系统 Push 服务注册令牌（仅用于唤醒，不携带业务正文） |
| `setBadge(count)` | 同步桌面应用未读审批角标 |
| `openSession(sessionId)` | 通知页面切换到指定 `sessionId` |

## 安全红线（必须遵守）

1. **禁止读取配对 Cookie**：原生壳不得通过 `CookieManager` / `WKHTTPCookieStore` 读取或导出 `HttpOnly` 设备 Cookie。
2. **推送载荷脱敏**：远程推送仅允许携带 `{ sessionId }` 或 `{ type: "approval" }`，严禁携带审批正文、记忆内容或凭据。
3. **禁止重写业务 UI**：所有会话、思考流、审批与设置界面均由 `/m/` PWA 统一承载。
