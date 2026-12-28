package com.yogesh.streamer

import android.app.PictureInPictureParams
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Base64
import android.util.Rational
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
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
import androidx.media3.ui.PlayerView
import okhttp3.ConnectionPool
import okhttp3.OkHttpClient
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

@OptIn(UnstableApi::class)
class ExoPlayerActivity : ComponentActivity() {

    companion object {
        const val EXTRA_PAYLOAD = "extra_exoplayer_payload"
        private const val DEFAULT_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    }

    private data class StreamEntry(
        val name: String,
        val url: String,
        val clearkey: String,
        val headers: Map<String, String>
    )

    private data class AudioOption(
        val label: String,
        val group: Tracks.Group,
        val trackIndex: Int
    )

    private var player: ExoPlayer? = null
    private lateinit var playerView: PlayerView
    private lateinit var trackSelector: DefaultTrackSelector
    private lateinit var hudBar: LinearLayout
    private lateinit var titleView: TextView
    private lateinit var serverBtn: TextView
    private lateinit var qualityBtn: TextView
    private lateinit var audioBtn: TextView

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
    private var qualityCapIndex: Int = 0 // 0=Auto, 1=480p, 2=720p, 3=1080p
    private val qualityCaps = listOf(
        "Auto" to Int.MAX_VALUE,
        "480p" to 480,
        "720p" to 720,
        "1080p" to 1080
    )
    private var audioOptions: List<AudioOption> = emptyList()
    private var currentAudioIndex: Int = 0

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
                finish()
            }
        })

        playStreamAt(currentIndex)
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
            controllerShowTimeoutMs = 4000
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
            setBackgroundColor(Color.parseColor("#B3070A12"))
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP
            )
        }

        val backBtn = makePillButton("← Back") { finish() }
        hudBar.addView(backBtn)

        titleView = TextView(this).apply {
            text = streamTitle
            setTextColor(Color.WHITE)
            textSize = 15f
            maxLines = 1
            setPadding(20, 0, 16, 0)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        hudBar.addView(titleView)

        val controlsScroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
        }
        val controlsRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }

        serverBtn = makePillButton("Server 1/${streamList.size}") { switchToNextServer(manual = true) }
        qualityBtn = makePillButton("Quality: Auto") { cycleQualityCap() }
        audioBtn = makePillButton("Audio") { cycleAudioTrack() }.apply { visibility = View.GONE }

        controlsRow.addView(serverBtn)
        controlsRow.addView(qualityBtn)
        controlsRow.addView(audioBtn)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val pipBtn = makePillButton("PiP") { enterPipSafely() }
            controlsRow.addView(pipBtn)
        }

        controlsScroll.addView(controlsRow)
        hudBar.addView(controlsScroll)

        root.addView(hudBar)
        setContentView(root)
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
            textSize = 13f
            setPadding(24, 12, 24, 12)
            background = normalBg
            isFocusable = true
            isClickable = true
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                setMargins(8, 0, 8, 0)
            }
            setOnFocusChangeListener { v, hasFocus ->
                background = if (hasFocus) focusedBg else normalBg
                setTextColor(if (hasFocus) Color.parseColor("#070A12") else Color.parseColor("#FFD700"))
                val targetScale = if (hasFocus) 1.12f else 1.0f
                v.animate().scaleX(targetScale).scaleY(targetScale).setDuration(120).start()
            }
            setOnClickListener { onClick() }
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
        releasePlayer()
        currentIndex = index.coerceIn(0, streamList.lastIndex)
        val entry = streamList[currentIndex]

        serverBtn.text = "Server ${currentIndex + 1}/${streamList.size}"
        titleView.text = "$streamTitle • ${entry.name}"
        audioOptions = emptyList()
        currentAudioIndex = 0
        audioBtn.visibility = View.GONE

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
                }
            }

            override fun onTracksChanged(tracks: Tracks) {
                refreshAudioOptions(tracks)
            }

            override fun onPlayerError(error: PlaybackException) {
                if (streamList.size > 1 && failedAttempts < streamList.size - 1) {
                    failedAttempts++
                    Toast.makeText(
                        this@ExoPlayerActivity,
                        "Server unavailable — switching to next live mirror...",
                        Toast.LENGTH_SHORT
                    ).show()
                    switchToNextServer(manual = false)
                } else {
                    Toast.makeText(
                        this@ExoPlayerActivity,
                        "Playback failed (${error.errorCodeName}). Tap Server to retry.",
                        Toast.LENGTH_LONG
                    ).show()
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
            Toast.makeText(this, "Only 1 server available for this stream", Toast.LENGTH_SHORT).show()
            return
        }
        if (manual) failedAttempts = 0
        val nextIdx = (currentIndex + 1) % streamList.size
        playStreamAt(nextIdx)
    }

    private fun cycleQualityCap() {
        qualityCapIndex = (qualityCapIndex + 1) % qualityCaps.size
        applyQualityCap()
        val (label, _) = qualityCaps[qualityCapIndex]
        Toast.makeText(this, "Video Quality: $label", Toast.LENGTH_SHORT).show()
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

    private fun refreshAudioOptions(tracks: Tracks) {
        val options = mutableListOf<AudioOption>()
        var selectedIdx = 0
        for (group in tracks.groups) {
            if (group.type != C.TRACK_TYPE_AUDIO) continue
            for (i in 0 until group.length) {
                if (!group.isTrackSupported(i)) continue
                val fmt = group.getTrackFormat(i)
                val lang = (fmt.label ?: fmt.language ?: "Track ${options.size + 1}").uppercase()
                if (group.isTrackSelected(i)) selectedIdx = options.size
                options.add(AudioOption(lang, group, i))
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
        val override = TrackSelectionOverride(chosen.group.mediaTrackGroup, listOf(chosen.trackIndex))
        trackSelector.setParameters(
            trackSelector.buildUponParameters()
                .clearOverridesOfType(C.TRACK_TYPE_AUDIO)
                .addOverride(override)
                .build()
        )
        audioBtn.text = "Audio: ${chosen.label}"
        Toast.makeText(this, "Audio Track: ${chosen.label}", Toast.LENGTH_SHORT).show()
    }

    private fun enterPipSafely() {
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
        if (exo != null) {
            val hudVisible = playerView.isControllerFullyVisible
            when (keyCode) {
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> {
                    if (exo.isPlaying) exo.pause() else exo.play()
                    playerView.showController()
                    return true
                }
                KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> {
                    exo.seekTo((exo.currentPosition + 10_000L).coerceAtLeast(0L))
                    Toast.makeText(this, "⏩ +10s", Toast.LENGTH_SHORT).show()
                    return true
                }
                KeyEvent.KEYCODE_MEDIA_REWIND -> {
                    exo.seekTo((exo.currentPosition - 10_000L).coerceAtLeast(0L))
                    Toast.makeText(this, "⏪ -10s", Toast.LENGTH_SHORT).show()
                    return true
                }
                KeyEvent.KEYCODE_DPAD_UP -> {
                    if (!hudVisible) {
                        playerView.showController()
                        hudBar.visibility = View.VISIBLE
                        serverBtn.requestFocus()
                        return true
                    }
                }
                KeyEvent.KEYCODE_DPAD_DOWN -> {
                    if (!hudVisible) {
                        playerView.showController()
                        return true
                    }
                }
                KeyEvent.KEYCODE_DPAD_LEFT -> {
                    if (!hudVisible) {
                        exo.seekTo((exo.currentPosition - 10_000L).coerceAtLeast(0L))
                        Toast.makeText(this, "⏪ -10s", Toast.LENGTH_SHORT).show()
                        return true
                    }
                }
                KeyEvent.KEYCODE_DPAD_RIGHT -> {
                    if (!hudVisible) {
                        exo.seekTo((exo.currentPosition + 10_000L).coerceAtLeast(0L))
                        Toast.makeText(this, "⏩ +10s", Toast.LENGTH_SHORT).show()
                        return true
                    }
                }
                KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER -> {
                    if (!hudVisible) {
                        if (exo.isPlaying) exo.pause() else exo.play()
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
        if (player?.isPlaying == true) {
            enterPipSafely()
        }
    }

    override fun onStop() {
        super.onStop()
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N || !isInPictureInPictureMode) {
            player?.pause()
        }
    }

    override fun onDestroy() {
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
