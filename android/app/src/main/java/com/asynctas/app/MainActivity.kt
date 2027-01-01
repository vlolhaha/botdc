package com.asynctas.app

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.net.Uri
import android.webkit.ValueCallback
import android.widget.FrameLayout
import androidx.activity.result.contract.ActivityResultContract
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import java.util.Locale

class MainActivity : AppCompatActivity() {

    companion object {
        @Volatile var isForeground = false
        private const val REQ_NOTIFICATIONS = 100
    }

    private lateinit var webView: WebView
    private var filePickerCallback: ValueCallback<Array<Uri>>? = null

    private val filePicker = registerForActivityResult(
        object : ActivityResultContract<Intent, Array<Uri>?>() {
            override fun createIntent(context: android.content.Context, input: Intent): Intent = input
            override fun parseResult(resultCode: Int, result: Intent?): Array<Uri>? {
                if (resultCode == Activity.RESULT_OK && result?.data != null) {
                    return arrayOf(result.data!!)
                }
                return null
            }
        }
    ) { uris ->
        filePickerCallback?.onReceiveValue(uris)
        filePickerCallback = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        NotificationHelper.ensureChannel(this)
        setContentView(R.layout.activity_main)
        webView = findViewById(R.id.webView)
        setupWebView()
        handleDeepLink(intent)
        requestNotificationsPermission()
        PushRegistrar.registerCurrentToken(this)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleDeepLink(intent)
    }

    override fun onResume() {
        super.onResume()
        isForeground = true
        if (this::webView.isInitialized) PushRegistrar.registerCurrentToken(this)
    }

    override fun onPause() {
        isForeground = false
        super.onPause()
    }

    override fun onBackPressed() {
        if (this::webView.isInitialized && webView.canGoBack()) webView.goBack()
        else super.onBackPressed()
    }

    override fun onDestroy() {
        super.onDestroy()
        if (this::webView.isInitialized) {
            webView.stopLoading()
            webView.destroy()
        }
    }

    private fun handleDeepLink(intent: Intent?) {
        val url = intent?.dataString ?: intent?.getStringExtra("url") ?: ""
        if (!this::webView.isInitialized) return
        if (url.isBlank() || !url.startsWith("http")) {
            webView.loadUrl(PushRegistrar.SITE_URL)
            return
        }
        webView.loadUrl(url)
    }

    private fun requestNotificationsPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val already = ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            if (already == PackageManager.PERMISSION_GRANTED) return
            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIFICATIONS)
        }
    }

    private fun setupWebView() {
        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.cacheMode = WebSettings.LOAD_DEFAULT
        settings.builtInZoomControls = true
        settings.displayZoomControls = false
        settings.setSupportMultipleWindows(false)

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                callback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams
            ): Boolean {
                filePickerCallback = callback
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT)
                val accept = fileChooserParams.acceptTypes?.firstOrNull()?.split(',')?.firstOrNull()
                    ?.trim()?.takeIf { it.contains('/') } ?: "*/*"
                try {
                    intent.type = accept
                    filePicker.launch(intent)
                } catch (e: Exception) {
                    filePickerCallback?.onReceiveValue(null)
                    filePickerCallback = null
                }
                return true
            }
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: android.webkit.WebResourceRequest?): Boolean {
                val url = request?.url?.toString() ?: return false
                val host = android.net.Uri.parse(url).host?.lowercase(Locale.US) ?: ""
                val allowed = host == "asynctas.cc.cd" || host.endsWith(".asynctas.cc.cd")
                    || host == "localhost" || host == "127.0.0.1"
                if (allowed) return false
                val external = Intent(Intent.ACTION_VIEW, Uri.parse(url))
                external.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                startActivity(external)
                return true
            }
        }

        webView.setDownloadListener(object : DownloadListener {
            override fun onDownloadStart(
                url: String?, userAgent: String?, contentDisposition: String?,
                mimetype: String?, contentLength: Long
            ) {
                try {
                    if (url.isNullOrBlank() || url.startsWith("blob:")) return
                    val request = android.app.DownloadManager.Request(Uri.parse(url))
                        .setMimeType(mimetype)
                        .setTitle("ASYNCTAS")
                        .setDescription("Tải file...")
                        .setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    val dm = getSystemService(DOWNLOAD_SERVICE) as android.app.DownloadManager
                    dm.enqueue(request)
                } catch (e: Exception) { /* bỏ qua */ }
            }
        })
    }
}
