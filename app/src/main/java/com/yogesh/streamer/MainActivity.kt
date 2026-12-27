package com.yogesh.streamer

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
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
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import com.yogesh.streamer.core.audio.StartupAudioManager

class MainActivity : ComponentActivity() {

    private lateinit var webView: WebView
    private lateinit var progressBar: ProgressBar
    private lateinit var errorLayout: FrameLayout
    private lateinit var splashTitleText: TextView
    private lateinit var splashStatusText: TextView
    private lateinit var splashSpinner: ProgressBar
    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null
    private var fullscreenContainer: FrameLayout? = null
    private var hasPlayedAudio = false
    private var mainFrameFailed = false
    private var retryAttempts = 0
    private val maxRetryAttempts = 10
    private val retryIntervalMs = 3000L
    private val retryHandler = Handler(Looper.getMainLooper())
    private var pendingRetryRunnable: Runnable? = null

    private val targetUrl = "https://yogesh-streamer-bridge.onrender.com/app"

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Enable hardware acceleration & keep screen awake during live streams and movies
        window.setFlags(
            WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
            WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED
        )
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        setImmersiveMode()

        val rootLayout = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#070A12"))
        }

        webView = WebView(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#070A12"))
            isFocusable = true
            isFocusableInTouchMode = true
        }

        progressBar = ProgressBar(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                gravity = Gravity.CENTER
            }
            isIndeterminate = true
        }

        errorLayout = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#070A12"))
            visibility = View.GONE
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

            splashSpinner = ProgressBar(this@MainActivity).apply {
                isIndeterminate = true
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    bottomMargin = 28
                }
            }

            splashTitleText = TextView(this@MainActivity).apply {
                text = "⚡ Waking Yogesh Streamer Cloud Server..."
                setTextColor(Color.parseColor("#E5A93B"))
                textSize = 18f
                gravity = Gravity.CENTER
                setPadding(16, 0, 16, 12)
            }

            splashStatusText = TextView(this@MainActivity).apply {
                text = "Starting up... please wait a moment."
                setTextColor(Color.parseColor("#CBD5E1"))
                textSize = 14f
                gravity = Gravity.CENTER
                setPadding(16, 0, 16, 0)
            }

            splashBox.addView(splashSpinner)
            splashBox.addView(splashTitleText)
            splashBox.addView(splashStatusText)
            addView(splashBox)

            setOnClickListener {
                cancelPendingRetry()
                retryAttempts = 0
                mainFrameFailed = false
                visibility = View.GONE
                progressBar.visibility = View.VISIBLE
                webView.loadUrl(targetUrl)
            }
        }

        rootLayout.addView(webView)
        rootLayout.addView(progressBar)
        rootLayout.addView(errorLayout)
        setContentView(rootLayout)

        configureWebView()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (customView != null) {
                    hideCustomView()
                } else if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    finish()
                }
            }
        })

        webView.loadUrl(targetUrl)
    }

    private fun cancelPendingRetry() {
        pendingRetryRunnable?.let { retryHandler.removeCallbacks(it) }
        pendingRetryRunnable = null
    }

    private fun scheduleColdStartRetry() {
        mainFrameFailed = true
        progressBar.visibility = View.GONE
        errorLayout.visibility = View.VISIBLE
        cancelPendingRetry()

        if (retryAttempts < maxRetryAttempts) {
            retryAttempts += 1
            splashSpinner.visibility = View.VISIBLE
            splashTitleText.text = "⚡ Waking Yogesh Streamer Cloud Server..."
            splashStatusText.text = "Attempt $retryAttempts/$maxRetryAttempts • Auto-retrying in 3 seconds..."
            val runnable = Runnable {
                mainFrameFailed = false
                webView.loadUrl(targetUrl)
            }
            pendingRetryRunnable = runnable
            retryHandler.postDelayed(runnable, retryIntervalMs)
        } else {
            splashSpinner.visibility = View.GONE
            splashTitleText.text = "☁️ Cloud Server Still Starting"
            splashStatusText.text = "Tap screen or press OK on remote to retry now."
        }
    }

    private fun setImmersiveMode() {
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
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        webView.settings.apply {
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
            userAgentString = "${userAgentString} YogeshStreamerNativeApp/2.2.2 (Android; LeanbackTV)"
        }
        webView.setLayerType(View.LAYER_TYPE_HARDWARE, null)

        webView.addJavascriptInterface(AndroidNativeBridge(this), "AndroidBridge")

        webView.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                mainFrameFailed = false
                if (retryAttempts == 0) {
                    progressBar.visibility = View.VISIBLE
                    errorLayout.visibility = View.GONE
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (!mainFrameFailed) {
                    cancelPendingRetry()
                    retryAttempts = 0
                    progressBar.visibility = View.GONE
                    errorLayout.visibility = View.GONE
                }
            }

            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                if (request?.isForMainFrame == true) {
                    scheduleColdStartRetry()
                }
            }

            override fun onReceivedHttpError(view: WebView?, request: WebResourceRequest?, errorResponse: WebResourceResponse?) {
                if (request?.isForMainFrame == true && (errorResponse?.statusCode ?: 0) >= 500) {
                    scheduleColdStartRetry()
                }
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

        webView.webChromeClient = object : WebChromeClient() {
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

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        // Spatial navigation support for Smart TV Remotes
        when (keyCode) {
            KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER -> {
                if (errorLayout.visibility == View.VISIBLE) {
                    errorLayout.performClick()
                    return true
                }
                return super.onKeyDown(keyCode, event)
            }
            KeyEvent.KEYCODE_BACK, KeyEvent.KEYCODE_BUTTON_B -> {
                if (customView != null) {
                    hideCustomView()
                    return true
                }
                if (webView.canGoBack()) {
                    webView.goBack()
                    return true
                }
            }
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onPause() {
        webView.onPause()
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        setImmersiveMode()
        if (!hasPlayedAudio) {
            hasPlayedAudio = true
            StartupAudioManager.playStartupAudio(this)
        }
    }

    override fun onDestroy() {
        cancelPendingRetry()
        retryHandler.removeCallbacksAndMessages(null)
        webView.destroy()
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
        fun getAppVersion(): String = "2.2.2"
    }
}
