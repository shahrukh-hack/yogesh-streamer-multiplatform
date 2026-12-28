package com.yogesh.streamer

import android.app.PictureInPictureParams
import android.app.UiModeManager
import android.content.Context
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Rational
import android.view.GestureDetector
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import kotlin.math.abs
import kotlin.math.roundToInt
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.drm.DefaultDrmSessionManager
import androidx.media3.exoplayer.drm.FrameworkMediaDrm
import androidx.media3.exoplayer.drm.LocalMediaDrmCallback
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import okhttp3.ConnectionPool
import okhttp3.OkHttpClient
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.TimeUnit

@OptIn(UnstableApi::class)
class ExoPlayerActivity : ComponentActivity() {

    companion object {
        const val EXTRA_PAYLOAD = "extra_exoplayer_payload"
        private const val PREFS_RESUME = "ys_exo_resume_positions"
        private const val DEFAULT_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    }

    private data class StreamEntry(
        val name: String,
        val url: String,
        val clearkey: String,
        val headers: Map<String, String>
    )

    private data class TrackOption(
        val label: String,
        val group: Tracks.Group?,
        val trackIndex: Int
    )

    private var player: ExoPlayer? = null
    private lateinit var playerView: PlayerView
    private lateinit var trackSelector: DefaultTrackSelector
    private lateinit var hudBar: LinearLayout
    private lateinit var controlsRow: LinearLayout
    private lateinit var titleView: TextView
    private lateinit var backBtn: TextView
    private lateinit var serverBtn: TextView
    private lateinit var qualityBtn: TextView
    private lateinit var audioBtn: TextView
    private lateinit var ccBtn: TextView
    private lateinit var zoomBtn: TextView
    private lateinit var speedBtn: TextView
    private lateinit var retryBtn: TextView
    private lateinit var centerOverlay: TextView
    private lateinit var unlockPill: TextView

    private val uiHandler = Handler(Looper.getMainLooper())
    private var hideOverlayRunnable: Runnable? = null
    private var hideUnlockRunnable: Runnable? = null
    private var isScreenLocked: Boolean = false

    private val isTvDevice: Boolean by lazy {
        try {
            val uiModeManager = getSystemService(Context.UI_MODE_SERVICE) as? UiModeManager
            val isTvUiMode = uiModeManager?.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION
            val hasLeanback = packageManager.hasSystemFeature(PackageManager.FEATURE_LEANBACK)
            val noTouchscreen = !packageManager.hasSystemFeature(PackageManager.FEATURE_TOUCHSCREEN)
            isTvUiMode || hasLeanback || noTouchscreen
        } catch (_: Throwable) {
            false
        }
    }

    private val sharedOkHttp: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectionPool(ConnectionPool(8, 5, TimeUnit.MINUTES))
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .retryOnConnectionFailure(true)
            .build()
    }

    private var streamTitle: String = "Yogesh Streamer Live"
    private var streamList: List<StreamEntry> = emptyList()
    private var currentIndex: Int = 0
    private var failedAttempts: Int = 0
    private var hasAppliedResume: Boolean = false

    private var qualityCapIndex: Int = 0 // 0=Auto, 1=480p, 2=720p, 3=1080p
    private val qualityCaps = listOf(
        "Auto" to Int.MAX_VALUE,
        "480p" to 480,
        "720p" to 720,
        "1080p" to 1080
    )

    private var resizeModeIndex: Int = 0
    private val resizeModes = listOf(
        "Fit" to AspectRatioFrameLayout.RESIZE_MODE_FIT,
        "Zoom" to AspectRatioFrameLayout.RESIZE_MODE_ZOOM,
        "Fill" to AspectRatioFrameLayout.RESIZE_MODE_FILL
    )

    private var speedIndex: Int = 0
    private val speedOptions = listOf(1.0f, 1.25f, 1.5f, 2.0f, 0.75f)

    private var audioOptions: List<TrackOption> = emptyList()
    private var currentAudioIndex: Int = 0
    private var subtitleOptions: List<TrackOption> = emptyList()
    private var currentSubtitleIndex: Int = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        window.setFlags(
            WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
            WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED
        )

        parsePayload(intent.getStringExtra(EXTRA_PAYLOAD))
        if (streamList.isEmpty()) {
            Toast.makeText(this, "No playable stream URL found", Toast.LENGTH_SHORT).show()
            finish()
            return
        }

        buildUi()
        setImmersiveMode()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                handlePlayerBackPress()
            }
        })

        playStreamAt(currentIndex)
    }

    private fun handlePlayerBackPress() {
        if (isScreenLocked) {
            setScreenLocked(false)
            return
        }
        // On TV, if the controls/HUD are open, dismiss them first instead of exiting playback immediately
        if (isTvDevice && (hudBar.visibility == View.VISIBLE || playerView.isControllerFullyVisible)) {
            playerView.hideController()
            hudBar.visibility = View.GONE
            playerView.requestFocus()
            return
        }
        saveResumePosition()
        finish()
    }

    private fun parsePayload(raw: String?) {
        if (raw.isNullOrBlank()) return
        try {
            val root = JSONObject(raw)
            streamTitle = root.optString("title", "Yogesh Streamer Live").ifBlank { "Yogesh Streamer Live" }
            val arr = root.optJSONArray("streams") ?: JSONArray()
            val list = mutableListOf<StreamEntry>()
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val u = obj.optString("url", "").trim()
                if (!u.startsWith("http")) continue
                val name = obj.optString("name", "Server ${i + 1}").trim()
                val ck = obj.optString("clearkey", "").trim()
                val hdrs = mutableMapOf<String, String>()
                val hObj = obj.optJSONObject("headers")
                if (hObj != null) {
                    val keys = hObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        val v = hObj.optString(k, "").trim()
                        if (k.isNotBlank() && v.isNotBlank()) hdrs[k] = v
                    }
                }
                list.add(StreamEntry(name, u, ck, hdrs))
            }
            streamList = list
            currentIndex = root.optInt("startIndex", 0).coerceIn(0, (list.size - 1).coerceAtLeast(0))
        } catch (e: Exception) {
            e.printStackTrace()
        }
    }

    private fun buildUi() {
        val root = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.BLACK)
        }

        playerView = PlayerView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            useController = true
            controllerShowTimeoutMs = 4500
            resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
            setShowBuffering(PlayerView.SHOW_BUFFERING_ALWAYS)
            setKeepContentOnPlayerReset(true)
            setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { visibility ->
                hudBar.visibility = visibility
            })
        }
        root.addView(playerView)

        hudBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(24, 18, 24, 18)
            setBackgroundColor(Color.parseColor("#CC070A12"))
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP
            )
        }

        backBtn = makePillButton("← Back") {
            saveResumePosition()
            finish()
        }
        hudBar.addView(backBtn)

        titleView = TextView(this).apply {
            text = streamTitle
            setTextColor(Color.WHITE)
            textSize = if (isTvDevice) 16f else 15f
            setTypeface(null, Typeface.BOLD)
            maxLines = 1
            setPadding(18, 0, 14, 0)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        hudBar.addView(titleView)

        val controlsScroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
        }
        controlsRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }

        serverBtn = makePillButton("Server 1/${streamList.size}") { switchToNextServer(manual = true) }
        qualityBtn = makePillButton("Quality: Auto") { cycleQualityCap() }
        audioBtn = makePillButton("Audio") { cycleAudioTrack() }.apply { visibility = View.GONE }
        ccBtn = makePillButton("CC: Off") { cycleSubtitleTrack() }.apply { visibility = View.GONE }
        zoomBtn = makePillButton("Zoom: Fit") { cycleResizeMode() }
        speedBtn = makePillButton("1.0x") { cyclePlaybackSpeed() }
        retryBtn = makePillButton("↻ Retry") {
            showCenterOverlay("↻ Reconnecting stream...")
            failedAttempts = 0
            playStreamAt(currentIndex)
        }

        controlsRow.addView(serverBtn)
        controlsRow.addView(qualityBtn)
        controlsRow.addView(audioBtn)
        controlsRow.addView(ccBtn)
        controlsRow.addView(zoomBtn)
        controlsRow.addView(speedBtn)
        controlsRow.addView(retryBtn)

        // Mobile-only Lock & Picture-in-Picture buttons (never on Android TV boxes)
        if (!isTvDevice) {
            val lockBtn = makePillButton("🔒 Lock") { setScreenLocked(true) }
            controlsRow.addView(lockBtn)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val pipBtn = makePillButton("PiP") { enterPipSafely() }
                controlsRow.addView(pipBtn)
            }
        }

        controlsScroll.addView(controlsRow)
        hudBar.addView(controlsScroll)
        root.addView(hudBar)

        // Big 10-foot TV & Mobile Center Overlay (Seek / Play / Pause / Brightness / Volume / Zoom / CC / Speed / Resume)
        val overlayBg = GradientDrawable().apply {
            setColor(Color.parseColor("#D9080C17"))
            setStroke(3, Color.parseColor("#E5A93B"))
            cornerRadius = 28f
        }
        centerOverlay = TextView(this).apply {
            textColor(Color.WHITE)
            textSize = if (isTvDevice) 22f else 18f
            setTypeface(null, Typeface.BOLD)
            setPadding(44, 24, 44, 24)
            background = overlayBg
            gravity = Gravity.CENTER
            visibility = View.GONE
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.CENTER
            )
        }
        root.addView(centerOverlay)

        // Floating Unlock pill for Android Mobile Screen Lock mode
        val unlockBg = GradientDrawable().apply {
            setColor(Color.parseColor("#E6162036"))
            setStroke(3, Color.parseColor("#FFD700"))
            cornerRadius = 999f
        }
        unlockPill = TextView(this).apply {
            text = "🔓 Tap to Unlock Screen"
            setTextColor(Color.parseColor("#FFD700"))
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
            setPadding(36, 18, 36, 18)
            background = unlockBg
            visibility = View.GONE
            isClickable = true
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
            ).apply {
                bottomMargin = 56
            }
            setOnClickListener { setScreenLocked(false) }
        }
        root.addView(unlockPill)

        if (!isTvDevice) {
            setupMobileTouchGestures()
        }

        setContentView(root)
    }

    private fun setScreenLocked(locked: Boolean) {
        isScreenLocked = locked
        if (locked) {
            playerView.hideController()
            playerView.useController = false
            hudBar.visibility = View.GONE
            showCenterOverlay("🔒 Screen Locked")
            showUnlockPillBriefly()
        } else {
            hideUnlockRunnable?.let { uiHandler.removeCallbacks(it) }
            unlockPill.visibility = View.GONE
            playerView.useController = true
            playerView.showController()
            hudBar.visibility = View.VISIBLE
            showCenterOverlay("🔓 Screen Unlocked")
        }
    }

    private fun showUnlockPillBriefly() {
        hideUnlockRunnable?.let { uiHandler.removeCallbacks(it) }
        unlockPill.visibility = View.VISIBLE
        val r = Runnable { unlockPill.visibility = View.GONE }
        hideUnlockRunnable = r
        uiHandler.postDelayed(r, 3000L)
    }

    private fun setupMobileTouchGestures() {
        val touchSlop = ViewConfiguration.get(this).scaledTouchSlop
        val audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        val maxVolume = audioManager?.getStreamMaxVolume(AudioManager.STREAM_MUSIC)?.coerceAtLeast(1) ?: 15

        val gestureDetector = GestureDetector(this, object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(e: MotionEvent): Boolean = true

            override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
                if (isScreenLocked) {
                    showUnlockPillBriefly()
                    return true
                }
                if (playerView.isControllerFullyVisible) {
                    playerView.hideController()
                } else {
                    playerView.showController()
                }
                return true
            }

            override fun onDoubleTap(e: MotionEvent): Boolean {
                if (isScreenLocked) {
                    showUnlockPillBriefly()
                    return true
                }
                val exo = player ?: return true
                val w = playerView.width.coerceAtLeast(1)
                when {
                    e.x < w * 0.40f -> {
                        val target = (exo.currentPosition - 10_000L).coerceAtLeast(0L)
                        exo.seekTo(target)
                        showCenterOverlay("⏪ -10s  •  ${formatMs(target)}")
                    }
                    e.x > w * 0.60f -> {
                        val dur = exo.duration.takeIf { it > 0 } ?: Long.MAX_VALUE
                        val target = (exo.currentPosition + 10_000L).coerceAtMost(dur)
                        exo.seekTo(target)
                        showCenterOverlay("⏩ +10s  •  ${formatMs(target)}")
                    }
                    else -> {
                        if (exo.isPlaying) {
                            exo.pause()
                            showCenterOverlay("⏸ Paused")
                        } else {
                            exo.play()
                            showCenterOverlay("▶ Playing")
                        }
                    }
                }
                return true
            }
        })

        var downX = 0f
        var downY = 0f
        var gestureMode = 0 // 0=none, 1=brightness, 2=volume
        var startBrightness = 0.5f
        var startVolume = 0

        playerView.setOnTouchListener { v, event ->
            gestureDetector.onTouchEvent(event)
            if (isScreenLocked) return@setOnTouchListener true

            val w = v.width.coerceAtLeast(1)
            val h = v.height.coerceAtLeast(1)

            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = event.x
                    downY = event.y
                    gestureMode = 0
                    val lp = window.attributes
                    startBrightness = if (lp.screenBrightness in 0.01f..1.0f) lp.screenBrightness else 0.5f
                    startVolume = audioManager?.getStreamVolume(AudioManager.STREAM_MUSIC) ?: 0
                }
                MotionEvent.ACTION_MOVE -> {
                    // Ignore edge zones (status bar / bottom seek bar)
                    if (downY < h * 0.16f || downY > h * 0.84f) return@setOnTouchListener false
                    val dx = event.x - downX
                    val dy = downY - event.y // positive = swipe up
                    if (gestureMode == 0 && abs(dy) > touchSlop * 1.5f && abs(dy) > abs(dx) * 1.3f) {
                        gestureMode = if (downX < w * 0.5f) 1 else 2
                    }
                    if (gestureMode == 1) {
                        val delta = dy / (h * 0.65f)
                        val newBrightness = (startBrightness + delta).coerceIn(0.05f, 1.0f)
                        val lp = window.attributes
                        lp.screenBrightness = newBrightness
                        window.attributes = lp
                        showCenterOverlay("☀️ Brightness: ${(newBrightness * 100f).roundToInt()}%", 900L)
                        return@setOnTouchListener true
                    } else if (gestureMode == 2 && audioManager != null) {
                        val delta = dy / (h * 0.65f)
                        val newVol = (startVolume + (delta * maxVolume)).roundToInt().coerceIn(0, maxVolume)
                        audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, newVol, 0)
                        val pct = ((newVol * 100f) / maxVolume).roundToInt()
                        showCenterOverlay("🔊 Volume: $pct%", 900L)
                        return@setOnTouchListener true
                    }
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    val consumed = gestureMode != 0
                    gestureMode = 0
                    if (consumed) return@setOnTouchListener true
                }
            }
            false
        }
    }

    private fun TextView.textColor(color: Int) {
        setTextColor(color)
    }

    private fun showCenterOverlay(message: String, durationMs: Long = 1400L) {
        hideOverlayRunnable?.let { uiHandler.removeCallbacks(it) }
        centerOverlay.text = message
        centerOverlay.visibility = View.VISIBLE
        centerOverlay.alpha = 1f
        val r = Runnable {
            centerOverlay.animate().alpha(0f).setDuration(220).withEndAction {
                centerOverlay.visibility = View.GONE
                centerOverlay.alpha = 1f
            }.start()
        }
        hideOverlayRunnable = r
        uiHandler.postDelayed(r, durationMs)
    }

    private fun makePillButton(label: String, onClick: () -> Unit): TextView {
        val normalBg = GradientDrawable().apply {
            setColor(Color.parseColor("#CC162036"))
            setStroke(2, Color.parseColor("#99FFD700"))
            cornerRadius = 18f
        }
        val focusedBg = GradientDrawable().apply {
            setColor(Color.parseColor("#FFD700"))
            setStroke(3, Color.WHITE)
            cornerRadius = 18f
        }
        return TextView(this).apply {
            text = label
            setTextColor(Color.parseColor("#FFD700"))
            textSize = if (isTvDevice) 14f else 13f
            setTypeface(null, Typeface.BOLD)
            setPadding(22, 11, 22, 11)
            background = normalBg
            isFocusable = true
            isClickable = true
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                setMargins(7, 0, 7, 0)
            }
            setOnFocusChangeListener { v, hasFocus ->
                background = if (hasFocus) focusedBg else normalBg
                setTextColor(if (hasFocus) Color.parseColor("#070A12") else Color.parseColor("#FFD700"))
                val targetScale = if (hasFocus) 1.1f else 1.0f
                v.animate().scaleX(targetScale).scaleY(targetScale).setDuration(100).start()
            }
            setOnClickListener { onClick() }
        }
    }

    private fun getVisibleHudButtons(): List<TextView> {
        val list = mutableListOf<TextView>()
        if (backBtn.visibility == View.VISIBLE) list.add(backBtn)
        for (i in 0 until controlsRow.childCount) {
            val child = controlsRow.getChildAt(i)
            if (child is TextView && child.visibility == View.VISIBLE) {
                list.add(child)
            }
        }
        return list
    }

    private fun resumeKey(): String {
        return streamTitle.trim().lowercase(Locale.ROOT).replace(Regex("[^a-z0-9]+"), "_").take(80)
    }

    private fun saveResumePosition() {
        val exo = player ?: return
        try {
            if (exo.isCurrentMediaItemLive) return
            val duration = exo.duration
            val pos = exo.currentPosition
            if (duration <= 60_000L || pos <= 0L) return
            val prefs = getSharedPreferences(PREFS_RESUME, MODE_PRIVATE)
            val key = resumeKey()
            val ratio = pos.toDouble() / duration.toDouble()
            if (ratio >= 0.94 || pos < 10_000L) {
                prefs.edit().remove(key).apply()
            } else {
                prefs.edit().putLong(key, pos).apply()
            }
        } catch (_: Exception) {}
    }

    private fun tryApplyResumePosition(exo: ExoPlayer) {
        if (hasAppliedResume) return
        hasAppliedResume = true
        try {
            if (exo.isCurrentMediaItemLive) return
            val duration = exo.duration
            if (duration <= 60_000L) return
            val saved = getSharedPreferences(PREFS_RESUME, MODE_PRIVATE).getLong(resumeKey(), 0L)
            if (saved > 10_000L && saved < (duration * 0.94).toLong()) {
                exo.seekTo(saved)
                showCenterOverlay("▶ Resumed at ${formatMs(saved)}", 2200L)
            }
        } catch (_: Exception) {}
    }

    private fun formatMs(ms: Long): String {
        val totalSec = (ms / 1000L).coerceAtLeast(0L)
        val hours = totalSec / 3600L
        val mins = (totalSec % 3600L) / 60L
        val secs = totalSec % 60L
        return if (hours > 0) {
            String.format(Locale.US, "%d:%02d:%02d", hours, mins, secs)
        } else {
            String.format(Locale.US, "%02d:%02d", mins, secs)
        }
    }

    private fun buildClearKeyJson(clearkeySpec: String): ByteArray? {
        val keysArr = JSONArray()
        for (rawPair in clearkeySpec.split(",")) {
            val parts = rawPair.trim().split(":")
            if (parts.size != 2) continue
            val kidBytes = hexToBytes(parts[0].trim()) ?: continue
            val keyBytes = hexToBytes(parts[1].trim()) ?: continue
            val kidB64 = Base64.encodeToString(kidBytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
            val keyB64 = Base64.encodeToString(keyBytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
            keysArr.put(
                JSONObject().apply {
                    put("kty", "oct")
                    put("kid", kidB64)
                    put("k", keyB64)
                }
            )
        }
        if (keysArr.length() == 0) return null
        val payload = JSONObject().apply {
            put("keys", keysArr)
            put("type", "temporary")
        }
        return payload.toString().toByteArray(Charsets.UTF_8)
    }

    private fun hexToBytes(hex: String): ByteArray? {
        if (hex.length != 32 || !hex.matches(Regex("^[0-9a-fA-F]{32}$"))) return null
        val out = ByteArray(16)
        for (i in 0 until 16) {
            out[i] = hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
        return out
    }

    private fun playStreamAt(index: Int) {
        saveResumePosition()
        releasePlayer()
        currentIndex = index.coerceIn(0, streamList.lastIndex)
        val entry = streamList[currentIndex]

        serverBtn.text = "Server ${currentIndex + 1}/${streamList.size}"
        titleView.text = "$streamTitle • ${entry.name}"
        audioOptions = emptyList()
        currentAudioIndex = 0
        audioBtn.visibility = View.GONE
        subtitleOptions = emptyList()
        currentSubtitleIndex = 0
        ccBtn.visibility = View.GONE
        speedIndex = 0
        speedBtn.text = "1.0x"

        val reqHeaders = mutableMapOf<String, String>()
        reqHeaders["User-Agent"] = entry.headers["User-Agent"] ?: DEFAULT_UA
        entry.headers["Referer"]?.let { reqHeaders["Referer"] = it }
        entry.headers["Origin"]?.let { reqHeaders["Origin"] = it }
        entry.headers["Cookie"]?.let { reqHeaders["Cookie"] = it }

        val dataSourceFactory = OkHttpDataSource.Factory(sharedOkHttp)
            .setDefaultRequestProperties(reqHeaders)

        val mediaSourceFactory = DefaultMediaSourceFactory(dataSourceFactory)

        // Attach multi-key ClearKey DRM session manager when clearkey pairs are present
        if (entry.clearkey.isNotBlank()) {
            val ckJson = buildClearKeyJson(entry.clearkey)
            if (ckJson != null) {
                val drmSessionManager = DefaultDrmSessionManager.Builder()
                    .setUuidAndExoMediaDrmProvider(C.CLEARKEY_UUID, FrameworkMediaDrm.DEFAULT_PROVIDER)
                    .setMultiSession(true)
                    .build(LocalMediaDrmCallback(ckJson))
                mediaSourceFactory.setDrmSessionManagerProvider { drmSessionManager }
            }
        }

        // Anti-buffering LoadControl tuned for live sports & high-bitrate cinema streams
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(
                15_000, // minBufferMs
                50_000, // maxBufferMs
                1_500,  // bufferForPlaybackMs (fast start)
                3_000   // bufferForPlaybackAfterRebufferMs
            )
            .setBackBuffer(15_000, true)
            .setPrioritizeTimeOverSizeThresholds(true)
            .build()

        trackSelector = DefaultTrackSelector(this).apply {
            setParameters(
                buildUponParameters()
                    .setForceHighestSupportedBitrate(false)
                    .build()
            )
        }
        applyQualityCap()

        val exo = ExoPlayer.Builder(this)
            .setMediaSourceFactory(mediaSourceFactory)
            .setTrackSelector(trackSelector)
            .setLoadControl(loadControl)
            .build()

        val mediaItemBuilder = MediaItem.Builder().setUri(Uri.parse(entry.url))
        val lowerUrl = entry.url.lowercase()
        when {
            lowerUrl.contains(".mpd") -> mediaItemBuilder.setMimeType(MimeTypes.APPLICATION_MPD)
            lowerUrl.contains(".m3u8") || lowerUrl.contains("/proxy/stream/playlist") ->
                mediaItemBuilder.setMimeType(MimeTypes.APPLICATION_M3U8)
        }

        exo.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_READY) {
                    failedAttempts = 0
                    speedBtn.visibility = if (exo.isCurrentMediaItemLive) View.GONE else View.VISIBLE
                    tryApplyResumePosition(exo)
                }
            }

            override fun onTracksChanged(tracks: Tracks) {
                refreshAudioOptions(tracks)
                refreshSubtitleOptions(tracks)
            }

            override fun onPlayerError(error: PlaybackException) {
                if (streamList.size > 1 && failedAttempts < streamList.size - 1) {
                    failedAttempts++
                    showCenterOverlay("⚡ Switching to Server ${((currentIndex + 1) % streamList.size) + 1}...", 1800L)
                    switchToNextServer(manual = false)
                } else {
                    showCenterOverlay("Playback error (${error.errorCodeName}) • Press UP → Retry", 3200L)
                    playerView.showController()
                    hudBar.visibility = View.VISIBLE
                    retryBtn.requestFocus()
                }
            }
        })

        player = exo
        playerView.player = exo
        exo.setMediaItem(mediaItemBuilder.build())
        exo.prepare()
        exo.playWhenReady = true
    }

    private fun switchToNextServer(manual: Boolean) {
        if (streamList.size <= 1) {
            showCenterOverlay("Only 1 server available")
            return
        }
        if (manual) failedAttempts = 0
        val nextIdx = (currentIndex + 1) % streamList.size
        if (manual) {
            showCenterOverlay("📡 Server ${nextIdx + 1}/${streamList.size}")
        }
        playStreamAt(nextIdx)
    }

    private fun cycleQualityCap() {
        qualityCapIndex = (qualityCapIndex + 1) % qualityCaps.size
        applyQualityCap()
        val (label, _) = qualityCaps[qualityCapIndex]
        showCenterOverlay("🎬 Quality: $label")
    }

    private fun applyQualityCap() {
        val (label, maxHeight) = qualityCaps[qualityCapIndex]
        qualityBtn.text = "Quality: $label"
        if (!::trackSelector.isInitialized) return
        val paramsBuilder = trackSelector.buildUponParameters()
        if (maxHeight == Int.MAX_VALUE) {
            paramsBuilder.clearVideoSizeConstraints()
        } else {
            paramsBuilder.setMaxVideoSize(Int.MAX_VALUE, maxHeight)
        }
        trackSelector.setParameters(paramsBuilder.build())
    }

    private fun cycleResizeMode() {
        resizeModeIndex = (resizeModeIndex + 1) % resizeModes.size
        val (label, mode) = resizeModes[resizeModeIndex]
        playerView.resizeMode = mode
        zoomBtn.text = "Zoom: $label"
        showCenterOverlay("🔍 Screen: $label")
    }

    private fun cyclePlaybackSpeed() {
        val exo = player ?: return
        if (exo.isCurrentMediaItemLive) return
        speedIndex = (speedIndex + 1) % speedOptions.size
        val speed = speedOptions[speedIndex]
        exo.playbackParameters = PlaybackParameters(speed)
        val label = "${speed}x"
        speedBtn.text = label
        showCenterOverlay("⚡ Speed: $label")
    }

    private fun refreshAudioOptions(tracks: Tracks) {
        val options = mutableListOf<TrackOption>()
        var selectedIdx = 0
        for (group in tracks.groups) {
            if (group.type != C.TRACK_TYPE_AUDIO) continue
            for (i in 0 until group.length) {
                if (!group.isTrackSupported(i)) continue
                val fmt = group.getTrackFormat(i)
                val lang = (fmt.label ?: fmt.language ?: "Track ${options.size + 1}").uppercase()
                if (group.isTrackSelected(i)) selectedIdx = options.size
                options.add(TrackOption(lang, group, i))
            }
        }
        audioOptions = options
        currentAudioIndex = selectedIdx
        if (options.size > 1) {
            audioBtn.visibility = View.VISIBLE
            audioBtn.text = "Audio: ${options[currentAudioIndex].label}"
        } else {
            audioBtn.visibility = View.GONE
        }
    }

    private fun cycleAudioTrack() {
        if (audioOptions.size <= 1) return
        currentAudioIndex = (currentAudioIndex + 1) % audioOptions.size
        val chosen = audioOptions[currentAudioIndex]
        val group = chosen.group ?: return
        val override = TrackSelectionOverride(group.mediaTrackGroup, listOf(chosen.trackIndex))
        trackSelector.setParameters(
            trackSelector.buildUponParameters()
                .clearOverridesOfType(C.TRACK_TYPE_AUDIO)
                .addOverride(override)
                .build()
        )
        audioBtn.text = "Audio: ${chosen.label}"
        showCenterOverlay("🔊 Audio: ${chosen.label}")
    }

    private fun refreshSubtitleOptions(tracks: Tracks) {
        val options = mutableListOf(TrackOption("Off", null, -1))
        var selectedIdx = 0
        for (group in tracks.groups) {
            if (group.type != C.TRACK_TYPE_TEXT) continue
            for (i in 0 until group.length) {
                if (!group.isTrackSupported(i)) continue
                val fmt = group.getTrackFormat(i)
                val lang = (fmt.label ?: fmt.language ?: "CC ${options.size}").uppercase()
                if (group.isTrackSelected(i)) selectedIdx = options.size
                options.add(TrackOption(lang, group, i))
            }
        }
        subtitleOptions = options
        currentSubtitleIndex = selectedIdx
        if (options.size > 1) {
            ccBtn.visibility = View.VISIBLE
            ccBtn.text = "CC: ${options[currentSubtitleIndex].label}"
        } else {
            ccBtn.visibility = View.GONE
        }
    }

    private fun cycleSubtitleTrack() {
        if (subtitleOptions.size <= 1) return
        currentSubtitleIndex = (currentSubtitleIndex + 1) % subtitleOptions.size
        val chosen = subtitleOptions[currentSubtitleIndex]
        val builder = trackSelector.buildUponParameters()
            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
        if (chosen.group == null) {
            builder.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
        } else {
            builder.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
            builder.addOverride(TrackSelectionOverride(chosen.group.mediaTrackGroup, listOf(chosen.trackIndex)))
        }
        trackSelector.setParameters(builder.build())
        ccBtn.text = "CC: ${chosen.label}"
        showCenterOverlay("💬 Subtitles: ${chosen.label}")
    }

    private fun enterPipSafely() {
        if (isTvDevice) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                val params = PictureInPictureParams.Builder()
                    .setAspectRatio(Rational(16, 9))
                    .build()
                enterPictureInPictureMode(params)
            } catch (_: Exception) {}
        }
    }

    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        hudBar.visibility = if (isInPictureInPictureMode) View.GONE else View.VISIBLE
        playerView.useController = !isInPictureInPictureMode
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        val exo = player
        if (keyCode == KeyEvent.KEYCODE_BACK || keyCode == KeyEvent.KEYCODE_BUTTON_B) {
            handlePlayerBackPress()
            return true
        }
        if (exo != null) {
            val hudButtons = getVisibleHudButtons()
            val focusedHudIdx = hudButtons.indexOfFirst { it.hasFocus() }
            val focusInTopHud = focusedHudIdx != -1
            val hudVisible = hudBar.visibility == View.VISIBLE || playerView.isControllerFullyVisible

            // Clean Left/Right/Down traversal while focused inside the top TV HUD bar
            if (focusInTopHud) {
                when (keyCode) {
                    KeyEvent.KEYCODE_DPAD_RIGHT -> {
                        if (focusedHudIdx < hudButtons.lastIndex) {
                            hudButtons[focusedHudIdx + 1].requestFocus()
                        }
                        playerView.showController()
                        return true
                    }
                    KeyEvent.KEYCODE_DPAD_LEFT -> {
                        if (focusedHudIdx > 0) {
                            hudButtons[focusedHudIdx - 1].requestFocus()
                        }
                        playerView.showController()
                        return true
                    }
                    KeyEvent.KEYCODE_DPAD_DOWN -> {
                        playerView.hideController()
                        hudBar.visibility = View.GONE
                        playerView.requestFocus()
                        return true
                    }
                    KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                        hudButtons[focusedHudIdx].performClick()
                        playerView.showController()
                        return true
                    }
                }
            }

            val seekStepMs = if ((event?.repeatCount ?: 0) >= 4) 30_000L else 10_000L
            val seekLabel = if (seekStepMs >= 30_000L) "30s" else "10s"

            when (keyCode) {
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> {
                    if (exo.isPlaying) {
                        exo.pause()
                        showCenterOverlay("⏸ Paused")
                    } else {
                        exo.play()
                        showCenterOverlay("▶ Playing")
                    }
                    playerView.showController()
                    return true
                }
                KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> {
                    val target = (exo.currentPosition + seekStepMs).coerceAtLeast(0L)
                    exo.seekTo(target)
                    showCenterOverlay("⏩ +$seekLabel  •  ${formatMs(target)}")
                    return true
                }
                KeyEvent.KEYCODE_MEDIA_REWIND -> {
                    val target = (exo.currentPosition - seekStepMs).coerceAtLeast(0L)
                    exo.seekTo(target)
                    showCenterOverlay("⏪ -$seekLabel  •  ${formatMs(target)}")
                    return true
                }
                KeyEvent.KEYCODE_DPAD_UP -> {
                    playerView.showController()
                    hudBar.visibility = View.VISIBLE
                    val preferred = if (streamList.size > 1) serverBtn else zoomBtn
                    preferred.requestFocus()
                    return true
                }
                KeyEvent.KEYCODE_DPAD_DOWN -> {
                    if (!hudVisible) {
                        playerView.showController()
                        hudBar.visibility = View.VISIBLE
                        return true
                    }
                }
                KeyEvent.KEYCODE_DPAD_LEFT -> {
                    if (!hudVisible) {
                        val target = (exo.currentPosition - seekStepMs).coerceAtLeast(0L)
                        exo.seekTo(target)
                        showCenterOverlay("⏪ -$seekLabel  •  ${formatMs(target)}")
                        return true
                    }
                }
                KeyEvent.KEYCODE_DPAD_RIGHT -> {
                    if (!hudVisible) {
                        val target = (exo.currentPosition + seekStepMs).coerceAtLeast(0L)
                        exo.seekTo(target)
                        showCenterOverlay("⏩ +$seekLabel  •  ${formatMs(target)}")
                        return true
                    }
                }
                KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                    if (!hudVisible) {
                        if (exo.isPlaying) {
                            exo.pause()
                            showCenterOverlay("⏸ Paused")
                        } else {
                            exo.play()
                            showCenterOverlay("▶ Playing")
                        }
                        playerView.showController()
                        return true
                    }
                }
            }
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (!isTvDevice && player?.isPlaying == true) {
            enterPipSafely()
        }
    }

    override fun onStop() {
        saveResumePosition()
        super.onStop()
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N || !isInPictureInPictureMode) {
            player?.pause()
        }
    }

    override fun onDestroy() {
        saveResumePosition()
        hideOverlayRunnable?.let { uiHandler.removeCallbacks(it) }
        hideUnlockRunnable?.let { uiHandler.removeCallbacks(it) }
        releasePlayer()
        super.onDestroy()
    }

    private fun releasePlayer() {
        player?.release()
        player = null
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
}
