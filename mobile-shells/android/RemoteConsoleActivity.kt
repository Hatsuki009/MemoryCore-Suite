// Android 极薄原生壳（Kotlin + WebView）
// 契约：memorycore/docs/JSBRIDGE-v1.md
package dev.memorycore.remote

import android.annotation.SuppressLint
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject

class RemoteConsoleActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private val remoteUrl = "https://your-memorycore-origin.example/m/"

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            webViewClient = WebViewClient()
            addJavascriptInterface(NativeBridge(), "MemoryCoreNativeBridge")
        }
        setContentView(webView)
        webView.loadUrl(remoteUrl)
    }

    inner class NativeBridge {
        @JavascriptInterface
        fun scanPairing(): String {
            // TODO: 拉起系统扫码并返回配对码（严禁读取 WebView HttpOnly Cookie）
            return ""
        }

        @JavascriptInterface
        fun registerPush(): String {
            // TODO: 注册 FCM / 厂商推送（推送载荷仅传 sessionId）
            return ""
        }

        @JavascriptInterface
        fun setBadge(count: Int) {
            // TODO: 更新系统桌面角标
        }

        @JavascriptInterface
        fun openSession(sessionId: String) {
            runOnUiThread {
                val quoted = JSONObject.quote(sessionId)
                webView.evaluateJavascript("window.__memorycoreOpenSession?.($quoted);", null)
            }
        }
    }
}
