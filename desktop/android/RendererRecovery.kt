// ใส่ลงโปรเจกต์ Android โดย desktop/android/prepare.sh (แทน __PACKAGE__ ด้วย package ของแอป)
//
// ตัวเรนเดอร์ของ WebView (โปรเซสแยก) ถูกปิด — หน่วยความจำไม่พอ (lowmemorykiller) หรือเรนเดอร์ล่ม:
// ค่าเริ่มต้นของ Android คือปิดแอปทั้งแอป (onRenderProcessGone คืน false) ผู้ใช้เห็นหน้าต่าง "แอปหยุดทำงาน"
// ที่นี่รับเหตุการณ์นั้นแทน: ถอด WebView ที่ตายแล้วทิ้ง (ใช้ซ้ำไม่ได้ตามเอกสาร Android) แล้วเปิดแอปใหม่ทั้งโปรเซส
// (Gateway ในแอป + หน้าเว็บเริ่มใหม่สะอาด · หน้าเว็บกู้โชว์ที่บันทึกอัตโนมัติไว้เอง)
// ถ้าแอปอยู่เบื้องหลังตอนนั้น (Android ไม่ให้เปิดหน้าจอจากเบื้องหลัง) จะเปิดใหม่ทันทีที่ผู้ใช้กลับมาที่แอป
// กันวนไม่รู้จบ: ตายเกิน 3 ครั้งใน 2 นาที → ปิดแอปเฉย ๆ ไม่เปิดใหม่
//
// WebViewClient ของ wry (RustWebViewClient) ถูกสร้างขึ้นตอน build จากซอร์สของ wry แก้ตรง ๆ ไม่ได้
// จึงห่อด้วยตัวกลางที่ส่งต่อทุกเมธอดให้ตัวเดิม และเพิ่มแค่ onRenderProcessGone
// (wry ตั้ง WebViewClient หลังเรียก onWebViewCreate → รอจนตั้งเสร็จแล้วค่อยห่อ)
package __PACKAGE__

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.annotation.RequiresApi
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner

object RendererRecovery {
    private const val TAG = "WebMix"
    private const val PREFS = "webmix-renderer"
    private const val WINDOW_MS = 120_000L
    private const val MAX_RESTARTS = 3
    @Volatile private var pending = false

    fun install(activity: Activity, webView: WebView) {
        if (Build.VERSION.SDK_INT < 26) return
        wrapWhenReady(activity, webView, 0)
    }

    // เรียกจาก MainActivity.onResume: ตัวเรนเดอร์ตายระหว่างอยู่เบื้องหลัง → เปิดแอปใหม่ตอนนี้
    fun onResume(activity: Activity) {
        if (pending) restart(activity)
    }

    @RequiresApi(26)
    private fun wrapWhenReady(activity: Activity, webView: WebView, tries: Int) {
        Handler(Looper.getMainLooper()).postDelayed({
            val cur = webView.webViewClient
            when {
                cur is Client -> Unit
                // ก่อน wry ตั้งค่า ได้ WebViewClient เปล่าของระบบ (ชื่อคลาสของ wry อาจถูก R8 เปลี่ยนใน release)
                cur.javaClass != WebViewClient::class.java ->
                    webView.webViewClient = Client(cur) { view, detail -> onGone(activity, view, detail) }
                tries < 200 -> wrapWhenReady(activity, webView, tries + 1)
                else -> Log.w(TAG, "renderer recovery: WebViewClient not set (${cur.javaClass.name})")
            }
        }, if (tries == 0) 0L else 50L)
    }

    @RequiresApi(26)
    private fun onGone(activity: Activity, view: WebView, detail: RenderProcessGoneDetail): Boolean {
        Log.w(TAG, "WebView renderer gone (crashed=${detail.didCrash()}, priority=${detail.rendererPriorityAtExit()}) — restarting app")
        try {
            (view.parent as? ViewGroup)?.removeView(view)
            view.destroy()
        } catch (e: Exception) {
            Log.w(TAG, "renderer recovery: destroy failed: $e")
        }
        val prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val now = System.currentTimeMillis()
        val recent = (prefs.getString("t", "") ?: "").split(',').mapNotNull { it.toLongOrNull() }.filter { (now - it) in 0L..WINDOW_MS }
        if (recent.size >= MAX_RESTARTS) {
            Log.e(TAG, "WebView renderer gone ${recent.size + 1} times in ${WINDOW_MS / 1000}s — not restarting")
            prefs.edit().remove("t").commit()
            activity.finishAffinity()
            return true
        }
        prefs.edit().putString("t", (recent + now).joinToString(",")).commit()
        pending = true
        val visible = (activity as? LifecycleOwner)?.lifecycle?.currentState?.isAtLeast(Lifecycle.State.STARTED) ?: true
        if (visible) restart(activity) else Log.w(TAG, "renderer recovery: app in background — restart on resume")
        return true
    }

    private fun restart(activity: Activity) {
        pending = false
        val intent = activity.packageManager.getLaunchIntentForPackage(activity.packageName) ?: Intent(activity, activity.javaClass)
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        try {
            activity.startActivity(intent)
        } catch (e: Exception) {
            Log.e(TAG, "renderer recovery: relaunch failed: $e")
        }
        activity.finishAffinity()
        // เริ่มโปรเซสใหม่ทั้งหมด (Gateway ในแอป, สถานะ Rust) — ระบบเปิด Activity ที่สั่งไว้ในโปรเซสใหม่
        Runtime.getRuntime().exit(0)
    }

    // ส่งต่อทุกอย่างให้ WebViewClient เดิมของ wry (โหลดหน้า / IPC / custom protocol ทำงานเหมือนเดิม)
    @RequiresApi(26)
    private class Client(
        private val inner: WebViewClient,
        private val gone: (WebView, RenderProcessGoneDetail) -> Boolean
    ) : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
            inner.shouldInterceptRequest(view, request)
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
            inner.shouldOverrideUrlLoading(view, request)
        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) = inner.onPageStarted(view, url, favicon)
        override fun onPageFinished(view: WebView, url: String) = inner.onPageFinished(view, url)
        override fun onPageCommitVisible(view: WebView, url: String) = inner.onPageCommitVisible(view, url)
        override fun onLoadResource(view: WebView, url: String) = inner.onLoadResource(view, url)
        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) = inner.doUpdateVisitedHistory(view, url, isReload)
        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) =
            inner.onReceivedError(view, request, error)
        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) =
            inner.onReceivedHttpError(view, request, errorResponse)
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean = gone(view, detail)
    }
}
