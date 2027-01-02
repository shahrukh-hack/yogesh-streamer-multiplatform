package com.yogesh.streamer

import android.annotation.SuppressLint
import android.app.UiModeManager
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.webkit.*
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback

class MainActivity : ComponentActivity() {

    private lateinit var rootLayout: FrameLayout
    private var webView: WebView? = null
    private lateinit var splashOverlay: FrameLayout
    private lateinit var splashTitleText: TextView
    private lateinit var splashStatusText: TextView
    private lateinit var splashSpinner: ProgressBar
    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null
    private var fullscreenContainer: FrameLayout? = null
    private var mainFrameFailed = false
    private var pageReady = false
    @Volatile
    private var isWebInputFocused = false
    @Volatile
    private var isUpdatingApk = false
    private var retryAttempts = 0
    private var lastBackExitPromptMs = 0L
    private val maxRetryAttempts = 10
    private val retryIntervalMs = 3000L
    private val loadWatchdogTimeoutMs = 15000L
    private val retryHandler = Handler(Looper.getMainLooper())
    private var pendingRetryRunnable: Runnable? = null
    private var loadWatchdogRunnable: Runnable? = null
    private val isTvDevice: Boolean by lazy { isTelevisionDevice() }

    private val targetUrl = "https://yogesh-streamer-bridge.onrender.com/app"

    private fun isTelevisionDevice(): Boolean {
        return try {
            val uiModeManager = getSystemService(Context.UI_MODE_SERVICE) as? UiModeManager
            val isTvUiMode = uiModeManager?.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION
            val hasLeanback = packageManager.hasSystemFeature(PackageManager.FEATURE_LEANBACK)
            val noTouchscreen = !packageManager.hasSystemFeature(PackageManager.FEATURE_TOUCHSCREEN)
            isTvUiMode || hasLeanback || noTouchscreen
        } catch (t: Throwable) {
            false
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Enable window hardware acceleration & keep TV screen awake during playback
        window.setFlags(
            WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
            WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED
        )
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        rootLayout = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#070A12"))
        }

        splashOverlay = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#070A12"))
            visibility = View.VISIBLE
            isFocusable = true
            isClickable = true

            val splashBox = LinearLayout(this@MainActivity).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                layoutParams = FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT,
                    FrameLayout.LayoutParams.MATCH_PARENT
                )
                setPadding(48, 48, 48, 48)
            }

            val logoView = ImageView(this@MainActivity).apply {
                setImageResource(R.drawable.splash_logo)
                scaleType = ImageView.ScaleType.FIT_CENTER
                layoutParams = LinearLayout.LayoutParams(180, 180).apply {
                    bottomMargin = 24
                }
            }

            splashSpinner = ProgressBar(this@MainActivity).apply {
                isIndeterminate = true
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    bottomMargin = 20
                }
            }

            splashTitleText = TextView(this@MainActivity).apply {
                text = "YOGESH STREAMER"
                setTextColor(Color.parseColor("#E5A93B"))
                textSize = 22f
                gravity = Gravity.CENTER
                setPadding(16, 0, 16, 10)
            }

            splashStatusText = TextView(this@MainActivity).apply {
                text = "⚡ Connecting to Cloud Cinema..."
                setTextColor(Color.parseColor("#CBD5E1"))
                textSize = 15f
                gravity = Gravity.CENTER
                setPadding(16, 0, 16, 0)
            }

            splashBox.addView(logoView)
            splashBox.addView(splashSpinner)
            splashBox.addView(splashTitleText)
            splashBox.addView(splashStatusText)
            addView(splashBox)

            setOnClickListener {
                retryNowManually()
            }
        }

        // Safely create WebView so TVs with disabled/missing Android System WebView show clear instructions instead of crashing
        val createdWebView = createSafeWebView()
        webView = createdWebView

        if (createdWebView != null) {
            rootLayout.addView(createdWebView)
        }
        rootLayout.addView(splashOverlay)
        setContentView(rootLayout)

        // Apply immersive mode AFTER setContentView() for Android 11-14 TV stability
        setImmersiveMode()

        if (createdWebView == null) {
            splashSpinner.visibility = View.GONE
            splashTitleText.text = "📺 Android System WebView Required"
            splashStatusText.text = "Please enable or update 'Android System WebView' in Google Play Store on your TV, then reopen Yogesh Streamer."
            splashOverlay.visibility = View.VISIBLE
            splashOverlay.isFocusable = true
            splashOverlay.requestFocus()
            return
        }

        configureWebView(createdWebView)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                handleSmartBackPress()
            }
        })

        startInitialLoad(createdWebView)
    }

    private fun handleSmartBackPress() {
        if (customView != null) {
            hideCustomView()
            return
        }
        val wv = webView
        if (wv == null || !pageReady) {
            finish()
            return
        }
        wv.evaluateJavascript("(function(){ return (typeof window.handleNativeBack === 'function') ? window.handleNativeBack() : 'exit'; })()") { raw ->
            val result = raw?.trim()?.replace("\"", "") ?: "exit"
            if (result != "handled") {
                val now = System.currentTimeMillis()
                if (now - lastBackExitPromptMs < 2200L) {
                    finish()
                } else {
                    lastBackExitPromptMs = now
                    Toast.makeText(this, "Press Back again to exit Yogesh Streamer", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun createSafeWebView(): WebView? {
        return try {
            WebView(this).apply {
                layoutParams = ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
                )
                setBackgroundColor(Color.parseColor("#070A12"))
                isFocusable = true
                isFocusableInTouchMode = true
            }
        } catch (t: Throwable) {
            t.printStackTrace()
            null
        }
    }

    private fun startInitialLoad(wv: WebView) {
        pageReady = false
        mainFrameFailed = false
        splashOverlay.visibility = View.VISIBLE
        splashSpinner.visibility = View.VISIBLE
        splashTitleText.text = "YOGESH STREAMER"
        splashStatusText.text = "⚡ Connecting to Cloud Cinema..."
        armLoadWatchdog()
        wv.loadUrl(targetUrl)
    }

    private fun retryNowManually() {
        val wv = webView ?: return
        cancelPendingRetry()
        cancelLoadWatchdog()
        retryAttempts = 0
        mainFrameFailed = false
        pageReady = false
        splashOverlay.visibility = View.VISIBLE
        splashSpinner.visibility = View.VISIBLE
        splashTitleText.text = "YOGESH STREAMER"
        splashStatusText.text = "⚡ Reconnecting to Cloud Cinema..."
        armLoadWatchdog()
        wv.stopLoading()
        wv.loadUrl(targetUrl)
    }

    private fun cancelPendingRetry() {
        pendingRetryRunnable?.let { retryHandler.removeCallbacks(it) }
        pendingRetryRunnable = null
    }

    private fun cancelLoadWatchdog() {
        loadWatchdogRunnable?.let { retryHandler.removeCallbacks(it) }
        loadWatchdogRunnable = null
    }

    private fun armLoadWatchdog() {
        cancelLoadWatchdog()
        val watchdog = Runnable {
            if (!pageReady && !isFinishing) {
                scheduleColdStartRetry("Waking cloud server (taking longer than usual)...")
            }
        }
        loadWatchdogRunnable = watchdog
        retryHandler.postDelayed(watchdog, loadWatchdogTimeoutMs)
    }

    private fun scheduleColdStartRetry(reason: String? = null) {
        mainFrameFailed = true
        pageReady = false
        cancelLoadWatchdog()
        splashOverlay.visibility = View.VISIBLE
        splashOverlay.isFocusable = true
        splashOverlay.requestFocus()
        cancelPendingRetry()

        if (retryAttempts < maxRetryAttempts) {
            retryAttempts += 1
            splashSpinner.visibility = View.VISIBLE
            splashTitleText.text = "⚡ Waking Yogesh Streamer Cloud..."
            val prefix = if (!reason.isNullOrBlank()) "$reason\n" else ""
            splashStatusText.text = "${prefix}Attempt $retryAttempts/$maxRetryAttempts • Retrying in 3s... (Press OK to retry now)"
            val runnable = Runnable {
                mainFrameFailed = false
                armLoadWatchdog()
                webView?.stopLoading()
                webView?.loadUrl(targetUrl)
            }
            pendingRetryRunnable = runnable
            retryHandler.postDelayed(runnable, retryIntervalMs)
        } else {
            splashSpinner.visibility = View.GONE
            splashTitleText.text = "☁️ Could Not Reach Cloud Server"
            splashStatusText.text = "Check your TV Wi-Fi/Ethernet connection, then press OK on remote to retry."
        }
    }

    private fun setImmersiveMode() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                window.setDecorFitsSystemWindows(false)
                window.insetsController?.let { controller ->
                    controller.hide(WindowInsets.Type.statusBars() or WindowInsets.Type.navigationBars())
                    controller.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                }
            } else {
                @Suppress("DEPRECATION")
                window.decorView.systemUiVisibility = (
                    View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    or View.SYSTEM_UI_FLAG_FULLSCREEN
                    or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                )
            }
        } catch (t: Throwable) {
            t.printStackTrace()
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView(wv: WebView) {
        val deviceTag = if (isTelevisionDevice()) "(Android; AndroidTV; LeanbackTV)" else "(Android; Mobile)"
        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = true
            allowContentAccess = true
            loadWithOverviewMode = true
            useWideViewPort = true
            builtInZoomControls = false
            displayZoomControls = false
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = "${userAgentString} YogeshStreamerNativeApp/2.4.1 $deviceTag"
        }
        // NOTE: Do NOT call wv.setLayerType(View.LAYER_TYPE_HARDWARE, null) on WebView!
        // The window is already hardware-accelerated; forcing an offscreen hardware layer
        // on a full-screen 1080p/4K Android TV WebView exceeds GL_MAX_TEXTURE_SIZE and causes blank screens.

        wv.addJavascriptInterface(AndroidNativeBridge(this), "AndroidBridge")

        wv.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                mainFrameFailed = false
                if (!pageReady) {
                    splashOverlay.visibility = View.VISIBLE
                    splashSpinner.visibility = View.VISIBLE
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (!mainFrameFailed) {
                    pageReady = true
                    cancelPendingRetry()
                    cancelLoadWatchdog()
                    retryAttempts = 0
                    splashOverlay.visibility = View.GONE
                    splashOverlay.isFocusable = false
                    view?.requestFocus()
                }
            }

            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                if (request?.isForMainFrame == true) {
                    val desc = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) error?.description?.toString() else null
                    scheduleColdStartRetry(desc)
                }
            }

            override fun onReceivedHttpError(view: WebView?, request: WebResourceRequest?, errorResponse: WebResourceResponse?) {
                if (request?.isForMainFrame == true && (errorResponse?.statusCode ?: 0) >= 500) {
                    scheduleColdStartRetry("Server waking up (HTTP ${errorResponse?.statusCode})")
                }
            }

            override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                // Recover gracefully if a low-RAM Android TV kills the WebView renderer process
                try {
                    view?.let { old ->
                        rootLayout.removeView(old)
                        old.destroy()
                    }
                    val fresh = createSafeWebView()
                    webView = fresh
                    if (fresh != null) {
                        rootLayout.addView(fresh, 0)
                        configureWebView(fresh)
                        startInitialLoad(fresh)
                    }
                } catch (t: Throwable) {
                    t.printStackTrace()
                }
                return true
            }

            override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
                val uri = request?.url ?: return super.shouldInterceptRequest(view, request)
                if (!"GET".equals(request.method, ignoreCase = true)) {
                    return super.shouldInterceptRequest(view, request)
                }
                val rawPath = uri.encodedPath ?: return super.shouldInterceptRequest(view, request)
                val decodedPath = Uri.decode(rawPath)

                try {
                    // 1. Direct On-Device NetMirror Catalogs & Search (runs on user's own phone/TV IP — no TMDB, no Render AWS block)
                    if (decodedPath.startsWith("/catalog/") && decodedPath.contains("native_netmirror_")) {
                        val ott = when {
                            decodedPath.contains("_prime") -> "pv"
                            decodedPath.contains("_hotstar") -> "hs"
                            else -> "nf"
                        }
                        val searchQuery = if (decodedPath.contains("search=")) {
                            decodedPath.substringAfter("search=").removeSuffix(".json")
                        } else ""
                        val json = com.yogesh.streamer.core.scrapers.NetMirrorScraper.fetchCatalogJson(ott, searchQuery)
                        return buildJsonResponse(json)
                    }

                    // 2. Direct On-Device NetMirror Multi-Season Metadata
                    if (decodedPath.startsWith("/meta/") && decodedPath.contains("native:nm:")) {
                        val rest = decodedPath.substringAfter("native:nm:").removeSuffix(".json")
                        val parts = rest.split(":")
                        val ott = parts.getOrNull(0) ?: "nf"
                        val itemId = parts.getOrNull(1) ?: ""
                        val json = com.yogesh.streamer.core.scrapers.NetMirrorScraper.fetchMetaJson(ott, itemId)
                        return buildJsonResponse(json)
                    }

                    // 3. Direct On-Device NetMirror HLS Streams (movie/root native:nm: and episode native:nmep:)
                    if (decodedPath.startsWith("/stream/") && (decodedPath.contains("native:nm:") || decodedPath.contains("native:nmep:"))) {
                        val rest = if (decodedPath.contains("native:nmep:")) {
                            decodedPath.substringAfter("native:nmep:").removeSuffix(".json")
                        } else {
                            decodedPath.substringAfter("native:nm:").removeSuffix(".json")
                        }
                        val parts = rest.split(":")
                        val ott = parts.getOrNull(0) ?: "nf"
                        val itemId = parts.getOrNull(1) ?: ""
                        val json = com.yogesh.streamer.core.scrapers.NetMirrorScraper.fetchStreamsJson(ott, itemId)
                        return buildJsonResponse(json)
                    }
                } catch (t: Throwable) {
                    t.printStackTrace()
                }
                return super.shouldInterceptRequest(view, request)
            }

            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val url = request?.url?.toString() ?: return false
                if (url.startsWith("intent:") || url.startsWith("vlc:") || url.startsWith("market:")) {
                    try {
                        val intent = Intent.parseUri(url, Intent.URI_INTENT_SCHEME)
                        startActivity(intent)
                        return true
                    } catch (e: Exception) {
                        e.printStackTrace()
                    }
                }
                return false
            }
        }

        wv.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                super.onProgressChanged(view, newProgress)
                if (!pageReady && !mainFrameFailed) {
                    if (newProgress in 1..99) {
                        splashStatusText.text = "⚡ Loading Yogesh Streamer... $newProgress%"
                    }
                    if (newProgress >= 85) {
                        // Reveal UI once DOM & scripts are ready even if slow remote posters are still streaming in
                        pageReady = true
                        cancelPendingRetry()
                        cancelLoadWatchdog()
                        retryAttempts = 0
                        splashOverlay.visibility = View.GONE
                        splashOverlay.isFocusable = false
                        view?.requestFocus()
                    }
                }
            }

            override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                if (customView != null) {
                    callback?.onCustomViewHidden()
                    return
                }

                customView = view
                customViewCallback = callback

                fullscreenContainer = FrameLayout(this@MainActivity).apply {
                    layoutParams = ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    )
                    setBackgroundColor(Color.BLACK)
                    addView(view)
                }

                (window.decorView as ViewGroup).addView(fullscreenContainer)
                requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                setImmersiveMode()
            }

            override fun onHideCustomView() {
                hideCustomView()
            }
        }
    }

    private fun hideCustomView() {
        fullscreenContainer?.let { container ->
            customView?.let { v -> container.removeView(v) }
            (window.decorView as ViewGroup).removeView(container)
        }
        customView = null
        fullscreenContainer = null
        customViewCallback?.onCustomViewHidden()
        customViewCallback = null
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        setImmersiveMode()
    }

    private fun mapTvKeyName(keyCode: Int): String? = when (keyCode) {
        KeyEvent.KEYCODE_DPAD_UP -> "ArrowUp"
        KeyEvent.KEYCODE_DPAD_DOWN -> "ArrowDown"
        KeyEvent.KEYCODE_DPAD_LEFT -> "ArrowLeft"
        KeyEvent.KEYCODE_DPAD_RIGHT -> "ArrowRight"
        KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "Enter"
        KeyEvent.KEYCODE_MENU -> "Menu"
        in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 -> (keyCode - KeyEvent.KEYCODE_0).toString()
        else -> null
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val keyCode = event.keyCode
        // Handle Retry from Splash Screen with TV Remote OK
        if (splashOverlay.visibility == View.VISIBLE &&
            (keyCode == KeyEvent.KEYCODE_DPAD_CENTER || keyCode == KeyEvent.KEYCODE_ENTER || keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER)
        ) {
            if (event.action == KeyEvent.ACTION_DOWN) retryNowManually()
            return true
        }

        // Intercept TV Remote D-pad & OK BEFORE Chromium WebView's own spatial focus engine
        // so WebView never double-jumps or swallows DPAD_CENTER presses.
        if (isTvDevice && pageReady && customView == null && splashOverlay.visibility != View.VISIBLE) {
            val mappedKey = mapTvKeyName(keyCode)
            if (mappedKey != null) {
                val shouldIntercept = if (isWebInputFocused) {
                    // While typing in Search input, let IME/input handle typing keys, but allow D-pad Down to exit into results
                    keyCode == KeyEvent.KEYCODE_DPAD_DOWN
                } else {
                    true
                }
                if (shouldIntercept) {
                    if (event.action == KeyEvent.ACTION_DOWN) {
                        webView?.evaluateJavascript(
                            "(function(){ if(typeof window.handleAndroidTvKey==='function'){ window.handleAndroidTvKey('$mappedKey'); } })()",
                            null
                        )
                    }
                    return true
                }
            }
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        when (keyCode) {
            KeyEvent.KEYCODE_BACK, KeyEvent.KEYCODE_BUTTON_B -> {
                handleSmartBackPress()
                return true
            }
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onPause() {
        webView?.onPause()
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        webView?.onResume()
        if (splashOverlay.visibility != View.VISIBLE) {
            webView?.requestFocus()
        }
        setImmersiveMode()
    }

    override fun onDestroy() {
        cancelPendingRetry()
        cancelLoadWatchdog()
        retryHandler.removeCallbacksAndMessages(null)
        webView?.destroy()
        webView = null
        super.onDestroy()
    }

    inner class AndroidNativeBridge(private val context: Context) {
        @JavascriptInterface
        fun playInExoPlayer(payloadJson: String) {
            runOnUiThread {
                try {
                    val intent = Intent(context, ExoPlayerActivity::class.java).apply {
                        putExtra(ExoPlayerActivity.EXTRA_PAYLOAD, payloadJson)
                    }
                    context.startActivity(intent)
                } catch (e: Exception) {
                    e.printStackTrace()
                }
            }
        }

        @JavascriptInterface
        fun openInExternalPlayer(streamUrl: String) {
            try {
                val intent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(Uri.parse(streamUrl), "video/*")
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(Intent.createChooser(intent, "Open Stream In"))
            } catch (e: Exception) {
                e.printStackTrace()
            }
        }

        @JavascriptInterface
        fun setInputFocused(focused: Boolean) {
            isWebInputFocused = focused
        }

        @JavascriptInterface
        fun installApkUpdate(downloadUrl: String) {
            if (isUpdatingApk) {
                runOnUiThread {
                    Toast.makeText(context, "Update download already in progress...", Toast.LENGTH_SHORT).show()
                }
                return
            }
            isUpdatingApk = true
            Thread {
                try {
                    com.yogesh.streamer.core.updater.AppUpdater.downloadAndInstallApkSync(
                        context = this@MainActivity,
                        optionalUrl = downloadUrl
                    ) { pct, msg ->
                        runOnUiThread {
                            val safeMsg = org.json.JSONObject.quote(msg)
                            webView?.evaluateJavascript(
                                "(function(){ if(typeof window.onNativeUpdateProgress==='function'){ window.onNativeUpdateProgress($pct, $safeMsg); } })()",
                                null
                            )
                        }
                    }
                } finally {
                    isUpdatingApk = false
                }
            }.start()
        }

        @JavascriptInterface
        fun isTv(): Boolean = isTvDevice

        @JavascriptInterface
        fun getAppVersion(): String = "2.4.1"
    }

    private fun buildJsonResponse(json: String): WebResourceResponse {
        val headers = mapOf(
            "Access-Control-Allow-Origin" to "*",
            "Cache-Control" to "no-cache"
        )
        return WebResourceResponse(
            "application/json",
            "UTF-8",
            200,
            "OK",
            headers,
            java.io.ByteArrayInputStream(json.toByteArray(Charsets.UTF_8))
        )
    }
}
