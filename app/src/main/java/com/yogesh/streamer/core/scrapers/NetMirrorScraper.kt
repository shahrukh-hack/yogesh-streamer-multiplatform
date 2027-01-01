package com.yogesh.streamer.core.scrapers

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

object NetMirrorScraper {
    private const val API_BASE = "https://tv.imgcdn.kim/newtv/"
    private const val DEFAULT_REFERER = "https://net90.cc"
    private const val REQUESTED_WITH = "NetmirrorNewTV v1.0"
    private const val API_USER_AGENT =
        "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0 /OS.GatuNewTV v1.0"

    private val client = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(12, TimeUnit.SECONDS)
        .build()

    @Volatile
    private var cachedToken: String? = null
    @Volatile
    private var lastTokenFetchMs: Long = 0L

    private fun getUserToken(forceRefresh: Boolean = false): String {
        val now = System.currentTimeMillis()
        val existing = cachedToken
        if (!forceRefresh && !existing.isNullOrBlank() && (now - lastTokenFetchMs) < 2_700_000L) {
            return existing
        }
        val req = Request.Builder()
            .url("${API_BASE}otp.php")
            .header("x-requested-with", REQUESTED_WITH)
            .header("User-Agent", API_USER_AGENT)
            .header("otp", "111111")
            .build()
        val body = client.newCall(req).execute().use { it.body?.string().orEmpty().trim() }
        val token = JSONObject(body).optString("usertoken").trim()
        require(token.isNotBlank()) { "NetMirror otp.php returned no usertoken" }
        cachedToken = token
        lastTokenFetchMs = now
        return token
    }

    private fun apiGet(route: String, ott: String, token: String): JSONObject? {
        val req = Request.Builder()
            .url("$API_BASE$route")
            .header("x-requested-with", REQUESTED_WITH)
            .header("User-Agent", API_USER_AGENT)
            .header("Accept", "application/json, text/plain, */*")
            .header("ott", ott)
            .header("usertoken", token)
            .build()
        val body = client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) return null
            resp.body?.string().orEmpty().trim()
        }
        if (!body.startsWith("{")) return null
        return JSONObject(body)
    }

    private fun normalizeTitle(s: String): String =
        s.lowercase().replace(Regex("[^a-z0-9]"), "")

    private fun ottDisplayName(ott: String): String = when (ott) {
        "pv" -> "Prime Video"
        "hs" -> "Disney+ Hotstar"
        else -> "Netflix"
    }

    suspend fun resolveStreams(tmdbId: Int, title: String): List<StreamServer> = withContext(Dispatchers.IO) {
        val servers = mutableListOf<StreamServer>()
        try {
            val cleanQuery = title.trim()
            if (cleanQuery.isNotEmpty()) {
                val targetNorm = normalizeTitle(cleanQuery)
                val encoded = URLEncoder.encode(cleanQuery, "UTF-8")
                val token = getUserToken(false)

                for (ott in listOf("nf", "pv", "hs")) {
                    try {
                        val searchObj = apiGet("search.php?s=$encoded", ott, token) ?: continue
                        val list = searchObj.optJSONArray("searchResult") ?: continue
                        if (list.length() == 0) continue

                        var matchedId: String? = null
                        for (i in 0 until list.length()) {
                            val item = list.optJSONObject(i) ?: continue
                            val id = item.optString("id").trim()
                            val t = item.optString("t").trim()
                            if (id.isNotBlank() && normalizeTitle(t) == targetNorm) {
                                matchedId = id
                                break
                            }
                            if (matchedId == null && id.isNotBlank() && normalizeTitle(t).contains(targetNorm)) {
                                matchedId = id
                            }
                        }
                        if (matchedId.isNullOrBlank()) continue

                        var playerObj = apiGet("player.php?id=${URLEncoder.encode(matchedId, "UTF-8")}", ott, token)
                        var videoLink = playerObj?.optString("video_link").orEmpty().trim()
                        if (playerObj == null || playerObj.optString("status") == "otp" || !videoLink.contains("?in=")) {
                            val freshToken = getUserToken(true)
                            playerObj = apiGet("player.php?id=${URLEncoder.encode(matchedId, "UTF-8")}", ott, freshToken)
                            videoLink = playerObj?.optString("video_link").orEmpty().trim()
                        }

                        if (videoLink.isNotBlank()) {
                            val referer = playerObj?.optString("referer").orEmpty().ifBlank { DEFAULT_REFERER }
                            servers.add(
                                StreamServer(
                                    serverName = "NetMirror ${ottDisplayName(ott)} Direct HLS",
                                    streamUrl = videoLink,
                                    quality = "1080p",
                                    isHls = true,
                                    headers = mapOf(
                                        "Referer" to referer,
                                        "User-Agent" to API_USER_AGENT
                                    )
                                )
                            )
                        }
                    } catch (_: Exception) {
                        // Try next OTT platform
                    }
                }
            }
        } catch (e: Exception) {
            e.printStackTrace()
        }

        // Fallback embed resolvers if NetMirror NewTV had no direct match
        if (servers.isEmpty() && tmdbId > 0) {
            servers.add(
                StreamServer(
                    serverName = "NetMirror MultiEmbed 4K (Backup)",
                    streamUrl = "https://multiembed.mov/?video_id=$tmdbId&tmdb=1",
                    quality = "1080p / 4K UHD",
                    isHls = false,
                    headers = mapOf("Referer" to "$DEFAULT_REFERER/")
                )
            )
            servers.add(
                StreamServer(
                    serverName = "NetMirror VidLink (Backup)",
                    streamUrl = "https://vidlink.pro/movie/$tmdbId",
                    quality = "1080p / 4K UHD",
                    isHls = false,
                    headers = mapOf("Referer" to "$DEFAULT_REFERER/")
                )
            )
        }
        servers
    }
}
