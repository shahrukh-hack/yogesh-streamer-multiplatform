package com.yogesh.streamer.core.scrapers

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.withContext

object ScraperManager {
    private var isInitialized = false

    fun init(context: Context) {
        isInitialized = true
    }

    suspend fun getLiveCricketMatches(): List<LiveCricketMatch> = withContext(Dispatchers.IO) {
        val cricifyDeferred = async { CricifyScraper.getLiveMatches() }
        val sktechDeferred = async { SKTechScraper.getLiveSportsServers() }

        val results = mutableListOf<LiveCricketMatch>()
        results.addAll(cricifyDeferred.await())
        results
    }

    suspend fun resolveMovieStreams(tmdbId: Int, title: String): List<StreamServer> = withContext(Dispatchers.IO) {
        val castleDeferred = async { runCatching { CastleTVScraper.resolveMovieStreams(tmdbId, title) }.getOrDefault(emptyList()) }
        val netMirrorDeferred = async { runCatching { NetMirrorScraper.resolveStreams(tmdbId, title) }.getOrDefault(emptyList()) }
        val hdhubDeferred = async { runCatching { HDHub4uScraper.resolveStreams(tmdbId, title) }.getOrDefault(emptyList()) }
        val movieboxDeferred = async { runCatching { MovieBoxScraper.resolveStreams(tmdbId, title) }.getOrDefault(emptyList()) }

        val combined = mutableListOf<StreamServer>()
        combined.addAll(castleDeferred.await())
        combined.addAll(netMirrorDeferred.await())
        combined.addAll(hdhubDeferred.await())
        combined.addAll(movieboxDeferred.await())

        // Prioritize Direct HLS streams ahead of embed iframe fallbacks and deduplicate by URL
        combined
            .distinctBy { it.streamUrl }
            .sortedByDescending { it.isHls }
    }
}
