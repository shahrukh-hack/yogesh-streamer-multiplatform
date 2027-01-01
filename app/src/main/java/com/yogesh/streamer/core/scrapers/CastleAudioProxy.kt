package com.yogesh.streamer.core.scrapers

import android.util.Base64
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Local 127.0.0.1 MPEG-TS Audio-PID proxy for Castle HLS streams.
 *
 * Castle muxes all audio languages (Hindi, Tamil, Telugu, Kannada, Malayalam, etc.)
 * as separate AAC PIDs inside the same 188-byte TS segments without an HLS master
 * playlist, causing Media3/ExoPlayer to expose only one audio track.
 *
 * This proxy probes the TS PMT for audio PIDs and serves:
 *  - masterUrl(): an HLS Master Playlist with #EXT-X-MEDIA renditions (native ExoPlayer audio picker)
 *  - muxUrl():    a rewritten media playlist keeping video + a single chosen audio PID (1-tap fallback)
 */
object CastleAudioProxy {
    data class AudioTrack(val pid: Int, val langCode: String, val displayName: String)

    private const val TS_PACKET = 188
    private val AUDIO_TYPES = setOf(0x03, 0x04, 0x0F, 0x11, 0x81, 0x87)
    private val VIDEO_TYPES = setOf(0x01, 0x02, 0x10, 0x1B, 0x24)
    private val ISO_NAMES = mapOf(
        "hin" to "Hindi", "tam" to "Tamil", "tel" to "Telugu", "kan" to "Kannada",
        "mal" to "Malayalam", "eng" to "English", "ben" to "Bengali", "mar" to "Marathi",
        "guj" to "Gujarati", "pan" to "Punjabi", "urd" to "Urdu", "ori" to "Odia",
        "kor" to "Korean", "jpn" to "Japanese", "spa" to "Spanish", "fre" to "French",
        "fra" to "French", "deu" to "German", "rus" to "Russian", "ara" to "Arabic"
    )

    private val crcTable: IntArray = IntArray(256) { i ->
        var c = i shl 24
        repeat(8) {
            c = if ((c and Int.MIN_VALUE) != 0) (c shl 1) xor 0x04C11DB7 else (c shl 1)
        }
        c
    }

    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()

    private val trackCache = ConcurrentHashMap<String, List<AudioTrack>>()
    private val executor = Executors.newCachedThreadPool { r ->
        Thread(r, "CastleAudioProxy").apply { isDaemon = true }
    }

    @Volatile
    private var serverSocket: ServerSocket? = null

    @Synchronized
    private fun ensurePort(): Int {
        val existing = serverSocket
        if (existing != null && !existing.isClosed) return existing.localPort
        val ss = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))
        serverSocket = ss
        executor.execute {
            while (!ss.isClosed) {
                try {
                    val sock = ss.accept()
                    executor.execute { handleClient(sock) }
                } catch (_: Throwable) {
                    if (ss.isClosed) break
                }
            }
        }
        return ss.localPort
    }

    private fun encodeUrl(u: String): String =
        Base64.encodeToString(u.toByteArray(Charsets.UTF_8), Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)

    private fun decodeUrl(enc: String): String =
        String(Base64.decode(enc, Base64.URL_SAFE), Charsets.UTF_8)

    fun masterUrl(playlistUrl: String, quality: Int): String =
        "http://127.0.0.1:${ensurePort()}/m/$quality/${encodeUrl(playlistUrl)}/master.m3u8"

    fun muxUrl(playlistUrl: String, audioPid: Int): String =
        "http://127.0.0.1:${ensurePort()}/p/mux/$audioPid/${encodeUrl(playlistUrl)}/index.m3u8"

    fun probe(playlistUrl: String): List<AudioTrack> {
        trackCache[playlistUrl]?.let { return it }
        return try {
            val plText = fetchBytes(playlistUrl, null).toString(Charsets.UTF_8)
            if (!plText.contains("#EXTM3U")) return emptyList()
            val firstSeg = plText.lineSequence().map { it.trim() }
                .firstOrNull { it.isNotEmpty() && !it.startsWith("#") } ?: return emptyList()
            val segUrl = URL(URL(playlistUrl), firstSeg).toString()
            val tsBytes = fetchBytes(segUrl, "bytes=0-32767")
            val parsed = parseTs(tsBytes).audioTracks
            if (parsed.isNotEmpty()) trackCache[playlistUrl] = parsed
            parsed
        } catch (_: Throwable) {
            emptyList()
        }
    }

    private data class TsInfo(
        val pmtPid: Int?,
        val videoPids: Set<Int>,
        val audioTracks: List<AudioTrack>
    )

    private fun parseTs(buf: ByteArray): TsInfo {
        var pmtPid: Int? = null
        val videoPids = mutableSetOf<Int>()
        val audioTracks = mutableListOf<AudioTrack>()
        val seenAudio = mutableSetOf<Int>()

        var start = -1
        for (i in buf.indices) {
            if (buf[i] == 0x47.toByte()) {
                start = i
                break
            }
        }
        if (start == -1) return TsInfo(null, videoPids, audioTracks)

        var off = start
        while (off + TS_PACKET <= buf.size) {
            if (buf[off] != 0x47.toByte()) {
                off += TS_PACKET
                continue
            }
            val b1 = buf[off + 1].toInt() and 0xFF
            val b2 = buf[off + 2].toInt() and 0xFF
            val b3 = buf[off + 3].toInt() and 0xFF
            val pusi = (b1 and 0x40) != 0
            val pid = ((b1 and 0x1F) shl 8) or b2
            val afc = (b3 ushr 4) and 0x03
            if (!pusi || (afc != 1 && afc != 3)) {
                off += TS_PACKET
                continue
            }
            var pos = off + 4
            if (afc == 3) pos += 1 + (buf[off + 4].toInt() and 0xFF)
            if (pos >= off + TS_PACKET) {
                off += TS_PACKET
                continue
            }
            pos += 1 + (buf[pos].toInt() and 0xFF)
            if (pos + 12 >= off + TS_PACKET) {
                off += TS_PACKET
                continue
            }

            val tableId = buf[pos].toInt() and 0xFF
            if (pid == 0 && pmtPid == null && tableId == 0x00) {
                val secLen = (((buf[pos + 1].toInt() and 0x0F) shl 8) or (buf[pos + 2].toInt() and 0xFF))
                val secEnd = minOf(off + TS_PACKET, pos + 3 + secLen - 4)
                var p = pos + 8
                while (p + 4 <= secEnd) {
                    val prog = ((buf[p].toInt() and 0xFF) shl 8) or (buf[p + 1].toInt() and 0xFF)
                    val epid = ((buf[p + 2].toInt() and 0x1F) shl 8) or (buf[p + 3].toInt() and 0xFF)
                    if (prog != 0) {
                        pmtPid = epid
                        break
                    }
                    p += 4
                }
            } else if (pmtPid != null && pid == pmtPid && tableId == 0x02) {
                val secLen = (((buf[pos + 1].toInt() and 0x0F) shl 8) or (buf[pos + 2].toInt() and 0xFF))
                val progInfoLen = (((buf[pos + 10].toInt() and 0x0F) shl 8) or (buf[pos + 11].toInt() and 0xFF))
                val secEnd = minOf(off + TS_PACKET, pos + 3 + secLen - 4)
                var p = pos + 12 + progInfoLen
                while (p + 5 <= secEnd) {
                    val stype = buf[p].toInt() and 0xFF
                    val epid = ((buf[p + 1].toInt() and 0x1F) shl 8) or (buf[p + 2].toInt() and 0xFF)
                    val esLen = ((buf[p + 3].toInt() and 0x0F) shl 8) or (buf[p + 4].toInt() and 0xFF)
                    if (stype in VIDEO_TYPES) {
                        videoPids.add(epid)
                    } else if (stype in AUDIO_TYPES && seenAudio.add(epid)) {
                        var iso = ""
                        var dp = p + 5
                        val descEnd = minOf(secEnd, p + 5 + esLen)
                        while (dp + 2 <= descEnd) {
                            val dtag = buf[dp].toInt() and 0xFF
                            val dlen = buf[dp + 1].toInt() and 0xFF
                            if (dtag == 0x0A && dlen >= 3 && dp + 5 <= descEnd) {
                                iso = String(buf, dp + 2, 3, Charsets.US_ASCII)
                                    .lowercase()
                                    .filter { it in 'a'..'z' }
                                break
                            }
                            dp += 2 + dlen
                        }
                        val label = ISO_NAMES[iso] ?: if (iso.isNotBlank() && iso != "und") iso.uppercase() else "Audio ${audioTracks.size + 1}"
                        audioTracks.add(AudioTrack(epid, iso.ifBlank { "und" }, label))
                    }
                    p += 5 + esLen
                }
                break
            }
            off += TS_PACKET
        }
        return TsInfo(pmtPid, videoPids, audioTracks)
    }

    private fun mpegtsCrc32(buf: ByteArray, start: Int, end: Int): Int {
        var crc = -1
        for (i in start until end) {
            val idx = ((crc ushr 24) xor (buf[i].toInt() and 0xFF)) and 0xFF
            crc = (crc shl 8) xor crcTable[idx]
        }
        return crc
    }

    private fun rewritePmt(
        pkt: ByteArray,
        pktOff: Int,
        mode: String,
        keepPid: Int,
        allAudioPids: Set<Int>,
        videoPids: Set<Int>
    ): ByteArray {
        val slice = pkt.copyOfRange(pktOff, pktOff + TS_PACKET)
        val pusi = ((slice[1].toInt() and 0x40) != 0)
        val afc = (slice[3].toInt() ushr 4) and 0x03
        if (!pusi || (afc != 1 && afc != 3)) return slice
        var payloadStart = 4
        if (afc == 3) payloadStart += 1 + (slice[4].toInt() and 0xFF)
        if (payloadStart >= TS_PACKET) return slice
        val secStart = payloadStart + 1 + (slice[payloadStart].toInt() and 0xFF)
        if (secStart + 12 >= TS_PACKET || (slice[secStart].toInt() and 0xFF) != 0x02) return slice

        val origSecLen = (((slice[secStart + 1].toInt() and 0x0F) shl 8) or (slice[secStart + 2].toInt() and 0xFF))
        val progInfoLen = (((slice[secStart + 10].toInt() and 0x0F) shl 8) or (slice[secStart + 11].toInt() and 0xFF))
        val origEnd = secStart + 3 + origSecLen - 4
        if (origEnd > 184) return slice

        val esStart = secStart + 12 + progInfoLen
        val kept = mutableListOf<ByteArray>()
        var p = esStart
        while (p + 5 <= origEnd) {
            val stype = slice[p].toInt() and 0xFF
            val epid = ((slice[p + 1].toInt() and 0x1F) shl 8) or (slice[p + 2].toInt() and 0xFF)
            val esLen = ((slice[p + 3].toInt() and 0x0F) shl 8) or (slice[p + 4].toInt() and 0xFF)
            val entryEnd = p + 5 + esLen
            if (entryEnd > origEnd) break

            val isAudio = stype in AUDIO_TYPES || epid in allAudioPids
            val keep = when (mode) {
                "mux" -> !isAudio || epid == keepPid
                "video" -> !isAudio
                "audio" -> isAudio && epid == keepPid
                else -> true
            }
            if (keep) kept.add(slice.copyOfRange(p, entryEnd))
            p = entryEnd
        }

        val out = ByteArray(TS_PACKET) { 0xFF.toByte() }
        System.arraycopy(slice, 0, out, 0, esStart)
        if (mode == "audio" && keepPid > 0) {
            out[secStart + 8] = ((out[secStart + 8].toInt() and 0xE0) or ((keepPid ushr 8) and 0x1F)).toByte()
            out[secStart + 9] = (keepPid and 0xFF).toByte()
        }
        var w = esStart
        for (chunk in kept) {
            System.arraycopy(chunk, 0, out, w, chunk.size)
            w += chunk.size
        }
        val newSecLen = (w - (secStart + 3)) + 4
        out[secStart + 1] = ((out[secStart + 1].toInt() and 0xF0) or ((newSecLen ushr 8) and 0x0F)).toByte()
        out[secStart + 2] = (newSecLen and 0xFF).toByte()
        val crc = mpegtsCrc32(out, secStart, w)
        out[w] = ((crc ushr 24) and 0xFF).toByte()
        out[w + 1] = ((crc ushr 16) and 0xFF).toByte()
        out[w + 2] = ((crc ushr 8) and 0xFF).toByte()
        out[w + 3] = (crc and 0xFF).toByte()
        return out
    }

    private fun filterSegment(tsBuf: ByteArray, mode: String, keepPid: Int): ByteArray {
        val info = parseTs(tsBuf)
        val pmtPid = info.pmtPid ?: return tsBuf
        if (info.audioTracks.isEmpty()) return tsBuf
        val allAudioPids = info.audioTracks.map { it.pid }.toSet()

        var start = -1
        for (i in tsBuf.indices) {
            if (tsBuf[i] == 0x47.toByte()) {
                start = i
                break
            }
        }
        if (start == -1) return tsBuf

        val baos = ByteArrayOutputStream(tsBuf.size)
        var off = start
        while (off + TS_PACKET <= tsBuf.size) {
            if (tsBuf[off] != 0x47.toByte()) {
                off += TS_PACKET
                continue
            }
            val pid = ((tsBuf[off + 1].toInt() and 0x1F) shl 8) or (tsBuf[off + 2].toInt() and 0xFF)
            if (pid == pmtPid) {
                baos.write(rewritePmt(tsBuf, off, mode, keepPid, allAudioPids, info.videoPids))
                off += TS_PACKET
                continue
            }
            val drop = when (mode) {
                "mux" -> pid in allAudioPids && pid != keepPid
                "video" -> pid in allAudioPids
                "audio" -> pid in info.videoPids || (pid in allAudioPids && pid != keepPid)
                else -> false
            }
            if (!drop) baos.write(tsBuf, off, TS_PACKET)
            off += TS_PACKET
        }
        return baos.toByteArray()
    }

    private fun fetchBytes(targetUrl: String, rangeHeader: String?): ByteArray {
        val builder = Request.Builder()
            .url(targetUrl)
            .header("User-Agent", "okhttp/4.9.3")
        if (!rangeHeader.isNullOrBlank()) builder.header("Range", rangeHeader)
        httpClient.newCall(builder.build()).execute().use { resp ->
            if (resp.code != 200 && resp.code != 206) {
                throw IllegalStateException("HTTP ${resp.code} on $targetUrl")
            }
            return resp.body?.bytes() ?: ByteArray(0)
        }
    }

    private fun writeHttp(out: BufferedOutputStream, status: String, contentType: String, body: ByteArray) {
        val hdr = "HTTP/1.1 $status\r\nContent-Type: $contentType\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
        out.write(hdr.toByteArray(Charsets.US_ASCII))
        out.write(body)
        out.flush()
    }

    private fun handleClient(sock: Socket) {
        sock.use { s ->
            s.soTimeout = 15_000
            val input = BufferedInputStream(s.getInputStream())
            val out = BufferedOutputStream(s.getOutputStream())
            val lineBuf = ByteArrayOutputStream()
            while (true) {
                val b = input.read()
                if (b == -1 || b == '\n'.code) break
                if (b != '\r'.code) lineBuf.write(b)
            }
            val reqLine = lineBuf.toString("US-ASCII").trim()
            val path = reqLine.split(" ").getOrNull(1)?.substringBefore("?") ?: return
            val parts = path.trimStart('/').split("/")
            val port = ensurePort()

            try {
                when (parts.firstOrNull()) {
                    "m" -> {
                        val q = parts.getOrNull(1)?.toIntOrNull() ?: 1080
                        val plUrl = decodeUrl(parts.getOrNull(2) ?: "")
                        val tracks = probe(plUrl)
                        val bw = if (q >= 1080) 3500000 else if (q >= 720) 1800000 else 900000
                        val resStr = if (q >= 1080) "1920x1080" else if (q >= 720) "1280x720" else "854x480"
                        val sb = StringBuilder("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n")
                        tracks.forEachIndexed { idx, tr ->
                            val isDef = if (idx == 0) "YES" else "NO"
                            val aUri = "http://127.0.0.1:$port/p/audio/${tr.pid}/${encodeUrl(plUrl)}/index.m3u8"
                            sb.append("#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"castle-audio\",NAME=\"${tr.displayName}\",LANGUAGE=\"${tr.langCode}\",DEFAULT=$isDef,AUTOSELECT=YES,URI=\"$aUri\"\n")
                        }
                        val vUri = "http://127.0.0.1:$port/p/video/0/${encodeUrl(plUrl)}/index.m3u8"
                        sb.append("#EXT-X-STREAM-INF:BANDWIDTH=$bw,RESOLUTION=$resStr,AUDIO=\"castle-audio\"\n$vUri\n")
                        writeHttp(out, "200 OK", "application/vnd.apple.mpegurl; charset=utf-8", sb.toString().toByteArray(Charsets.UTF_8))
                    }
                    "p" -> {
                        val mode = parts.getOrNull(1) ?: "mux"
                        val pid = parts.getOrNull(2)?.toIntOrNull() ?: 0
                        val plUrl = decodeUrl(parts.getOrNull(3) ?: "")
                        val raw = fetchBytes(plUrl, null).toString(Charsets.UTF_8)
                        val base = URL(plUrl)
                        val rewritten = raw.lineSequence().joinToString("\n") { line ->
                            val t = line.trim()
                            if (t.isEmpty() || t.startsWith("#")) line
                            else {
                                val absSeg = URL(base, t).toString()
                                "http://127.0.0.1:$port/s/$mode/$pid/${encodeUrl(absSeg)}/seg.ts"
                            }
                        }
                        writeHttp(out, "200 OK", "application/vnd.apple.mpegurl; charset=utf-8", rewritten.toByteArray(Charsets.UTF_8))
                    }
                    "s" -> {
                        val mode = parts.getOrNull(1) ?: "mux"
                        val pid = parts.getOrNull(2)?.toIntOrNull() ?: 0
                        val segUrl = decodeUrl(parts.getOrNull(3) ?: "")
                        val segBytes = fetchBytes(segUrl, null)
                        val filtered = filterSegment(segBytes, mode, pid)
                        writeHttp(out, "200 OK", "video/mp2t", filtered)
                    }
                    else -> writeHttp(out, "404 Not Found", "text/plain", "Not Found".toByteArray())
                }
            } catch (e: Throwable) {
                writeHttp(out, "502 Bad Gateway", "text/plain", (e.message ?: "Proxy error").toByteArray())
            }
        }
    }
}
