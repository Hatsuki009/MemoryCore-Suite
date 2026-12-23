# MemoryCore Native Bridge v1

本阶段不包含 Android、iOS 或 HarmonyOS 工程。PWA 只探测可选的 `window.MemoryCoreNativeBridge`，不把原生桥作为运行前提。

## 检测与能力

````js
const bridge = window.MemoryCoreNativeBridge || null;
const canScan = typeof bridge?.scanPairing === 'function';
````

宿主应在页面脚本执行前注入对象。每个方法都必须先做运行时存在性检查，功能缺失时 PWA 自动回退到系统相机扫码或手工输入配对码。

## 已使用的能力

```ts
interface MemoryCoreNativeBridge {
  scanPairing?(): Promise<string | { code?: string }> | string | { code?: string };
}
```

- `scanPairing()` 返回一次性配对码，或用户通过系统扫码得到的 `/m/#pair=<code>` 中提取出的 `code`。
- 该方法不能绕过 `3737` 的配对交换；拿到配对码后仍由 PWA 向服务端兑换设备 Cookie。

## 后续保留约定

后续原生壳可增加以下同名方法，PWA 会在对应阶段做能力探测后启用：

- `registerPush()`：由 APNs / FCM / 华为或鸿蒙 Push Kit 获取 opaque token，交给 PWA 或宿主已有的受信注册流程。
- `setBadge(count)`：同步待审批和应用角标。
- `openSession(sessionId)`：通知点击后打开指定移动会话。

宿主注入实现时不得读取页面中的配对 Cookie；通知点击只传 `sessionId`，实际数据仍由当前设备 Cookie 鉴权后获取。消息载荷不得携带审批详情、记忆正文或凭据。

## 三端映射

- Android WebView：`addJavascriptInterface`，只暴露白名单方法和 JSON 可序列化结果。
- iOS WKWebView：`WKScriptMessageHandler`，通过 `evaluateJavaScript` 返回结果。
- HarmonyOS NEXT ArkWeb：`javaScriptProxy` / `registerJavaScriptProxy` 暴露同一对象名。

三端只需实现相同的 `window.MemoryCoreNativeBridge` 形状，PWA 与 `/api/remote/v1` 协议无需分叉。
