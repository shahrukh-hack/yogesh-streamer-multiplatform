package com.yogesh.streamer.core.scrapers

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.Callable
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

object NetMirrorScraper {
    private const val API_BASE = "https://tv.imgcdn.kim/newtv/"
    private const val DEFAULT_REFERER = "https://net90.cc"
    private const val REQUESTED_WITH = "NetmirrorNewTV v1.0"
    private const val API_USER_AGENT =
        "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0 /OS.GatuNewTV v1.0"

    private val client = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(14, TimeUnit.SECONDS)
        .build()

    private val seasonPool = Executors.newFixedThreadPool(4)

    @Volatile
    private var cachedToken: String? = null
    @Volatile
    private var lastTokenFetchMs: Long = 0L

    private data class CachedJson(val ts: Long, val json: String)
    private val catalogCache = ConcurrentHashMap<String, CachedJson>()
    private val metaCache = ConcurrentHashMap<String, CachedJson>()

    private fun safeOtt(ott: String): String = when (ott.lowercase()) {
        "pv", "prime" -> "pv"
        "hs", "hotstar" -> "hs"
        else -> "nf"
    }

    private fun ottDisplayName(ott: String): String = when (safeOtt(ott)) {
        "pv" -> "Prime Video"
        "hs" -> "Disney+ Hotstar"
        else -> "Netflix"
    }

    private fun buildPoster(template: String?, id: String, ott: String): String {
        val tpl = template.orEmpty()
        if (tpl.contains("------------------")) {
            return tpl.replace("------------------", id)
        }
        return if (ott == "hs") {
            "https://imgcdn.kim/hs/v/166/$id.jpg"
        } else {
            "https://imgcdn.kim/poster/v/$id.jpg"
        }
    }

    @Synchronized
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
            .header("Accept", "application/json, text/plain, */*")
            .header("otp", "111111")
            .build()
        val body = client.newCall(req).execute().use { it.body?.string().orEmpty().trim() }
        if (!body.startsWith("{")) {
            throw IllegalStateException("NetMirror otp.php returned non-JSON: ${body.take(80)}")
        }
        val token = JSONObject(body).optString("usertoken").trim()
        require(token.isNotBlank()) { "NetMirror otp.php returned no usertoken" }
        cachedToken = token
        lastTokenFetchMs = now
        return token
    }

    private fun apiGet(route: String, ott: String, token: String, extraHeaders: Map<String, String> = emptyMap()): JSONObject? {
        val builder = Request.Builder()
            .url("$API_BASE$route")
            .header("x-requested-with", REQUESTED_WITH)
            .header("User-Agent", API_USER_AGENT)
            .header("Accept", "application/json, text/plain, */*")
            .header("ott", ott)
            .header("usertoken", token)
        for ((k, v) in extraHeaders) {
            builder.header(k, v)
        }
        val body = client.newCall(builder.build()).execute().use { resp ->
            if (!resp.isSuccessful) return null
            resp.body?.string().orEmpty().trim()
        }
        if (!body.startsWith("{")) return null
        return JSONObject(body)
    }

    private fun normalizeTitle(s: String): String =
        s.lowercase().replace(Regex("[^a-z0-9]"), "")

    /**
     * Direct on-device NetMirror catalog/search JSON (Stremio `{ "metas": [...] }` format).
     * Runs on the user's own Android phone/TV IP — zero Render AWS IP block and zero TMDB.
     */
    fun fetchCatalogJson(ottRaw: String, searchQuery: String = ""): String {
        val ott = safeOtt(ottRaw)
        val ottName = ottDisplayName(ott)
        val q = searchQuery.trim()
        return try {
            val token = getUserToken(false)
            if (q.isNotEmpty()) {
                val encoded = URLEncoder.encode(q, "UTF-8")
                val data = apiGet("search.php?s=$encoded", ott, token)
                val list = data?.optJSONArray("searchResult") ?: JSONArray()
                val template = data?.optString("imgcdn").orEmpty()
                val metas = JSONArray()
                val seen = HashSet<String>()
                for (i in 0 until list.length()) {
                    val item = list.optJSONObject(i) ?: continue
                    val id = item.optString("id").trim()
                    val title = item.optString("t").trim()
                    if (id.isEmpty() || title.isEmpty() || !seen.add(id)) continue
                    val poster = buildPoster(template, id, ott)
                    metas.put(JSONObject().apply {
                        put("id", "native:nm:$ott:$id")
                        put("name", title)
                        put("type", "movie")
                        put("poster", poster)
                        put("background", poster)
                        put("imdbRating", "8.3")
                        put("description", "$title • NetMirror $ottName Direct HLS (Device IP)")
                        put("cat", ottName.uppercase())
                        put("isWebPlayable", true)
                    })
                }
                JSONObject().put("metas", metas).toString()
            } else {
                val now = System.currentTimeMillis()
                val cached = catalogCache[ott]
                if (cached != null && (now - cached.ts) < 900_000L) {
                    return cached.json
                }
                val data = apiGet(
                    "main.php",
                    ott,
                    token,
                    mapOf("Page" to "all", "Recentplay" to "", "Watchlist" to "")
                )
                val cats = data?.optJSONArray("post") ?: JSONArray()
                val templateV = data?.optString("imgcdn_v").orEmpty().ifBlank { data?.optString("imgcdn").orEmpty() }
                val seriesRegex = Regex("series|shows|tv|drama|anime|originals|sitcom|season", RegexOption.IGNORE_CASE)
                val metas = JSONArray()
                val seen = HashSet<String>()
                for (i in 0 until cats.length()) {
                    val cat = cats.optJSONObject(i) ?: continue
                    val cateName = cat.optString("cate").trim().ifBlank { ottName }
                    val isSeriesCat = seriesRegex.containsMatchIn(cateName)
                    val ids = cat.optString("ids").split(",").map { it.trim() }.filter { it.isNotEmpty() }
                    for (id in ids) {
                        if (!seen.add(id)) continue
                        val poster = buildPoster(templateV, id, ott)
                        metas.put(JSONObject().apply {
                            put("id", "native:nm:$ott:$id")
                            put("name", "$ottName • $cateName")
                            put("type", if (isSeriesCat) "series" else "movie")
                            put("poster", poster)
                            put("background", poster)
                            put("imdbRating", "8.3")
                            put("description", "$cateName • NetMirror $ottName Direct HLS")
                            put("cat", ottName.uppercase())
                            put("isWebPlayable", true)
                        })
                        if (metas.length() >= 160) break
                    }
                    if (metas.length() >= 160) break
                }
                val out = JSONObject().put("metas", metas).toString()
                if (metas.length() > 0) {
                    catalogCache[ott] = CachedJson(now, out)
                }
                out
            }
        } catch (e: Exception) {
            e.printStackTrace()
            catalogCache[ott]?.json ?: """{"metas":[]}"""
        }
    }

    private fun fetchSeasonEpisodes(
        ott: String,
        seasonId: String,
        token: String,
        fallbackSeasonNum: Int,
        epTemplate: String
    ): List<JSONObject> {
        val out = mutableListOf<JSONObject>()
        val seen = HashSet<String>()
        var page = 1
        while (page <= 4) {
            try {
                val data = apiGet("episodes.php?id=${URLEncoder.encode(seasonId, "UTF-8")}&page=$page", ott, token)
                    ?: break
                val eps = data.optJSONArray("episodes") ?: break
                if (eps.length() == 0) break
                for (i in 0 until eps.length()) {
                    val ep = eps.optJSONObject(i) ?: continue
                    val eid = ep.optString("id").trim()
                    if (eid.isEmpty() || !seen.add(eid)) continue
                    var sNum = fallbackSeasonNum
                    val infoArr = ep.optJSONArray("info")
                    if (infoArr != null) {
                        for (j in 0 until infoArr.length()) {
                            val tag = infoArr.optString(j).trim()
                            if (tag.matches(Regex("^S\\d+$", RegexOption.IGNORE_CASE))) {
                                sNum = tag.substring(1).toIntOrNull() ?: fallbackSeasonNum
                                break
                            }
                        }
                    }
                    val eNum = ep.optString("ep").toIntOrNull() ?: (out.size + 1)
                    out.add(JSONObject().apply {
                        put("id", "native:nmep:$ott:$eid")
                        put("title", ep.optString("t").trim().ifBlank { "Episode $eNum" })
                        put("season", sNum)
                        put("episode", eNum)
                        put("overview", ep.optString("ep_desc").trim())
                        put("thumbnail", buildPoster(epTemplate, eid, ott))
                    })
                }
                if (data.optString("nextPageShow") != "1") break
                page += 1
            } catch (_: Exception) {
                break
            }
        }
        return out
    }

    /**
     * Direct on-device NetMirror metadata JSON (Stremio `{ "meta": {...} }` format),
     * including all seasons and paginated episodes via `episodes.php`.
     */
    fun fetchMetaJson(ottRaw: String, itemId: String): String {
        val ott = safeOtt(ottRaw)
        val cacheKey = "$ott:$itemId"
        val now = System.currentTimeMillis()
        val cached = metaCache[cacheKey]
        if (cached != null && (now - cached.ts) < 1_800_000L) {
            return cached.json
        }
        return try {
            val token = getUserToken(false)
            val post = apiGet("post.php?id=${URLEncoder.encode(itemId, "UTF-8")}", ott, token)
                ?: return """{"meta":null}"""
            val title = post.optString("title").trim()
                .ifBlank { post.optString("title_name").trim() }
                .ifBlank { "NetMirror $itemId" }
            val rawSeasons = post.optJSONArray("season")
            val rawEps = post.optJSONArray("episodes")
            val seasonCount = rawSeasons?.length() ?: 0
            val epCount = rawEps?.length() ?: 0
            val isSeries = post.optString("type") == "t" || seasonCount > 0 || epCount > 1
            val poster = buildPoster(post.optString("main_poster"), itemId, ott)
            val epTemplate = post.optString("ep_poster").ifBlank { post.optString("main_poster") }

            val allVideos = mutableListOf<JSONObject>()
            val seenEpIds = HashSet<String>()

            if (isSeries) {
                if (rawSeasons != null && seasonCount > 0) {
                    val limit = minOf(seasonCount, 12)
                    val tasks = mutableListOf<Callable<List<JSONObject>>>()
                    for (idx in 0 until limit) {
                        val sObj = rawSeasons.optJSONObject(idx) ?: continue
                        val sId = sObj.optString("id").trim()
                        if (sId.isEmpty()) continue
                        val sLabel = sObj.optString("s")
                        val sNum = Regex("(\\d+)").find(sLabel)?.groupValues?.get(1)?.toIntOrNull() ?: (idx + 1)
                        val isSelected = sObj.optBoolean("selected", false)
                        val hasNextPage = post.optString("nextPageShow") == "1"
                        if (isSelected && rawEps != null && epCount > 0 && !hasNextPage) {
                            tasks.add(Callable {
                                val list = mutableListOf<JSONObject>()
                                for (eIdx in 0 until rawEps.length()) {
                                    val ep = rawEps.optJSONObject(eIdx) ?: continue
                                    val eid = ep.optString("id").trim()
                                    if (eid.isEmpty()) continue
                                    var sn = sNum
                                    val infoArr = ep.optJSONArray("info")
                                    if (infoArr != null) {
                                        for (j in 0 until infoArr.length()) {
                                            val tag = infoArr.optString(j).trim()
                                            if (tag.matches(Regex("^S\\d+$", RegexOption.IGNORE_CASE))) {
                                                sn = tag.substring(1).toIntOrNull() ?: sNum
                                                break
                                            }
                                        }
                                    }
                                    val eNum = ep.optString("ep").toIntOrNull() ?: (eIdx + 1)
                                    list.add(JSONObject().apply {
                                        put("id", "native:nmep:$ott:$eid")
                                        put("title", ep.optString("t").trim().ifBlank { "Episode $eNum" })
                                        put("season", sn)
                                        put("episode", eNum)
                                        put("overview", ep.optString("ep_desc").trim())
                                        put("thumbnail", buildPoster(epTemplate, eid, ott))
                                    })
                                }
                                list
                            })
                        } else {
                            tasks.add(Callable { fetchSeasonEpisodes(ott, sId, token, sNum, epTemplate) })
                        }
                    }
                    val futures = seasonPool.invokeAll(tasks)
                    for (f in futures) {
                        val list = runCatching { f.get(15, TimeUnit.SECONDS) }.getOrDefault(emptyList())
                        for (v in list) {
                            val vid = v.optString("id")
                            if (vid.isNotEmpty() && seenEpIds.add(vid)) {
                                allVideos.add(v)
                            }
                        }
                    }
                }
                if (allVideos.isEmpty() && rawEps != null && epCount > 0) {
                    for (idx in 0 until rawEps.length()) {
                        val ep = rawEps.optJSONObject(idx) ?: continue
                        val eid = ep.optString("id").trim()
                        if (eid.isEmpty() || !seenEpIds.add("native:nmep:$ott:$eid")) continue
                        val eNum = ep.optString("ep").toIntOrNull() ?: (idx + 1)
                        allVideos.add(JSONObject().apply {
                            put("id", "native:nmep:$ott:$eid")
                            put("title", ep.optString("t").trim().ifBlank { "Episode $eNum" })
                            put("season", 1)
                            put("episode", eNum)
                            put("overview", ep.optString("ep_desc").trim())
                            put("thumbnail", buildPoster(epTemplate, eid, ott))
                        })
                    }
                }
                allVideos.sortWith(compareBy({ it.optInt("season", 1) }, { it.optInt("episode", 1) }))
            }

            val metaObj = JSONObject().apply {
                put("id", "native:nm:$ott:$itemId")
                put("type", if (isSeries) "series" else "movie")
                put("name", title)
                put("poster", poster)
                put("background", poster)
                put("releaseInfo", post.optString("year").trim())
                put("imdbRating", "8.3")
                put("description", post.optString("desc").trim().ifBlank { "$title • NetMirror ${ottDisplayName(ott)} Direct HLS" })
                if (allVideos.isNotEmpty()) {
                    val arr = JSONArray()
                    allVideos.forEach { arr.put(it) }
                    put("videos", arr)
                }
            }
            val out = JSONObject().put("meta", metaObj).toString()
            if (metaCache.size > 200) metaCache.clear()
            metaCache[cacheKey] = CachedJson(now, out)
            out
        } catch (e: Exception) {
            e.printStackTrace()
            """{"meta":null}"""
        }
    }

    /**
     * Direct on-device NetMirror stream JSON (Stremio `{ "streams": [...] }` format).
     * Marks streams with `directNative: true` + `headers` so ExoPlayerActivity plays
     * directly from the device's IP with Referer & all 18 audio / 35 subtitle tracks.
     */
    fun fetchStreamsJson(ottRaw: String, itemId: String): String {
        val ott = safeOtt(ottRaw)
        val ottName = ottDisplayName(ott)
        return try {
            var token = getUserToken(false)
            var pData = apiGet("player.php?id=${URLEncoder.encode(itemId, "UTF-8")}", ott, token)
            var videoLink = pData?.optString("video_link").orEmpty().trim()
            if (pData == null || pData.optString("status") == "otp" || !videoLink.contains("?in=")) {
                token = getUserToken(true)
                pData = apiGet("player.php?id=${URLEncoder.encode(itemId, "UTF-8")}", ott, token)
                videoLink = pData?.optString("video_link").orEmpty().trim()
            }
            if (videoLink.isEmpty()) return """{"streams":[]}"""

            val referer = pData?.optString("referer").orEmpty().trim().ifBlank { DEFAULT_REFERER }
            val title = pData?.optString("title").orEmpty().trim().ifBlank { "NetMirror $ottName" }
            val epRaw = pData?.optString("ep_title").orEmpty().trim()
            val epSuffix = if (epRaw.isNotEmpty() && epRaw != "MOVIE") " • $epRaw" else ""

            val headersObj = JSONObject().apply {
                put("Referer", referer)
                put("User-Agent", API_USER_AGENT)
            }
            val streams = JSONArray().apply {
                put(JSONObject().apply {
                    put("name", "⚡ [Device Direct HLS] NetMirror $ottName HD")
                    put("title", "$title$epSuffix • Multi-Audio & Subtitles (Direct Device IP)")
                    put("url", videoLink)
                    put("directNative", true)
                    put("headers", headersObj)
                    put("behaviorHints", JSONObject().apply {
                        put("notWebReady", false)
                    })
                })
            }
            JSONObject().put("streams", streams).toString()
        } catch (e: Exception) {
            e.printStackTrace()
            """{"streams":[]}"""
        }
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
