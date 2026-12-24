// HarmonyOS NEXT 极薄原生壳（ArkTS + ArkWeb）
// 契约：memorycore/docs/JSBRIDGE-v1.md
import web_webview from '@ohos.web.webview';
import notificationManager from '@ohos.notificationManager';

class MemoryCoreNativeBridge {
  private onScan: () => Promise<string>;
  private onPush: () => Promise<string>;
  private onOpenSession: (sessionId: string) => void;

  constructor(
    onScan: () => Promise<string>,
    onPush: () => Promise<string>,
    onOpenSession: (sessionId: string) => void,
  ) {
    this.onScan = onScan;
    this.onPush = onPush;
    this.onOpenSession = onOpenSession;
  }

  scanPairing(): Promise<string> {
    return this.onScan();
  }

  registerPush(): Promise<string> {
    return this.onPush();
  }

  setBadge(count: number): void {
    const safe = Math.max(0, Math.floor(Number(count) || 0));
    notificationManager.setBadgeNumber(safe).catch(() => {});
  }

  openSession(sessionId: string): void {
    if (sessionId) {
      this.onOpenSession(String(sessionId));
    }
  }
}

@Entry
@Component
struct RemoteConsolePage {
  private controller: web_webview.WebviewController = new web_webview.WebviewController();
  private remoteUrl: string = 'https://your-memorycore-origin.example/m/';

  private bridge: MemoryCoreNativeBridge = new MemoryCoreNativeBridge(
    async () => {
      // TODO: 接入 @kit.ScanKit scanBarcode.startScanForResult
      return '';
    },
    async () => {
      // TODO: 接入 @kit.PushKit pushService.getToken（推送载荷仅传 sessionId，严禁传正文）
      return '';
    },
    (sessionId: string) => {
      const safeId = JSON.stringify(sessionId);
      this.controller.runJavaScript(`window.__memorycoreOpenSession?.(${safeId});`).catch(() => {});
    },
  );

  build() {
    Column() {
      Web({ src: this.remoteUrl, controller: this.controller })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .javaScriptProxy({
          object: this.bridge,
          name: 'MemoryCoreNativeBridge',
          methodList: ['scanPairing', 'registerPush', 'setBadge', 'openSession'],
          controller: this.controller,
        })
        .width('100%')
        .height('100%')
    }
    .width('100%')
    .height('100%')
  }
}
