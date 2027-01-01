package com.yogesh.streamer.core.scrapers

import android.os.Build
import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.net.URLEncoder
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

object CastleTVScraper {
    private const val API_BASE = "https://api.hlowb.com"
    private const val KEY_SUFFIX = "T!BgJB"
    private const val APK_SIGN_KEY = "ED0955EB04E67A1D9F3305B95454FED485261475"
    private const val REPORT_KEY = "hecQmcWkufMbEsBf"

    private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
    private val HLS_REGEX = Regex(
        """https://img\d*\.([^/]+)/(hls_mps|hls)/([a-f0-9]+)/[^/]+/index(?:_preview2?)?_(\d+)\.m3u8""",
        RegexOption.IGNORE_CASE
    )
    private val LONG_ID_REGEX = Regex("""("(?:id|movieId|redirectId|episodeId|languageId)"\s*:\s*)(\d{15,})""")

    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    @Volatile
    private var cachedAesKey: ByteArray? = null
    @Volatile
    private var lastKeyFetchMs: Long = 0L
    @Volatile
    private var cachedDeviceId: String = UUID.randomUUID().toString()
    @Volatile
    private var cachedGuid: String? = null
    @Volatile
    private var lastGuidFetchMs: Long = 0L

    private fun getAesKey(forceRefresh: Boolean = false): ByteArray {
        val now = System.currentTimeMillis()
        val existing = cachedAesKey
        if (!forceRefresh && existing != null && (now - lastKeyFetchMs) < 900_000L) {
            return existing
        }
        val req = Request.Builder()
            .url("$API_BASE/v0.1/system/getSecurityKey/1?channel=IndiaA&clientType=1&lang=en-US")
            .header("User-Agent", "okhttp/4.9.3")
            .build()
        val body = client.newCall(req).execute().use { it.body?.string().orEmpty() }
        val b64Key = JSONObject(body).optString("data")
        require(b64Key.isNotBlank()) { "Castle getSecurityKey returned empty data" }
        val raw = Base64.decode(b64Key, Base64.DEFAULT) + KEY_SUFFIX.toByteArray(Charsets.US_ASCII)
        val key16 = ByteArray(16)
        System.arraycopy(raw, 0, key16, 0, minOf(raw.size, 16))
        cachedAesKey = key16
        lastKeyFetchMs = now
        return key16
    }

    private fun decryptPayload(rawBody: String, key: ByteArray): JSONObject? {
        val trimmed = rawBody.trim()
        if (trimmed.isEmpty()) return null
        val enc = if (trimmed.startsWith("{")) {
            val obj = JSONObject(trimmed)
            val dataField = obj.optString("data", "")
            if (dataField.length > 16) dataField else return obj
        } else {
            trimmed
        }
        val cipher = Cipher.getInstance("AES/CBC/PKCS5Padding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), IvParameterSpec(key))
        val plain = String(cipher.doFinal(Base64.decode(enc, Base64.DEFAULT)), Charsets.UTF_8)
        val safeJson = LONG_ID_REGEX.replace(plain, """$1"$2"""")
        return JSONObject(safeJson)
    }

    private fun encryptReport(jsonStr: String): String {
        val key = REPORT_KEY.toByteArray(Charsets.UTF_8)
        val cipher = Cipher.getInstance("AES/CBC/PKCS5Padding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), IvParameterSpec(key))
        return Base64.encodeToString(cipher.doFinal(jsonStr.toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)
    }

    private fun addDeviceHeaders(builder: Request.Builder, guid: String): Request.Builder {
        return builder
            .header("User-Agent", "okhttp/4.9.3")
            .header("Accept", "application/json")
            .header("version", "2.1.5")
            .header("versionCode", "166")
            .header("clientType", "1")
            .header("deviceId", cachedDeviceId)
            .header("guid", guid)
            .header("channel", "IndiaA")
            .header("timestamp", System.currentTimeMillis().toString())
            .header("nonce", UUID.randomUUID().toString().replace("-", ""))
    }

    private fun getGuid(forceRefresh: Boolean = false): String {
        val now = System.currentTimeMillis()
        val existing = cachedGuid
        if (!forceRefresh && !existing.isNullOrBlank() && (now - lastGuidFetchMs) < 3_600_000L) {
            return existing
        }
        if (forceRefresh) {
            cachedDeviceId = UUID.randomUUID().toString()
        }
        val transientGuid = UUID.randomUUID().toString()
        val report = JSONObject().apply {
            put("apkChannel", "IndiaA")
            put("apkPackageName", "com.external.castle")
            put("apkSignSha1sn", APK_SIGN_KEY)
            put("apkVersionCode", "166")
            put("apkVersionName", "2.1.5")
            put("cid", "")
            put("customDeviceId", cachedDeviceId)
            put("deviceBrand", Build.BRAND ?: "google")
            put("deviceName", Build.MODEL ?: "Pixel 7")
            put("deviceType", "1")
            put("guid", transientGuid)
            put("localeIso3Country", "IND")
            put("localeIso3Language", "eng")
            put("mockLocation", false)
            put("networkCountryIso", "in")
            put("networkMcc", "405")
            put("networkOperatorCode", "405870")
            put("networkOperatorName", "Airtel")
            put("osName", "Android")
            put("osVersion", Build.VERSION.RELEASE ?: "13")
            put("proxy", false)
            put("root", false)
            put("simCountryIso", "in")
            put("simOperatorName", "Airtel")
            put("simulator", false)
            put("timeZoneId", TimeZone.getDefault().id.ifBlank { "Asia/Kolkata" })
            put("usbDebug", false)
            put("vpn", false)
        }
        val wrapped = JSONObject().put("val", encryptReport(report.toString())).toString()
        val req = addDeviceHeaders(
            Request.Builder()
                .url("$API_BASE/share-init/v1.8.7/init/ainit?clientType=1&packageName=com.external.castle&channel=IndiaA&lang=en-US")
                .post(wrapped.toRequestBody(JSON_MEDIA_TYPE)),
            transientGuid
        ).build()

        val key = getAesKey(false)
        val raw = client.newCall(req).execute().use { it.body?.string().orEmpty() }
        val dec = decryptPayload(raw, key)
        val assigned = dec?.optJSONObject("data")?.optString("guid").orEmpty()
        require(assigned.isNotBlank()) { "Castle device registration returned no guid" }
        cachedGuid = assigned
        lastGuidFetchMs = now
        return assigned
    }

    private fun apiGet(path: String): JSONObject? {
        val req = Request.Builder()
            .url("$API_BASE$path")
            .header("User-Agent", "okhttp/4.9.3")
            .header("Accept", "application/json")
            .build()
        val raw = client.newCall(req).execute().use { it.body?.string().orEmpty() }
        return try {
            decryptPayload(raw, getAesKey(false))
        } catch (_: Exception) {
            decryptPayload(raw, getAesKey(true))
        }
    }

    private fun callGetVideo2(
        movieId: String,
        episodeId: String,
        resolution: Int,
        languageId: String?,
        forceNewGuid: Boolean
    ): JSONObject? {
        val guid = getGuid(forceNewGuid)
        val body = JSONObject().apply {
            put("mode", "1")
            put("appMarket", "GuanWang")
            put("clientType", "1")
            put("woolUser", "false")
            put("apkSignKey", APK_SIGN_KEY)
            put("androidVersion", "13")
            put("movieId", movieId)
            put("episodeId", episodeId)
            put("isNewUser", "true")
            put("resolution", resolution.toString())
            put("packageName", "com.external.castle")
            put("channel", "IndiaA")
            if (!languageId.isNullOrBlank()) put("languageId", languageId)
        }.toString()

        val req = addDeviceHeaders(
            Request.Builder()
                .url("$API_BASE/film-api/v2.0.7/movie/getVideo2?clientType=1&packageName=com.external.castle&channel=IndiaA&lang=en-US")
                .post(body.toRequestBody(JSON_MEDIA_TYPE)),
            guid
        ).build()
        val raw = client.newCall(req).execute().use { it.body?.string().orEmpty() }
        val dec = try {
            decryptPayload(raw, getAesKey(false))
        } catch (_: Exception) {
            decryptPayload(raw, getAesKey(true))
        }
        return dec?.optJSONObject("data")
    }

    private fun isHlsAvailable(url: String): Boolean {
        return try {
            val req = Request.Builder()
                .url(url)
                .header("User-Agent", "okhttp/4.9.3")
                .header("Range", "bytes=0-80")
                .build()
            client.newCall(req).execute().use { resp ->
                if (resp.code != 200 && resp.code != 206) return false
                val snippet = resp.body?.string().orEmpty()
                snippet.contains("#EXTM3U")
            }
        } catch (_: Exception) {
            false
        }
    }

    private fun expandFullHls(rawVideoUrl: String): List<Pair<String, String>> {
        val m = HLS_REGEX.find(rawVideoUrl) ?: return emptyList()
        val domain = m.groupValues[1]
        val primaryPath = m.groupValues[2]
        val hash = m.groupValues[3]
        val trackNum = m.groupValues[4]
        val altPath = if (primaryPath == "hls") "hls_mps" else "hls"
        val indexFile = "index_${trackNum}.m3u8"

        val results = mutableListOf<Pair<String, String>>()
        for (q in listOf(1080, 720, 480)) {
            for (p in listOf(primaryPath, altPath)) {
                val candidate = "https://img.$domain/$p/$hash/$q/$indexFile"
                if (isHlsAvailable(candidate)) {
                    results.add("${q}p" to candidate)
                    break
                }
            }
        }
        return results
    }

    private fun normalizeTitle(s: String): String =
        s.lowercase().replace(Regex("[^a-z0-9]"), "")

    suspend fun resolveMovieStreams(tmdbId: Int, title: String): List<StreamServer> = withContext(Dispatchers.IO) {
        val servers = mutableListOf<StreamServer>()
        try {
            val cleanQuery = title.trim()
            if (cleanQuery.isNotEmpty()) {
                val encoded = URLEncoder.encode(cleanQuery, "UTF-8")
                val searchResp = apiGet(
                    "/film-api/v1.1.0/movie/searchByKeyword?channel=IndiaA&clientType=1&clientType=1&keyword=$encoded&lang=en-US&mode=1&packageName=com.external.castle&page=1&size=15"
                )
                val rows = searchResp?.optJSONObject("data")?.optJSONArray("rows")
                if (rows != null && rows.length() > 0) {
                    val targetNorm = normalizeTitle(cleanQuery)
                    var bestMovieId: String? = null
                    for (i in 0 until rows.length()) {
                        val item = rows.optJSONObject(i) ?: continue
                        val mid = item.optString("id").ifBlank { item.optString("redirectId") }
                        val itemTitle = item.optString("title")
                        if (mid.isNotBlank() && normalizeTitle(itemTitle) == targetNorm) {
                            bestMovieId = mid
                            break
                        }
                        if (bestMovieId == null && mid.isNotBlank()) {
                            bestMovieId = mid
                        }
                    }

                    if (!bestMovieId.isNullOrBlank()) {
                        val detResp = apiGet(
                            "/film-api/v1.9.9/movie?channel=IndiaA&clientType=1&clientType=1&lang=en-US&movieId=$bestMovieId&packageName=com.external.castle"
                        )
                        val ep0 = detResp?.optJSONObject("data")?.optJSONArray("episodes")?.optJSONObject(0)
                        val epId = ep0?.optString("id").orEmpty()
                        val tracks = ep0?.optJSONArray("tracks")
                        var langId: String? = null
                        if (tracks != null && tracks.length() > 0) {
                            val t0 = tracks.optJSONObject(0)
                            val lid = t0?.optString("languageId").orEmpty()
                            if (lid.isNotBlank()) langId = lid
                        }

                        if (epId.isNotBlank()) {
                            var videoData: JSONObject? = null
                            for (resCode in listOf(2, 3, 1)) {
                                var vd = callGetVideo2(bestMovieId, epId, resCode, langId, forceNewGuid = false)
                                if (vd != null && vd.optBoolean("inBlacklist", false)) {
                                    vd = callGetVideo2(bestMovieId, epId, resCode, langId, forceNewGuid = true)
                                }
                                if (vd != null && !vd.optBoolean("inBlacklist", false) &&
                                    !vd.optBoolean("permissionDenied", false) &&
                                    vd.optString("videoUrl").isNotBlank()
                                ) {
                                    videoData = vd
                                    break
                                }
                            }

                            val rawUrl = videoData?.optString("videoUrl").orEmpty()
                            if (rawUrl.isNotBlank()) {
                                val expanded = expandFullHls(rawUrl)
                                if (expanded.isNotEmpty()) {
                                    val audioTracks = CastleAudioProxy.probe(expanded.first().second)
                                    if (audioTracks.size > 1) {
                                        val langList = audioTracks.joinToString("/") { it.displayName }
                                        for ((quality, hlsUrl) in expanded) {
                                            val qNum = quality.removeSuffix("p").toIntOrNull() ?: 1080
                                            servers.add(
                                                StreamServer(
                                                    serverName = "CastleTV Multi-Audio ($quality • $langList)",
                                                    streamUrl = CastleAudioProxy.masterUrl(hlsUrl, qNum),
                                                    quality = quality,
                                                    isHls = true
                                                )
                                            )
                                        }
                                        val (bestQuality, bestUrl) = expanded.first()
                                        for (track in audioTracks) {
                                            servers.add(
                                                StreamServer(
                                                    serverName = "CastleTV $bestQuality • ${track.displayName}",
                                                    streamUrl = CastleAudioProxy.muxUrl(bestUrl, track.pid),
                                                    quality = bestQuality,
                                                    isHls = true
                                                )
                                            )
                                        }
                                    } else {
                                        for ((quality, hlsUrl) in expanded) {
                                            servers.add(
                                                StreamServer(
                                                    serverName = "CastleTV Direct HLS ($quality)",
                                                    streamUrl = hlsUrl,
                                                    quality = quality,
                                                    isHls = true,
                                                    headers = mapOf("User-Agent" to "okhttp/4.9.3")
                                                )
                                            )
                                        }
                                    }
                                } else {
                                    servers.add(
                                        StreamServer(
                                            serverName = "CastleTV Direct HLS",
                                            streamUrl = rawUrl,
                                            quality = "720p",
                                            isHls = true,
                                            headers = mapOf("User-Agent" to "okhttp/4.9.3")
                                        )
                                    )
                                }
                            }
                        }
                    }
                }
            }
        } catch (e: Exception) {
            e.printStackTrace()
        }

        // Fallback embed resolvers with valid tmdbId if Castle had no direct match
        if (servers.isEmpty() && tmdbId > 0) {
            servers.add(
                StreamServer(
                    serverName = "CastleTV Backup Embed 1 (1080p)",
                    streamUrl = "https://vidsrc.to/embed/movie/$tmdbId",
                    quality = "1080p",
                    isHls = false
                )
            )
            servers.add(
                StreamServer(
                    serverName = "CastleTV Backup Embed 2 (1080p)",
                    streamUrl = "https://autoembed.to/movie/tmdb/$tmdbId",
                    quality = "1080p",
                    isHls = false
                )
            )
        }
        servers
    }
}
