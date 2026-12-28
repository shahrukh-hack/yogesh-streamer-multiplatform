package com.yogesh.streamer.core.audio

import android.content.Context

object StartupAudioManager {
    private const val PREF_AUDIO_ENABLED = "pref_om_namah_shivaya_enabled"

    fun init(context: Context) {
        // Silent instant startup — no background audio interference during TV/movie playback
    }

    fun isAudioEnabled(context: Context): Boolean {
        return false
    }

    fun setAudioEnabled(context: Context, enabled: Boolean) {
        val prefs = context.getSharedPreferences("yogesh_prefs", Context.MODE_PRIVATE)
        prefs.edit().putBoolean(PREF_AUDIO_ENABLED, false).apply()
    }

    fun playStartupAudio(context: Context) {
        // Intentionally silent so startup audio never plays over live sports or movies
    }

    fun stopStartupAudio() {
        // No-op since startup audio is disabled
    }
}
