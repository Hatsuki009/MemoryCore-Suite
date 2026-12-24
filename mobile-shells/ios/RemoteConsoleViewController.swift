// iOS 极薄原生壳（Swift + WKWebView）
// 契约：memorycore/docs/JSBRIDGE-v1.md
import UIKit
import WebKit

final class RemoteConsoleViewController: UIViewController, WKScriptMessageHandler {
    private var webView: WKWebView!
    private let remoteURL = URL(string: "https://your-memorycore-origin.example/m/")!

    override func viewDidLoad() {
        super.viewDidLoad()
        let contentController = WKUserContentController()
        contentController.add(self, name: "memorycoreBridge")

        let bridgeScript = """
        window.MemoryCoreNativeBridge = {
          scanPairing: () => Promise.resolve(''),
          registerPush: () => Promise.resolve(''),
          setBadge: (count) => window.webkit.messageHandlers.memorycoreBridge.postMessage({ action: 'setBadge', count: Number(count) || 0 }),
          openSession: (sessionId) => window.webkit.messageHandlers.memorycoreBridge.postMessage({ action: 'openSession', sessionId: String(sessionId || '') })
        };
        """
        contentController.addUserScript(WKUserScript(source: bridgeScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        let config = WKWebViewConfiguration()
        config.userContentController = contentController
        webView = WKWebView(frame: view.bounds, configuration: config)
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(webView)
        webView.load(URLRequest(url: remoteURL))
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
        if action == "setBadge" {
            let count = max(0, body["count"] as? Int ?? 0)
            DispatchQueue.main.async {
                UIApplication.shared.applicationIconBadgeNumber = count
            }
        } else if action == "openSession", let sessionId = body["sessionId"] as? String, !sessionId.isEmpty {
            if let data = try? JSONSerialization.data(withJSONObject: [sessionId]),
               let json = String(data: data, encoding: .utf8) {
                webView.evaluateJavaScript("window.__memorycoreOpenSession?.(\(json)[0]);")
            }
        }
    }
}
