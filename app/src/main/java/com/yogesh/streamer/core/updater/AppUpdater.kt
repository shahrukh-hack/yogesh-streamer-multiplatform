package com.yogesh.streamer.core.updater

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import android.widget.Toast
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.TimeUnit

data class UpdateInfo(
    val hasUpdate: Boolean,
    val latestVersion: String,
    val downloadUrl: String,
    val releaseNotes: String
)

object AppUpdater {
    private const val TAG = "AppUpdater"
    private const val GITHUB_REPO = "shahrukh-hack/yogesh-streamer-multiplatform"
    const val CURRENT_VERSION_CODE = 240
    const val CURRENT_VERSION_NAME = "2.4.0"

    private val client = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build()

    suspend fun checkForUpdate(): UpdateInfo = withContext(Dispatchers.IO) {
        try {
            val url = "https://api.github.com/repos/$GITHUB_REPO/releases/latest"
            val request = Request.Builder()
                .url(url)
                .header("Accept", "application/vnd.github+json")
                .build()
            client.newCall(request).execute().use { response ->
                if (response.isSuccessful) {
                    val json = JSONObject(response.body?.string() ?: "")
                    val tagName = json.optString("tag_name", "").removePrefix("v")
                    val body = json.optString("body", "")
                    val assets = json.optJSONArray("assets")

                    var apkDownloadUrl = ""
                    if (assets != null) {
                        for (i in 0 until assets.length()) {
                            val asset = assets.getJSONObject(i)
                            val name = asset.optString("name", "")
                            if (name.endsWith(".apk", ignoreCase = true)) {
                                apkDownloadUrl = asset.optString("browser_download_url", "")
                                break
                            }
                        }
                    }

                    val hasUpdate = isNewerVersion(tagName, CURRENT_VERSION_NAME)
                    return@withContext UpdateInfo(hasUpdate, tagName, apkDownloadUrl, body)
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to check for updates", e)
        }
        UpdateInfo(false, CURRENT_VERSION_NAME, "", "")
    }

    private fun isNewerVersion(latest: String, current: String): Boolean {
        if (latest.isBlank()) return false
        val lParts = latest.split(".").mapNotNull { it.toIntOrNull() }
        val cParts = current.split(".").mapNotNull { it.toIntOrNull() }
        for (i in 0 until maxOf(lParts.size, cParts.size)) {
            val l = lParts.getOrElse(i) { 0 }
            val c = cParts.getOrElse(i) { 0 }
            if (l > c) return true
            if (l < c) return false
        }
        return false
    }

    fun resolveDirectApkUrlSync(optionalUrl: String): String {
        val clean = optionalUrl.trim()
        if (clean.startsWith("http") && clean.endsWith(".apk", ignoreCase = true)) {
            return clean
        }
        try {
            val url = "https://api.github.com/repos/$GITHUB_REPO/releases/latest"
            val request = Request.Builder()
                .url(url)
                .header("Accept", "application/vnd.github+json")
                .build()
            client.newCall(request).execute().use { response ->
                if (response.isSuccessful) {
                    val json = JSONObject(response.body?.string() ?: "")
                    val assets = json.optJSONArray("assets")
                    if (assets != null) {
                        for (i in 0 until assets.length()) {
                            val asset = assets.getJSONObject(i)
                            val name = asset.optString("name", "")
                            if (name.endsWith(".apk", ignoreCase = true)) {
                                return asset.optString("browser_download_url", "")
                            }
                        }
                    }
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to resolve latest APK asset URL", e)
        }
        return clean
    }

    fun downloadAndInstallApkSync(
        context: Context,
        optionalUrl: String,
        onProgress: (Int, String) -> Unit
    ) {
        try {
            onProgress(2, "Checking latest release...")
            val downloadUrl = resolveDirectApkUrlSync(optionalUrl)
            if (!downloadUrl.startsWith("http")) {
                onProgress(-1, "Could not find APK download link")
                return
            }

            onProgress(5, "Downloading update...")
            val request = Request.Builder().url(downloadUrl).build()
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) {
                    onProgress(-1, "Download failed (HTTP ${response.code})")
                    return
                }
                val body = response.body ?: run {
                    onProgress(-1, "Empty download response")
                    return
                }

                val apkFile = File(context.cacheDir, "YogeshStreamer-Update.apk")
                if (apkFile.exists()) apkFile.delete()

                val totalBytes = body.contentLength()
                var downloadedBytes = 0L
                var lastReportedPct = -1

                FileOutputStream(apkFile).use { outputStream ->
                    body.byteStream().use { inputStream ->
                        val buffer = ByteArray(16 * 1024)
                        var bytesRead: Int
                        while (inputStream.read(buffer).also { bytesRead = it } != -1) {
                            outputStream.write(buffer, 0, bytesRead)
                            downloadedBytes += bytesRead
                            if (totalBytes > 0) {
                                val pct = ((downloadedBytes * 100) / totalBytes).toInt().coerceIn(5, 99)
                                if (pct != lastReportedPct && (pct - lastReportedPct >= 3 || pct == 99)) {
                                    lastReportedPct = pct
                                    onProgress(pct, "Downloading update... $pct%")
                                }
                            }
                        }
                        outputStream.flush()
                    }
                }

                onProgress(100, "Opening installer...")
                launchApkInstaller(context, apkFile)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error downloading and installing APK", e)
            onProgress(-1, "Update download failed: ${e.localizedMessage ?: "network error"}")
        }
    }

    fun launchApkInstaller(context: Context, apkFile: File) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
                Toast.makeText(
                    context,
                    "Enable 'Install unknown apps' for Yogesh Streamer, then tap Update again",
                    Toast.LENGTH_LONG
                ).show()
                val permIntent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                    data = Uri.parse("package:${context.packageName}")
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(permIntent)
                return
            }

            val uri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                apkFile
            )
            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            context.startActivity(installIntent)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to launch APK installer", e)
            Toast.makeText(context, "Could not open installer: ${e.localizedMessage}", Toast.LENGTH_LONG).show()
        }
    }

    suspend fun downloadAndInstallApk(context: Context, downloadUrl: String, onProgress: (Int) -> Unit) =
        withContext(Dispatchers.IO) {
            downloadAndInstallApkSync(context, downloadUrl) { pct, _ ->
                if (pct >= 0) onProgress(pct)
            }
        }
}
