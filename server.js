const http = require('http');
const https = require('https');
const url = require('url');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const os = require('os');
const { spawn } = require('child_process');

const KEEP_ALIVE_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15000 });
const KEEP_ALIVE_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15000 });

let FFMPEG_BIN = 'ffmpeg';
try {
    const staticPath = require('ffmpeg-static');
    if (staticPath) FFMPEG_BIN = staticPath;
} catch (e) {}

const PORT = process.env.PORT || 10000;
const UPSTREAM_RESOLVERS = (process.env.UPSTREAM_RESOLVERS || process.env.UPSTREAM_RESOLVER || 'https://cncverse.dpdns.org')
    .split(',')
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
const UPSTREAM_RESOLVER = UPSTREAM_RESOLVERS[0];
const PLUGINS_MANIFEST_URL = 'https://raw.githubusercontent.com/shahrukh-hack/yogesh-streamer-plugins/builds/plugins.json';
const SCRAPERS_MANIFEST_URL = 'https://raw.githubusercontent.com/shahrukh-hack/yogesh-streamer-plugins/builds/scrapers.json';
const BRAND_LOGO = 'https://raw.githubusercontent.com/shahrukh-hack/yogesh-streamer-plugins/builds/logo.jpg';
const APP_PIN = process.env.APP_PIN || '175787';
const ANDROID_APK_URL = 'https://github.com/shahrukh-hack/yogesh-streamer/releases/download/v5.6.1/YogeshStreamer-v5.6.1.apk';
const ANDROID_RELEASES_URL = 'https://github.com/shahrukh-hack/yogesh-streamer-multiplatform/releases';
const ANDROID_SHORT_URL = 'tinyurl.com/y-streamer-apk';

// In-memory manifest cache
let cachedManifest = null;
let lastManifestFetch = 0;
const MANIFEST_CACHE_TTL = 1800000; // 30 minutes

// In-memory stream resolution cache (5 minutes TTL for instant response)
const streamCache = new Map();
const cloudSyncStore = new Map(); // ☁️ Cross-Device Progress, Watchlist & Pinned Channels Sync
const SYNC_STORE_FILE = path.join(os.tmpdir(), 'ys_sync_state.json');
const STREAM_CACHE_TTL = 300000; // 5 minutes
const MAX_CACHE_CAPACITY = 500; // Cap in-memory entries to eliminate OOM risks on Render free tier

function loadCloudSyncStoreFromDisk() {
    try {
        if (!fs.existsSync(SYNC_STORE_FILE)) return;
        const raw = fs.readFileSync(SYNC_STORE_FILE, 'utf8');
        const parsed = JSON.parse(raw || '{}');
        if (parsed && typeof parsed === 'object') {
            for (const [k, v] of Object.entries(parsed)) {
                if (v && typeof v === 'object') cloudSyncStore.set(k, v);
            }
        }
    } catch (e) {}
}
loadCloudSyncStoreFromDisk();

let syncFlushTimer = null;
function scheduleCloudSyncFlush() {
    if (syncFlushTimer) return;
    syncFlushTimer = setTimeout(() => {
        syncFlushTimer = null;
        try {
            const obj = {};
            for (const [k, v] of cloudSyncStore.entries()) obj[k] = v;
            fs.writeFileSync(SYNC_STORE_FILE, JSON.stringify(obj), 'utf8');
        } catch (e) {}
    }, 350);
}

function getFamilySyncBucketKey(pinValue) {
    const hash = crypto.createHash('sha256').update(`ys_family_sync_v1:${String(pinValue || '')}`).digest('hex').slice(0, 16);
    return `FAM_${hash}`;
}

function mergeSyncList(incoming, existing, keyFn, limit = 50) {
    const out = [];
    const seen = new Set();
    const pushUnique = (arr) => {
        if (!Array.isArray(arr)) return;
        for (const item of arr) {
            if (!item || typeof item !== 'object') continue;
            const k = String(keyFn(item) || '').trim();
            if (!k || seen.has(k)) continue;
            seen.add(k);
            out.push(item);
            if (out.length >= limit) break;
        }
    };
    pushUnique(incoming);
    if (out.length < limit) pushUnique(existing);
    return out;
}

function setStreamCache(key, val) {
    if (streamCache.size >= MAX_CACHE_CAPACITY) {
        const oldestKey = streamCache.keys().next().value;
        if (oldestKey !== undefined) streamCache.delete(oldestKey);
    }
    streamCache.set(key, val);
}

function setCloudSyncStore(key, val) {
    if (cloudSyncStore.size >= MAX_CACHE_CAPACITY) {
        const oldestKey = cloudSyncStore.keys().next().value;
        if (oldestKey !== undefined) cloudSyncStore.delete(oldestKey);
    }
    cloudSyncStore.set(key, val);
    scheduleCloudSyncFlush();
}


function getDecompressedStream(res) {
    const encoding = (res.headers['content-encoding'] || '').toLowerCase();
    if (encoding === 'gzip') {
        return res.pipe(zlib.createGunzip());
    } else if (encoding === 'deflate') {
        return res.pipe(zlib.createInflate());
    } else if (encoding === 'br' && zlib.createBrotliDecompress) {
        return res.pipe(zlib.createBrotliDecompress());
    }
    return res;
}

function fetchJson(targetUrl, extraHeaders = {}, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
        const parsed = url.parse(targetUrl);
        const client = parsed.protocol === 'https:' ? https : http;

        const req = client.get(targetUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                'Accept': 'application/json, text/plain, */*',
                'Accept-Encoding': 'gzip, deflate, br',
                ...extraHeaders
            },
            timeout: timeoutMs
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = res.headers.location.startsWith('http') ? res.headers.location : url.resolve(targetUrl, res.headers.location);
                return fetchJson(nextUrl, extraHeaders, timeoutMs).then(resolve).catch(reject);
            }
            if (res.statusCode !== 200) {
                return reject(new Error(`Upstream returned HTTP ${res.statusCode}`));
            }
            const stream = getDecompressedStream(res);
            let body = '';
            stream.setEncoding('utf8');
            stream.on('data', chunk => body += chunk);
            stream.on('end', () => {
                try {
                    resolve(body ? JSON.parse(body) : null);
                } catch (e) {
                    reject(new Error(`JSON parse error: ${e.message} (body length: ${body.length})`));
                }
            });
            stream.on('error', reject);
        });

        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error('Request timeout'));
        });
    });
}

let cncUpstreamCircuitUntil = 0;

async function fetchJsonWithFailover(apiPath) {
    // 100% Native Self-Hosted Mode: do NOT rely on dead cncverse.dpdns.org unless explicitly opted in
    if (process.env.ENABLE_CNC_UPSTREAM !== 'true') {
        throw new Error('Native-only mode active (CNCVerse upstream disabled)');
    }
    if (Date.now() < cncUpstreamCircuitUntil) {
        throw new Error('CNCVerse upstream circuit open');
    }
    let lastError = null;
    const cleanPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
    for (const base of UPSTREAM_RESOLVERS) {
        try {
            const targetUrl = `${base}${cleanPath}`;
            const res = await fetchJson(targetUrl);
            if (res) return res;
        } catch (err) {
            lastError = err;
            if (String(err.message || '').includes('403')) {
                cncUpstreamCircuitUntil = Date.now() + 900000; // 15m cooldown
            }
            console.warn(`Upstream resolver ${base} failed for ${cleanPath}: ${err.message}`);
        }
    }
    throw lastError || new Error(`All upstream resolvers failed for ${cleanPath}`);
}

function postData(targetUrl, postBody, extraHeaders = {}, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
        const parsed = url.parse(targetUrl);
        const client = parsed.protocol === 'https:' ? https : http;
        const postDataStr = typeof postBody === 'string' ? postBody : Object.keys(postBody).map(k => `${encodeURIComponent(k)}=${encodeURIComponent(postBody[k])}`).join('&');

        const req = client.request(targetUrl, {
            method: 'POST',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                'Content-Length': Buffer.byteLength(postDataStr),
                'X-Requested-With': 'XMLHttpRequest',
                ...extraHeaders
            },
            timeout: timeoutMs
        }, (res) => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => {
                try {
                    resolve(body ? JSON.parse(body) : null);
                } catch(e) {
                    resolve(body);
                }
            });
        });

        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error('Request timeout'));
        });

        req.write(postDataStr);
        req.end();
    });
}

function fetchHtml(targetUrl, extraHeaders = {}, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
        const parsed = url.parse(targetUrl);
        const client = parsed.protocol === 'https:' ? https : http;

        const req = client.get(targetUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Encoding': 'gzip, deflate, br',
                ...extraHeaders
            },
            timeout: timeoutMs
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = res.headers.location.startsWith('http') ? res.headers.location : url.resolve(targetUrl, res.headers.location);
                return fetchHtml(nextUrl, extraHeaders, timeoutMs).then(resolve).catch(reject);
            }
            if (res.statusCode !== 200) {
                return reject(new Error(`HTTP ${res.statusCode} from ${targetUrl}`));
            }
            const stream = getDecompressedStream(res);
            let body = '';
            stream.setEncoding('utf8');
            stream.on('data', chunk => body += chunk);
            stream.on('end', () => resolve(body));
            stream.on('error', reject);
        });

        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error(`Timeout fetching ${targetUrl}`));
        });
    });
}


// ========================================================
// ⚡ NATIVE IN-PROCESS SCRAPERS (REVERSE ENGINEERED FROM CS3)
// ========================================================

const NATIVE_LIVE_CHANNELS = [
    { id: 'native:tv:abp_asmita', name: 'ABP Asmita HD (Gujarati)', cat: 'GUJARATI', url: 'https://d2l4ar6y3mrs4k.cloudfront.net/live-streaming/asmita-livetv/master.m3u8', logo: 'https://jiotv.catchup.cdn.jio.com/dare_images/images/ABP_Asmita.png', quality: '1080p HD' },
    { id: 'native:tv:tv9_gujarati', name: 'TV9 Gujarati HD', cat: 'GUJARATI', url: 'https://dyjmyiv3bp2ez.cloudfront.net/pub-iotv9guj3ki8lu/liveabr/playlist.m3u8', logo: 'https://jiotv.catchup.cdn.jio.com/dare_images/images/Tv_9_Gujarat.png', quality: '720p HD' },
    { id: 'native:tv:news18_gujarati', name: 'News18 Gujarati HD', cat: 'GUJARATI', url: 'https://n18syndication.akamaized.net/bpk-tv/News18_Gujarati_NW18_MOB/output01/master.m3u8', logo: 'https://jiotv.catchup.cdn.jio.com/dare_images/images/News18Gujarati.png', quality: '1080p HD' },
    { id: 'native:tv:vtv_gujarati', name: 'VTV News Gujarati', cat: 'GUJARATI', url: 'https://d1msejlow1t3l4.cloudfront.net/fta/vtvgujarati/playlist.m3u8', logo: 'https://jiotv.catchup.cdn.jio.com/dare_images/images/VTV_Gujarati.png', quality: '576p HD' },
    { id: 'native:tv:zee24_kalak', name: 'Zee 24 Kalak (Gujarati)', cat: 'GUJARATI', url: 'https://vg-zeefta.akamaized.net/ptnr-yupptv/title-zee24kalak/v1/manifest/611d79b11b77e2f571934fd80ca1413453772ac7/497f7199-758d-495d-9d2f-a5489231c428/14b7c8ec-16da-47f2-8d7e-5bbaec67b3e2/3.m3u8', logo: 'https://jiotv.catchup.cdn.jio.com/dare_images/images/Zee_24_Kalak.png', quality: '720p HD' },
    { id: 'native:tv:gs_tv', name: 'GS TV (Gujarat)', cat: 'GUJARATI', url: 'https://cdnplay.peanutsquare.com/560828843292539228453915.m3u8', logo: 'https://jiotv.catchup.cdn.jio.com/dare_images/images/GS_TV.png', quality: '576p' },
    { id: 'native:tv:aastha_gujarati', name: 'Aastha Gujarati', cat: 'GUJARATI', url: 'https://aasthaott.akamaized.net/110923/smil:aasthagujrati.smil/playlist.m3u8', logo: 'https://jiotv.catchup.cdn.jio.com/dare_images/images/Aastha.png', quality: '480p' },

    { id: 'native:tv:dd_sports_2', name: 'DD Sports HD (Live Sports)', cat: 'SPORTS', url: 'https://cdn.pishow.tv/ott/live/1161/master.m3u8', logo: 'https://jiotv.catchup.cdn.jio.com/dare_images/images/DD_Sports.png', quality: '1080p HD' },

    { id: 'native:tv:aaj_tak', name: 'Aaj Tak HD', cat: 'NEWS', url: 'https://feeds.intoday.in/aajtak/api/aajtakhd/master.m3u8', logo: 'https://jiotv.catchup.cdn.jio.com/dare_images/images/Aaj_Tak.png', quality: '1080p HD' },
    { id: 'native:tv:news18_india', name: 'News18 India HD', cat: 'NEWS', url: 'https://n18syndication.akamaized.net/bpk-tv/News18_India_NW18_MOB/output01/master.m3u8', logo: 'https://jiotv.catchup.cdn.jio.com/dare_images/images/News18_India_NW18.png', quality: '1080p HD' },

    { id: 'native:tv:9x_jalwa', name: '9X Jalwa HD (Hindi Hits)', cat: 'MUSIC', url: 'https://wiselp.wiseplayout.com/9X_Jalwa/master.m3u8', logo: 'https://jiotv.catchup.cdn.jio.com/dare_images/images/9XJalwa.png', quality: '1080p HD' },
    { id: 'native:tv:9x_jhakaas', name: '9X Jhakaas HD', cat: 'MUSIC', url: 'https://wiselp.wiseplayout.com/9X_Jhakaas/master.m3u8', logo: 'https://jiotv.catchup.cdn.jio.com/dare_images/images/9X_Jhakaas.png', quality: '1080p HD' },
    { id: 'native:tv:7s_music', name: '7S Music HD', cat: 'MUSIC', url: 'https://cdn.pishow.tv/ott/live/1257/master.m3u8', logo: 'https://jiotv.catchup.cdn.jio.com/dare_images/images/9XJalwa.png', quality: '576p' },

    { id: 'native:tv:aastha_hd', name: 'Aastha TV HD (Bhakti & Satsang)', cat: 'DEVOTIONAL', url: 'https://mumbai-edge.smartplaytv.in/Aastha/index.m3u8', logo: 'https://jiotv.catchup.cdn.jio.com/dare_images/images/Aastha.png', quality: '720p HD' }
];

// ============================================================================
// 📡 NATIVE INDIAN LIVE TV & GLOBAL SPORTS IPTV AGGREGATOR (Zero CNCVerse)
// Parses iptv-org India (828+ channels), SonyLIV, and iptv-org Sports (511+ channels)
// ============================================================================
const IPTV_INDIA_M3U_URL = 'https://iptv-org.github.io/iptv/countries/in.m3u';
const IPTV_SONY_M3U_URL = 'https://raw.githubusercontent.com/doctor-8trange/zyphora/refs/heads/main/data/sony.m3u';
const IPTV_SPORTS_M3U_URL = 'https://iptv-org.github.io/iptv/categories/sports.m3u';

let cachedIptvIndia = null;
let lastIptvIndiaFetch = 0;
let cachedIptvSports = null;
let lastIptvSportsFetch = 0;
const nativeIptvStreamMap = new Map();

function fetchTextSimple(targetUrl, timeoutMs = 10000, depth = 0, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
        if (depth > 4) return reject(new Error('Too many redirects'));
        const parsed = url.parse(targetUrl);
        const client = parsed.protocol === 'https:' ? https : http;
        const req = client.get(targetUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.9',
                'Accept-Encoding': 'gzip, deflate',
                ...extraHeaders
            },
            timeout: timeoutMs
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = res.headers.location.startsWith('http') ? res.headers.location : url.resolve(targetUrl, res.headers.location);
                res.resume();
                return fetchTextSimple(nextUrl, timeoutMs, depth + 1).then(resolve).catch(reject);
            }
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`HTTP ${res.statusCode}`));
            }
            const stream = getDecompressedStream(res);
            let data = '';
            stream.setEncoding('utf8');
            stream.on('data', chunk => data += chunk);
            stream.on('end', () => resolve(data));
            stream.on('error', reject);
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
    });
}

function classifyIptvCategory(name, group) {
    const combined = `${name} ${group}`.toLowerCase();
    if (/gujarat|asmita|sandesh|vtv|gstv|girnar|tv9 guj|news18 guj|colors guj/.test(combined)) return 'GUJARATI';
    if (/sport|cricket|football|soccer|ten |star sports|sony ten|espn|ptv sports|willow|fancode|beinsports|sky sports|fox sports/.test(combined)) return 'SPORTS';
    if (/news|aaj tak|abp|ndtv|india tv|republic|zee news|cnn|bbc|wion|dd news|cnbc/.test(combined)) return 'NEWS';
    if (/movie|cinema|gold|pix|max|pictures|b4u|filmy/.test(combined)) return 'MOVIES';
    if (/music|mtv|9xm|zing|b4u music|mastiii|mh1/.test(combined)) return 'MUSIC';
    if (/kids|cartoon|pogo|nick|disney|hungama|sonic|cn /.test(combined)) return 'KIDS';
    return 'ENTERTAINMENT';
}

function parseM3uPlaylist(m3uText, idPrefix, defaultCat = 'ENTERTAINMENT') {
    const lines = (m3uText || '').split(/\r?\n/);
    const channels = [];
    const seenUrls = new Set();
    let curMeta = null;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        if (line.startsWith('#EXTINF:')) {
            const logoMatch = line.match(/tvg-logo="([^"]*)"/i);
            const groupMatch = line.match(/group-title="([^"]*)"/i);
            const commaIdx = line.lastIndexOf(',');
            const rawName = commaIdx !== -1 ? line.slice(commaIdx + 1).trim() : 'Live Channel';
            const cleanName = rawName.replace(/\s*\(\d+p\)\s*/gi, '').replace(/\s*\[(?:Geo-blocked|Not 24\/7)\]\s*/gi, '').trim();
            curMeta = {
                name: cleanName || rawName,
                logo: logoMatch ? logoMatch[1] : '',
                group: groupMatch ? groupMatch[1] : '',
                referer: '',
                ua: ''
            };
        } else if (line.startsWith('#EXTVLCOPT:') && curMeta) {
            if (line.includes('http-referrer=')) curMeta.referer = line.split('http-referrer=')[1].trim();
            if (line.includes('http-user-agent=')) curMeta.ua = line.split('http-user-agent=')[1].trim();
        } else if (line.startsWith('http://') || line.startsWith('https://')) {
            if (curMeta && !seenUrls.has(line)) {
                seenUrls.add(line);
                const hash = crypto.createHash('md5').update(`${idPrefix}:${line}`).digest('hex').slice(0, 12);
                const id = `native:iptv:${idPrefix}_${hash}`;
                const cat = defaultCat === 'SPORTS' ? 'SPORTS' : classifyIptvCategory(curMeta.name, curMeta.group);
                const item = {
                    id,
                    name: curMeta.name,
                    type: 'tv',
                    poster: curMeta.logo || BRAND_LOGO,
                    background: curMeta.logo || BRAND_LOGO,
                    cat,
                    url: line,
                    referer: curMeta.referer,
                    ua: curMeta.ua,
                    quality: 'Live HD',
                    description: `${curMeta.name} • ${cat} • Direct Native Live TV`,
                    isWebPlayable: true
                };
                channels.push(item);
                nativeIptvStreamMap.set(id, item);
            }
            curMeta = null;
        }
    }
    return channels;
}

async function getNativeIptvIndiaChannels() {
    const now = Date.now();
    if (cachedIptvIndia && (now - lastIptvIndiaFetch < 1800000)) {
        return cachedIptvIndia;
    }
    try {
        const [indM3u, sonyM3u] = await Promise.all([
            fetchTextSimple(IPTV_INDIA_M3U_URL, 10000).catch(() => ''),
            fetchTextSimple(IPTV_SONY_M3U_URL, 8000).catch(() => '')
        ]);
        const sonyList = parseM3uPlaylist(sonyM3u, 'sony', 'ENTERTAINMENT');
        const indList = parseM3uPlaylist(indM3u, 'in', 'ENTERTAINMENT');
        const merged = [...sonyList, ...indList];
        if (merged.length > 0) {
            cachedIptvIndia = merged;
            lastIptvIndiaFetch = now;
        }
        return merged.length > 0 ? merged : (cachedIptvIndia || []);
    } catch (e) {
        return cachedIptvIndia || [];
    }
}

function probeHlsStream(targetUrl, timeoutMs = 4000) {
    return new Promise((resolve) => {
        if (!targetUrl || !targetUrl.startsWith('https://')) return resolve({ ok: false, cors: false });
        const req = https.get(targetUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
            timeout: timeoutMs
        }, (res) => {
            if (res.statusCode !== 200) {
                res.resume();
                return resolve({ ok: false, cors: false });
            }
            const acao = (res.headers['access-control-allow-origin'] || '').trim();
            const hasCors = acao === '*' || acao.length > 0;
            let body = '';
            res.on('data', chunk => {
                body += chunk.toString('utf8');
                if (body.length > 512) {
                    res.destroy();
                }
            });
            res.on('end', () => resolve({ ok: body.includes('#EXTM3U'), cors: hasCors }));
            res.on('close', () => resolve({ ok: body.includes('#EXTM3U'), cors: hasCors }));
            res.on('error', () => resolve({ ok: body.includes('#EXTM3U'), cors: hasCors }));
        });
        req.on('error', () => resolve({ ok: false, cors: false }));
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, cors: false }); });
    });
}

async function getNativeIptvSportsChannels() {
    const now = Date.now();
    if (cachedIptvSports && (now - lastIptvSportsFetch < 1800000)) {
        return cachedIptvSports;
    }
    try {
        const spM3u = await fetchTextSimple(IPTV_SPORTS_M3U_URL, 10000).catch(() => '');
        const rawList = parseM3uPlaylist(spM3u, 'sp', 'SPORTS')
            .filter(ch => ch.url && ch.url.startsWith('https://') && ch.url.toLowerCase().includes('.m3u8'));

        // Prioritize Cricket, Indian Sports, and major global sports networks
        const priorityRegex = /cricket|dd sports|star sports|sony ten|willow|bein|espn|fox sports|sky sports|fifa|red bull|tennis|golf|racing|motorsport|football|soccer|sports/i;
        rawList.sort((a, b) => {
            const pA = /cricket|dd sports/i.test(a.name) ? 2 : (priorityRegex.test(a.name) ? 1 : 0);
            const pB = /cricket|dd sports/i.test(b.name) ? 2 : (priorityRegex.test(b.name) ? 1 : 0);
            return pB - pA;
        });

        // Probe top 45 HTTPS .m3u8 channels concurrently with a fast 2.5s timeout so cold loads return live channels immediately
        const candidates = rawList.slice(0, 45);
        const checked = await Promise.all(candidates.map(async (ch) => {
            const probe = await probeHlsStream(ch.url, 2500);
            if (!probe.ok) return null;
            ch.needsProxy = !probe.cors;
            nativeIptvStreamMap.set(ch.id, ch);
            return ch;
        }));

        const verified = checked.filter(Boolean);
        if (verified.length > 0) {
            cachedIptvSports = verified;
            lastIptvSportsFetch = now;
        }
        return verified.length > 0 ? verified : (cachedIptvSports || []);
    } catch (e) {
        return cachedIptvSports || [];
    }
}

async function getNativeIptvStream(channelId, host = '') {
    let ch = nativeIptvStreamMap.get(channelId);
    if (!ch) {
        await Promise.all([getNativeIptvIndiaChannels(), getNativeIptvSportsChannels()]);
        if (!nativeIptvStreamMap.get(channelId) && channelId.startsWith('native:iptv:top_')) {
            await getNativeSportsCatalog(host).catch(() => []);
        }
        ch = nativeIptvStreamMap.get(channelId);
    }
    if (!ch || !ch.url) return { streams: [] };
    let finalUrl = ch.url;
    if (host && (finalUrl.startsWith('http://') || ch.referer || ch.needsProxy)) {
        const isSecure = !host.includes('localhost') && !host.includes('127.0.0.1');
        const proto = isSecure ? 'https' : 'http';
        let proxyUrl = `${proto}://${host}/proxy/stream/playlist.m3u8?url=${encodeURIComponent(finalUrl)}`;
        if (ch.referer) proxyUrl += `&referer=${encodeURIComponent(ch.referer)}`;
        if (ch.ua) proxyUrl += `&ua=${encodeURIComponent(ch.ua)}`;
        finalUrl = proxyUrl;
    }
    return {
        streams: [{
            name: `⚡ [In-App Player] ${ch.name}`,
            title: `${ch.name} • ${ch.cat} • Verified Live HLS`,
            url: finalUrl,
            behaviorHints: { notWebReady: false },
            isWebPlayable: true
        }]
    };
}

function wrapLiveChannelUrl(rawUrl, host = '', referer = '', ua = '', forceProxy = false) {
    if (!rawUrl || !host) return rawUrl;
    const needsCorsProxy = forceProxy || rawUrl.startsWith('http://') || !!referer || rawUrl.includes('d2l4ar6y3mrs4k.cloudfront.net');
    if (!needsCorsProxy) return rawUrl;
    const isSecure = !host.includes('localhost') && !host.includes('127.0.0.1');
    const proto = isSecure ? 'https' : 'http';
    let proxyUrl = `${proto}://${host}/proxy/stream/playlist.m3u8?url=${encodeURIComponent(rawUrl)}`;
    if (referer) proxyUrl += `&referer=${encodeURIComponent(referer)}`;
    if (ua) proxyUrl += `&ua=${encodeURIComponent(ua)}`;
    return proxyUrl;
}

async function getNativeLiveTVCatalog(host = '') {
    const list = NATIVE_LIVE_CHANNELS.map(c => ({
        id: c.id,
        name: c.name,
        type: 'tv',
        poster: c.logo || BRAND_LOGO,
        cat: c.cat,
        url: wrapLiveChannelUrl(c.url, host),
        quality: c.quality
    }));
    const seenNames = new Set(list.map(c => (c.name || '').toLowerCase()));
    try {
        const iptvIndia = await getNativeIptvIndiaChannels();
        if (Array.isArray(iptvIndia)) {
            for (const ch of iptvIndia) {
                const key = (ch.name || '').toLowerCase();
                if (!seenNames.has(key)) {
                    seenNames.add(key);
                    list.push({
                        ...ch,
                        url: wrapLiveChannelUrl(ch.url, host, ch.referer, ch.ua, ch.needsProxy)
                    });
                }
            }
        }
    } catch (e) {}
    try {
        const sports = await getNativeSportsCatalog(host);
        if (Array.isArray(sports)) {
            sports.slice(0, 40).forEach(s => {
                list.push({
                    id: s.id,
                    name: s.name,
                    type: 'tv',
                    poster: s.poster || BRAND_LOGO,
                    cat: 'SPORTS',
                    url: s.url,
                    quality: 'Live Match'
                });
            });
        }
    } catch(e) {}
    return list;
}

function getNativeLiveTVStream(channelId) {
    const channel = NATIVE_LIVE_CHANNELS.find(c => c.id === channelId);
    if (!channel || !channel.url) return { streams: [] };
    return {
        streams: [{
            name: `⚡ [In-App Player] ${channel.name}`,
            title: `${channel.name} • Direct Verified Live Feed (${channel.quality || '1080p'})`,
            url: channel.url,
            behaviorHints: { notWebReady: false },
            isWebPlayable: true
        }]
    };
}


// 🦁 Native Gujarati Cinema & OTT Vault Catalog (136+ Blockbusters & Web Series)
const NATIVE_GUJARATI_CATALOG = [{"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2xhc3QtZmlsbS1zaG93LTIwMjEtd2ViLWRsLWhpbmRpLw==", "name": "Chhello Show (Last Film Show) (2021) WEB-DL [Gujarati / Hindi DD5.1] 1080p 720p & 480p", "type": "movie", "poster": "https://myimg.click/images/2022/11/25/Last-Film-Show-2021e4f0e666f67ba239.jpg", "imdbRating": "8.2", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2NoYWFsLWplZXZpLWxhaXllLTIwMTktZ3VqYXJhdGktd2VicmlwLWZ1bGwtbW92aWUv", "name": "Chaal Jeevi Laiye (2019) WEB-DL [Gujarati DD5.1] 1080p 720p & 480p | Full Movie", "type": "movie", "poster": "https://catimages.org/images/2025/01/27/Chaal-Jeevi-Laiye-2019-Gujrati-HDRip-Full-Movie-HDHub4u.Tv06549485b22ef850.jpg", "imdbRating": "8.4", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL3BhYXRraS0yMDI2LWhpbmRpLWd1amFyYXRpLXdlYnJpcC1mdWxsLW1vdmllLw==", "name": "Paatki (2026) WEB-DL [Hindi (DD5.1) & Gujarati] 1080p 720p & 480p Dual Audio [x264/HEVC] | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/w500/paKX1n7qw8VfoombF6HhjJAaIk8.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2phZ2F0LTIwMjQtd2VicmlwLWd1amFyYXRpLWZ1bGwtbW92aWUv", "name": "Jagat (2024) WEB-DL [Gujarati DD2.0] 4K 1080p 720p & 480p [x264] | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/w400/sBA2CjonkQYOoE54lbAVG0IGRWb.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL3NvbnUtdGFuZS1tYXJhLXBhci1iaGFyb3NvLW5haS1rZS0yMDIyLXdlYnJpcC1ndWphcmF0aS1mdWxsLW1vdmllLw==", "name": "Sonu Tane Mara Par Bharoso Nai Ke (2022) WEB-DL [Gujarati 5.1] 4K 1080p 720p & 480p [x264/HEVC] | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/w400/a7i5k8a25OfzPipw1aKqdISZ2cg.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2xhYWxvLWtyaXNobmEtc2FkYS1zYWhhYXlhdGUtMjAyNS1oaW5kaS13ZWJyaXAtZnVsbC1tb3ZpZS8=", "name": "Laalo: Krishna Sada Sahaayate (2025) DS4K WEB-DL [Hindi (DD5.1) & Gujarati] 4K 1080p 720p & 480p Dual Audio [x264/10Bit-HEVC] | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/w500/tViDPmnjZG7MHFssC2duXjOgxd4.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL3Zhc2gtbGV2ZWwtMi0yMDI1LWhpbmRpLXdlYnJpcC1mdWxsbC1tb3ZpZS8=", "name": "Vash Level 2 (2025) DS4K WEB-DL [Hindi (DD5.1) & Gujarati] 4K 1080p 720p & 480p Dual Audio [x264/10Bit-HEVC] | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/w500/4kFKAGcyEAMg6M5OegMLdTLcROn.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2poYW1rdWRpLTIwMjQtaGluZGktd2VicmlwLWZ1bGwtbW92aWUv", "name": "Jhamkudi (2024) DS4K WEB-DL [Hindi (2.0) & Gujarati] 4K 1080p 720p & 480p Dual Audio [x264/HEVC] | Full Movie", "type": "movie", "poster": "https://catimages.org/images/2025/09/18/Untitled.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2ppamEtc2FsYS1qaWphLTIwMjUtd2VicmlwLWhpbmRpLWZ1bGwtbW92aWUv", "name": "Jija Sala Jija (2025) WEB-DL [Hindi (DD2.0) & Gujarati] 1080p 720p & 480p [x264/HEVC] | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/w400/5qehtvUl1qKekFfTf2uBJy7wIGd.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL3Zhc2gtMjAyMy1ndWphcmF0aS13ZWJyaXAtZnVsbGwtbW92aWUv", "name": "Vash (2023) DS4K WEB-DL [Gujarati 2.0] 4K 1080p 720p & 480p [x264/HEVC] | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/w500/u7M4LAaFVcwLr3sLsuORHPncTup.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2FsbC10aGUtYmVzdC1wYW5keWEtMjAyNS1ndWphcmF0aS13ZWJyaXAtZnVsbC1tb3ZpZS8=", "name": "All the Best Pandya (2025) WEB-DL [Gujarati DD5.1] 4K 1080p 720p & 480p [x264/HEVC] | Full Movie", "type": "movie", "poster": "https://catimages.org/images/2025/06/19/All-the-Best-Pandya-2025-HDHub4u.Ms.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2hhaGFjYXItMjAyNC1ndWphcmF0aS13ZWJyaXAtZnVsbC1tb3ZpZS8=", "name": "Hahacar (2024) WEB-DL [Gujarati 2.0] 1080p 720p & 480p [x264/HEVC] | Full Movie", "type": "movie", "poster": "https://catimages.org/images/2025/03/15/Hahacar-2024-HDHub4u.Ms.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL3RyaXNoYS1vbi10aGUtcm9ja3MtMjAyNC1oaW5kaS13ZWJyaXAtZnVsbC1tb3ZpZS8=", "name": "Trisha on the Rocks (2024) WEB-DL [Hindi (ORG 5.1) & Gujarati] 1080p 720p & 480p Dual Audio [x264/HEVC] | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/w400/k3zltzxeK7JpGd3lYH4OwzACHyj.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2h1bi1pcWJhbC0yMDIzLWd1amFyYXRpLXdlYnJpcC1mdWxsLW1vdmllLw==", "name": "Hun Iqbal (2023) Gujarati WEB-DL 1080p 720p & 480p [x264/HEVC 10bit] DD2.0 | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/original/5bYxTszrasq4NtLMtXQwVDhIZmN.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2xha2lyby0yMDIzLWd1amFyYXRpLXdlYnJpcC1mdWxsLW1vdmllLw==", "name": "Lakiro (2023) Gujarati WEB-DL 1080p 720p & 480p x264 DD2.0 | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/original/soJ8hEtdVrRSanaeEAIej6vGeoz.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXR1LWR1bml5YS1jaGhlLW1hcmktMjAyNi1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC13ZWItZGwv", "name": "Tu Duniya Chhe Mari (2026) Gujarati Full Movie WEB-DL 480p [400MB] | 720p [1GB] | 1080p [2.3GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2026/11/Tu-Duniya-Chhe-Mari.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWJpY2hhcm8tYmFjaGVsb3ItMjAyNi1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC13ZWItZGwv", "name": "Bicharo Bachelor (2026) Gujarati WEB-DL Full Movie 480p [400MB] | 720p [1.1GB] | 1080p [2.3GB]", "type": "movie", "poster": "https://image.tmdb.org/t/p/w500/5hLNzaSKHzKfMolMShHWsGvXEVV.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWppbmRhZ2ktb25jZS1tb3JlLTIwMjYtZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAtd2ViLWRsLw==", "name": "Jindagi Once More (2026) Gujarati Full Movie WEB-DL 480p [450MB] | 720p [1.1GB] | 1080p [2.6GB]", "type": "movie", "poster": "https://image.tmdb.org/t/p/w500/qg2jvsZbN1UOMtK4czCHy4TQAiy.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWRoYWJrYWFyby0yMDI2LWd1amFyYXRpLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLXdlYi1kbC8=", "name": "Dhabkaaro (2026) Gujarati WEB-DL Full Movie 480p [400MB] | 720p [1.2GB] | 1080p [2.6GB]", "type": "movie", "poster": "https://image.tmdb.org/t/p/w500/mWgizqlIbPD8PBbhhJGlZSVSgwa.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXZhYW5raS1jaHVraS1sb3ZlLXN0b3J5LTIwMjYtZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAtd2ViLWRsLw==", "name": "Vaanki Chuki Love Story (2026) Gujarati Full Movie WEB-DL 480p [500MB] | 720p [1.4GB] | 1080p [3GB]", "type": "movie", "poster": "https://image.tmdb.org/t/p/w500/l9hUXnqODri1uDFjOPWUQpCc6Wk.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXByZW0tcHJha2FyYW4tMjAyMi1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC13ZWItZGwv", "name": "Prem Prakaran (2022) WEB-DL {Gujarati DD2.0} Full Movie 480p [500MB] | 720p [1.3GB] | 1080p [2.9GB]", "type": "movie", "poster": "https://image.tmdb.org/t/p/w500/jmxE1gtujmwospcEw99zwyxBGpN.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWRoYXJwYWthZC0yMDI2LWd1amFyYXRpLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLXdlYi1kbC8=", "name": "Dharpakad (2026) WEB-DL {Gujarati DD2.0} Full Movie 480p [350MB] | 720p [1GB] | 1080p [2.1GB]", "type": "movie", "poster": "https://image.tmdb.org/t/p/w500/abVIgGZxvSSCT5wW6KNssRWtNY5.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWJlaHJ1cGl5by0yMDI2LWd1amFyYXRpLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLXdlYi1kbC8=", "name": "Behrupiyo (2026) WEB-DL {Gujarati DD2.0} Full Movie 480p [480MB] | 720p [1.3GB] | 1080p [3GB]", "type": "movie", "poster": "https://image.tmdb.org/t/p/w500/7KmndJmTbKFDqaOb73XDCGl8snc.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWJlaGFkZC0yMDI2LWd1amFyYXRpLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLXdlYi1kbC8=", "name": "Behadd (2026) WEB-DL {Gujarati DD2.0} Full Movie 480p [400MB] | 720p [1.1GB] | 1080p [2.5GB]", "type": "movie", "poster": "https://image.tmdb.org/t/p/w500/nC20D4ghO8iZMHuhtzxinJ1hPcT.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWphaS1rYW5oYWl5YWxhbGwta2lpLTIwMjYtZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAtd2ViLWRsLw==", "name": "Jai Kanhaiyalall Kii (2026) Gujarati Full Movie WEB-DL 480p [450MB] | 720p [1.3GB] | 1080p [2.7GB]", "type": "movie", "poster": "https://image.tmdb.org/t/p/w500/7nNvhnBVgI1XrER6jPiULFWK7da.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWxhdHRoYS1zYWRhbi0yMDI0LWd1amFyYXRpLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLXdlYi1kbC8=", "name": "Lattha Sadan (2024) Gujarati Full Movie WEB-DL 480p [400MB] | 720p [1GB] | 1080p [2.3GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2026/04/Lattha-Sadan.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWJoYWktbmktYmVuaS1sYWRraS0yMDI0LWd1amFyYXRpLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLXdlYi1kbC8=", "name": "Bhai Ni Beni Ladki (2024) Gujarati Full Movie WEB-DL 480p [430MB] | 720p [1GB] | 1080p [2.4GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2026/04/FFFF.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWZhYXRpLW5lLTIwMjUtZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAtd2ViLWRsLw==", "name": "Faati Ne? (2025) WEB-DL {Gujarati DD2.0} Full Movie 480p [500MB] | 720p [1.4GB] | 1080p [3.1GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2026/03/Faati-Ne.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXNldmEtYmhhdmktMjAyNS1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC13ZWItZGwv", "name": "Seva Bhavi (2025) Gujarati Full Movie WEB-DL 480p [460MB] | 720p [1.2GB] | 1080p [2.7GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2026/03/Seva-Bhavi.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW5hYW5raGF0YWktMjAyNS1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC13ZWItZGwv", "name": "Naankhatai (2025) Gujarati Full Movie WEB-DL 480p [500MB] | 720p [1.4GB] | 1080p [3.1GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2026/03/Naankhatai.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2FhemFhZC1zZWFzb24tMS1ndWphcmF0aS13ZWJyaXAtYWxsLWVwaXNvZGVzLw==", "name": "Aazaad (Season 1) Gujarati WEB-DL 720p & 480p x264 DD2.0 | Full Series", "type": "series", "poster": "https://image.tmdb.org/t/p/original/hNUkHWbguweR2SAmS8DI3NKTXlV.jpg", "imdbRating": "8.0", "cat": "SERIES"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL3ZpdHRoYWwtdGVlZGktc2Vhc29uLTEtZ3VqYXJhdGktd2VicmlwLWFsbC1lcGlzb2Rlcy8=", "name": "Vitthal Teedi: Chapter 1 (Season 1) Gujarati WEB-DL 1080p / 720p / 480p x264 HD [ALL Episodes] | OHO Series", "type": "series", "poster": "https://upload.wikimedia.org/wikipedia/en/6/69/Vitthal_Teedi.jpeg", "imdbRating": "8.0", "cat": "SERIES"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXdhcnNvLTIwMjQtc2Vhc29uLTEtY29tcGxldGUtZ3VqYXJhdGktd2ViLXNlcmllcy00ODBwLTcyMHAtMTA4MHAtd2ViLWRsLw==", "name": "Warso (2024) Season 1 Complete Gujarati WEB Series 480p | 720p | 1080p WEB-DL", "type": "series", "poster": "https://rogmovies.asia/wp-content/uploads/2024/01/2.png", "imdbRating": "8.0", "cat": "SERIES"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXRhYXJpLW1hYXJpLW11bGFrYXRvLTIwMjMtc2Vhc29uLTEtY29tcGxldGUtZ3VqYXJhdGktd2ViLXNlcmllcy00ODBwLTcyMHAtMTA4MHAtd2ViLWRsLw==", "name": "Taari Maari Mulakato (2023) Season 1 Complete Gujarati WEB Series 480p | 720p | 1080p WEB-DL", "type": "series", "poster": "https://rogmovies.asia/wp-content/uploads/2023/12/3.png", "imdbRating": "8.0", "cat": "SERIES"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXdoYXQtdGhlLWZhZmRhLTIwMjMtc2Vhc29uLTEtY29tcGxldGUtZ3VqYXJhdGktd2ViLXNlcmllcy00ODBwLTcyMHAv", "name": "What The Fafda (2023) Season 1 Complete Gujarati WEB Series 480p | 720p WEB-DL ESubs", "type": "series", "poster": "https://rogmovies.asia/wp-content/uploads/2023/09/What-The-Fafda.jpg", "imdbRating": "8.0", "cat": "SERIES"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW1hdHN5YXZlZGgtMjAyMi1zZWFzb24tMS1jb21wbGV0ZS1ndWphcmF0aS13ZWItc2VyaWVzLTQ4MHAtNzIwcC1oZHJpcC8=", "name": "Matsyavedh (2022) Season 1 Complete Gujarati WEB Series 480p | 720p HDRip ESubs", "type": "series", "poster": "https://rogmovies.asia/wp-content/uploads/2022/10/Matsyavedh.png", "imdbRating": "8.0", "cat": "SERIES"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW1lbWUtYm95cy1zZWFzb24tMS1oaW5kaS1zb255bGl2LWNvbXBsZXRlLXNlcmllcy00ODBwLTcyMHAv", "name": "Meme Boys Season 1 (2022) Hindi SonyLIV Complete Web Series 480p | 720p WEB-DL", "type": "series", "poster": "https://rogmovies.asia/wp-content/uploads/2022/07/Meme-Boys-Season-1-2022.jpg", "imdbRating": "8.0", "cat": "SERIES"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL29oby1lbnRoYW4tYmFieS0yMDI1LWhpbmRpLXdlYnJpcC1mdWxsLW1vdmllLw==", "name": "Oho Enthan Baby (2025) WEB-DL [Hindi (DD5.1) & Tamil] 4K 1080p 720p & 480p Dual Audio [x264/10Bit-HEVC] | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/w500/txbcjZ3lt1oqbcH5NM7ZVLyKaUy.jpg", "imdbRating": "8.0", "cat": "OTT"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW1pc3NpbmctbWFoaWxhLXNlYXNvbi0xLWhpbmRpLXNlcmllcy00ODBwLTcyMHAtMTA4MHAtd2ViLWRsLw==", "name": "Missing Mahila - Kajodu (Season 1) Hindi Shemaroo Complete Web Series 480p | 720p | 1080p WEB-DL", "type": "series", "poster": "https://image.tmdb.org/t/p/w500/i7K4JzjyECfPOh6mvejA8qnsU1j.jpg", "imdbRating": "8.0", "cat": "SERIES"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWVrLWthbnlhLWt1bndhcmktczAxLWhpbmRpLWNvbXBsZXRlLXdlYi1zZXJpZXMtNDgwcC03MjBwLTEwODBwLXdlYi1kbC8=", "name": "Ek Kanya Kunwari (Season 1) Hindi Shemaroome Complete Web Series 480p | 720p | 1080p WEB-DL", "type": "series", "poster": "https://rogmovies.asia/wp-content/uploads/2026/10/Ek-Kanya-Kunwari.png", "imdbRating": "8.0", "cat": "SERIES"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWRpbC1wYWRvc2ktc2Vhc29uLTEtaGluZGktc2hlbWFyb29tZS1jb21wbGV0ZS1zZXJpZXMtNDgwcC03MjBwLTEwODBwLw==", "name": "Dil Padosi (Season 1) Hindi ShemarooMe Complete Web Series 480p | 720p | 1080p WEB-DL", "type": "series", "poster": "https://image.tmdb.org/t/p/w500/hl9CVzOP0pRIxAVPZcEPjc0zVC0.jpg", "imdbRating": "8.0", "cat": "SERIES"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWJlaW50ZWhhLWVrLWFub2toaS1kYXN0YWFuLXNlYXNvbi0xLWhpbmRpLXNlcmllcy00ODBwLTcyMHAtMTA4MHAtd2ViLWRsLw==", "name": "Beinteha – Ek Anokhi Dastaan (Season 1) Hindi Complete Web Series 480p | 720p | 1080p WEB-DL", "type": "series", "poster": "https://image.tmdb.org/t/p/w500/llNcq8gkJfWkJqlrEB5Y009nM67.jpg", "imdbRating": "8.0", "cat": "SERIES"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXNoYW5heWEtYW4tdW5zb2x2ZWQtbXlzdGVyeS0yMDIzLWhpbmRpLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC8=", "name": "Shanaya An Unsolved Mystery (2023) Hindi Full Movie WEB-DL 480p [400MB] | 720p [1GB] | 1080p [2GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2023/06/Shanaya.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLTMtZWtrYS0yMDIzLWd1amFyYXRpLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLw==", "name": "3 Ekka - JOJO (2023) Gujarati Full Movie WEB-DL 480p [400MB] | 720p [1GB] | 1080p [2GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/01/3-Ekka-1.jpg", "imdbRating": "8.0", "cat": "OTT"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWFzbGktcmFraHdhbGEtbmF0YWthbS0yMDIxLWhpbmRpLWR1YmJlZC1tb3ZpZS00ODBwLTcyMHAtaGRyaXAv", "name": "Asli Rakhwala (Natakam) (2021) Hindi Dubbed Full Movie 480p [350MB] | 720p [800MB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2021/03/Asli-Rakhwala.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2hleS1rZW0tY2hoby1sb25kb24tMjAyMi1ndWphcmF0aS13ZWJyaXAtZnVsbC1tb3ZpZS8=", "name": "Hey Kem Chho London (2022) Gujarati WEB-DL 1080p 720p & 480p x264 DD2.0 | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/original/vjB8M5URYlACuLufUOpUAKPNIwL.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2hlbGxvLXppbmRhZ2ktMjAyMi1ndWphcmF0aS13ZWJyaXAtZnVsbC1tb3ZpZS8=", "name": "Hello Zindagi (2022) Gujarati WEB-DL 1080p 720p & 480p x264 DD2.0 | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/original/liPrulNapj6nAXXULD41RRr0ig6.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL3ZlZXItaXNoYS1udS1zZWVtYW50LTIwMjItZ3VqYXJhdGktd2VicmlwLWZ1bGwtbW92aWUv", "name": "Veer-Isha nu seemant (2022) Gujarati WEB-DL 1080p 720p & 480p x264 DD5.1 | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/original/mbSJE2455uL4PkLZ2KznZiRxuxU.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2doYW50YWRpLTIwMjItd2ViLWhkLWd1amFyYXRpLw==", "name": "Ghantadi (2022) WEB-HD [Gujarati DD2.0] 1080p & 720p & 480p x264 ESubs HD | Full Movie", "type": "movie", "poster": "https://myimg.click/images/2022/10/24/MV5BNGJiM2NjMmUtODY0My00ODUxLWFhNzctZDRlMjViODBhOGQ0XkEyXkFqcGdeQXVyMTI5MTU3MTAx._V1_.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsLzUzLW11LXBhYW51LTIwMjItZ3VqYXJhdGktd2VicmlwLWZ1bGwtbW92aWUv", "name": "53 Mu Paanu (2022) Gujarati WEB-DL 1080p 720p & 480p x264 DD2.0 | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/original/dccpJsduu9N5YdrOaKwaWRVlRRh.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL3R1LXJhamVlLXJlLTIwMjItZ3VqYXJhdGktd2ViLWRsLTEwODBwLTcyMHAtNDgwcC14MjY0LWRkMi0wLWZ1bGwtbW92aWUv", "name": "Tu Rajee Re (2022) Gujarati WEB-DL 1080p 720p & 480p x264 DD2.0 | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/original/ifyprOTzVVOk5DAr0jpEs5cA6t.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL25hYWRpLWRvc2gtMjAyMi1ndWphcmF0aS13ZWJyaXAtZnVsbC1tb3ZpZS8=", "name": "Naadi Dosh (2022) Gujarati WEB-DL 1080p 720p & 480p x264 DD2.0 | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/original/bDR3HJIXSOgUFLxRIU4eDLEQmcz.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2pheXN1ay16ZHBheW8tMjAyMi1ndWphcmF0aS13ZWItZGwtMTA4MHAtNzIwcC00ODBwLXgyNjQtaGV2Yy1kZDUtMS1mdWxsLW1vdmllLw==", "name": "Jaysuk Zdpayo (2022) Gujarati WEB-DL 1080p 720p & 480p [x264/HEVC] DD5.1 | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/original/ygEqHq7TlMkBKrJv4lyGKn9rlbX.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2dhamFiLXRoYWktZ2F5by0yMDIyLWd1amFyYXRpLXdlYnJpcC1mdWxsLW1vdmllLw==", "name": "Gajab Thai Gayo! (2022) Gujarati WEB-DL 1080p 720p & 480p x264 DD5.1 | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/original/brTxylT2EfAfTcxxBTLHhu5msjY.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:SERIdWI0VTo6aHR0cHM6Ly9uZXcxMi5oZGh1YjR1LmNsL2RlYXItZmF0aGVyLTIwMjItZ3VqYXJhdGktd2ViLWRsLTEwODBwLTcyMHAtNzIwcC1oZXZjLWRkNS0xLWZ1bGwtbW92aWUv", "name": "Dear Father (2022) Gujarati WEB-DL 1080p 720p & 720p HEVC DD5.1 | Full Movie", "type": "movie", "poster": "https://image.tmdb.org/t/p/original/m262VNffqL7joufVpMhbP0O4qGp.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW1pc3JpLTIwMjUtZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAv", "name": "Misri (2025) Gujarati Full Movie WEB-DL 480p [500MB] | 720p [1.3GB] | 1080p [2.8GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2026/02/misri.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWdvdGktbG8tMjAyNS1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC13ZWItZGwv", "name": "Goti Lo (2025) Gujarati Full Movie 480p [360MB] | 720p [1.1GB] | 1080p [2.3GB] WEB-DL", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2026/02/Goti-Lo.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWNvbW1vbi1tYW4tMjAyNS1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC13ZWItZGwv", "name": "Common Man (2025) Gujarati Full Movie WEB-DL 480p [350MB] | 720p [900MB] | 1080p [1.9GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2026/02/xxx.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW1haGFyYW5pLTIwMjUtZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAtd2ViLWRsLw==", "name": "Maharani (2025) Gujarati Full Movie WEB-DL 480p [450MB] | 720p [1.2GB] | 1080p [2.6GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2026/01/Maharani.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWJob2xhLW5vLWJoYWd3YW4tMjAyNS1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC13ZWItZGwv", "name": "Bhola No Bhagwan (2025) Gujarati Full Movie 480p [480MB] | 720p [1.2GB] | 1080p [2.7GB] WEB-DL", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2026/01/Bhola-No-Bhagwan.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWphbHNvLWEtZmFtaWx5LWludml0YXRpb24tMjAyNS1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC13ZWItZGwv", "name": "Jalso: A Family Invitation (2025) Gujarati Full Movie 480p [390MB] | 720p [1GB] | 1080p [2.3GB] WEB-DL", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2025/11/Jalso.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXNhbmdoYXZpLWFuZC1zb25zLTIwMjUtZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAtd2ViLWRsLw==", "name": "Sanghavi and Sons (2025) Gujarati Full Movie 480p [500MB] | 720p [1.2GB] | 1080p [2.6GB] WEB-DL", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2025/09/Sanghavi-and-Sons.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXRoZS1kdXJnYS1tZWh0YS1jYXNlLTIwMjUtZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAtd2ViLWRsLw==", "name": "The Durga Mehta Case (2025) Gujarati Full Movie 480p [380MB] | 720p [1GB] | 1080p [2.5GB] WEB-DL", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2025/06/Screenshot_5.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXVtYmFycm8tMjAyNS1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC8=", "name": "Umbarro (2025) Gujarati WEB-DL Full Movie 480p [430MB] | 720p [1.1GB] | 1080p [2.4GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2025/04/Umbarro.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWF1bnR5cHJlbmV1ci0yMDI1LWd1amFyYXRpLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLXdlYi1kbC8=", "name": "Auntypreneur (2025) WEB-DL {Gujarati DD2.0} Full Movie 480p [420MB] | 720p [1.5GB] | 1080p [2.8GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2025/11/Auntypreneur.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWphaS1tYXRhLWppLWxldHMtcm9jay0yMDI1LWd1amFyYXRpLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLXdlYi1kbC8=", "name": "Jai Mata ji - lets Rock (2025) WEB-DL {Gujarati DD2.0} Full Movie 480p [320MB] | 720p [1.4GB] | 1080p [2.5GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2025/10/Jai-Mata-ji-lets-Rock.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW1vbS10YW5lLW5haS1zYW1qYXktMjAyNS1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC13ZWItZGwv", "name": "Mom Tane Nai Samjay (2025) WEB-DL {Gujarati DD2.0} Full Movie 480p [360MB] | 720p [1GB] | 1080p [2.1GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2025/07/Mom-Tane-Nai-Samjay.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW5hc29vci1sZXRzLXJlc3RhcnQtMjAyNC1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC13ZWItZGwv", "name": "Nasoor - Let's Restart (2024) Gujarati Full Movie WEB-DL 480p [370MB] | 720p [1GB] | 1080p [2.2GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2026/02/Nasoor.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWphZ2F0LTIwMjQtZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAtd2ViLWRsLw==", "name": "Jagat (2024) Gujarati Full Movie 480p [470MB] | 720p [1.2GB] | 1080p [2.7GB] WEB-DL", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2026/03/Jagat.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWJoYWxsZS1wYWRoYXJ5YS0yMDI0LWd1anJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAv", "name": "Bhalle Padharya (2024) Gujarati Full Movie WEB-DL 480p [400MB] | 720p [1.1GB] | 1080p [2.5GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2025/10/Bhalle.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW1hcmEtcGFwcGEtc3VwZXJoZXJvLTIwMjQtZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAv", "name": "Mara Pappa Superhero (2024) Gujarati Full Movie WEB-DL 480p [400MB] | 720p [1GB] | 1080p [2.3GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2025/09/papp.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWhhaGFjYXItMjAyNC1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC13ZWItZGwv", "name": "Hahacar (2024) Gujarati Full Movie 480p [440MB] | 720p [1.2GB] | 1080p [2.6GB] WEB-DL", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2025/07/Hahacar.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWFqYWItcmFhdC1uaS1nYWphYi12YWF0LTIwMjQtaGluZGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAv", "name": "Ajab Raat Ni Gajab Vaat (2024) Gujarati WEB-DL Full Movie 480p [400MB] | 720p [1GB] | 1080p [2.3GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2025/04/Ajab-Raat-Ni-Gajab-Vaat.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW1hcnUtbWFubi10YXJ1LXRoYXl1LTIwMjQtZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAv", "name": "Maru Mann Taru Thayu (2024) Gujarati WEB-DL Full Movie 480p [450MB] | 720p [1.2GB] | 1080p [2.7GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2025/01/Maru-Mann-Taru-Thayu.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXRoZS1ncmVhdC1ndWphcmF0aS1tYXRyaW1vbnktMjAyNC1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC8=", "name": "The Great Gujarati Matrimony (2024) Gujarati WEB-DL Full Movie 480p [450MB] | 720p [1.2GB] | 1080p [2.5GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2025/01/The-Great-Gujarati-Matrimony.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWZyZW5kby0yMDI0LWd1amFyYXRpLXdlYi1kbC1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC8=", "name": "Frendo (2024) Gujarati WEB-DL Full Movie 480p [450MB] | 720p [1.3GB] | 1080p [2.7GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/12/Frendo.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW1hdW5hbS0yMDI0LWd1amFyYXRpLXdlYi1kbC1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC8=", "name": "Maunam (2024) Gujarati WEB-DL Full Movie 480p [350MB] | 720p [900MB] | 1080p [1.9GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/12/Maunam.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWxvY2hhLWxhYXBzaS0yMDI0LWd1amFyYXRpLXdlYi1kbC1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC8=", "name": "Locha Laapsi (2024) Gujarati WEB-DL Full Movie 480p [360MB] | 720p [960MB] | 1080p [2.1GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/12/Locha-Laapsi.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXVkYW4tY2hob28tMjAyNC1ndWphcmF0aS13ZWItZGwtZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAv", "name": "Udan Chhoo (2024) Gujarati WEB-DL Full Movie 480p [400MB] | 720p [1.1GB] | 1080p [2.4GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/12/Udan-Chhoo.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWpoYW1rdWRpLTIwMjQtZ3VqYXJhdGktd2ViLWRsLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLw==", "name": "Jhamkudi (2024) Gujarati WEB-DL Full Movie 480p [470MB] | 720p [1.4GB] | 1080p [2.9GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/10/Screenshot_1-2.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXBvcGFhdC0yMDIzLWd1amFyYXRpLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLXdlYi1kbC8=", "name": "Popaat (2023) Gujarati Full Movie 480p [330MB] | 720p [900MB] | 1080p [2GB] WEB-DL", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2026/03/Popaat.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW15LWJlc3QtZnJpZW5kLWRhYWR1LTIwMjMtZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAtd2ViLWRsLw==", "name": "My Best Friend Daadu (2023) Gujarati Full Movie 480p [400MB] | 720p [1.1GB] | 1080p [2.3GB] WEB-DL", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2026/03/My-Best-Friend-Daadu.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXdlbGNvbWUtcHVybmltYS0yMDIzLWd1amFyYXRpLW1vdmllLw==", "name": "Welcome Purnima (2023) Gujarati Full Movie 480p [410MB] | 720p [1.2GB] | 1080p [2.3GB] WEB-DL", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/09/Welcome-Purnima-2023-Gujarati.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWJhY2h1YmhhaS0yMDIzLWd1amFyYXRpLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLw==", "name": "Bachubhai (2023) Gujarati Full Movie WEB-DL 480p [400MB] | 720p [1GB] | 1080p [2GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/08/Bachubhai.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXNhc3UtbWFhLTIwMjMtZ3VqYXJhdGktd2ViLWRsLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLw==", "name": "Sasu Maa (2023) Gujarati WEB-DL Full Movie 480p [450MB] | 720p [1.1GB] | 1080p [2.4GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/07/Sasu-Maa.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWZ1bGVrdS0yMDIzLWd1amFyYXRpLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLw==", "name": "Fuleku (2023) Gujarati WEB-DL Full Movie 480p [400MB] | 720p [1GB] | 1080p [2.2GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/06/Fuleku.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWppbmRhZ2ktaml2aS1sZS0yMDIzLWd1amFyYXRpLXdlYi1kbC1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC8=", "name": "Jindagi Jivi Le (2023) Gujarati WEB-DL Full Movie 480p [500MB] | 720p [1.3GB] | 1080p [2.8GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/03/Screenshot_1.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWthaGktZGUtbmUtcHJlbS1jaGhlLTIwMjMtZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAv", "name": "Kahi De Ne Prem Chhe (2023) Gujarati WEB-DL Full Movie 480p [400MB] | 720p [1.1GB] | 1080p [2.4GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/01/Kahi-De-Ne-Prem-Chhe.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWh1cnJ5LW9tLWh1cnJ5LTIwMjMtZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAv", "name": "Hurry Om Hurry (2023) Gujarati WEB-DL Full Movie 480p [450MB] | 720p [1.3GB] | 1080p [2.8GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/01/Screenshot_1-6.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWhlbGxvLTIwMjMtZ3VqYXJhdGktbW92aWUtNDgwcC03MjBwLTEwODBwLw==", "name": "Hello (2023) Gujarati Full Movie WEB-DL 480p [380MB] | 720p [1.3GB] | 1080p [2.5GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/01/Hello-GUJ.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWZhbWlseS1jaXJjdXMtMjAyMy1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC8=", "name": "Family Circus (2023) Gujarati Full Movie WEB-DL 480p [450MB] | 720p [1.1GB] | 1080p [2.6GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2023/11/Screenshot_3-2.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWVrLXBlcmZlY3Qtc2hvdC0yMDIzLWd1amFyYXRpLWZ1bGwtbW92aWUtd2ViLWRsLTQ4MHAtNzIwcC0xMDgwcC8=", "name": "Ek Perfect Shot (2023) Gujarati Full Movie WEB-DL 480p [520MB] | 720p [1.4GB] | 1080p [3GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2023/10/Screenshot_4.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWFha2hldC0yMDIzLWd1amFyYXRpLWZ1bGwtbW92aWUtd2ViLWRsLTcyMHAtMTA4MHAv", "name": "Aakhet (2023) Gujarati Full Movie WEB-DL 720p [780MB] | 1080p [3.1GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2023/10/Screenshot_3.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWNoYXItZmVyYS1udS1jaGFrZG9sLTIwMjMtZ3VqYXJhdGktZnVsbC1tb3ZpZS13ZWItZGwtNDgwcC03MjBwLTEwODBwLw==", "name": "Char Fera Nu Chakdol (2023) Gujarati Full Movie WEB-DL 480p [460MB] | 720p [1.2GB] | 1080p [2.6GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2023/10/Char-Fera-Nu-Chakdol.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXJhYWRvLTIwMjItZ3VqYXJhdGktd2ViLWRsLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLw==", "name": "Raado (2022) Gujarati WEB-DL Full Movie 480p [450MB] | 720p [1.2GB] | 1080p [2.6GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/11/Raado.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW1hZGhhdi0yMDIyLWd1amFyYXRpLXdlYi1kbC1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC8=", "name": "Madhav (2022) Gujarati DD5.1 WEB-DL Full Movie 480p [350MB] | 720p [1GB] | 1080p [2GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/07/Screenshot_1-1.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXNodS10YW1lLWt1bndhcmEtY2hoby0yMDIyLWd1amFyYXRpLWZ1bGwtbW92aWUtd2ViLWRsLTQ4MHAtNzIwcC0xMDgwcC8=", "name": "Shu Tame Kunwara Chho (2022) Gujarati Full Movie WEB-DL 480p [400MB] | 720p [1GB] | 1080p [2.2GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2023/10/Screenshot_2.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWFnaGF0dGl0LTIwMjItZ3VqYXJhdGktZnVsbC1tb3ZpZS13ZWItZGwtNDgwcC03MjBwLTEwODBwLw==", "name": "Aghattit (2022) Gujarati Full Movie WEB-DL 480p [330MB] | 720p [880MB] | 1080p [1.9GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2023/10/Screenshot_1.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWJhYWdhZC1iaWxsYWEtMjAyMi1ndWphcmF0aS1mdWxsLW1vdmllLXdlYi1kbC00ODBwLTcyMHAtMTA4MHAv", "name": "Baagad Billaa (2022) Gujarati Full Movie WEB-DL 480p [350MB] | 720p [950MB] | 1080p [2GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2023/10/BaagadBillaa.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXZhYWhsYW0tamFhby1uZS0yMDIyLWd1amFyYXRpLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLw==", "name": "Vaahlam Jaao Ne (2022) Gujarati Full Movie WEB-DL 480p [400MB] | 720p [1.3GB] | 1080p [2.8GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2023/05/Vaahlam-Jaao-Ne.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXBlbnRhZ29uLTIwMjItZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAv", "name": "Pentagon (2022) Gujarati Full Movie WEB-DL 480p [350MB] | 720p [900MB] | 1080p [1.9GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2023/04/Pentagon-2022-Gujarati-movie.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW5heWlrYS1kZXZpLXRoZS13YXJyaW9yLXF1ZWVuLTIwMjItZ3VqYXJhdGktNDgwcC03MjBwLTEwODBwLw==", "name": "Nayika Devi: The Warrior Queen (2022) Gujarati Full Movie WEB-DL 480p [450MB] | 720p [1.3GB] | 1080p [2.7GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2023/03/Nayika-Devi.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWNoYWJ1dHJvLTIwMjItZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAv", "name": "Chabutro (2022) Gujarati Full Movie WEB-DL 480p [400MB] | 720p [1.3GB] | 1080p [3.3GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2022/12/Chabutro.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLWRhcmQtMjAyMi1ndWphcmF0aS1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC8=", "name": "Dard (2022) Gujarati Full Movie WEB-DL 480p [400MB] | 720p [1GB] | 1080p [2.1GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2022/10/Dard.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW1hbmUtbGFpLWphLTIwMjItZ3VqYXJhdGktZnVsbC1tb3ZpZS00ODBwLTcyMHAtMTA4MHAv", "name": "Mane Lai Ja (2022) Gujarati Full Movie WEB-DL 480p [400MB] | 720p [1GB] | 1080p [2.2GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2022/09/Mane-Lai-Ja.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLXR1LXN0YXItY2hoZS0yMDIyLWd1amFyYXRpLWZ1bGwtbW92aWUtNDgwcC03MjBwLTEwODBwLw==", "name": "Tu Star Chhe (2022) Gujarati Full Movie WEB-DL 480p [400MB] | 720p [1.1GB] | 1080p [2.1GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2022/08/Tu-Star-Chhe-2022-Gujarati.jpg", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Um9nbW92aWVzOjpodHRwczovL3JvZ21vdmllcy5hc2lhL2Rvd25sb2FkLW1hbGhhci0yMDI0LWhpbmRpLWNhbXJpcC1mdWxsLW1vdmllLTQ4MHAtNzIwcC0xMDgwcC8=", "name": "Malhar (2024) Hindi CAMRip Full Movie 480p [300MB] | 720p [1GB] | 1080p [2GB]", "type": "movie", "poster": "https://rogmovies.asia/wp-content/uploads/2024/06/Screenshot_1-3.png", "imdbRating": "8.0", "cat": "MOVIE"}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS81ODIzMDM3MjI5NjE1MTA0", "name": "Gujarati Wedding In Goa", "type": "movie", "poster": "https://img1.fodcyy.com/image/4027798eedca7d2355a77808364aa06dfb92cd76.jpg", "imdbRating": "8.0", "cat": "MOVIE"}];
function getNativeGujaratiCatalog() {
    return [...NATIVE_GUJARATI_CATALOG].sort((a, b) => {
        const matchA = (a.name || '').match(/\b(19\d\d|20\d\d)\b/);
        const matchB = (b.name || '').match(/\b(19\d\d|20\d\d)\b/);
        const yA = matchA ? parseInt(matchA[1], 10) : 2026;
        const yB = matchB ? parseInt(matchB[1], 10) : 2026;
        return yB - yA;
    });
}

// 🦁 BollyFlix Discovery -> Castle HLS-Verified Gujarati Movies (Zero .zip dead links!)
let cachedBollyFlixGujarati = null;
let lastBollyFlixGujaratiFetch = 0;

function normalizeGujTitle(t) {
    return String(t || '')
        .toLowerCase()
        .replace(/&#0?38;|&amp;/g, 'and')
        .replace(/&#\d+;|&[a-z]+;/g, ' ')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

async function getNativeBollyFlixGujaratiVerified() {
    const now = Date.now();
    if (cachedBollyFlixGujarati && (now - lastBollyFlixGujaratiFetch < 1800000)) { // 30m cache
        return cachedBollyFlixGujarati;
    }
    try {
        const domains = await getLiveDomains();
        const baseDomain = (domains.bollyflix || 'https://new.bollyflix.ng').replace(/\/+$/, '');
        const html = await fetchHtml(`${baseDomain}/?s=gujarati`, { 'Referer': baseDomain }, 9000);
        const articles = html.match(/<article\b[\s\S]*?<\/article>/gi) || [];

        const candidates = [];
        const seenNames = new Set();
        for (const art of articles) {
            const tm = art.match(/title="([^"]+)"/i);
            const im = art.match(/<img[^>]+src="([^"]+)"/i);
            if (!tm) continue;
            const rawTitle = tm[1].replace(/&#0?38;/g, '&').replace(/&#8230;/g, '').replace(/^Download\s+/i, '').trim();
            const yearM = rawTitle.match(/\b(19\d\d|20\d\d)\b/);
            const year = yearM ? yearM[1] : '2026';
            const cleanName = rawTitle.replace(/\s*\((?:19|20)\d\d\)[\s\S]*$/, '').replace(/\s*Gujarati[\s\S]*$/i, '').trim();
            const norm = normalizeGujTitle(cleanName);
            if (!norm || norm.length < 3 || seenNames.has(norm)) continue;
            seenNames.add(norm);
            candidates.push({
                cleanName,
                norm,
                year,
                poster: im ? im[1] : ''
            });
        }

        const verified = [];
        const seenCastleIds = new Set();
        const BATCH_SIZE = 4;
        for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
            const batch = candidates.slice(i, i + BATCH_SIZE);
            const results = await Promise.allSettled(batch.map(async (c) => {
                const matches = await getNativeCastleCatalog(c.cleanName, null);
                if (!Array.isArray(matches) || matches.length === 0) return null;
                // Strict exact normalized match so we only surface real Gujarati movies with Castle HLS
                const hit = matches.find(m => normalizeGujTitle(m.name) === c.norm);
                if (!hit || !hit.id || seenCastleIds.has(hit.id)) return null;
                seenCastleIds.add(hit.id);
                return {
                    id: hit.id,
                    name: `${hit.name || c.cleanName} (${c.year})`,
                    type: hit.type || 'movie',
                    poster: hit.poster || c.poster || BRAND_LOGO,
                    background: hit.background || hit.poster || c.poster || BRAND_LOGO,
                    imdbRating: hit.imdbRating || '8.1',
                    cat: hit.type === 'series' ? 'SERIES' : 'MOVIE',
                    description: `${c.cleanName} (${c.year}) • BollyFlix Discovery • Verified In-App Castle HLS (Web & iPhone Ready)`,
                    isWebPlayable: true
                };
            }));
            for (const r of results) {
                if (r.status === 'fulfilled' && r.value) verified.push(r.value);
            }
        }

        if (verified.length > 0) {
            cachedBollyFlixGujarati = verified;
            lastBollyFlixGujaratiFetch = now;
        }
        return verified.length > 0 ? verified : (cachedBollyFlixGujarati || []);
    } catch (e) {
        console.error('BollyFlix Gujarati discovery error:', e.message);
        return cachedBollyFlixGujarati || [];
    }
}

const FANCODE_API_URL = 'https://raw.githubusercontent.com/Jitendra-unatti/fancode/refs/heads/main/data/fancode.json';
const DOMAINS_API_URL = 'https://raw.githubusercontent.com/phisher98/TVVVV/refs/heads/main/domains.json';
const FIREBASE_DOMAINS_URL = 'https://cloudstreampluginhelper-default-rtdb.firebaseio.com/.json';

let cachedDomains = null;
let lastDomainsFetch = 0;

async function getLiveDomains() {
    const now = Date.now();
    if (cachedDomains && (now - lastDomainsFetch < 3600000)) {
        return cachedDomains;
    }
    const merged = {
        HDHUB4u: 'https://new11.hdhub4u.cl',
        vegamovies: 'https://vegamovies.lease',
        themoviesflix: 'https://themoviesflix.forum/',
        multimovies: 'https://m1.multimovies.courses/',
        cinestream: 'https://cinestream.kje.us/',
        animeworld: 'https://watchanimeworld.one/',
        anikoto: 'https://anikototv.to'
    };
    try {
        const d = await fetchJson(DOMAINS_API_URL);
        if (d && typeof d === 'object') Object.assign(merged, d);
    } catch(e) {}
    try {
        const fb = await fetchJson(FIREBASE_DOMAINS_URL);
        if (fb && typeof fb === 'object') {
            if (fb.themoviesflix_url) merged.themoviesflix = fb.themoviesflix_url;
            if (fb.multimovies_url) merged.multimovies = fb.multimovies_url;
            if (fb.cinestream_url) merged.cinestream = fb.cinestream_url;
            if (fb.animeworldindia_url) merged.animeworld = fb.animeworldindia_url;
            if (fb.anikoto_url) merged.anikoto = fb.anikoto_url;
        }
    } catch(e) {}
    cachedDomains = merged;
    lastDomainsFetch = now;
    return cachedDomains;
}

// ============================================================================
// 🏏 NATIVE CRICIFY LIVE SPORTS ENGINE (Firebase Remote Config + AES-128-CBC)
// Auto-rotates API domain every 6h; live cricket & sports events cached 3 mins
// ============================================================================
// ============================================================================
// 📱 APPLE iPHONE / SAFARI ON-DEMAND CLEARKEY DASH-TO-HLS RELAY (-c copy, 0% transcoding)
// Shared across all iPhones watching the same match; auto-stops 35s after last viewer leaves
// ============================================================================
const iosHlsRelays = new Map();
const MAX_IOS_HLS_RELAYS = 2;

function stripDashMpdToSingleQuality(xml, mpdUrl, relayId) {
    if (!xml || typeof xml !== 'string') return '';
    const existingBaseM = xml.match(/<BaseURL>\s*(https?:\/\/[^<\s]+)\s*<\/BaseURL>/i);
    const upstreamBase = (existingBaseM ? existingBaseM[1] : mpdUrl).replace(/[^/]*(\?.*)?$/, '');
    const relay = iosHlsRelays.get(relayId);
    if (relay) relay.upstreamBase = upstreamBase;

    const localBase = `http://127.0.0.1:${PORT}/api/ios-hls/up/${relayId}/`;
    let out = xml.replace(/<BaseURL>[\s\S]*?<\/BaseURL>/gi, '');
    out = out.replace(/(<MPD[^>]*>)/i, `$1\n<BaseURL>${localBase}</BaseURL>`);
    // Rewrite any absolute upstream URLs inside media/initialization attributes to loopback proxy
    if (upstreamBase.startsWith('http')) {
        const escapedBase = upstreamBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        out = out.replace(new RegExp(escapedBase, 'g'), localBase);
    }
    out = out.replace(/<AdaptationSet\b[\s\S]*?<\/AdaptationSet>/gi, (block) => {
        const reps = [...block.matchAll(/<Representation\b[\s\S]*?<\/Representation>/gi)];
        if (reps.length <= 1) return block;
        const chosen = reps[Math.min(Math.floor(reps.length / 2), reps.length - 1)][0];
        const firstStart = reps[0].index;
        const lastMatch = reps[reps.length - 1];
        const lastEnd = lastMatch.index + lastMatch[0].length;
        return block.slice(0, firstStart) + chosen + block.slice(lastEnd);
    });
    return out;
}

function stopIosHlsRelay(relayId) {
    const relay = iosHlsRelays.get(relayId);
    if (!relay) return;
    iosHlsRelays.delete(relayId);
    try { if (relay.proc && relay.proc.exitCode === null) relay.proc.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(relay.dir, { recursive: true, force: true }); } catch (e) {}
}

setInterval(() => {
    const now = Date.now();
    for (const [id, relay] of iosHlsRelays.entries()) {
        if (now - relay.lastAccess > 35000) stopIosHlsRelay(id);
    }
}, 10000).unref();

function ensureIosHlsRelay(mpdUrl, keyHex) {
    const cleanKey = String(keyHex || '').replace(/[^0-9a-f]/gi, '');
    const relayId = crypto.createHash('sha1').update(`${mpdUrl}|${cleanKey}`).digest('hex').slice(0, 14);
    let relay = iosHlsRelays.get(relayId);
    if (relay && !relay.failed && relay.proc && relay.proc.exitCode === null) {
        relay.lastAccess = Date.now();
        return relay;
    }
    if (relay) stopIosHlsRelay(relayId);

    while (iosHlsRelays.size >= MAX_IOS_HLS_RELAYS) {
        let oldestId = null, oldestTs = Infinity;
        for (const [id, r] of iosHlsRelays.entries()) {
            if (r.lastAccess < oldestTs) { oldestTs = r.lastAccess; oldestId = id; }
        }
        if (oldestId) stopIosHlsRelay(oldestId); else break;
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ys_ios_hls_${relayId}_`));
    const m3u8Path = path.join(dir, 'index.m3u8');
    const localMpdUrl = `http://127.0.0.1:${PORT}/api/ios-hls/mpd/${relayId}.mpd`;
    const upstreamBase = mpdUrl.replace(/[^/]*(\?.*)?$/, '');
    relay = { id: relayId, mpdUrl, upstreamBase, keyHex: cleanKey, dir, m3u8Path, lastAccess: Date.now(), proc: null, failed: false, upstreamError: null };
    iosHlsRelays.set(relayId, relay);

    const args = [
        '-y', '-loglevel', 'warning',
        '-cenc_decryption_key', cleanKey,
        '-i', localMpdUrl,
        '-map', '0:v:0?',
        '-map', '0:a:0?',
        '-c', 'copy',
        '-f', 'hls',
        '-hls_time', '2',
        '-hls_list_size', '6',
        '-hls_flags', 'delete_segments+append_list+independent_segments',
        m3u8Path
    ];
    try {
        relay.proc = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'ignore', 'ignore'] });
        relay.proc.on('error', () => { relay.failed = true; stopIosHlsRelay(relayId); });
        relay.proc.on('exit', () => { relay.failed = true; });
    } catch (e) {
        relay.failed = true;
        stopIosHlsRelay(relayId);
        throw e;
    }
    return relay;
}

const CRICIFY_FRC_URL = 'https://firebaseremoteconfig.googleapis.com/v1/projects/963020218535/namespaces/firebase:fetch?key=AIzaSyAh9jkEU0E_UYxH0m_BKAt-uUSTiTPqhb8';
const CRICIFY_FRC_APP_ID = '1:963020218535:android:47ec53252c64fb3c9c7b82';
const CRICIFY_SECRETS = [
    '3368487a78594167534749382f68616d:557143766b766a656345497a38343256',
    '4d7165594743543441594b6f484b7254:6f484b725451755078387a6c386f4a2b'
];

let cachedCricifyBaseUrl = 'https://cfyksbdkh144.top';
let lastCricifyBaseUrlFetch = 0;
let cachedCricifyEvents = null;
let lastCricifyEventsFetch = 0;
let cachedCricifySports = null;
let lastCricifySportsFetch = 0;
const cricifyStreamCache = new Map();

function parseClearKeyPairs(rawApi, paramStr = '') {
    const pairs = [];
    const pushIfValid = (raw) => {
        if (!raw) return;
        for (const chunk of String(raw).split(',')) {
            const cleaned = chunk.trim();
            if (/^[0-9a-f]{32}:[0-9a-f]{32}$/i.test(cleaned)) {
                pairs.push(cleaned.toLowerCase());
            }
        }
    };
    pushIfValid(rawApi);
    if (pairs.length === 0 && paramStr) {
        const licM = String(paramStr).match(/drmLicense=([^&]+)/i);
        if (licM) pushIfValid(decodeURIComponent(licM[1]));
    }
    return pairs.join(',');
}

const liveStreamHealthCache = new Map();

function probeStreamUrlHealth(targetUrl, extraHeaders = {}) {
    return new Promise((resolve) => {
        if (!targetUrl || !targetUrl.startsWith('http')) return resolve(false);
        const now = Date.now();
        const cached = liveStreamHealthCache.get(targetUrl);
        if (cached && (now - cached.ts < 90000)) return resolve(cached.ok);

        const done = (ok) => {
            if (liveStreamHealthCache.size > 300) {
                const firstK = liveStreamHealthCache.keys().next().value;
                if (firstK) liveStreamHealthCache.delete(firstK);
            }
            liveStreamHealthCache.set(targetUrl, { ts: Date.now(), ok });
            resolve(ok);
        };

        try {
            const parsed = url.parse(targetUrl);
            const client = parsed.protocol === 'https:' ? https : http;
            const req = client.get(targetUrl, {
                agent: client === https ? KEEP_ALIVE_HTTPS_AGENT : KEEP_ALIVE_HTTP_AGENT,
                headers: {
                    'User-Agent': extraHeaders['User-Agent'] || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                    'Accept': '*/*',
                    ...(extraHeaders['Referer'] ? { 'Referer': extraHeaders['Referer'] } : {})
                },
                timeout: 1800
            }, (res) => {
                const ok = res.statusCode >= 200 && res.statusCode < 400;
                res.destroy();
                done(ok);
            });
            req.on('timeout', () => { req.destroy(); done(false); });
            req.on('error', () => done(false));
        } catch (e) {
            done(false);
        }
    });
}

async function rankLiveStreamsByHealth(streams) {
    if (!Array.isArray(streams) || streams.length <= 1) return streams;
    // Probe up to 6 primary web-playable streams in parallel (~1.8s max) so live HTTP 200 servers always sit at #1
    const probeTargets = streams.slice(0, 6);
    await Promise.all(probeTargets.map(async (s) => {
        if (!s || !s.isWebPlayable) return;
        const probeUrl = s._rawProbeUrl || s.mpdUrl || s.url;
        if (!probeUrl || probeUrl.includes('cdn.pishow.tv/ott/live/1161')) {
            s._healthy = true;
            return;
        }
        s._healthy = await probeStreamUrlHealth(probeUrl, s.headers || {});
    }));
    streams.sort((a, b) => {
        const aDead = a._healthy === false ? 1 : 0;
        const bDead = b._healthy === false ? 1 : 0;
        if (aDead !== bDead) return aDead - bDead;
        return (a._rank || 9) - (b._rank || 9);
    });
    return streams;
}

function decryptCricifyPayload(enc) {
    if (!enc || typeof enc !== 'string') return null;
    const cleaned = enc.trim();
    for (const sec of CRICIFY_SECRETS) {
        const [kHex, ivHex] = sec.split(':');
        try {
            const dec = crypto.createDecipheriv('aes-128-cbc', Buffer.from(kHex, 'hex'), Buffer.from(ivHex, 'hex'));
            return dec.update(cleaned, 'base64', 'utf8') + dec.final('utf8');
        } catch (e) {}
    }
    return null;
}

async function getCricifyBaseUrl() {
    const now = Date.now();
    if (cachedCricifyBaseUrl && (now - lastCricifyBaseUrlFetch < 21600000)) { // 6h cache
        return cachedCricifyBaseUrl;
    }
    try {
        const resp = await postJsonRaw(CRICIFY_FRC_URL, {
            appId: CRICIFY_FRC_APP_ID,
            appInstanceId: crypto.randomBytes(11).toString('hex'),
            sdkVersion: '22.0.0',
            countryCode: 'IN',
            languageCode: 'en-US'
        }, { 'User-Agent': 'Dalvik/2.1.0 (Linux; U; Android 13)' }, 8000);
        const entries = resp?.entries || {};
        const liveUrl = (entries.cric_api1 || entries.cric_api2 || entries.r2_config_urls || '').trim().replace(/\/+$/, '');
        if (liveUrl.startsWith('https://')) {
            cachedCricifyBaseUrl = liveUrl;
            lastCricifyBaseUrlFetch = now;
        }
    } catch (e) {}
    return cachedCricifyBaseUrl;
}

async function getCricifyLiveEvents() {
    const now = Date.now();
    if (cachedCricifyEvents && (now - lastCricifyEventsFetch < 180000)) { // 3 mins cache
        return cachedCricifyEvents;
    }
    try {
        const base = await getCricifyBaseUrl();
        const enc = await fetchTextSimple(`${base}/categories/live-events.txt`, 9000);
        const decrypted = decryptCricifyPayload(enc);
        if (!decrypted) return cachedCricifyEvents || [];
        const parsed = JSON.parse(decrypted);
        const rawList = Array.isArray(parsed) ? parsed : (parsed.events || parsed.data || Object.values(parsed).flat());

        const mapped = [];
        for (const ev of rawList) {
            if (!ev || !ev.slug || String(ev.publish) === '0') continue;
            const info = ev.eventInfo || {};
            const title = (ev.title || (info.teamA && info.teamB ? `${info.teamA} vs ${info.teamB}` : info.eventName) || '').trim();
            if (!title) continue;
            const cat = (info.eventCat || info.eventName || 'Sports').trim();
            const evType = (info.eventType || '').trim();
            const isCricket = /cricket|india|sri lanka|australia|england|pakistan|south africa|bangladesh|new zealand|west indies|t20|odi|test|asia cup|ipl|ilt|bbl|psl/i.test(`${title} ${cat} ${evType}`);
            const isIndia = /\bindia\b/i.test(title);
            const rawLogo = ev.image || info.eventLogo || info.teamAFlag || '';
            const poster = rawLogo ? rawLogo.replace(/^http:\/\//i, 'https://') : BRAND_LOGO;
            const formatsCount = Array.isArray(ev.formats) ? ev.formats.length : 0;
            const rawStart = info.startTime || ev.startTime || info.matchTime || info.date || null;
            let startTimeUtc = null;
            if (rawStart !== null && rawStart !== undefined && rawStart !== '') {
                const num = Number(rawStart);
                if (Number.isFinite(num) && num > 1000000000) {
                    startTimeUtc = num < 100000000000 ? num * 1000 : num;
                } else {
                    const parsedTs = Date.parse(String(rawStart));
                    if (Number.isFinite(parsedTs)) startTimeUtc = parsedTs;
                }
            }

            mapped.push({
                id: `native:cricify:${ev.slug}`,
                type: 'tv',
                name: `🔴 LIVE: ${title}`,
                poster,
                logo: poster,
                cat: isCricket ? 'CRICKET' : cat.toUpperCase(),
                source: 'cricify',
                startTimeUtc,
                description: `${isCricket ? '🏏' : '🏆'} ${cat}${evType ? ' • ' + evType : ''} • ${formatsCount || 'Multi'} Live HD Servers (Cricify)`,
                _priority: (isIndia ? 4 : 0) + (isCricket ? 2 : 0) + (formatsCount >= 4 ? 1 : 0)
            });
        }

        mapped.sort((a, b) => (b._priority || 0) - (a._priority || 0));
        const cleanList = mapped.map(({ _priority, ...rest }) => rest);
        if (cleanList.length > 0) {
            cachedCricifyEvents = cleanList;
            lastCricifyEventsFetch = now;
        }
        return cleanList.length > 0 ? cleanList : (cachedCricifyEvents || []);
    } catch (e) {
        console.error('Cricify live events error:', e.message);
        return cachedCricifyEvents || [];
    }
}

async function getCricifySportsChannels() {
    const now = Date.now();
    if (cachedCricifySports && (now - lastCricifySportsFetch < 300000)) { // 5 mins cache
        return cachedCricifySports;
    }
    try {
        const base = await getCricifyBaseUrl();
        const enc = await fetchTextSimple(`${base}/categories/sports.txt`, 9000);
        const decrypted = decryptCricifyPayload(enc);
        if (!decrypted) return cachedCricifySports || [];
        const parsed = JSON.parse(decrypted);
        const rawList = Array.isArray(parsed) ? parsed : (parsed.channels || parsed.data || Object.values(parsed).flat());

        const mapped = [];
        const seenSlug = new Set();
        for (const ch of rawList) {
            if (!ch || !ch.slug || String(ch.publish) === '0') continue;
            const slug = String(ch.slug).trim();
            if (!slug || seenSlug.has(slug)) continue;
            seenSlug.add(slug);
            const rawTitle = String(ch.title || slug).trim();
            const displayTitle = rawTitle.replace(/\s+/g, ' ').replace(/\b\w/g, m => m.toUpperCase());
            const isTopCricket = /star sports|willow|astro cricket|fox cricket|sky cricket|sony sports|a sports|asports|ptv sports|ten sports|fancode|dd sports|\bt sports\b|tsports|cricbuz/i.test(`${rawTitle} ${slug}`);
            const isMajorSports = /tnt|sky sports|bein|wwe|ufc|nba|formula|euro|premier|laliga|fox|nbc|cbs|tsn|super/i.test(`${rawTitle} ${slug}`);
            const rawLogo = ch.image || '';
            const poster = rawLogo ? rawLogo.replace(/^http:\/\//i, 'https://') : BRAND_LOGO;

            mapped.push({
                id: `native:cricify:${slug}`,
                type: 'tv',
                name: `🔴 LIVE: ${displayTitle}`,
                poster,
                logo: poster,
                cat: isTopCricket ? 'CRICKET' : 'SPORTS',
                source: 'cricify',
                description: `${isTopCricket ? '🏏' : '📺'} 24/7 Live Sports Channel • Cricify HD`,
                _priority: (isTopCricket ? 5 : 0) + (isMajorSports ? 2 : 0)
            });
        }

        mapped.sort((a, b) => (b._priority || 0) - (a._priority || 0));
        const cleanList = mapped.map(({ _priority, ...rest }) => rest);
        if (cleanList.length > 0) {
            cachedCricifySports = cleanList;
            lastCricifySportsFetch = now;
        }
        return cleanList.length > 0 ? cleanList : (cachedCricifySports || []);
    } catch (e) {
        console.error('Cricify 24/7 sports channels error:', e.message);
        return cachedCricifySports || [];
    }
}

async function getCricifyEventStreams(slug, host = '') {
    const cleanSlug = String(slug || '').replace(/^native:cricify:/, '').replace(/\.json$/i, '').trim();
    if (!cleanSlug) return { streams: [] };

    const cached = cricifyStreamCache.get(cleanSlug);
    if (cached && (Date.now() - cached.ts < 120000)) { // 2 mins cache
        return { streams: cached.streams };
    }

    try {
        const base = await getCricifyBaseUrl();
        const enc = await fetchTextSimple(`${base}/channels/${encodeURIComponent(cleanSlug)}.txt`, 9000);
        const decrypted = decryptCricifyPayload(enc);
        if (!decrypted) return { streams: [] };
        const parsed = JSON.parse(decrypted);
        const rawStreams = Array.isArray(parsed?.streamUrls) ? parsed.streamUrls : (Array.isArray(parsed) ? parsed : []);

        const streams = [];
        for (const item of rawStreams) {
            const rawLink = String(item?.link || item?.webLink || '').trim();
            if (!rawLink.startsWith('http')) continue;

            const pipeIdx = rawLink.indexOf('|');
            const cleanUrl = (pipeIdx !== -1 ? rawLink.slice(0, pipeIdx) : rawLink).replace(/\?$/, '').trim();
            if (cleanUrl.includes('tencent-cdn.tapmad.com')) continue; // 403 geo-blocked on cloud/mobile
            const paramStr = pipeIdx !== -1 ? rawLink.slice(pipeIdx + 1) : '';

            const clearkey = parseClearKeyPairs(item.api, paramStr);
            const hasCookie = /cookie=/i.test(paramStr);
            const refM = paramStr.match(/referer=([^&]+)/i);
            const uaM = paramStr.match(/user-agent=([^&]+)/i);
            const cookieM = paramStr.match(/cookie=([^&]+)/i);
            const ref = refM ? decodeURIComponent(refM[1]).trim() : '';
            const ua = uaM ? decodeURIComponent(uaM[1]).trim() : '';
            const cookieVal = cookieM ? decodeURIComponent(cookieM[1]).trim() : '';
            const streamHeaders = {};
            if (ref) streamHeaders['Referer'] = ref;
            if (ua) streamHeaders['User-Agent'] = ua;
            if (cookieVal) streamHeaders['Cookie'] = cookieVal;

            const isMpd = cleanUrl.toLowerCase().includes('.mpd');
            const isM3u8 = cleanUrl.toLowerCase().includes('.m3u8');
            const isHttpInsecure = cleanUrl.startsWith('http://');
            const isDirectCorsDash = isMpd && Boolean(clearkey) && !hasCookie && !isHttpInsecure && (
                cleanUrl.includes('aiv-cdn.net') ||
                cleanUrl.includes('pv-cdn.net') ||
                cleanUrl.includes('dishhome.com.np') ||
                !ref
            );

            let finalUrl = cleanUrl;
            if (isM3u8 && (ref || ua || isHttpInsecure) && host) {
                finalUrl = wrapLiveChannelUrl(cleanUrl, host, ref, ua, true);
            }

            const label = String(item.title || 'Live HD').trim();
            streams.push({
                name: isDirectCorsDash
                    ? `⚡ [In-App 1080p] ${label}`
                    : (isM3u8 ? `⚡ [In-App HLS] ${label}` : `📺 [Shaka / VLC] ${label}`),
                title: `${label}${clearkey ? ' • ClearKey 1080p (Cricify)' : ' • Live HLS (Cricify)'}`,
                url: finalUrl,
                mpdUrl: isMpd ? cleanUrl : undefined,
                clearkey: clearkey || undefined,
                headers: Object.keys(streamHeaders).length > 0 ? streamHeaders : undefined,
                isWebPlayable: isDirectCorsDash || (isM3u8 && !hasCookie),
                behaviorHints: { notWebReady: hasCookie },
                _rawProbeUrl: cleanUrl,
                _rank: isDirectCorsDash ? 1 : (isM3u8 && !hasCookie ? 2 : 3)
            });
        }

        // Attach verified iPhone / Mobile-native HLS (.m3u8) cricket mirror so iOS Safari plays immediately
        const isCricketEvent = /india|sri-lanka|pakistan|australia|england|south-africa|bangladesh|new-zealand|west-indies|cricket|asia-cup|t20|ipl|ilt|bbl|psl|odi|test|star-sports|willow|astro|dd-sports/i.test(cleanSlug);
        if (isCricketEvent && !streams.some(s => s.url && s.url.includes('cdn.pishow.tv/ott/live/1161'))) {
            streams.push({
                name: '📱 [iPhone & Mobile HLS] DD Sports HD',
                title: 'DD Sports HD • Pure HTTPS Native HLS (iPhone / iPad / TV)',
                url: 'https://cdn.pishow.tv/ott/live/1161/master.m3u8',
                isWebPlayable: true,
                behaviorHints: { notWebReady: false },
                _rawProbeUrl: 'https://cdn.pishow.tv/ott/live/1161/master.m3u8',
                _rank: 2.5
            });
        }

        streams.sort((a, b) => (a._rank || 9) - (b._rank || 9));
        await rankLiveStreamsByHealth(streams);
        const cleanStreams = streams.map(({ _rank, _rawProbeUrl, _healthy, ...rest }) => rest);
        if (cleanStreams.length > 0) {
            if (cricifyStreamCache.size > 150) {
                const firstK = cricifyStreamCache.keys().next().value;
                if (firstK) cricifyStreamCache.delete(firstK);
            }
            cricifyStreamCache.set(cleanSlug, { ts: Date.now(), streams: cleanStreams });
        }
        return { streams: cleanStreams };
    } catch (e) {
        console.error(`Cricify stream error (${cleanSlug}):`, e.message);
        return { streams: [] };
    }
}

// ============================================================================
// ⚡ NATIVE SKTECH LIVE SPORTS ENGINE (Firebase Remote Config + SKLiveCryptoUtils)
// Auto-rotates api_url every 6h; live events (3m cache) + Sports World 24/7 (5m cache)
// ============================================================================
const SKTECH_FRC_URL = 'https://firebaseremoteconfig.googleapis.com/v1/projects/330162934410/namespaces/firebase:fetch';
const SKTECH_FRC_API_KEY = 'AIzaSyClGjK1EBL-ZLbCoep1z5QSmwMyHshimSk';
const SKTECH_FRC_APP_ID = '1:330162934410:android:0d81c4732e3d206d6cd373';
const SKTECH_SUB_TABLE = '\x00\x01\x02\x03\x04\x05\x06\x07\x08\t\n\x0b\x0c\r\x0e\x0f\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1a\x1b\x1c\x1d\x1e\x1f !"#$%&\'()*+,-./0123456789:;<=>?@EGMNKABUVCDYHLIFPOZQSRWTXJ[\\]^_`egmnkabuvcdyhlifpozqsrwtxj{|}~\x7f';
const SKTECH_AES_KEYS = [
    [Buffer.from('l2l5kB7xC5qP1rK1'), Buffer.from('p1K5nP7uB8hH1l19')],
    [Buffer.from('V9LQR42pNKc7smaX'), Buffer.from('d2WT1lR4ckEvUsdk')],
    [Buffer.from('I=4dkwPiOuROD+pD'), Buffer.from('ST00ZGt3UGlPdVJP')]
];

let cachedSktechBaseUrl = 'https://dk5558.pages.dev';
let lastSktechBaseUrlFetch = 0;
let cachedSktechEvents = null;
let lastSktechEventsFetch = 0;
let cachedSktechSports = null;
let lastSktechSportsFetch = 0;
const sktechStreamCache = new Map();

function transformSktechChars(str) {
    let out = '';
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        out += c < SKTECH_SUB_TABLE.length ? SKTECH_SUB_TABLE[c] : str[i];
    }
    return out;
}

function decryptSktechPayload(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) return trimmed;

    try {
        const substituted = transformSktechChars(trimmed);
        const unwrapped = Buffer.from(substituted, 'base64').toString('utf8');
        const reversed = unwrapped.split('').reverse().join('');
        const candidates = [reversed, unwrapped, substituted, trimmed];

        for (const cand of candidates) {
            const cleanCand = cand.replace(/^BA@GBA@GBA@GBA@G/, '').trim();
            if (!cleanCand) continue;
            for (const [keyBuf, ivBuf] of SKTECH_AES_KEYS) {
                try {
                    const dec = crypto.createDecipheriv('aes-128-cbc', keyBuf, ivBuf);
                    const out = dec.update(cleanCand, 'base64', 'utf8') + dec.final('utf8');
                    const t = out.trim();
                    if (t.startsWith('[') || t.startsWith('{')) return t;
                } catch (e) {}
            }
        }
    } catch (e) {}
    return null;
}

function encodeSktechPathId(linkPath) {
    return `native:sktech:${Buffer.from(String(linkPath || ''), 'utf8').toString('base64url')}`;
}

function decodeSktechPathId(rawId) {
    const token = String(rawId || '').replace(/^native:sktech:/, '').replace(/\.json$/i, '').trim();
    if (!token) return '';
    try {
        return Buffer.from(token, 'base64url').toString('utf8').trim();
    } catch (e) {
        return '';
    }
}

async function getSktechBaseUrl() {
    const now = Date.now();
    if (cachedSktechBaseUrl && (now - lastSktechBaseUrlFetch < 21600000)) { // 6h cache
        return cachedSktechBaseUrl;
    }
    try {
        const resp = await postJsonRaw(SKTECH_FRC_URL, {
            appInstanceId: crypto.randomBytes(11).toString('hex'),
            appInstanceIdToken: '',
            appId: SKTECH_FRC_APP_ID,
            countryCode: 'US',
            languageCode: 'en-US',
            platformVersion: '30',
            packageName: 'com.live.sktechtv',
            sdkVersion: '22.0.0'
        }, {
            'Accept': 'application/json',
            'X-Android-Package': 'com.live.sktechtv',
            'X-Goog-Api-Key': SKTECH_FRC_API_KEY,
            'X-Google-GFE-Can-Retry': 'yes'
        }, 8000);
        const liveUrl = (resp?.entries?.api_url || '').trim().replace(/\/+$/, '');
        if (liveUrl.startsWith('https://')) {
            cachedSktechBaseUrl = liveUrl;
            lastSktechBaseUrlFetch = now;
        }
    } catch (e) {}
    return cachedSktechBaseUrl;
}

function parseSktechUtcTimestamp(dateStr, timeStr) {
    if (!dateStr || !timeStr) return null;
    const dm = String(dateStr).trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    const tm = String(timeStr).trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!dm || !tm) return null;
    return Date.UTC(Number(dm[3]), Number(dm[2]) - 1, Number(dm[1]), Number(tm[1]), Number(tm[2]), Number(tm[3] || 0));
}

async function getSktechLiveEvents() {
    const now = Date.now();
    if (cachedSktechEvents && (now - lastSktechEventsFetch < 180000)) { // 3 mins cache
        return cachedSktechEvents;
    }
    try {
        const base = await getSktechBaseUrl();
        const raw = await fetchTextSimple(`${base}/events.txt`, 9000);
        const decrypted = decryptSktechPayload(raw);
        if (!decrypted) return cachedSktechEvents || [];
        const parsed = JSON.parse(decrypted);
        const rawList = Array.isArray(parsed) ? parsed : [];

        const mapped = [];
        for (const wrap of rawList) {
            let ev = wrap;
            if (wrap && typeof wrap.event === 'string') {
                try { ev = JSON.parse(wrap.event); } catch (e) { continue; }
            } else if (wrap && wrap.event && typeof wrap.event === 'object') {
                ev = wrap.event;
            }
            if (!ev || ev.visible === false || !ev.links) continue;

            const teamA = String(ev.teamAName || '').trim();
            const teamB = String(ev.teamBName || '').trim();
            const evName = String(ev.eventName || '').trim();
            const cat = String(ev.category || 'Sports').trim();
            const title = (teamA && teamB && teamA.toLowerCase() !== teamB.toLowerCase())
                ? `${teamA} vs ${teamB}`
                : (evName || teamA || 'Live Match');
            const isCricket = /cricket|india|sri lanka|australia|england|pakistan|south africa|bangladesh|new zealand|west indies|t20|odi|test|asia cup|ipl|ilt|bbl|big bash|psl|trophy/i.test(`${title} ${evName} ${cat}`);
            const isIndia = /\bindia\b/i.test(`${title} ${evName}`);

            const startTs = parseSktechUtcTimestamp(ev.date, ev.time);
            const endTs = parseSktechUtcTimestamp(ev.end_date || ev.date, ev.end_time);
            const isUpcoming = startTs && (now < startTs - 1800000); // > 30 mins before start
            const isEnded = endTs && (now > endTs + 7200000); // > 2h past end
            if (isEnded) continue;

            const rawLogo = ev.eventLogo || ev.teamAFlag || ev.teamBFlag || '';
            const poster = rawLogo ? rawLogo.replace(/^http:\/\//i, 'https://') : BRAND_LOGO;
            const linkCount = Array.isArray(ev.link_names) ? ev.link_names.length : 0;

            mapped.push({
                id: encodeSktechPathId(ev.links),
                type: 'tv',
                name: `${isUpcoming ? '🔜 UPCOMING: ' : '🔴 LIVE: '}${title}${evName && !title.toLowerCase().includes(evName.toLowerCase()) ? ` (${evName})` : ''}`,
                poster,
                logo: poster,
                cat: isCricket ? 'CRICKET' : cat.toUpperCase(),
                source: 'sktech',
                startTimeUtc: startTs || null,
                endTimeUtc: endTs || null,
                description: `${isCricket ? '🏏' : '🏆'} ${evName || cat} • ${linkCount || 'Multi'} Live HD Servers (SKTech)`,
                _priority: (isIndia ? 6 : 0) + (ev.isHot ? 3 : 0) + (!isUpcoming ? 2 : 0) + (isCricket ? 2 : 0) + (linkCount >= 3 ? 1 : 0)
            });
        }

        mapped.sort((a, b) => (b._priority || 0) - (a._priority || 0));
        const cleanList = mapped.map(({ _priority, ...rest }) => rest);
        if (cleanList.length > 0) {
            cachedSktechEvents = cleanList;
            lastSktechEventsFetch = now;
        }
        return cleanList.length > 0 ? cleanList : (cachedSktechEvents || []);
    } catch (e) {
        console.error('SKTech live events error:', e.message);
        return cachedSktechEvents || [];
    }
}

async function getSktechSportsChannels() {
    const now = Date.now();
    if (cachedSktechSports && (now - lastSktechSportsFetch < 300000)) { // 5 mins cache
        return cachedSktechSports;
    }
    try {
        const base = await getSktechBaseUrl();
        const catRaw = await fetchTextSimple(`${base}/categories.txt`, 9000);
        const catDec = decryptSktechPayload(catRaw);
        if (!catDec) return cachedSktechSports || [];
        const rawCats = JSON.parse(catDec);
        const cats = rawCats.map(w => {
            if (w && typeof w.cat === 'string') {
                try { return JSON.parse(w.cat); } catch (e) { return null; }
            }
            return w?.cat || w;
        }).filter(Boolean);

        const sportsCat = cats.find(c => c.visible !== false && c.type === 'custom' && /sport/i.test(c.name || ''))
            || { api: 'channels/U1BPUlRTIFdPUkxEMTc2ODY5OTM1MTk5OQ.txt' };
        const sportsUrl = sportsCat.api.startsWith('http') ? sportsCat.api : `${base}/${sportsCat.api.replace(/^\/+/, '')}`;
        const swRaw = await fetchTextSimple(sportsUrl, 9000);
        const swDec = decryptSktechPayload(swRaw);
        if (!swDec) return cachedSktechSports || [];
        const swArr = JSON.parse(swDec);

        const mapped = [];
        const seenPath = new Set();
        for (const wrap of swArr) {
            let ch = wrap;
            if (wrap && typeof wrap.channel === 'string') {
                try { ch = JSON.parse(wrap.channel); } catch (e) { continue; }
            } else if (wrap && wrap.channel && typeof wrap.channel === 'object') {
                ch = wrap.channel;
            }
            if (!ch || ch.visible === false || !ch.links || seenPath.has(ch.links)) continue;
            seenPath.add(ch.links);

            const name = String(ch.name || 'Sports Channel').trim();
            const isTopCricket = /willow|star sports|astro cricket|fox cricket|sky sport|sony sports|supersport|a sports|ptv sports|dd sports|cricket gold|\bt sports\b/i.test(name);
            const isMajorSports = /tnt|espn|tsn|fox|cbs|bein|dazn|setanta|ziggo|movistar|tennis|wwe|ufc|nba|f1/i.test(name);
            const rawLogo = ch.logo || '';
            const poster = rawLogo ? rawLogo.replace(/^http:\/\//i, 'https://') : BRAND_LOGO;
            const linkCount = Array.isArray(ch.link_names) ? ch.link_names.length : 0;

            mapped.push({
                id: encodeSktechPathId(ch.links),
                type: 'tv',
                name: `🔴 LIVE: ${name}`,
                poster,
                logo: poster,
                cat: isTopCricket ? 'CRICKET' : 'SPORTS',
                source: 'sktech',
                description: `${isTopCricket ? '🏏' : '🌟'} SKTech Sports World • ${linkCount || 'Multi'} HD Feeds`,
                _priority: (isTopCricket ? 6 : 0) + (isMajorSports ? 2 : 0) + (linkCount >= 4 ? 1 : 0)
            });
        }

        mapped.sort((a, b) => (b._priority || 0) - (a._priority || 0));
        const cleanList = mapped.map(({ _priority, ...rest }) => rest);
        if (cleanList.length > 0) {
            cachedSktechSports = cleanList;
            lastSktechSportsFetch = now;
        }
        return cleanList.length > 0 ? cleanList : (cachedSktechSports || []);
    } catch (e) {
        console.error('SKTech Sports World error:', e.message);
        return cachedSktechSports || [];
    }
}

async function getSktechStreams(rawId, host = '') {
    const linkPath = decodeSktechPathId(rawId);
    if (!linkPath || linkPath.includes('..')) return { streams: [] };

    const cached = sktechStreamCache.get(linkPath);
    if (cached && (Date.now() - cached.ts < 120000)) { // 2 mins cache
        return { streams: cached.streams };
    }

    try {
        const base = await getSktechBaseUrl();
        const targetUrl = linkPath.startsWith('http') ? linkPath : `${base}/${linkPath.replace(/^\/+/, '')}`;
        const raw = await fetchTextSimple(targetUrl, 9000);
        const decrypted = decryptSktechPayload(raw);
        if (!decrypted) return { streams: [] };
        const parsed = JSON.parse(decrypted);
        const rawStreams = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.streamUrls) ? parsed.streamUrls : []);

        const streams = [];
        for (const item of rawStreams) {
            let rawLink = String(item?.link || '').trim();
            let inferredRef = '';

            // Headlessly extract direct .m3u8/.mpd embedded inside tokenApi query params (e.g. FOX CRICKET / Willow Cricbuzz) — ZERO iframes!
            if (!rawLink.startsWith('http') && item?.tokenApi) {
                try {
                    const tok = typeof item.tokenApi === 'string' ? JSON.parse(item.tokenApi) : item.tokenApi;
                    const apiStr = String(tok?.api || tok?.url || '').trim();
                    if (apiStr.startsWith('http')) {
                        const uObj = new URL(apiStr);
                        const embeddedUrl = uObj.searchParams.get('url') || uObj.searchParams.get('src') || '';
                        if (embeddedUrl && embeddedUrl.startsWith('http') && /\.(m3u8|mpd)(\?|$)/i.test(embeddedUrl)) {
                            rawLink = embeddedUrl;
                            inferredRef = `${uObj.protocol}//${uObj.host}/`;
                        }
                    }
                } catch (e) {}
            }

            if (!rawLink.startsWith('http')) continue;

            const pipeIdx = rawLink.indexOf('|');
            const cleanUrl = (pipeIdx !== -1 ? rawLink.slice(0, pipeIdx) : rawLink).replace(/\?$/, '').trim();
            if (cleanUrl.includes('tencent-cdn.tapmad.com')) continue;
            const paramStr = pipeIdx !== -1 ? rawLink.slice(pipeIdx + 1) : '';

            const clearkey = parseClearKeyPairs(item.api, paramStr);
            const hasCookie = /cookie=/i.test(paramStr);
            const refM = paramStr.match(/referer=([^&]+)/i);
            const uaM = paramStr.match(/user-agent=([^&]+)/i);
            const cookieM = paramStr.match(/cookie=([^&]+)/i);
            const ref = (refM ? decodeURIComponent(refM[1]).trim() : '') || inferredRef;
            const ua = uaM ? decodeURIComponent(uaM[1]).trim() : '';
            const cookieVal = cookieM ? decodeURIComponent(cookieM[1]).trim() : '';
            const streamHeaders = {};
            if (ref) streamHeaders['Referer'] = ref;
            if (ua) streamHeaders['User-Agent'] = ua;
            if (cookieVal) streamHeaders['Cookie'] = cookieVal;

            const isMpd = cleanUrl.toLowerCase().includes('.mpd');
            const isM3u8 = cleanUrl.toLowerCase().includes('.m3u8');
            const isHttpInsecure = cleanUrl.startsWith('http://');
            const isDirectCorsDash = isMpd && Boolean(clearkey) && !hasCookie && !isHttpInsecure && (
                cleanUrl.includes('aiv-cdn.net') ||
                cleanUrl.includes('pv-cdn.net') ||
                cleanUrl.includes('dishhome.com.np') ||
                !ref
            );

            let finalUrl = cleanUrl;
            if (isM3u8 && (ref || ua || isHttpInsecure) && host) {
                finalUrl = wrapLiveChannelUrl(cleanUrl, host, ref, ua, true);
            }

            const label = String(item.name || item.title || 'SKTech HD').trim();
            streams.push({
                name: isDirectCorsDash
                    ? `⚡ [In-App 1080p] ${label}`
                    : (isM3u8 ? `⚡ [In-App HLS] ${label}` : `📺 [Shaka / VLC] ${label}`),
                title: `${label}${clearkey ? ' • ClearKey 1080p (SKTech)' : ' • Live HLS (SKTech)'}`,
                url: finalUrl,
                mpdUrl: isMpd ? cleanUrl : undefined,
                clearkey: clearkey || undefined,
                headers: Object.keys(streamHeaders).length > 0 ? streamHeaders : undefined,
                isWebPlayable: isDirectCorsDash || (isM3u8 && !hasCookie),
                behaviorHints: { notWebReady: hasCookie },
                _rawProbeUrl: cleanUrl,
                _rank: isDirectCorsDash ? 1 : (isM3u8 && !hasCookie ? 2 : 3)
            });
        }

        // Attach verified iPhone / Mobile-native HLS (.m3u8) cricket mirror for cricket events without an existing HLS option
        const joinedLabels = streams.map(s => s.title || '').join(' ');
        const isCricketLike = /willow|hindi|star sports|fancode|t sports|cricket|astro|dd sports/i.test(joinedLabels);
        if (isCricketLike && !streams.some(s => s.url && s.url.includes('cdn.pishow.tv/ott/live/1161'))) {
            streams.push({
                name: '📱 [iPhone & Mobile HLS] DD Sports HD',
                title: 'DD Sports HD • Pure HTTPS Native HLS (iPhone / iPad / TV)',
                url: 'https://cdn.pishow.tv/ott/live/1161/master.m3u8',
                isWebPlayable: true,
                behaviorHints: { notWebReady: false },
                _rawProbeUrl: 'https://cdn.pishow.tv/ott/live/1161/master.m3u8',
                _rank: 2.5
            });
        }

        streams.sort((a, b) => (a._rank || 9) - (b._rank || 9));
        await rankLiveStreamsByHealth(streams);
        const cleanStreams = streams.map(({ _rank, _rawProbeUrl, _healthy, ...rest }) => rest);
        if (cleanStreams.length > 0) {
            if (sktechStreamCache.size > 150) {
                const firstK = sktechStreamCache.keys().next().value;
                if (firstK) sktechStreamCache.delete(firstK);
            }
            sktechStreamCache.set(linkPath, { ts: Date.now(), streams: cleanStreams });
        }
        return { streams: cleanStreams };
    } catch (e) {
        console.error(`SKTech stream error (${linkPath}):`, e.message);
        return { streams: [] };
    }
}

async function getNativeSportsCatalog(host = '', sourceFilter = 'all') {
    const results = [];
    const seen = new Set();
    const pushItem = (item) => {
        if (!item || !item.id || seen.has(item.id)) return;
        seen.add(item.id);
        results.push(item);
    };
    try {
        const withTimeout = (p, ms, fb) => Promise.race([p.catch(() => fb), new Promise(r => setTimeout(() => r(fb), ms))]);

        if (sourceFilter === 'cricify_live') {
            const list = await withTimeout(getCricifyLiveEvents(), 9000, cachedCricifyEvents || []);
            list.forEach(pushItem);
            return results;
        }
        if (sourceFilter === 'cricify_sports') {
            const list = await withTimeout(getCricifySportsChannels(), 9000, cachedCricifySports || []);
            list.forEach(pushItem);
            return results;
        }
        if (sourceFilter === 'cricify') {
            const [events, channels] = await Promise.all([
                withTimeout(getCricifyLiveEvents(), 9000, cachedCricifyEvents || []),
                withTimeout(getCricifySportsChannels(), 9000, cachedCricifySports || [])
            ]);
            events.forEach(pushItem);
            channels.forEach(pushItem);
            return results;
        }
        if (sourceFilter === 'sktech_live') {
            const list = await withTimeout(getSktechLiveEvents(), 9000, cachedSktechEvents || []);
            list.forEach(pushItem);
            return results;
        }
        if (sourceFilter === 'sktech_sports') {
            const list = await withTimeout(getSktechSportsChannels(), 9000, cachedSktechSports || []);
            list.forEach(pushItem);
            return results;
        }
        if (sourceFilter === 'sktech') {
            const [events, channels] = await Promise.all([
                withTimeout(getSktechLiveEvents(), 9000, cachedSktechEvents || []),
                withTimeout(getSktechSportsChannels(), 9000, cachedSktechSports || [])
            ]);
            events.forEach(pushItem);
            channels.forEach(pushItem);
            return results;
        }

        // Unified 'all' Sports Arena: run SKTech + Cricify + IPTV engines IN PARALLEL
        const [sktechEvents, cricifyEvents, cricifySports, sktechSports, spChannels] = await Promise.all([
            withTimeout(getSktechLiveEvents(), 8500, cachedSktechEvents || []),
            withTimeout(getCricifyLiveEvents(), 8500, cachedCricifyEvents || []),
            withTimeout(getCricifySportsChannels(), 8500, cachedCricifySports || []),
            withTimeout(getSktechSportsChannels(), 8500, cachedSktechSports || []),
            withTimeout(getNativeIptvSportsChannels(), 7500, cachedIptvSports || [])
        ]);

        // 0. Live Match Events (SKTech + Cricify — India, Cricket, BBL, WWE, UFC)
        sktechEvents.forEach(pushItem);
        cricifyEvents.forEach(pushItem);

        // 1. Cricify 24/7 Sports Channels (Star Sports, Willow, Astro Cricket, Fox Cricket, Sky, Sony, TNT)
        cricifySports.forEach(pushItem);

        // 2. SKTech Sports World 24/7 Channels (99+ Global HD Sports Channels)
        sktechSports.forEach(pushItem);

        // 3. Curated 24/7 Cricket & International Sports Broadcasters
        const topCricketBroadcasters = NATIVE_LIVE_CHANNELS.filter(c => c.cat === 'SPORTS');
        for (const ch of topCricketBroadcasters) {
            const spId = `native:iptv:top_${ch.id.replace('native:tv:', '')}`;
            const entry = {
                id: spId,
                type: 'tv',
                name: ch.name,
                poster: ch.logo || BRAND_LOGO,
                logo: ch.logo || BRAND_LOGO,
                cat: 'CRICKET',
                url: ch.url,
                needsProxy: false
            };
            nativeIptvStreamMap.set(spId, entry);
            pushItem({
                ...entry,
                url: wrapLiveChannelUrl(entry.url, host, '', '', false),
                name: `🔴 LIVE: ${ch.name}`,
                description: `🏏 24/7 Live Cricket Broadcaster • ${ch.quality || '1080p HD'}`
            });
        }

        // 4. Verified Global Sports Channels (iptv-org)
        if (Array.isArray(spChannels)) {
            for (const ch of spChannels) {
                pushItem({
                    ...ch,
                    url: wrapLiveChannelUrl(ch.url, host, ch.referer, ch.ua, ch.needsProxy),
                    name: `🔴 LIVE: ${ch.name}`,
                    description: `🏆 Verified Live Sports HLS • ${ch.name}`
                });
            }
        }
    } catch (e) {
        console.error('Error fetching native verified sports catalog:', e.message);
    }
    return results;
}

async function getNativeSportsStream(matchId) {
    try {
        const raw = await fetchJson(FANCODE_API_URL);
        const matches = raw.matches || raw.liveMatches || [];
        const match = matches.find(m => String(m.match_id) === String(matchId));
        if (!match) return { streams: [] };

        const streams = [];
        const primaryUrl = match.STREAMING_CDN?.Primary_Playback_URL || match.STREAMING_CDN?.fancode_cdn;
        if (primaryUrl && primaryUrl.startsWith('http')) {
            streams.push({
                name: `⚡ [Web Play] Live Stream (Adaptive 1080p)`,
                title: `${match.title} - Official Master Stream`,
                url: primaryUrl,
                isWebPlayable: true
            });
        }

        if (Array.isArray(match.auto_streams)) {
            match.auto_streams.forEach(as => {
                const lines = (as.auto || '').split('\n');
                let curRes = 'HD';
                lines.forEach(l => {
                    if (l.includes('RESOLUTION=')) {
                        const m = l.match(/RESOLUTION=\d+x(\d+)/);
                        if (m && m[1]) curRes = `${m[1]}p`;
                    } else if (l.startsWith('http')) {
                        streams.push({
                            name: `⚡ [Web Play] ${curRes} Stream`,
                            title: `${match.title} (${curRes})`,
                            url: l.trim(),
                            isWebPlayable: true
                        });
                    }
                });
            });
        }
        return { streams };
    } catch(err) {
        console.error('Error resolving native sports stream:', err.message);
        return { streams: [] };
    }
}

// 💎 Native In-House Scraper: HDHub4u 4K & 1080p Direct Extractor (Zero Bridge Dependency)
let cachedHDHubCatalog = null;
let lastHDHubCatalogFetch = 0;

function unpackDeanEdwards(packed) {
    const match = packed.match(new RegExp("}\\s*\\('([\\s\\S]*?)',\\s*(\\d+),\\s*(\\d+),\\s*'([\\s\\S]*?)'\\.split\\('\\|'\\)"));
    if (!match) return null;
    let [_, p, a, c, k] = match;
    a = parseInt(a, 10);
    c = parseInt(c, 10);
    const keywords = k.split('|');

    function base36(n, b) {
        const chars = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
        if (n === 0) return '0';
        let res = '';
        while (n > 0) {
            res = chars[n % b] + res;
            n = Math.floor(n / b);
        }
        return res;
    }

    const dict = {};
    for (let i = 0; i < c; i++) {
        const key = base36(i, a);
        dict[key] = (keywords[i] !== undefined && keywords[i] !== '') ? keywords[i] : key;
    }

    return p.replace(/\b\w+\b/g, (token) => {
        return dict.hasOwnProperty(token) ? dict[token] : token;
    });
}


// ============================================================================
// 🏰 NATIVE IN-HOUSE CASTLE CINEMA & WEB SERIES SCRAPER (Zero CNCVerse Dependency)
// Direct AES-128-CBC client for api.hlowb.com (Device Registration + v2.0.7 + Full HLS)
// ============================================================================
const CASTLE_API_BASE = 'https://api.hlowb.com';
const CASTLE_KEY_SUFFIX = 'T!BgJB';
const CASTLE_APK_SIGN = 'ED0955EB04E67A1D9F3305B95454FED485261475';
const CASTLE_REPORT_KEY = 'hecQmcWkufMbEsBf';

let cachedCastleAesKey = null;
let lastCastleKeyFetch = 0;
let cachedCastleDeviceId = crypto.randomUUID();
let cachedCastleGuid = null;
let lastCastleGuidFetch = 0;
let cachedCastleCatalog = null;
let lastCastleCatalogFetch = 0;

function castleHttpRequest(method, apiPath, bodyStr = null, timeoutMs = 12000, extraHeaders = null) {
    return new Promise((resolve, reject) => {
        const headers = {
            'User-Agent': 'okhttp/4.9.3',
            'Accept': 'application/json',
            ...(extraHeaders || {})
        };
        if (bodyStr) {
            headers['Content-Type'] = 'application/json; charset=utf-8';
            headers['Content-Length'] = Buffer.byteLength(bodyStr);
        }
        const req = https.request(`${CASTLE_API_BASE}${apiPath}`, { method, headers, timeout: timeoutMs }, (res) => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => resolve({ status: res.statusCode, body: data }));
        });
        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error(`Castle API timeout on ${apiPath}`));
        });
        if (bodyStr) req.write(bodyStr);
        req.end();
    });
}

function buildCastleDeviceHeaders(guid) {
    return {
        'version': '2.1.5',
        'versionCode': '166',
        'clientType': '1',
        'deviceId': cachedCastleDeviceId,
        'guid': guid,
        'channel': 'IndiaA',
        'timestamp': String(Date.now()),
        'nonce': crypto.randomUUID().replace(/-/g, '')
    };
}

function encryptCastleReport(jsonStr) {
    const key = Buffer.from(CASTLE_REPORT_KEY, 'utf8');
    const cipher = crypto.createCipheriv('aes-128-cbc', key, key);
    return Buffer.concat([cipher.update(jsonStr, 'utf8'), cipher.final()]).toString('base64');
}

async function getCastleAesKey(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cachedCastleAesKey && (now - lastCastleKeyFetch < 900000)) {
        return cachedCastleAesKey;
    }
    const res = await castleHttpRequest('GET', '/v0.1/system/getSecurityKey/1?channel=IndiaA&clientType=1&lang=en-US', null, 10000);
    const parsed = JSON.parse(res.body);
    if (!parsed || !parsed.data) throw new Error('Castle getSecurityKey returned empty data');
    const raw = Buffer.concat([Buffer.from(parsed.data, 'base64'), Buffer.from(CASTLE_KEY_SUFFIX, 'ascii')]);
    cachedCastleAesKey = raw.length < 16 ? Buffer.concat([raw, Buffer.alloc(16 - raw.length)]) : raw.subarray(0, 16);
    lastCastleKeyFetch = now;
    return cachedCastleAesKey;
}

function decryptCastlePayload(bodyStr, key) {
    const trimmed = (bodyStr || '').trim();
    if (!trimmed) return null;
    let enc = trimmed;
    if (trimmed.startsWith('{')) {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed.data === 'string' && parsed.data.length > 16) {
            enc = parsed.data;
        } else {
            return parsed;
        }
    }
    const decipher = crypto.createDecipheriv('aes-128-cbc', key, key);
    let out = decipher.update(Buffer.from(enc, 'base64'));
    out = Buffer.concat([out, decipher.final()]).toString('utf8');
    // Preserve 64-bit Castle IDs (> Number.MAX_SAFE_INTEGER) as exact strings before JSON.parse
    const safeJson = out.replace(/("(?:id|movieId|redirectId|episodeId|languageId)"\s*:\s*)(\d{15,})/g, '$1"$2"');
    return JSON.parse(safeJson);
}

async function getCastleGuid(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cachedCastleGuid && (now - lastCastleGuidFetch < 3600000)) {
        return cachedCastleGuid;
    }
    if (forceRefresh) {
        cachedCastleDeviceId = crypto.randomUUID();
    }
    const transientGuid = crypto.randomUUID();
    const report = {
        apkChannel: 'IndiaA',
        apkPackageName: 'com.external.castle',
        apkSignSha1sn: CASTLE_APK_SIGN,
        apkVersionCode: '166',
        apkVersionName: '2.1.5',
        cid: '',
        customDeviceId: cachedCastleDeviceId,
        deviceBrand: 'google',
        deviceName: 'Pixel 7',
        deviceType: '1',
        guid: transientGuid,
        localeIso3Country: 'IND',
        localeIso3Language: 'eng',
        mockLocation: false,
        networkCountryIso: 'in',
        networkMcc: '405',
        networkOperatorCode: '405870',
        networkOperatorName: 'Airtel',
        osName: 'Android',
        osVersion: '13',
        proxy: false,
        root: false,
        simCountryIso: 'in',
        simOperatorName: 'Airtel',
        simulator: false,
        timeZoneId: 'Asia/Kolkata',
        usbDebug: false,
        vpn: false
    };
    const wrapped = JSON.stringify({ val: encryptCastleReport(JSON.stringify(report)) });
    const key = await getCastleAesKey(false);
    const res = await castleHttpRequest(
        'POST',
        '/share-init/v1.8.7/init/ainit?clientType=1&packageName=com.external.castle&channel=IndiaA&lang=en-US',
        wrapped,
        12000,
        buildCastleDeviceHeaders(transientGuid)
    );
    const dec = decryptCastlePayload(res.body, key);
    const assigned = dec && dec.data && dec.data.guid;
    if (!assigned) throw new Error('Castle device registration returned no guid');
    cachedCastleGuid = assigned;
    lastCastleGuidFetch = now;
    return cachedCastleGuid;
}

async function castleApiCall(method, apiPath, bodyStr = null, extraHeaders = null) {
    let key = await getCastleAesKey(false);
    const res = await castleHttpRequest(method, apiPath, bodyStr, 12000, extraHeaders);
    try {
        return decryptCastlePayload(res.body, key);
    } catch (e) {
        // Retry once with a fresh security key in case key rotated
        key = await getCastleAesKey(true);
        const res2 = await castleHttpRequest(method, apiPath, bodyStr, 12000, extraHeaders);
        return decryptCastlePayload(res2.body, key);
    }
}

function probeCastleHlsAvailable(hlsUrl, timeoutMs = 5000) {
    return new Promise((resolve) => {
        try {
            const req = https.request(
                hlsUrl,
                {
                    method: 'GET',
                    headers: { 'User-Agent': 'okhttp/4.9.3', 'Range': 'bytes=0-80' },
                    timeout: timeoutMs
                },
                (res) => {
                    let chunk = '';
                    res.on('data', (c) => {
                        if (chunk.length < 120) chunk += c.toString('utf8');
                    });
                    res.on('end', () => {
                        resolve((res.statusCode === 200 || res.statusCode === 206) && chunk.includes('#EXTM3U'));
                    });
                }
            );
            req.on('error', () => resolve(false));
            req.on('timeout', () => {
                req.destroy();
                resolve(false);
            });
            req.end();
        } catch (_) {
            resolve(false);
        }
    });
}

async function expandCastleFullHlsUrls(rawVideoUrl) {
    if (!rawVideoUrl) return [];
    const m = rawVideoUrl.match(/https:\/\/img\d*\.([^/]+)\/(hls_mps|hls)\/([a-f0-9]+)\/[^/]+\/index(?:_preview2?)?_(\d+)\.m3u8/i);
    if (!m) return [];
    const [, domain, primaryPath, hash, trackNum] = m;
    const altPath = primaryPath === 'hls' ? 'hls_mps' : 'hls';
    const indexFile = `index_${trackNum}.m3u8`;
    const qualities = [
        { q: 1080, label: 'FHD 1080P' },
        { q: 720, label: 'HD 720P' },
        { q: 480, label: 'SD 480P' }
    ];

    const checks = await Promise.all(
        qualities.map(async ({ q, label }) => {
            for (const p of [primaryPath, altPath]) {
                const candidate = `https://img.${domain}/${p}/${hash}/${q}/${indexFile}`;
                if (await probeCastleHlsAvailable(candidate)) {
                    return { label, url: candidate };
                }
            }
            return null;
        })
    );
    return checks.filter(Boolean);
}

// ---------- Castle MPEG-TS Multi-Audio Proxy (0% Transcoding, Pure 188-byte TS PMT Filter) ----------
const CASTLE_AUDIO_STREAM_TYPES = new Set([0x03, 0x04, 0x0F, 0x11, 0x81, 0x87]);
const CASTLE_VIDEO_STREAM_TYPES = new Set([0x01, 0x02, 0x10, 0x1B, 0x24]);
const CASTLE_ISO_LANG_MAP = {
    hin: 'Hindi', tam: 'Tamil', tel: 'Telugu', kan: 'Kannada', mal: 'Malayalam',
    eng: 'English', ben: 'Bengali', mar: 'Marathi', guj: 'Gujarati', pan: 'Punjabi',
    urd: 'Urdu', ori: 'Odia', asm: 'Assamese', kor: 'Korean', jpn: 'Japanese',
    spa: 'Spanish', fre: 'French', fra: 'French', deu: 'German', ger: 'German',
    rus: 'Russian', chi: 'Chinese', zho: 'Chinese', ara: 'Arabic', por: 'Portuguese',
    ita: 'Italian', tur: 'Turkish', tha: 'Thai', ind: 'Indonesian', vie: 'Vietnamese'
};
const castleAudioTrackCache = new Map();

const MPEGTS_CRC32_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i << 24;
        for (let b = 0; b < 8; b++) {
            c = (c & 0x80000000) ? (((c << 1) ^ 0x04C11DB7) >>> 0) : ((c << 1) >>> 0);
        }
        tbl[i] = c >>> 0;
    }
    return tbl;
})();

function mpegtsCrc32(buf, start, end) {
    let crc = 0xFFFFFFFF;
    for (let i = start; i < end; i++) {
        crc = (((crc << 8) >>> 0) ^ MPEGTS_CRC32_TABLE[((crc >>> 24) ^ buf[i]) & 0xFF]) >>> 0;
    }
    return crc >>> 0;
}

function castleIsoToLabel(code, fallbackIdx) {
    const clean = String(code || '').toLowerCase().trim();
    if (CASTLE_ISO_LANG_MAP[clean]) return CASTLE_ISO_LANG_MAP[clean];
    if (clean && clean !== 'und') return clean.toUpperCase();
    return `Audio ${fallbackIdx + 1}`;
}

function castleFetchBuffer(targetUrl, extraHeaders = {}, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
        try {
            const parsed = new URL(targetUrl);
            const lib = parsed.protocol === 'http:' ? http : https;
            const agent = parsed.protocol === 'http:' ? KEEP_ALIVE_HTTP_AGENT : KEEP_ALIVE_HTTPS_AGENT;
            const req = lib.request(
                parsed,
                {
                    method: 'GET',
                    agent,
                    headers: { 'User-Agent': 'okhttp/4.9.3', ...extraHeaders },
                    timeout: timeoutMs
                },
                (res) => {
                    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                        const nextUrl = new URL(res.headers.location, parsed).toString();
                        res.resume();
                        return castleFetchBuffer(nextUrl, extraHeaders, timeoutMs).then(resolve).catch(reject);
                    }
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => {
                        let buf = Buffer.concat(chunks);
                        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
                        try {
                            if (enc.includes('br')) buf = zlib.brotliDecompressSync(buf);
                            else if (enc.includes('gzip')) buf = zlib.gunzipSync(buf);
                            else if (enc.includes('deflate')) buf = zlib.inflateSync(buf);
                        } catch (_) {}
                        resolve({ status: res.statusCode, headers: res.headers, buffer: buf });
                    });
                }
            );
            req.on('error', reject);
            req.on('timeout', () => {
                req.destroy();
                reject(new Error('Castle CDN fetch timeout'));
            });
            req.end();
        } catch (err) {
            reject(err);
        }
    });
}

function parseCastleTsStructure(tsBuf) {
    let pmtPid = null;
    const videoPids = new Set();
    const audioStreams = [];
    const seenAudio = new Set();
    const start = tsBuf.indexOf(0x47);
    if (start === -1) return { pmtPid: null, videoPids, audioStreams };

    for (let off = start; off + 188 <= tsBuf.length; off += 188) {
        if (tsBuf[off] !== 0x47) continue;
        const pusi = (tsBuf[off + 1] & 0x40) !== 0;
        const pid = ((tsBuf[off + 1] & 0x1F) << 8) | tsBuf[off + 2];
        const afc = (tsBuf[off + 3] >> 4) & 0x03;
        if (!pusi || (afc !== 1 && afc !== 3)) continue;
        let pos = off + 4;
        if (afc === 3) pos += 1 + tsBuf[off + 4];
        if (pos >= off + 188) continue;
        pos += 1 + tsBuf[pos]; // PSI pointer_field
        if (pos + 12 >= off + 188) continue;

        if (pid === 0 && pmtPid === null && tsBuf[pos] === 0x00) {
            const secLen = ((tsBuf[pos + 1] & 0x0F) << 8) | tsBuf[pos + 2];
            const secEnd = Math.min(off + 188, pos + 3 + secLen - 4);
            for (let p = pos + 8; p + 4 <= secEnd; p += 4) {
                const prog = (tsBuf[p] << 8) | tsBuf[p + 1];
                const epid = ((tsBuf[p + 2] & 0x1F) << 8) | tsBuf[p + 3];
                if (prog !== 0) {
                    pmtPid = epid;
                    break;
                }
            }
        } else if (pmtPid !== null && pid === pmtPid && tsBuf[pos] === 0x02) {
            const secLen = ((tsBuf[pos + 1] & 0x0F) << 8) | tsBuf[pos + 2];
            const progInfoLen = ((tsBuf[pos + 10] & 0x0F) << 8) | tsBuf[pos + 11];
            const secEnd = Math.min(off + 188, pos + 3 + secLen - 4);
            let p = pos + 12 + progInfoLen;
            while (p + 5 <= secEnd) {
                const stype = tsBuf[p];
                const epid = ((tsBuf[p + 1] & 0x1F) << 8) | tsBuf[p + 2];
                const esLen = ((tsBuf[p + 3] & 0x0F) << 8) | tsBuf[p + 4];
                if (CASTLE_VIDEO_STREAM_TYPES.has(stype)) {
                    videoPids.add(epid);
                } else if (CASTLE_AUDIO_STREAM_TYPES.has(stype) && !seenAudio.has(epid)) {
                    seenAudio.add(epid);
                    let iso = '';
                    let dp = p + 5;
                    const descEnd = Math.min(secEnd, p + 5 + esLen);
                    while (dp + 2 <= descEnd) {
                        const dtag = tsBuf[dp];
                        const dlen = tsBuf[dp + 1];
                        if (dtag === 0x0A && dlen >= 3 && dp + 5 <= descEnd) {
                            iso = tsBuf.subarray(dp + 2, dp + 5).toString('ascii').replace(/[^a-zA-Z]/g, '').toLowerCase();
                            break;
                        }
                        dp += 2 + dlen;
                    }
                    audioStreams.push({
                        pid: epid,
                        lang: iso || 'und',
                        name: castleIsoToLabel(iso, audioStreams.length)
                    });
                }
                p += 5 + esLen;
            }
            break;
        }
    }
    return { pmtPid, videoPids, audioStreams };
}

function rewriteCastlePmtPacket(pkt, mode, keepAudioPid, allAudioPids, videoPids) {
    const pusi = (pkt[1] & 0x40) !== 0;
    const afc = (pkt[3] >> 4) & 0x03;
    if (!pusi || (afc !== 1 && afc !== 3)) return pkt;
    let payloadStart = 4;
    if (afc === 3) payloadStart += 1 + pkt[4];
    if (payloadStart >= 188) return pkt;
    const ptr = pkt[payloadStart];
    const secStart = payloadStart + 1 + ptr;
    if (secStart + 12 >= 188 || pkt[secStart] !== 0x02) return pkt;

    const origSecLen = ((pkt[secStart + 1] & 0x0F) << 8) | pkt[secStart + 2];
    const progInfoLen = ((pkt[secStart + 10] & 0x0F) << 8) | pkt[secStart + 11];
    const origEnd = secStart + 3 + origSecLen - 4;
    if (origEnd > 184) return pkt;

    const esStart = secStart + 12 + progInfoLen;
    const keptEsChunks = [];
    let p = esStart;
    while (p + 5 <= origEnd) {
        const stype = pkt[p];
        const epid = ((pkt[p + 1] & 0x1F) << 8) | pkt[p + 2];
        const esLen = ((pkt[p + 3] & 0x0F) << 8) | pkt[p + 4];
        const entryEnd = p + 5 + esLen;
        if (entryEnd > origEnd) break;

        const isAudio = CASTLE_AUDIO_STREAM_TYPES.has(stype) || allAudioPids.has(epid);
        const isVideo = CASTLE_VIDEO_STREAM_TYPES.has(stype) || videoPids.has(epid);

        let keep = true;
        if (mode === 'mux') {
            keep = !isAudio || epid === keepAudioPid;
        } else if (mode === 'video') {
            keep = !isAudio;
        } else if (mode === 'audio') {
            keep = isAudio && epid === keepAudioPid;
        }
        if (keep) {
            keptEsChunks.push(pkt.subarray(p, entryEnd));
        }
        p = entryEnd;
    }

    const out = Buffer.alloc(188, 0xFF);
    pkt.copy(out, 0, 0, esStart);

    // In audio-only mode, point PCR_PID at the kept audio PID so players don't stall waiting for dropped video PCR
    if (mode === 'audio' && keepAudioPid > 0) {
        out[secStart + 8] = (out[secStart + 8] & 0xE0) | ((keepAudioPid >> 8) & 0x1F);
        out[secStart + 9] = keepAudioPid & 0xFF;
    }

    let writePos = esStart;
    for (const chunk of keptEsChunks) {
        chunk.copy(out, writePos);
        writePos += chunk.length;
    }

    const newSecLen = (writePos - (secStart + 3)) + 4;
    out[secStart + 1] = (out[secStart + 1] & 0xF0) | ((newSecLen >> 8) & 0x0F);
    out[secStart + 2] = newSecLen & 0xFF;

    const crc = mpegtsCrc32(out, secStart, writePos);
    out[writePos] = (crc >>> 24) & 0xFF;
    out[writePos + 1] = (crc >>> 16) & 0xFF;
    out[writePos + 2] = (crc >>> 8) & 0xFF;
    out[writePos + 3] = crc & 0xFF;
    return out;
}

function filterCastleTsBuffer(tsBuf, mode, keepAudioPid) {
    const struct = parseCastleTsStructure(tsBuf);
    const { pmtPid, videoPids, audioStreams } = struct;
    if (pmtPid === null || audioStreams.length === 0) return tsBuf;

    const allAudioPids = new Set(audioStreams.map((a) => a.pid));
    const start = tsBuf.indexOf(0x47);
    if (start === -1) return tsBuf;

    const outChunks = [];
    for (let off = start; off + 188 <= tsBuf.length; off += 188) {
        if (tsBuf[off] !== 0x47) continue;
        const pid = ((tsBuf[off + 1] & 0x1F) << 8) | tsBuf[off + 2];
        if (pid === pmtPid) {
            outChunks.push(rewriteCastlePmtPacket(tsBuf.subarray(off, off + 188), mode, keepAudioPid, allAudioPids, videoPids));
            continue;
        }
        if (mode === 'mux') {
            if (allAudioPids.has(pid) && pid !== keepAudioPid) continue;
        } else if (mode === 'video') {
            if (allAudioPids.has(pid)) continue;
        } else if (mode === 'audio') {
            if (videoPids.has(pid) || (allAudioPids.has(pid) && pid !== keepAudioPid)) continue;
        }
        outChunks.push(tsBuf.subarray(off, off + 188));
    }
    return Buffer.concat(outChunks);
}

async function probeCastleAudioTracks(playlistUrl) {
    const cached = castleAudioTrackCache.get(playlistUrl);
    if (cached && (Date.now() - cached.ts < 3600000)) {
        return cached.data;
    }
    try {
        const plRes = await castleFetchBuffer(playlistUrl, {}, 8000);
        if (plRes.status !== 200) return [];
        const text = plRes.buffer.toString('utf8');
        if (!text.includes('#EXTM3U')) return [];
        const firstSeg = text
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => l && !l.startsWith('#'));
        if (!firstSeg) return [];
        const segUrl = new URL(firstSeg, playlistUrl).toString();
        const segRes = await castleFetchBuffer(segUrl, { Range: 'bytes=0-32767' }, 8000);
        if (segRes.status !== 200 && segRes.status !== 206) return [];
        const { audioStreams } = parseCastleTsStructure(segRes.buffer);
        if (castleAudioTrackCache.size > 400) {
            const firstKey = castleAudioTrackCache.keys().next().value;
            if (firstKey) castleAudioTrackCache.delete(firstKey);
        }
        castleAudioTrackCache.set(playlistUrl, { ts: Date.now(), data: audioStreams });
        return audioStreams;
    } catch (_) {
        return [];
    }
}

async function handleCastleAudioProxyRequest(req, res, pathname, parsedUrl, host) {
    const targetUrl = parsedUrl.query.url;
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
        res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        res.end('Missing or invalid url parameter');
        return;
    }
    const proto = (host && (host.includes('localhost') || host.includes('127.0.0.1'))) ? 'http' : 'https';
    const baseOrigin = host ? `${proto}://${host}` : '';

    try {
        // 1. Master HLS Playlist with #EXT-X-MEDIA audio renditions for native player Audio Picker
        if (pathname === '/proxy/castle/master.m3u8') {
            const qNum = parseInt(parsedUrl.query.q || '1080', 10) || 1080;
            const bw = qNum >= 1080 ? 3500000 : (qNum >= 720 ? 1800000 : 900000);
            const resStr = qNum >= 1080 ? '1920x1080' : (qNum >= 720 ? '1280x720' : '854x480');
            const tracks = await probeCastleAudioTracks(targetUrl);
            if (!tracks || tracks.length <= 1) {
                // Single track fallback: redirect to standard proxied playlist
                const directPl = await castleFetchBuffer(targetUrl, {}, 10000);
                res.writeHead(directPl.status, {
                    'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'public, max-age=60'
                });
                res.end(directPl.buffer);
                return;
            }
            const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];
            tracks.forEach((tr, idx) => {
                const isDef = idx === 0 ? 'YES' : 'NO';
                const audioUri = `${baseOrigin}/proxy/castle/playlist.m3u8?url=${encodeURIComponent(targetUrl)}&pid=${tr.pid}&mode=audio`;
                const safeName = tr.name.replace(/"/g, '');
                lines.push(
                    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="castle-audio",NAME="${safeName}",LANGUAGE="${tr.lang}",DEFAULT=${isDef},AUTOSELECT=YES,URI="${audioUri}"`
                );
            });
            const videoUri = `${baseOrigin}/proxy/castle/playlist.m3u8?url=${encodeURIComponent(targetUrl)}&pid=0&mode=video`;
            lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${bw},RESOLUTION=${resStr},AUDIO="castle-audio"`);
            lines.push(videoUri);

            res.writeHead(200, {
                'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'public, max-age=120'
            });
            res.end(lines.join('\n') + '\n');
            return;
        }

        // 2. Rewritten Media Playlist (mux = video+single audio PID, video = video only, audio = single audio PID)
        if (pathname === '/proxy/castle/playlist.m3u8') {
            const pid = parseInt(parsedUrl.query.pid || '0', 10) || 0;
            const mode = ['mux', 'video', 'audio'].includes(parsedUrl.query.mode) ? parsedUrl.query.mode : 'mux';
            const plRes = await castleFetchBuffer(targetUrl, {}, 12000);
            if (plRes.status !== 200) {
                res.writeHead(plRes.status || 502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                res.end('Upstream Castle playlist error');
                return;
            }
            const rawLines = plRes.buffer.toString('utf8').split(/\r?\n/);
            const rewritten = rawLines.map((line) => {
                const trimmed = line.trim();
                if (!trimmed) return line;
                if (trimmed.startsWith('#')) {
                    if (trimmed.includes('URI="')) {
                        return trimmed.replace(/URI="([^"]+)"/g, (_, u) => {
                            try {
                                const abs = new URL(u, targetUrl).toString();
                                return `URI="${baseOrigin}/proxy/stream/segment.ts?url=${encodeURIComponent(abs)}"`;
                            } catch (_) {
                                return `URI="${u}"`;
                            }
                        });
                    }
                    return line;
                }
                try {
                    const absSeg = new URL(trimmed, targetUrl).toString();
                    return `${baseOrigin}/proxy/castle/seg.ts?url=${encodeURIComponent(absSeg)}&pid=${pid}&mode=${mode}`;
                } catch (_) {
                    return line;
                }
            });

            res.writeHead(200, {
                'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'public, max-age=120'
            });
            res.end(rewritten.join('\n'));
            return;
        }

        // 3. MPEG-TS Segment Filter (drops unwanted audio/video PIDs & rewrites PMT with valid CRC-32)
        if (pathname === '/proxy/castle/seg.ts') {
            const pid = parseInt(parsedUrl.query.pid || '0', 10) || 0;
            const mode = ['mux', 'video', 'audio'].includes(parsedUrl.query.mode) ? parsedUrl.query.mode : 'mux';
            const segRes = await castleFetchBuffer(targetUrl, {}, 20000);
            if (segRes.status !== 200 && segRes.status !== 206) {
                res.writeHead(segRes.status || 502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                res.end('Upstream Castle segment error');
                return;
            }
            const filtered = filterCastleTsBuffer(segRes.buffer, mode, pid);
            res.writeHead(200, {
                'Content-Type': 'video/mp2t',
                'Content-Length': filtered.length,
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'public, max-age=300'
            });
            res.end(filtered);
            return;
        }

        res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        res.end('Unknown Castle proxy route');
    } catch (err) {
        if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            res.end(`Castle audio proxy error: ${err.message}`);
        }
    }
}

function parseCastleId(rawId) {
    if (!rawId) return null;
    if (rawId.startsWith('native:castle:')) {
        const rest = rawId.slice('native:castle:'.length);
        const parts = rest.split(':');
        return { movieId: parts[0], episodeId: parts[1] || null };
    }
    if (rawId.startsWith('cnc:Q2FzdGxlVFY')) {
        // Legacy format: cnc:<base64("CastleTV::https://api.hlowb.com/<movieId>")>[:<epId> or :<season>:<ep>]
        const segs = rawId.split(':');
        const b64 = segs[1] || '';
        try {
            const decoded = Buffer.from(b64, 'base64').toString('utf8');
            const m = decoded.match(/(\d{10,})/);
            if (m) {
                let episodeId = null;
                if (segs.length === 3 && /^\d{10,}$/.test(segs[2])) {
                    episodeId = segs[2];
                }
                return { movieId: m[1], episodeId };
            }
        } catch (e) {}
    }
    return null;
}

async function getNativeCastleCatalog(searchQuery = '', typeFilter = null) {
    const q = (searchQuery || '').trim();
    if (q) {
        try {
            const resp = await castleApiCall(
                'GET',
                `/film-api/v1.1.0/movie/searchByKeyword?channel=IndiaA&clientType=1&clientType=1&keyword=${encodeURIComponent(q)}&lang=en-US&mode=1&packageName=com.external.castle&page=1&size=30`
            );
            const rows = Array.isArray(resp?.data?.rows) ? resp.data.rows : [];
            const results = [];
            const seen = new Set();
            for (const item of rows) {
                const mid = String(item.id || item.redirectId || '');
                if (!mid || seen.has(mid) || !item.title) continue;
                seen.add(mid);
                const isSeries = item.movieType === 1 || (item.movieTypeName || '').toLowerCase().includes('tv');
                const itemType = isSeries ? 'series' : 'movie';
                if (typeFilter && typeFilter !== itemType) continue;
                const poster = item.coverVerticalImage || item.coverImage || item.coverHorizontalImage || '';
                results.push({
                    id: `native:castle:${mid}`,
                    name: item.title,
                    type: itemType,
                    poster,
                    background: item.coverHorizontalImage || poster,
                    imdbRating: item.score ? String(item.score) : '8.2',
                    description: `${item.title} • Castle TV In-App Web Play (No VLC Required)`,
                    cat: isSeries ? 'SERIES' : 'MOVIES',
                    isWebPlayable: true
                });
            }
            return results;
        } catch (err) {
            console.error('Native Castle search error:', err.message);
            return [];
        }
    }

    const now = Date.now();
    if (cachedCastleCatalog && (now - lastCastleCatalogFetch < 900000)) {
        return typeFilter ? cachedCastleCatalog.filter(m => m.type === typeFilter) : cachedCastleCatalog;
    }

    try {
        const pagePromises = [1, 2, 3, 4].map(page =>
            castleApiCall(
                'GET',
                `/film-api/v0.1/category/home?channel=IndiaA&clientType=1&clientType=1&lang=en-US&locationId=1001&mode=1&packageName=com.external.castle&page=${page}&size=17`
            ).catch(() => null)
        );
        const pages = await Promise.all(pagePromises);
        const items = [];
        const seen = new Set();

        for (const p of pages) {
            const rows = Array.isArray(p?.data?.rows) ? p.data.rows : [];
            for (const row of rows) {
                const rowName = (row.name || '').toLowerCase();
                if (rowName.includes('upcoming')) continue;
                const contents = Array.isArray(row.contents) ? row.contents : [];
                for (const c of contents) {
                    const mid = String(c.redirectId || c.id || '');
                    if (!mid || mid === '0' || seen.has(mid) || !c.title || !c.coverImage) continue;
                    seen.add(mid);
                    const isSeries = c.movieType === 1;
                    const langs = Array.isArray(c.languages) && c.languages.length ? ` [${c.languages.slice(0, 3).join(', ')}]` : '';
                    items.push({
                        id: `native:castle:${mid}`,
                        name: c.title,
                        type: isSeries ? 'series' : 'movie',
                        poster: c.coverImage,
                        background: c.coverImage,
                        imdbRating: c.score ? String(c.score) : '8.3',
                        description: `${c.title}${langs} • Castle TV In-App Web Play (No VLC Required)`,
                        cat: isSeries ? 'SERIES' : 'MOVIES',
                        isWebPlayable: true
                    });
                }
            }
        }

        if (items.length > 0) {
            cachedCastleCatalog = items;
            lastCastleCatalogFetch = now;
        }
        const finalItems = items.length > 0 ? items : (cachedCastleCatalog || []);
        return typeFilter ? finalItems.filter(m => m.type === typeFilter) : finalItems;
    } catch (err) {
        console.error('Native Castle catalog error:', err.message);
        const fallback = cachedCastleCatalog || [];
        return typeFilter ? fallback.filter(m => m.type === typeFilter) : fallback;
    }
}

const castleMetaCache = new Map();

async function getNativeCastleMeta(movieId, requestedType = 'movie') {
    const cacheKey = `${movieId}:${requestedType}`;
    const cached = castleMetaCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts < 2700000)) { // 45 mins TTL cache
        return cached.data;
    }
    try {
        const resp = await castleApiCall(
            'GET',
            `/film-api/v1.9.9/movie?channel=IndiaA&clientType=1&clientType=1&lang=en-US&movieId=${encodeURIComponent(movieId)}&packageName=com.external.castle`
        );
        const det = resp?.data;
        if (!det || !det.title) return null;

        const poster = det.coverVerticalImage || det.coverImage || det.coverHorizontalImage || '';
        const background = det.coverHorizontalImage || poster;
        const seasons = Array.isArray(det.seasons) ? det.seasons : [];
        const baseEpisodes = Array.isArray(det.episodes) ? det.episodes : [];
        const isSeries = det.movieType === 1 || seasons.length > 1 || baseEpisodes.length > 1;

        let videos = [];
        if (isSeries) {
            if (seasons.length > 1) {
                const seasonTasks = seasons.slice(0, 12).map(async (s) => {
                    const sMid = String(s.movieId || movieId);
                    const sNum = s.number || 1;
                    if (sMid === String(movieId)) {
                        return baseEpisodes.map((ep, idx) => ({
                            id: `native:castle:${sMid}:${ep.id}`,
                            title: ep.title || `Episode ${ep.number || idx + 1}`,
                            season: sNum,
                            episode: ep.number || idx + 1,
                            thumbnail: ep.coverImage || poster
                        }));
                    }
                    try {
                        const sResp = await castleApiCall(
                            'GET',
                            `/film-api/v1.9.9/movie?channel=IndiaA&clientType=1&clientType=1&lang=en-US&movieId=${encodeURIComponent(sMid)}&packageName=com.external.castle`
                        );
                        const sEps = Array.isArray(sResp?.data?.episodes) ? sResp.data.episodes : [];
                        return sEps.map((ep, idx) => ({
                            id: `native:castle:${sMid}:${ep.id}`,
                            title: ep.title || `Episode ${ep.number || idx + 1}`,
                            season: sNum,
                            episode: ep.number || idx + 1,
                            thumbnail: ep.coverImage || poster
                        }));
                    } catch (e) {
                        return [];
                    }
                });
                const seasonLists = await Promise.all(seasonTasks);
                videos = seasonLists.flat();
            } else {
                videos = baseEpisodes.map((ep, idx) => ({
                    id: `native:castle:${movieId}:${ep.id}`,
                    title: ep.title || `Episode ${ep.number || idx + 1}`,
                    season: 1,
                    episode: ep.number || idx + 1,
                    thumbnail: ep.coverImage || poster
                }));
            }
        }

        const metaObj = {
            id: `native:castle:${movieId}`,
            type: isSeries ? 'series' : (requestedType === 'other' ? 'movie' : requestedType),
            name: det.title,
            poster,
            background,
            imdbRating: det.score ? String(det.score) : '8.4',
            releaseInfo: det.publishTime ? String(new Date(Number(det.publishTime)).getFullYear()) : '',
            description: det.briefIntroduction || `${det.title} • Castle TV In-App Web Play`,
            genres: Array.isArray(det.tags) ? det.tags.map(t => t.name || t).filter(Boolean) : [],
            videos: videos.length > 0 ? videos : undefined
        };
        if (castleMetaCache.size > 300) {
            const firstKey = castleMetaCache.keys().next().value;
            if (firstKey) castleMetaCache.delete(firstKey);
        }
        castleMetaCache.set(cacheKey, { ts: Date.now(), data: metaObj });
        return metaObj;
    } catch (err) {
        console.error(`Native Castle meta error (${movieId}):`, err.message);
        return null;
    }
}

async function getNativeCastleStreams(movieId, episodeId = null, host = null) {
    try {
        const detResp = await castleApiCall(
            'GET',
            `/film-api/v1.9.9/movie?channel=IndiaA&clientType=1&clientType=1&lang=en-US&movieId=${encodeURIComponent(movieId)}&packageName=com.external.castle`
        );
        const det = detResp?.data;
        const episodes = Array.isArray(det?.episodes) ? det.episodes : [];
        let targetEp = episodeId ? episodes.find(e => String(e.id) === String(episodeId)) : episodes[0];
        if (!targetEp && episodes.length > 0) targetEp = episodes[0];

        const epId = String(episodeId || targetEp?.id || '');
        if (!epId) return { streams: [] };

        const epTitle = targetEp?.title || det?.title || 'Castle Stream';
        const tracks = Array.isArray(targetEp?.tracks) ? targetEp.tracks : [];
        const trackLangs = tracks.map(t => t.languageName).filter(Boolean);
        const langLabel = trackLangs.length > 0 ? trackLangs.join(' / ') : 'Multi-Audio';

        const baseSubs = Array.isArray(targetEp?.subtitles)
            ? targetEp.subtitles.filter(s => s && s.url).map((s, idx) => ({
                id: `castle-sub-${idx}`,
                lang: s.title || s.abbreviate || 'English',
                url: s.url
            }))
            : [];

        const callGetVideo2 = async (resCode, languageId, forceNewGuid = false) => {
            const guid = await getCastleGuid(forceNewGuid);
            const bodyObj = {
                mode: '1',
                appMarket: 'GuanWang',
                clientType: '1',
                woolUser: 'false',
                apkSignKey: CASTLE_APK_SIGN,
                androidVersion: '13',
                movieId: String(movieId),
                episodeId: epId,
                isNewUser: 'true',
                resolution: String(resCode),
                packageName: 'com.external.castle',
                channel: 'IndiaA'
            };
            if (languageId != null) bodyObj.languageId = String(languageId);
            const vResp = await castleApiCall(
                'POST',
                '/film-api/v2.0.7/movie/getVideo2?clientType=1&packageName=com.external.castle&channel=IndiaA&lang=en-US',
                JSON.stringify(bodyObj),
                buildCastleDeviceHeaders(guid)
            );
            return vResp?.data || null;
        };

        // Pick default track (and any tracks that have separate individual video streams)
        const hasIndividual = tracks.some(t => t && t.existIndividualVideo);
        const targetTracks = hasIndividual
            ? tracks.filter(t => t && t.languageId != null).slice(0, 4)
            : [tracks.find(t => t && t.isDefault) || tracks[0] || { languageId: null, languageName: null }];

        const seenUrls = new Set();
        const uniqueStreams = [];
        const proto = (host && (host.includes('localhost') || host.includes('127.0.0.1'))) ? 'http' : 'https';
        const baseOrigin = host ? `${proto}://${host}` : '';

        for (const tr of targetTracks) {
            const trLang = (hasIndividual && tr.languageName) ? tr.languageName : langLabel;
            let vData = null;
            for (const resCode of ['2', '3', '1']) {
                try {
                    let res = await callGetVideo2(resCode, tr.languageId ?? null, false);
                    if (res && res.inBlacklist) {
                        res = await callGetVideo2(resCode, tr.languageId ?? null, true);
                    }
                    if (res && !res.inBlacklist && !res.permissionDenied && res.videoUrl) {
                        vData = res;
                        break;
                    }
                } catch (_) {}
            }
            if (!vData || !vData.videoUrl) continue;

            const subs = Array.isArray(vData.subtitles) && vData.subtitles.length > 0
                ? vData.subtitles.filter(s => s && s.url).map((s, idx) => ({
                    id: `castle-sub-${idx}`,
                    lang: s.title || s.abbreviate || 'English',
                    url: s.url
                }))
                : baseSubs;

            // Expand preview/HLS URL into full non-preview 1080p / 720p / 480p playlists
            const expanded = await expandCastleFullHlsUrls(vData.videoUrl);
            if (expanded.length > 0) {
                // Probe MPEG-TS audio PIDs once on the first expanded playlist
                const audioTracks = baseOrigin ? await probeCastleAudioTracks(expanded[0].url) : [];
                const isMultiAudio = audioTracks.length > 1;
                const probedLangLabel = isMultiAudio
                    ? audioTracks.map((a) => a.name).join(' / ')
                    : trLang;

                if (isMultiAudio && baseOrigin) {
                    // 1. Multi-Audio Master HLS (activates built-in Audio Track Picker on Web/iOS/ExoPlayer)
                    for (const item of expanded) {
                        const qVal = item.label.includes('1080') ? 1080 : (item.label.includes('720') ? 720 : 480);
                        const masterUrl = `${baseOrigin}/proxy/castle/master.m3u8?url=${encodeURIComponent(item.url)}&q=${qVal}`;
                        if (seenUrls.has(masterUrl)) continue;
                        seenUrls.add(masterUrl);
                        uniqueStreams.push({
                            name: `⚡ [Multi-Audio] Castle ${item.label}`,
                            title: `${epTitle} • ${probedLangLabel} • Switch Audio In-Player`,
                            url: masterUrl,
                            subtitles: subs,
                            behaviorHints: { notWebReady: false }
                        });
                    }
                    // 2. 1-Tap Per-Language Muxed HLS for the best quality (guaranteed fallback for any player)
                    const bestItem = expanded[0];
                    for (const at of audioTracks) {
                        const muxUrl = `${baseOrigin}/proxy/castle/playlist.m3u8?url=${encodeURIComponent(bestItem.url)}&pid=${at.pid}&mode=mux`;
                        if (seenUrls.has(muxUrl)) continue;
                        seenUrls.add(muxUrl);
                        uniqueStreams.push({
                            name: `🔊 Castle ${bestItem.label} • ${at.name}`,
                            title: `${epTitle} • ${at.name} Audio • Direct HLS`,
                            url: muxUrl,
                            subtitles: subs,
                            behaviorHints: { notWebReady: false }
                        });
                    }
                } else {
                    for (const item of expanded) {
                        if (seenUrls.has(item.url)) continue;
                        seenUrls.add(item.url);
                        uniqueStreams.push({
                            name: `⚡ [In-App Player] Castle ${item.label}`,
                            title: `${epTitle} • ${probedLangLabel} • Direct HLS`,
                            url: item.url,
                            subtitles: subs,
                            behaviorHints: { notWebReady: false }
                        });
                    }
                }
            } else if (!seenUrls.has(vData.videoUrl)) {
                seenUrls.add(vData.videoUrl);
                const previewTag = vData.isPreview ? ' (Preview)' : '';
                uniqueStreams.push({
                    name: `⚡ [In-App Player] Castle HD`,
                    title: `${epTitle} • ${trLang}${previewTag} • Direct HLS`,
                    url: vData.videoUrl,
                    subtitles: subs,
                    behaviorHints: { notWebReady: false }
                });
            }
        }

        return { streams: uniqueStreams };
    } catch (err) {
        console.error(`Native Castle stream error (${movieId}/${episodeId}):`, err.message);
        return { streams: [] };
    }
}

// ============================================================================
// 🎬 NATIVE IN-HOUSE NETMIRROR NEWTV ENGINE (Netflix / Prime Video / Hotstar)
// Direct NewTV API client (tv.imgcdn.kim/newtv/) with OTP auth & Direct HLS
// ============================================================================
const NETMIRROR_API_BASE = 'https://tv.imgcdn.kim/newtv/';
const NETMIRROR_DEFAULT_REFERER = 'https://net90.cc';
const NETMIRROR_HEADERS = {
    'x-requested-with': 'NetmirrorNewTV v1.0',
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0 /OS.GatuNewTV v1.0',
    'Accept': 'application/json, text/plain, */*'
};

let cachedNetMirrorToken = null;
let lastNetMirrorTokenFetch = 0;
let netMirrorBlockedUntil = 0;
let netMirrorLastError = null;
const netMirrorCatalogCache = new Map();
const netMirrorMetaCache = new Map();

function netMirrorHttpGet(route, extraHeaders = {}, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
        const req = https.request(
            `${NETMIRROR_API_BASE}${route}`,
            { method: 'GET', headers: { ...NETMIRROR_HEADERS, ...extraHeaders }, timeout: timeoutMs },
            (res) => {
                let data = '';
                res.on('data', (c) => (data += c));
                res.on('end', () => resolve({ status: res.statusCode, body: data }));
            }
        );
        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error(`NetMirror NewTV timeout on ${route}`));
        });
        req.end();
    });
}

async function getNetMirrorUserToken(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cachedNetMirrorToken && (now - lastNetMirrorTokenFetch < 2700000)) {
        return cachedNetMirrorToken;
    }
    if (!forceRefresh && now < netMirrorBlockedUntil) {
        throw new Error(netMirrorLastError || 'NetMirror NewTV blocked on host IP');
    }
    try {
        const res = await netMirrorHttpGet('otp.php', { otp: '111111' }, 6500);
        const bodyTrim = (res.body || '').trim();
        if (!bodyTrim.startsWith('{')) {
            netMirrorBlockedUntil = now + 1800000;
            netMirrorLastError = `NetMirror host response: ${bodyTrim.slice(0, 60) || 'empty'}`;
            throw new Error(netMirrorLastError);
        }
        const parsed = JSON.parse(bodyTrim);
        if (!parsed || !parsed.usertoken) {
            netMirrorBlockedUntil = now + 900000;
            netMirrorLastError = 'NetMirror otp.php returned no usertoken';
            throw new Error(netMirrorLastError);
        }
        cachedNetMirrorToken = String(parsed.usertoken).trim();
        lastNetMirrorTokenFetch = now;
        netMirrorBlockedUntil = 0;
        netMirrorLastError = null;
        return cachedNetMirrorToken;
    } catch (err) {
        if (!netMirrorBlockedUntil || now >= netMirrorBlockedUntil) {
            netMirrorBlockedUntil = now + 600000;
            netMirrorLastError = err.message;
        }
        throw err;
    }
}

function buildNetMirrorPoster(template, id, ott) {
    if (template && template.includes('------------------')) {
        return template.replace('------------------', id);
    }
    if (ott === 'hs') return `https://imgcdn.kim/hs/v/166/${id}.jpg`;
    return `https://imgcdn.kim/poster/v/${id}.jpg`;
}

function netMirrorOttLabel(ott) {
    if (ott === 'pv') return 'Prime Video';
    if (ott === 'hs') return 'Disney+ Hotstar';
    return 'Netflix';
}

async function getNativeNetMirrorCatalog(ott = 'nf', searchQuery = '') {
    const safeOtt = ['nf', 'pv', 'hs'].includes(ott) ? ott : 'nf';
    const ottName = netMirrorOttLabel(safeOtt);
    const q = (searchQuery || '').trim();

    try {
        const token = await getNetMirrorUserToken(false);
        if (q) {
            const res = await netMirrorHttpGet(
                `search.php?s=${encodeURIComponent(q)}`,
                { ott: safeOtt, usertoken: token },
                10000
            );
            const data = JSON.parse((res.body || '').trim());
            const list = Array.isArray(data?.searchResult) ? data.searchResult : [];
            const template = data?.imgcdn || '';
            const results = [];
            const seen = new Set();
            for (const item of list) {
                const id = String(item?.id || '').trim();
                const title = String(item?.t || '').trim();
                if (!id || !title || seen.has(id)) continue;
                seen.add(id);
                const poster = buildNetMirrorPoster(template, id, safeOtt);
                results.push({
                    id: `native:nm:${safeOtt}:${id}`,
                    name: title,
                    type: 'movie',
                    poster,
                    background: poster,
                    imdbRating: '8.2',
                    description: `${title} • NetMirror ${ottName} Direct HLS (Web & iPhone Ready)`,
                    cat: ottName.toUpperCase(),
                    isWebPlayable: true
                });
            }
            if (results.length > 0) return results;
            return await getTmdbOttCatalog(safeOtt, q);
        }

        const now = Date.now();
        const cached = netMirrorCatalogCache.get(safeOtt);
        if (cached && (now - cached.ts < 900000)) {
            return cached.items;
        }

        const res = await netMirrorHttpGet(
            'main.php',
            { ott: safeOtt, Page: 'all', Recentplay: '', Watchlist: '', usertoken: token },
            12000
        );
        const data = JSON.parse((res.body || '').trim());
        const cats = Array.isArray(data?.post) ? data.post : [];
        const templateV = data?.imgcdn_v || data?.imgcdn || '';
        const items = [];
        const seen = new Set();

        for (const cat of cats) {
            const cateName = String(cat?.cate || ottName).trim();
            const isSeriesCat = /series|shows|tv|drama|anime|originals|sitcom|season/i.test(cateName);
            const ids = String(cat?.ids || '').split(',').map((s) => s.trim()).filter(Boolean);
            for (const id of ids) {
                if (seen.has(id)) continue;
                seen.add(id);
                const poster = buildNetMirrorPoster(templateV, id, safeOtt);
                items.push({
                    id: `native:nm:${safeOtt}:${id}`,
                    name: `${ottName} • ${cateName}`,
                    type: isSeriesCat ? 'series' : 'movie',
                    poster,
                    background: poster,
                    imdbRating: '8.3',
                    description: `${cateName} • NetMirror ${ottName} Direct HLS`,
                    cat: ottName.toUpperCase(),
                    isWebPlayable: true
                });
                if (items.length >= 160) break;
            }
            if (items.length >= 160) break;
        }

        if (items.length > 0) {
            netMirrorCatalogCache.set(safeOtt, { ts: now, items });
            return items;
        }
        return await getTmdbOttCatalog(safeOtt, q);
    } catch (err) {
        console.error(`Native NetMirror catalog error (${safeOtt}):`, err.message);
        const cachedItems = (netMirrorCatalogCache.get(safeOtt) || {}).items || [];
        if (cachedItems.length > 0 && !q) return cachedItems;
        return await getTmdbOttCatalog(safeOtt, q);
    }
}

async function fetchNetMirrorSeasonEpisodes(safeOtt, seasonId, token, fallbackSeasonNum, epTemplate) {
    const out = [];
    const seen = new Set();
    let page = 1;
    while (page <= 4) {
        try {
            const res = await netMirrorHttpGet(
                `episodes.php?id=${encodeURIComponent(seasonId)}&page=${page}`,
                { ott: safeOtt, usertoken: token },
                9000
            );
            const data = JSON.parse((res.body || '').trim());
            const eps = Array.isArray(data?.episodes) ? data.episodes : [];
            for (const ep of eps) {
                if (!ep || !ep.id || seen.has(String(ep.id))) continue;
                seen.add(String(ep.id));
                let sNum = fallbackSeasonNum;
                if (Array.isArray(ep.info)) {
                    const sTag = ep.info.find((x) => /^S\d+$/i.test(String(x)));
                    if (sTag) sNum = parseInt(String(sTag).slice(1), 10) || fallbackSeasonNum;
                }
                const eNum = parseInt(String(ep.ep || out.length + 1), 10) || (out.length + 1);
                out.push({
                    id: `native:nmep:${safeOtt}:${ep.id}`,
                    title: ep.t || `Episode ${eNum}`,
                    season: sNum,
                    episode: eNum,
                    overview: ep.ep_desc || '',
                    thumbnail: buildNetMirrorPoster(epTemplate, String(ep.id), safeOtt)
                });
            }
            if (String(data?.nextPageShow) !== '1' || eps.length === 0) break;
            page += 1;
        } catch (e) {
            break;
        }
    }
    return out;
}

async function getNativeNetMirrorMeta(ott, itemId) {
    const safeOtt = ['nf', 'pv', 'hs'].includes(ott) ? ott : 'nf';
    const cacheKey = `${safeOtt}:${itemId}`;
    const cached = netMirrorMetaCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts < 1800000)) {
        return cached.data;
    }
    try {
        const token = await getNetMirrorUserToken(false);
        const res = await netMirrorHttpGet(
            `post.php?id=${encodeURIComponent(itemId)}`,
            { ott: safeOtt, usertoken: token },
            10000
        );
        const post = JSON.parse((res.body || '').trim());
        const title = String(post?.title || post?.title_name || `NetMirror ${itemId}`).trim();
        const rawSeasons = Array.isArray(post?.season) ? post.season : [];
        const rawEps = Array.isArray(post?.episodes) ? post.episodes : [];
        const isSeries = post?.type === 't' || rawSeasons.length > 0 || rawEps.length > 1;
        const poster = buildNetMirrorPoster(post?.main_poster || '', itemId, safeOtt);
        const epTemplate = post?.ep_poster || post?.main_poster || '';

        const videos = [];
        const seenEpIds = new Set();
        const pushRawEpisodes = (list, defaultSeasonNum) => {
            list.forEach((ep, idx) => {
                if (!ep || !ep.id) return;
                const eid = String(ep.id);
                if (seenEpIds.has(eid)) return;
                seenEpIds.add(eid);
                let seasonNum = defaultSeasonNum;
                if (Array.isArray(ep.info)) {
                    const sTag = ep.info.find((x) => /^S\d+$/i.test(String(x)));
                    if (sTag) seasonNum = parseInt(String(sTag).slice(1), 10) || defaultSeasonNum;
                }
                const epNum = parseInt(String(ep.ep || idx + 1), 10) || (idx + 1);
                videos.push({
                    id: `native:nmep:${safeOtt}:${eid}`,
                    title: ep.t || `Episode ${epNum}`,
                    season: seasonNum,
                    episode: epNum,
                    overview: ep.ep_desc || '',
                    thumbnail: buildNetMirrorPoster(epTemplate, eid, safeOtt)
                });
            });
        };

        if (isSeries) {
            if (rawSeasons.length > 0) {
                // Fetch up to 12 seasons concurrently so viewers get every season & episode!
                const seasonsToFetch = rawSeasons.slice(0, 12);
                const seasonResults = await Promise.all(
                    seasonsToFetch.map(async (sObj, idx) => {
                        const sId = String(sObj?.id || '').trim();
                        const sLabel = String(sObj?.s || '');
                        const sNumMatch = sLabel.match(/(\d+)/);
                        const sNum = sNumMatch ? parseInt(sNumMatch[1], 10) : (idx + 1);
                        if (!sId) return [];
                        // If this season is already selected and has no nextPageShow, reuse post.episodes
                        if (sObj.selected && rawEps.length > 0 && String(post?.nextPageShow) !== '1') {
                            return rawEps.map((ep, eIdx) => {
                                let sn = sNum;
                                if (Array.isArray(ep.info)) {
                                    const sTag = ep.info.find((x) => /^S\d+$/i.test(String(x)));
                                    if (sTag) sn = parseInt(String(sTag).slice(1), 10) || sNum;
                                }
                                const eNum = parseInt(String(ep.ep || eIdx + 1), 10) || (eIdx + 1);
                                return {
                                    id: `native:nmep:${safeOtt}:${ep.id}`,
                                    title: ep.t || `Episode ${eNum}`,
                                    season: sn,
                                    episode: eNum,
                                    overview: ep.ep_desc || '',
                                    thumbnail: buildNetMirrorPoster(epTemplate, String(ep.id), safeOtt)
                                };
                            }).filter((v) => v && v.id);
                        }
                        return fetchNetMirrorSeasonEpisodes(safeOtt, sId, token, sNum, epTemplate);
                    })
                );
                for (const list of seasonResults) {
                    for (const v of list) {
                        if (!v || !v.id || seenEpIds.has(v.id)) continue;
                        seenEpIds.add(v.id);
                        videos.push(v);
                    }
                }
            }
            if (videos.length === 0 && rawEps.length > 0) {
                pushRawEpisodes(rawEps, 1);
            }
            videos.sort((a, b) => (a.season - b.season) || (a.episode - b.episode));
        }

        const metaObj = {
            id: `native:nm:${safeOtt}:${itemId}`,
            type: isSeries ? 'series' : 'movie',
            name: title,
            poster,
            background: poster,
            releaseInfo: post?.year ? String(post.year) : '',
            imdbRating: '8.3',
            description: post?.desc || `${title} • NetMirror ${netMirrorOttLabel(safeOtt)} Direct HLS`,
            videos: videos.length > 0 ? videos : undefined
        };
        if (netMirrorMetaCache.size > 300) {
            const firstKey = netMirrorMetaCache.keys().next().value;
            if (firstKey) netMirrorMetaCache.delete(firstKey);
        }
        netMirrorMetaCache.set(cacheKey, { ts: Date.now(), data: metaObj });
        return metaObj;
    } catch (err) {
        console.error(`Native NetMirror meta error (${safeOtt}/${itemId}):`, err.message);
        return null;
    }
}

async function getNativeNetMirrorStreams(ott, itemId, host = null) {
    const safeOtt = ['nf', 'pv', 'hs'].includes(ott) ? ott : 'nf';
    const ottName = netMirrorOttLabel(safeOtt);
    try {
        const fetchPlayer = async (forceToken) => {
            const token = await getNetMirrorUserToken(forceToken);
            const res = await netMirrorHttpGet(
                `player.php?id=${encodeURIComponent(itemId)}`,
                { ott: safeOtt, usertoken: token },
                10000
            );
            return JSON.parse((res.body || '').trim());
        };

        let pData = await fetchPlayer(false);
        if (!pData || pData.status === 'otp' || !pData.video_link || !String(pData.video_link).includes('?in=')) {
            pData = await fetchPlayer(true);
        }
        const videoLink = String(pData?.video_link || '').trim();
        if (!videoLink) return { streams: [] };

        const referer = String(pData?.referer || NETMIRROR_DEFAULT_REFERER).trim();
        const title = String(pData?.title || `NetMirror ${ottName}`).trim();
        const epTitle = pData?.ep_title && pData.ep_title !== 'MOVIE' ? ` • ${pData.ep_title}` : '';
        const streams = [];

        if (host) {
            const proto = host.includes('localhost') || host.includes('127.0.0.1') ? 'http' : 'https';
            const proxiedUrl = `${proto}://${host}/proxy/stream/playlist.m3u8?url=${encodeURIComponent(videoLink)}&referer=${encodeURIComponent(referer)}`;
            streams.push({
                name: `⚡ [In-App Player] NetMirror ${ottName} HD`,
                title: `${title}${epTitle} • Multi-Audio Direct HLS`,
                url: proxiedUrl,
                behaviorHints: { notWebReady: false }
            });
        }

        streams.push({
            name: `🎬 NetMirror ${ottName} Direct HLS`,
            title: `${title}${epTitle} • Multi-Audio Direct HLS`,
            url: videoLink,
            behaviorHints: {
                notWebReady: false,
                proxyHeaders: { request: { Referer: referer } }
            }
        });

        return { streams };
    } catch (err) {
        console.error(`Native NetMirror stream error (${safeOtt}/${itemId}):`, err.message);
        return { streams: [] };
    }
}

// ============================================================================
// 🌐 AUTOMATIC OTT FAILOVER (TMDB Watch Providers IN + Castle HLS / MovieBox MP4)
// Activates automatically when NetMirror (tv.imgcdn.kim) blocks datacenter IPs (BS444)
// ============================================================================
const TMDB_API_KEY = process.env.TMDB_API_KEY || 'e9e9d8da18ae29fc430845952232787c';
const TMDB_IMG_W500 = 'https://image.tmdb.org/t/p/w500';
const TMDB_IMG_W780 = 'https://image.tmdb.org/t/p/w780';
const ottFallbackCatalogCache = new Map();
const ottFallbackMetaCache = new Map();

const TMDB_OTT_CONFIG = {
    nf: { label: 'Netflix', providers: '8', networks: '213' },
    pv: { label: 'Prime Video', providers: '119', networks: '1024' },
    hs: { label: 'Disney+ Hotstar', providers: '2336|122|337', networks: '3919|2739' }
};

function tmdbGetJson(endpointPath, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
        const sep = endpointPath.includes('?') ? '&' : '?';
        const url = `https://api.themoviedb.org/3${endpointPath}${sep}api_key=${TMDB_API_KEY}`;
        const req = https.get(url, { headers: { Accept: 'application/json', 'User-Agent': 'YogeshStreamer/1.0' }, timeout: timeoutMs }, (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => {
                try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('TMDB timeout')); });
    });
}

function normalizeMatchTitle(str) {
    return String(str || '')
        .toLowerCase()
        .replace(/\(\d{4}\)/g, ' ')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function pickBestMediaMatch(candidates, targetTitle, preferredType) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    const normTarget = normalizeMatchTitle(targetTitle);
    const targetWords = normTarget.split(' ').filter((w) => w.length > 1);
    let best = null;
    let bestScore = -1;

    for (const item of candidates) {
        if (!item || !item.id || !item.name) continue;
        const normName = normalizeMatchTitle(item.name);
        let score = 0;
        if (normName === normTarget) score += 100;
        else if (normName.startsWith(normTarget) || normTarget.startsWith(normName)) score += 70;
        else if (normName.includes(normTarget) || normTarget.includes(normName)) score += 45;
        else if (targetWords.length > 0) {
            const nameSet = new Set(normName.split(' '));
            const overlap = targetWords.filter((w) => nameSet.has(w)).length;
            score += Math.round((overlap / targetWords.length) * 40);
        }
        if (preferredType && item.type === preferredType) score += 20;
        if (score > bestScore) {
            bestScore = score;
            best = item;
        }
    }
    return bestScore >= 25 ? best : candidates[0];
}

async function getTmdbOttCatalog(ott = 'nf', searchQuery = '') {
    const safeOtt = ['nf', 'pv', 'hs'].includes(ott) ? ott : 'nf';
    const cfg = TMDB_OTT_CONFIG[safeOtt];
    const q = (searchQuery || '').trim();

    try {
        if (q) {
            const data = await tmdbGetJson(`/search/multi?query=${encodeURIComponent(q)}&include_adult=false&page=1`);
            const list = Array.isArray(data?.results) ? data.results : [];
            const out = [];
            const seen = new Set();
            for (const item of list) {
                if (!item || !item.id || !item.poster_path) continue;
                if (item.media_type !== 'movie' && item.media_type !== 'tv') continue;
                const isSeries = item.media_type === 'tv';
                const key = `${isSeries ? 'series' : 'movie'}:${item.id}`;
                if (seen.has(key)) continue;
                seen.add(key);
                const title = String(item.title || item.name || '').trim();
                if (!title) continue;
                const yr = String(item.release_date || item.first_air_date || '').slice(0, 4);
                out.push({
                    id: `native:ott:${safeOtt}:${isSeries ? 'series' : 'movie'}:${item.id}`,
                    name: title,
                    type: isSeries ? 'series' : 'movie',
                    poster: `${TMDB_IMG_W500}${item.poster_path}`,
                    background: `${TMDB_IMG_W780}${item.backdrop_path || item.poster_path}`,
                    year: yr || undefined,
                    releaseInfo: yr || '',
                    imdbRating: item.vote_average ? Number(item.vote_average).toFixed(1) : '8.1',
                    description: item.overview || `${title} • ${cfg.label} Direct HLS`,
                    cat: cfg.label.toUpperCase(),
                    isWebPlayable: true
                });
            }
            return out.slice(0, 20);
        }

        const now = Date.now();
        const cached = ottFallbackCatalogCache.get(safeOtt);
        if (cached && (now - cached.ts < 1800000)) {
            return cached.items;
        }

        const today = new Date().toISOString().slice(0, 10);
        const regionalLangs = 'ta|te|ml|kn|gu|pa|mr';
        const endpoints = [
            // 1. Released Bollywood / Hindi OTT Movies first
            { media: 'movie', path: `/discover/movie?with_watch_providers=${encodeURIComponent(cfg.providers)}&watch_region=IN&with_original_language=hi&primary_release_date.lte=${today}&sort_by=popularity.desc&page=1` },
            { media: 'movie', path: `/discover/movie?with_watch_providers=${encodeURIComponent(cfg.providers)}&watch_region=IN&with_original_language=hi&primary_release_date.lte=${today}&sort_by=popularity.desc&page=2` },
            // 2. Released South Indian & Regional OTT Movies (Telugu, Tamil, Malayalam, Kannada, Gujarati, Punjabi, Marathi)
            { media: 'movie', path: `/discover/movie?with_watch_providers=${encodeURIComponent(cfg.providers)}&watch_region=IN&with_original_language=${encodeURIComponent(regionalLangs)}&primary_release_date.lte=${today}&sort_by=popularity.desc&page=1` },
            // 3. Released Indian Hindi & Regional Web Series (Mirzapur, Panchayat, Family Man, Special Ops, Kapil Show, etc.)
            { media: 'series', path: `/discover/tv?with_watch_providers=${encodeURIComponent(cfg.providers)}&watch_region=IN&with_origin_country=IN&first_air_date.lte=${today}&sort_by=popularity.desc&page=1` },
            { media: 'series', path: `/discover/tv?with_networks=${encodeURIComponent(cfg.networks)}&with_origin_country=IN&first_air_date.lte=${today}&sort_by=popularity.desc&page=1` },
            { media: 'series', path: `/discover/tv?with_watch_providers=${encodeURIComponent(cfg.providers)}&watch_region=IN&with_origin_country=IN&first_air_date.lte=${today}&sort_by=popularity.desc&page=2` },
            // 4. Top Global / Hollywood OTT Hits appended after Indian content
            { media: 'movie', path: `/discover/movie?with_watch_providers=${encodeURIComponent(cfg.providers)}&watch_region=IN&primary_release_date.lte=${today}&sort_by=popularity.desc&page=1` },
            { media: 'series', path: `/discover/tv?with_watch_providers=${encodeURIComponent(cfg.providers)}&watch_region=IN&first_air_date.lte=${today}&sort_by=popularity.desc&page=1` }
        ];

        const responses = await Promise.all(
            endpoints.map((ep) => tmdbGetJson(ep.path, 8000).then((d) => ({ media: ep.media, results: d?.results || [] })).catch(() => ({ media: ep.media, results: [] })))
        );

        const movies = [];
        const series = [];
        const seen = new Set();

        for (const r of responses) {
            for (const item of r.results) {
                if (!item || !item.id || !item.poster_path) continue;
                const title = String(item.title || item.name || '').trim();
                if (!title) continue;
                const key = `${r.media}:${item.id}`;
                if (seen.has(key)) continue;
                seen.add(key);
                const yr = String(item.release_date || item.first_air_date || '').slice(0, 4);
                const langTag = item.original_language === 'hi'
                    ? 'Hindi'
                    : (['ta', 'te', 'ml', 'kn', 'gu', 'pa', 'mr'].includes(item.original_language) ? 'Indian Regional' : 'Dual Audio');
                const meta = {
                    id: `native:ott:${safeOtt}:${r.media}:${item.id}`,
                    name: title,
                    type: r.media,
                    poster: `${TMDB_IMG_W500}${item.poster_path}`,
                    background: `${TMDB_IMG_W780}${item.backdrop_path || item.poster_path}`,
                    year: yr || undefined,
                    releaseInfo: yr || '',
                    imdbRating: item.vote_average ? Number(item.vote_average).toFixed(1) : '8.2',
                    description: item.overview || `${title} • ${cfg.label} ${langTag} Direct HLS`,
                    cat: `${cfg.label.toUpperCase()} ${langTag.toUpperCase()}`,
                    isWebPlayable: true
                };
                if (r.media === 'series') series.push(meta);
                else movies.push(meta);
            }
        }

        // Interleave Indian movies & Indian series first so Home rails, Movies tab, and Series tab are rich with Bollywood & Indian OTT!
        const items = [];
        const maxLen = Math.max(movies.length, series.length);
        for (let i = 0; i < maxLen; i++) {
            if (movies[i]) items.push(movies[i]);
            if (series[i]) items.push(series[i]);
        }

        if (items.length > 0) {
            ottFallbackCatalogCache.set(safeOtt, { ts: now, items });
        }
        return items;
    } catch (err) {
        console.error(`TMDB OTT failover catalog error (${safeOtt}):`, err.message);
        return (ottFallbackCatalogCache.get(safeOtt) || {}).items || [];
    }
}

async function getNativeOttMeta(ott, mediaType, tmdbId) {
    const safeOtt = ['nf', 'pv', 'hs'].includes(ott) ? ott : 'nf';
    const isSeries = mediaType === 'series' || mediaType === 'tv';
    const typeKey = isSeries ? 'series' : 'movie';
    const cacheKey = `${safeOtt}:${typeKey}:${tmdbId}`;
    const cached = ottFallbackMetaCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts < 1800000)) {
        return cached.data;
    }

    try {
        const cfg = TMDB_OTT_CONFIG[safeOtt];
        const detail = await tmdbGetJson(`/${isSeries ? 'tv' : 'movie'}/${encodeURIComponent(tmdbId)}`, 8000);
        const title = String(detail?.title || detail?.name || `${cfg.label} Title`).trim();
        const poster = detail?.poster_path ? `${TMDB_IMG_W500}${detail.poster_path}` : '';
        const background = detail?.backdrop_path ? `${TMDB_IMG_W780}${detail.backdrop_path}` : poster;
        const yr = String(detail?.release_date || detail?.first_air_date || '').slice(0, 4);

        const videos = [];
        if (isSeries && Array.isArray(detail?.seasons)) {
            const regularSeasons = detail.seasons.filter((s) => Number(s.season_number) > 0).slice(0, 10);
            const seasonsToFetch = regularSeasons.length > 0 ? regularSeasons : detail.seasons.slice(0, 3);
            const seasonResponses = await Promise.all(
                seasonsToFetch.map((s) =>
                    tmdbGetJson(`/tv/${encodeURIComponent(tmdbId)}/season/${s.season_number}`, 7000).catch(() => null)
                )
            );
            for (const sData of seasonResponses) {
                const eps = Array.isArray(sData?.episodes) ? sData.episodes : [];
                for (const ep of eps) {
                    const sNum = Number(ep.season_number) || 1;
                    const eNum = Number(ep.episode_number) || 1;
                    videos.push({
                        id: `native:ottep:${safeOtt}:${tmdbId}:${sNum}:${eNum}`,
                        title: ep.name || `Episode ${eNum}`,
                        season: sNum,
                        episode: eNum,
                        overview: ep.overview || '',
                        thumbnail: ep.still_path ? `${TMDB_IMG_W500}${ep.still_path}` : poster
                    });
                }
            }
        }

        const metaObj = {
            id: `native:ott:${safeOtt}:${typeKey}:${tmdbId}`,
            type: typeKey,
            name: title,
            poster,
            background,
            releaseInfo: yr,
            imdbRating: detail?.vote_average ? Number(detail.vote_average).toFixed(1) : '8.2',
            description: detail?.overview || `${title} • ${cfg.label} Direct HLS`,
            genres: Array.isArray(detail?.genres) ? detail.genres.map((g) => g.name).filter(Boolean) : [],
            videos: videos.length > 0 ? videos : undefined
        };

        if (ottFallbackMetaCache.size > 300) {
            const firstKey = ottFallbackMetaCache.keys().next().value;
            if (firstKey) ottFallbackMetaCache.delete(firstKey);
        }
        ottFallbackMetaCache.set(cacheKey, { ts: Date.now(), data: metaObj });
        return metaObj;
    } catch (err) {
        console.error(`TMDB OTT meta error (${safeOtt}/${typeKey}/${tmdbId}):`, err.message);
        return null;
    }
}

async function getNativeOttStreams(rawId, host = null) {
    try {
        let safeOtt = 'nf';
        let isSeries = false;
        let tmdbId = '';
        let seasonNum = 1;
        let episodeNum = 1;

        if (rawId.startsWith('native:ottep:')) {
            const parts = rawId.slice('native:ottep:'.length).split(':');
            safeOtt = parts[0] || 'nf';
            tmdbId = parts[1] || '';
            seasonNum = parseInt(parts[2] || '1', 10) || 1;
            episodeNum = parseInt(parts[3] || '1', 10) || 1;
            isSeries = true;
        } else if (rawId.startsWith('native:ott:')) {
            const parts = rawId.slice('native:ott:'.length).split(':');
            safeOtt = parts[0] || 'nf';
            isSeries = parts[1] === 'series' || parts[1] === 'tv';
            tmdbId = parts[2] || '';
        }
        if (!tmdbId) return { streams: [] };

        const meta = await getNativeOttMeta(safeOtt, isSeries ? 'series' : 'movie', tmdbId);
        const title = meta?.name || '';
        if (!title) return { streams: [] };

        const resolveFromCastle = async () => {
            try {
                let candidates = await getNativeCastleCatalog(title, isSeries ? 'series' : 'movie');
                if (!candidates || candidates.length === 0) {
                    candidates = await getNativeCastleCatalog(title, null);
                }
                const best = pickBestMediaMatch(candidates, title, isSeries ? 'series' : 'movie');
                if (!best || !best.id) return [];
                const parsed = parseCastleId(best.id);
                if (!parsed) return [];
                if (isSeries) {
                    const cMeta = await getNativeCastleMeta(parsed.movieId, 'series');
                    const vids = Array.isArray(cMeta?.videos) ? cMeta.videos : [];
                    const matchedEp =
                        vids.find((v) => Number(v.season) === seasonNum && Number(v.episode) === episodeNum) ||
                        vids.find((v) => Number(v.episode) === episodeNum) ||
                        vids[0];
                    if (matchedEp && matchedEp.id) {
                        const epParsed = parseCastleId(matchedEp.id);
                        if (epParsed) {
                            const res = await getNativeCastleStreams(epParsed.movieId, epParsed.episodeId, host);
                            return res?.streams || [];
                        }
                    }
                }
                const res = await getNativeCastleStreams(parsed.movieId, null, host);
                return res?.streams || [];
            } catch (e) {
                return [];
            }
        };

        const resolveFromMovieBox = async () => {
            try {
                const candidates = await getNativeMovieBoxCatalog(isSeries ? 'series' : 'movie', title);
                const best = pickBestMediaMatch(candidates, title, isSeries ? 'series' : 'movie');
                if (!best || !best.id) return [];
                if (isSeries && best.id.startsWith('native:mb:')) {
                    const p = best.id.split(':');
                    const sid = p[2] || '';
                    const dp = p.slice(4).join(':') || '';
                    const res = await getNativeMovieBoxStreams(`native:mbep:${sid}:${seasonNum}:${episodeNum}:${dp}`, host || '');
                    return res?.streams || [];
                }
                const res = await getNativeMovieBoxStreams(best.id, host || '');
                return res?.streams || [];
            } catch (e) {
                return [];
            }
        };

        const [castleStreams, mbStreams] = await Promise.all([resolveFromCastle(), resolveFromMovieBox()]);
        const combined = [...castleStreams, ...mbStreams];
        const seenUrls = new Set();
        const deduped = combined.filter((s) => {
            if (!s || !s.url || seenUrls.has(s.url)) return false;
            seenUrls.add(s.url);
            return true;
        });
        return { streams: deduped };
    } catch (err) {
        console.error(`Native OTT stream resolver error (${rawId}):`, err.message);
        return { streams: [] };
    }
}

// ============================================================================
// 🍿 NATIVE MOVIEBOX (Netflix / Prime / Disney+ / Bollywood / Hollywood MP4)
// ============================================================================
const MOVIEBOX_BASE = 'https://movie-box.co';
let cachedMbHome = null;
let lastMbHomeFetch = 0;

function movieBoxPostJson(apiPath, bodyObj, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
        const bodyStr = JSON.stringify(bodyObj);
        const req = https.request(`${MOVIEBOX_BASE}${apiPath}`, {
            method: 'POST',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
                'Content-Type': 'application/json',
                'Referer': `${MOVIEBOX_BASE}/`,
                'Content-Length': Buffer.byteLength(bodyStr)
            },
            timeout: timeoutMs
        }, (res) => {
            const stream = getDecompressedStream(res);
            let b = '';
            stream.setEncoding('utf8');
            stream.on('data', c => b += c);
            stream.on('end', () => {
                try { resolve(JSON.parse(b)); } catch (e) { reject(e); }
            });
            stream.on('error', reject);
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('MovieBox timeout')); });
        req.write(bodyStr);
        req.end();
    });
}

async function getNativeMovieBoxCatalog(typeFilter = 'movie', searchQuery = '') {
    const q = (searchQuery || '').trim();
    if (q) {
        let results = [];
        try {
            const resp = await movieBoxPostJson('/wefeed-h5api-bff/subject/search', {
                keyword: q, page: 1, perPage: 30, subjectType: typeFilter === 'series' ? 2 : 1
            });
            const items = Array.isArray(resp?.data?.items) ? resp.data.items : [];
            results = items.filter(s => s && s.subjectId && s.title).map(s => {
                const isSeries = Number(s.subjectType) === 2;
                const poster = s.cover?.url || '';
                const dp = encodeURIComponent(s.detailPath || '');
                return {
                    id: `native:mb:${s.subjectId}:${isSeries ? '2' : '1'}:${dp}`,
                    name: s.title,
                    type: isSeries ? 'series' : 'movie',
                    poster,
                    background: poster,
                    imdbRating: s.imdbRatingValue ? String(s.imdbRatingValue) : '8.1',
                    description: `${s.title} • MovieBox Direct HD MP4 (In-App Web Play)`,
                    cat: isSeries ? 'SERIES' : 'MOVIES',
                    isWebPlayable: true
                };
            });
        } catch (e) {}

        if (results.length === 0) {
            const qLow = q.toLowerCase();
            if (!cachedMbHome) {
                await getNativeMovieBoxCatalog(null, '').catch(() => []);
            }
            const localMatches = (cachedMbHome || []).filter(m =>
                (!typeFilter || m.type === typeFilter) && (m.name || '').toLowerCase().includes(qLow)
            );
            const castleMatches = await getNativeCastleCatalog(q, typeFilter).catch(() => []);
            const seen = new Set();
            for (const m of [...localMatches, ...castleMatches]) {
                if (m && m.id && !seen.has(m.id)) {
                    seen.add(m.id);
                    results.push(m);
                }
            }
        }
        return results;
    }

    const now = Date.now();
    if (!cachedMbHome || (now - lastMbHomeFetch >= 900000)) {
        try {
            const data = await fetchJson(`${MOVIEBOX_BASE}/wefeed-h5api-bff/home`, { Referer: `${MOVIEBOX_BASE}/` }, 12000);
            const ops = Array.isArray(data?.data?.operatingList) ? data.data.operatingList : [];
            const all = [];
            const seen = new Set();
            for (const op of ops) {
                const subs = Array.isArray(op.subjects) ? op.subjects : (Array.isArray(op.banner?.items) ? op.banner.items : []);
                for (const s of subs) {
                    const sid = String(s.subjectId || '');
                    if (!sid || seen.has(sid) || !s.title) continue;
                    seen.add(sid);
                    const isSeries = Number(s.subjectType) === 2;
                    const poster = s.cover?.url || s.image?.url || '';
                    if (!poster) continue;
                    const dp = encodeURIComponent(s.detailPath || '');
                    all.push({
                        id: `native:mb:${sid}:${isSeries ? '2' : '1'}:${dp}`,
                        name: s.title,
                        type: isSeries ? 'series' : 'movie',
                        poster,
                        background: poster,
                        imdbRating: s.imdbRatingValue ? String(s.imdbRatingValue) : '8.2',
                        description: `${s.title} • MovieBox Direct HD MP4 (In-App Web Play)`,
                        cat: isSeries ? 'SERIES' : 'MOVIES',
                        isWebPlayable: true
                    });
                }
            }
            if (all.length > 0) {
                cachedMbHome = all;
                lastMbHomeFetch = now;
            }
        } catch (e) {
            console.error('MovieBox home error:', e.message);
        }
    }
    const list = cachedMbHome || [];
    return typeFilter ? list.filter(m => m.type === typeFilter) : list;
}

const movieBoxMetaCache = new Map();

async function getNativeMovieBoxMeta(rawId) {
    const cached = movieBoxMetaCache.get(rawId);
    if (cached && (Date.now() - cached.ts < 2700000)) { // 45 mins TTL cache
        return cached.data;
    }
    // Format: native:mb:<subjectId>:<subjectType>:<encodedDetailPath>
    const parts = rawId.split(':');
    const sid = parts[2] || '';
    const stype = parts[3] || '1';
    const detailPath = decodeURIComponent(parts.slice(4).join(':') || '');
    const isSeries = stype === '2';
    try {
        const data = await fetchJson(`${MOVIEBOX_BASE}/wefeed-h5api-bff/detail?detailPath=${encodeURIComponent(detailPath)}`, { Referer: `${MOVIEBOX_BASE}/` }, 10000);
        const sub = data?.data?.subject || {};
        const seasons = Array.isArray(data?.data?.resource?.seasons) ? data.data.resource.seasons : [];
        const poster = sub.cover?.url || '';
        const videos = [];
        if (isSeries) {
            if (seasons.length > 0) {
                for (const s of seasons) {
                    const sNum = Number(s.se) || 1;
                    const maxEp = Math.min(Number(s.maxEp) || 10, 60);
                    for (let ep = 1; ep <= maxEp; ep++) {
                        videos.push({
                            id: `native:mbep:${sid}:${sNum}:${ep}:${encodeURIComponent(detailPath)}`,
                            title: `Season ${sNum} Episode ${ep}`,
                            season: sNum,
                            episode: ep,
                            thumbnail: poster
                        });
                    }
                }
            } else {
                for (let ep = 1; ep <= 10; ep++) {
                    videos.push({
                        id: `native:mbep:${sid}:1:${ep}:${encodeURIComponent(detailPath)}`,
                        title: `Episode ${ep}`,
                        season: 1,
                        episode: ep,
                        thumbnail: poster
                    });
                }
            }
        }
        const metaObj = {
            id: rawId,
            type: isSeries ? 'series' : 'movie',
            name: sub.title || 'MovieBox Title',
            poster,
            background: poster,
            imdbRating: sub.imdbRatingValue ? String(sub.imdbRatingValue) : '8.2',
            releaseInfo: sub.releaseDate ? String(sub.releaseDate).slice(0, 4) : '',
            description: sub.description || `${sub.title || ''} • MovieBox Direct HD MP4`,
            videos: videos.length > 0 ? videos : undefined
        };
        if (movieBoxMetaCache.size > 300) {
            const firstKey = movieBoxMetaCache.keys().next().value;
            if (firstKey) movieBoxMetaCache.delete(firstKey);
        }
        movieBoxMetaCache.set(rawId, { ts: Date.now(), data: metaObj });
        return metaObj;
    } catch (e) {
        return null;
    }
}

async function getNativeMovieBoxStreams(rawId, host = '') {
    try {
        let sid = '', se = 0, ep = 0, detailPath = '';
        if (rawId.startsWith('native:mbep:')) {
            const p = rawId.split(':');
            sid = p[2] || '';
            se = Number(p[3]) || 1;
            ep = Number(p[4]) || 1;
            detailPath = decodeURIComponent(p.slice(5).join(':') || '');
        } else {
            const p = rawId.split(':');
            sid = p[2] || '';
            const isSeries = p[3] === '2';
            se = isSeries ? 1 : 0;
            ep = isSeries ? 1 : 0;
            detailPath = decodeURIComponent(p.slice(4).join(':') || '');
        }
        const isSeries = rawId.startsWith('native:mbep:') || (rawId.split(':')[3] === '2');
        const cleanTitle = detailPath.replace(/-[A-Za-z0-9]{8,}$/, '').replace(/-/g, ' ').trim();

        // Parallel fetch: MovieBox streams + Castle Native HLS (guaranteed 200 OK CORS=* in browser!)
        const [data, castleStreams] = await Promise.all([
            fetchJson(
                `${MOVIEBOX_BASE}/wefeed-h5api-bff/subject/play?subjectId=${encodeURIComponent(sid)}&se=${se}&ep=${ep}`,
                { Referer: `${MOVIEBOX_BASE}/detail/${detailPath}` },
                10000
            ).catch(() => null),
            (async () => {
                if (!cleanTitle) return [];
                try {
                    const words = cleanTitle.split(/\s+/).filter(w => w.length > 1);
                    const shortQuery = words.slice(0, 2).join(' ');
                    let matches = await getNativeCastleCatalog(cleanTitle, isSeries ? 'series' : null);
                    if ((!matches || !matches.length) && shortQuery && shortQuery !== cleanTitle) {
                        matches = await getNativeCastleCatalog(shortQuery, isSeries ? 'series' : null);
                    }
                    if ((!matches || !matches.length) && shortQuery) {
                        matches = await getNativeCastleCatalog(shortQuery, null);
                    }
                    if (matches && matches[0]) {
                        const cParsed = parseCastleId(matches[0].id);
                        if (cParsed) {
                            let targetMovieId = cParsed.movieId;
                            let targetEpId = null;
                            if (isSeries && se >= 1 && ep >= 1) {
                                const cMeta = await getNativeCastleMeta(cParsed.movieId, 'series').catch(() => null);
                                const epMatch = (cMeta?.videos || []).find(v => Number(v.season) === Number(se) && Number(v.episode) === Number(ep)) || (cMeta?.videos || [])[0];
                                if (epMatch) {
                                    const epParsed = parseCastleId(epMatch.id);
                                    if (epParsed) {
                                        targetMovieId = epParsed.movieId;
                                        targetEpId = epParsed.episodeId;
                                    }
                                }
                            }
                            const cRes = await getNativeCastleStreams(targetMovieId, targetEpId);
                            return Array.isArray(cRes?.streams) ? cRes.streams : [];
                        }
                    }
                } catch (e) {}
                return [];
            })()
        ]);

        const list = Array.isArray(data?.data?.streams) ? data.data.streams : [];
        const isSecure = host && !host.includes('localhost') && !host.includes('127.0.0.1');
        const proto = isSecure ? 'https' : 'http';
        const mbStreams = list
            .filter(s => s && s.url && !s.vipLocked)
            .sort((a, b) => Number(b.resolutions || 0) - Number(a.resolutions || 0))
            .map(s => {
                const isBlockedCdn = (s.url || '').includes('hakunaymatata.com');
                const finalUrl = (host && !isBlockedCdn)
                    ? `${proto}://${host}/proxy/stream/video.mp4?url=${encodeURIComponent(s.url)}&referer=${encodeURIComponent('https://movie-box.co/')}`
                    : s.url;
                return {
                    name: `🚀 [4K / VLC] MovieBox ${s.resolutions || 'HD'}p`,
                    title: `${cleanTitle || 'MovieBox'} • ${s.format || 'MP4'} (${s.codecName || 'H264'}) • External VLC / MX`,
                    url: finalUrl,
                    behaviorHints: { notWebReady: isBlockedCdn, proxyHeaders: { request: { Referer: 'https://movie-box.co/' } } },
                    isWebPlayable: !isBlockedCdn
                };
            });
        // Put verified Castle direct HLS first for 100% instant browser playback, followed by MovieBox MP4
        return { streams: [...castleStreams, ...mbStreams] };
    } catch (e) {
        console.error('MovieBox stream error:', e.message);
        return { streams: [] };
    }
}

// ============================================================================
// 📺 NATIVE DESI SERIALS SCRAPER (StarPlus, Colors, Sony, Zee, SAB TV Daily HD)
// ============================================================================
const DESI_SERIALS_BASE = 'https://www.desi-serials.to';
let cachedDesiSerials = null;
let lastDesiSerialsFetch = 0;

const DESI_SERIALS_CHANNEL_POSTERS = {
    'star-plus': 'https://www.desi-serials.to/wp-content/uploads/2020/08/Star-Plus.jpg',
    'colors-tv': 'https://www.desi-serials.to/wp-content/uploads/2020/08/Colors-TV.jpg',
    'color-tv-hd': 'https://www.desi-serials.to/wp-content/uploads/2020/08/Colors-TV.jpg',
    'sony-tv': 'https://www.desi-serials.to/wp-content/uploads/2020/08/Sony-Tv.jpg',
    'zee-tv': 'https://www.desi-serials.to/wp-content/uploads/2020/08/Zee-Tv.jpg',
    'sab-tv': 'https://www.desi-serials.to/wp-content/uploads/2020/08/Sab-Tv.jpg',
    'sab-tv-hd': 'https://www.desi-serials.to/wp-content/uploads/2020/08/Sab-Tv.jpg',
    'star-bharat': 'https://www.desi-serials.to/wp-content/uploads/2020/08/Star-Bharat.jpg',
    'and-tv': 'https://www.desi-serials.to/wp-content/uploads/2020/08/And-Tv.jpg'
};
const desiShowPosterCache = new Map();

const DESI_SERIALS_CURATED = [
    ['star-plus', 'anupamaa', 'Anupamaa', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Star-Plus.jpg'],
    ['sab-tv-hd', 'taarak-mehta-ka-ooltah-chashmah', 'Taarak Mehta Ka Ooltah Chashmah', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Sab-Tv.jpg'],
    ['star-plus', 'yeh-rishta-kya-kehlata-hai', 'Yeh Rishta Kya Kehlata Hai', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Star-Plus.jpg'],
    ['star-plus', 'ghum-hai-kisikey-pyaar-meiin', 'Ghum Hai Kisikey Pyaar Meiin', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Star-Plus.jpg'],
    ['sony-tv', 'cid', 'CID', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Sony-Tv.jpg'],
    ['color-tv-hd', 'bigg-boss', 'Bigg Boss', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Colors-TV.jpg'],
    ['star-plus', 'jhanak', 'Jhanak', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Star-Plus.jpg'],
    ['star-plus', 'udne-ki-aasha', 'Udne Ki Aasha', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Star-Plus.jpg'],
    ['zee-tv', 'bhagya-lakshmi', 'Bhagya Lakshmi', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Zee-Tv.jpg'],
    ['zee-tv', 'kumkum-bhagya', 'Kumkum Bhagya', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Zee-Tv.jpg'],
    ['zee-tv', 'kundali-bhagya', 'Kundali Bhagya', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Zee-Tv.jpg'],
    ['color-tv-hd', 'parineetii', 'Parineetii', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Colors-TV.jpg'],
    ['color-tv-hd', 'mangal-lakshmi', 'Mangal Lakshmi', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Colors-TV.jpg'],
    ['color-tv-hd', 'shiv-shakti', 'Shiv Shakti', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Colors-TV.jpg'],
    ['color-tv-hd', 'laughter-chefs', 'Laughter Chefs', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Colors-TV.jpg'],
    ['sab-tv-hd', 'pushpa-impossible', 'Pushpa Impossible', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Sab-Tv.jpg'],
    ['sab-tv-hd', 'wagle-ki-duniya', 'Wagle Ki Duniya', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Sab-Tv.jpg'],
    ['sab-tv-hd', 'tenali-rama', 'Tenali Rama', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Sab-Tv.jpg'],
    ['sony-tv', 'indian-idol', 'Indian Idol', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Sony-Tv.jpg'],
    ['sony-tv', 'celebrity-masterchef', 'MasterChef India', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Sony-Tv.jpg'],
    ['star-plus', 'advocate-anjali-awasthi', 'Advocate Anjali Awasthi', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Star-Plus.jpg'],
    ['zee-tv', 'vasudha', 'Vasudha', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Zee-Tv.jpg'],
    ['zee-tv', 'jagriti', 'Jagriti', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Zee-Tv.jpg'],
    ['color-tv-hd', 'megha-barsenge', 'Megha Barsenge', 'https://www.desi-serials.to/wp-content/uploads/2020/08/Colors-TV.jpg']
].map(([ch, sl, name, poster]) => {
    const chLabel = ch.replace(/-hd(episodes)?/g, '').replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    return {
        id: `native:ds:${ch}:${sl}`,
        name,
        type: 'series',
        poster,
        background: poster,
        imdbRating: '8.5',
        description: `${name} (${chLabel}) • Daily Hindi TV Serial HD Episodes`,
        cat: 'SERIES',
        channelName: chLabel,
        isWebPlayable: true
    };
});

async function getNativeDesiSerialsCatalog() {
    const now = Date.now();
    if (cachedDesiSerials && cachedDesiSerials.length > 0 && (now - lastDesiSerialsFetch < 1800000)) {
        return cachedDesiSerials;
    }
    const items = [...DESI_SERIALS_CURATED];
    const seen = new Set(DESI_SERIALS_CURATED.map(it => it.id.split(':').slice(2).join('/')));
    try {
        const html = await fetchTextSimple(`${DESI_SERIALS_BASE}/`, 8000);
        const imgUrls = [...new Set((html.match(/https?:\/\/(?:www\.)?desi-serials\.to\/wp-content\/uploads\/[^"'\s]+\.(?:jpg|jpeg|png|webp)/gi) || []))];
        const regex = /<a[^>]+href="(https:\/\/www\.desi-serials\.to\/watch-online\/([a-z0-9-]+)\/([a-z0-9-]+)\/)"[^>]*>([^<]{2,80})<\/a>/gi;
        let m;
        while ((m = regex.exec(html)) !== null) {
            const channel = m[2];
            const slug = m[3];
            const rawName = m[4].replace(/&#038;/g, '&').replace(/&#8211;/g, '-').replace(/&#8217;/g, "'").trim();
            const key = `${channel}/${slug}`;
            if (!rawName || seen.has(key) || rawName.toLowerCase().includes('watch online')) continue;
            seen.add(key);
            const chLabel = channel.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
            const slugNorm = slug.replace(/-/g, '').toLowerCase();
            const matchedImg = desiShowPosterCache.get(key)
                || imgUrls.find(u => u.toLowerCase().replace(/[^a-z0-9]/g, '').includes(slugNorm.slice(0, 10)))
                || DESI_SERIALS_CHANNEL_POSTERS[channel]
                || 'https://www.desi-serials.to/wp-content/uploads/2020/08/Star-Plus.jpg';
            items.push({
                id: `native:ds:${channel}:${slug}`,
                name: rawName,
                type: 'series',
                poster: matchedImg,
                background: matchedImg,
                imdbRating: '8.5',
                description: `${rawName} (${chLabel}) • Daily Hindi TV Serial HD Episodes`,
                cat: 'SERIES',
                channelName: chLabel,
                isWebPlayable: true
            });
        }
    } catch (e) {
        console.warn('DesiSerials live scrape fallback to curated:', e.message);
    }
    cachedDesiSerials = items;
    lastDesiSerialsFetch = now;
    return items;
}

const desiSerialMetaCache = new Map();

async function getNativeDesiSerialMeta(channel, slug) {
    const cacheKey = `${channel}:${slug}`;
    const cached = desiSerialMetaCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts < 1800000)) return cached.meta;

    const showUrl = `${DESI_SERIALS_BASE}/watch-online/${channel}/${slug}/`;
    const fallbackPoster = DESI_SERIALS_CHANNEL_POSTERS[channel] || 'https://www.desi-serials.to/wp-content/uploads/2020/08/Star-Plus.jpg';
    const fallbackName = slug.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

    try {
        let html = '';
        let videos = [];
        let ogImg = fallbackPoster;
        let cleanShowName = fallbackName;

        try {
            html = await fetchTextSimple(showUrl, 10000, 0, { Referer: `${DESI_SERIALS_BASE}/` });
            ogImg = (html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i) || [])[1] || fallbackPoster;
            const h1 = (html.match(/<h1[^>]*>([^<]+)<\/h1>/i) || [])[1] || fallbackName;
            cleanShowName = h1.replace(/&#038;/g, '&').replace(/&#8211;/g, '-').replace(/Watch Online/gi, '').trim();
            const epRegex = /<h2[^>]*>[\s\S]*?<a[^>]+href="(https:\/\/www\.desi-serials\.to\/([^"]+))"[^>]*>([^<]+)<\/a>/gi;
            let m;
            let idx = 1;
            while ((m = epRegex.exec(html)) !== null && idx <= 30) {
                const epPath = m[2].replace(/\/+$/, '');
                const epTitle = m[3].replace(/&#038;/g, '&').replace(/&#8211;/g, '-').replace(/Watch Online/gi, '').trim();
                videos.push({
                    id: `native:dsep:${encodeURIComponent(epPath)}`,
                    title: epTitle,
                    season: 1,
                    episode: idx,
                    thumbnail: ogImg
                });
                idx++;
            }
        } catch (e) {
            // Fallback to WordPress RSS feed if HTML page was rate-limited
            const rss = await fetchTextSimple(`${showUrl}feed/`, 10000, 0, { Referer: `${DESI_SERIALS_BASE}/` });
            const itemRegex = /<item>[\s\S]*?<title>([^<]+)<\/title>[\s\S]*?<link>(https:\/\/www\.desi-serials\.to\/([^<]+))<\/link>/gi;
            let m;
            let idx = 1;
            while ((m = itemRegex.exec(rss)) !== null && idx <= 20) {
                const epTitle = m[1].replace(/&#038;/g, '&').replace(/&#8211;/g, '-').replace(/Watch Online/gi, '').trim();
                const epPath = m[3].replace(/\/+$/, '');
                videos.push({
                    id: `native:dsep:${encodeURIComponent(epPath)}`,
                    title: epTitle,
                    season: 1,
                    episode: idx,
                    thumbnail: ogImg
                });
                idx++;
            }
        }

        const meta = {
            id: `native:ds:${channel}:${slug}`,
            type: 'series',
            name: cleanShowName,
            poster: ogImg,
            background: ogImg,
            imdbRating: '8.5',
            description: `${cleanShowName} • Daily HD Episodes (Direct In-App HLS)`,
            videos
        };
        if (videos.length > 0) {
            desiSerialMetaCache.set(cacheKey, { meta, ts: Date.now() });
        }
        return meta;
    } catch (e) {
        console.error('DesiSerials meta error:', e.message);
        return null;
    }
}

async function getNativeDesiSerialStreams(encodedPath, host = '') {
    try {
        const epPath = decodeURIComponent(encodedPath);
        const epUrl = `${DESI_SERIALS_BASE}/${epPath}/`;
        const epHtml = await fetchTextSimple(epUrl, 10000);
        const tvLinks = [...new Set((epHtml.match(/https?:\/\/tvarticles\.org\/vid+d\.php\?id=\d+/gi) || []))];
        const streams = [];

        const tasks = tvLinks.slice(0, 3).map(async (tvUrl, idx) => {
            try {
                const tvHtml = await fetchTextSimple(tvUrl, 10000);
                const ifrMatch = tvHtml.match(/<iframe[^>]+src=['"](https?:\/\/flow\.tvlogy\.to\/[^'"]+)['"]/i);
                if (!ifrMatch) return null;
                const dsUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36';
                const flowHtml = await new Promise((resolve, reject) => {
                    https.get(ifrMatch[1], {
                        headers: { 'User-Agent': dsUa, 'Referer': 'https://tvarticles.org/' },
                        timeout: 10000
                    }, (r) => {
                        let b = ''; r.on('data', c => b += c); r.on('end', () => resolve(b));
                    }).on('error', reject);
                });
                const jm = flowHtml.match(/JuicyCodes\.Run\(([\s\S]*?)\);/);
                if (!jm) return null;
                const b64 = jm[1].replace(/["'\s+]/g, '');
                const decoded = Buffer.from(b64, 'base64').toString('utf8');
                const unpacked = unpackDeanEdwards(decoded);
                const m3u8 = (unpacked.match(/https?:\/\/[^"'\s]+\.m3u8[^"'\s]*/i) || [])[0];
                if (!m3u8) return null;
                let finalUrl = m3u8;
                if (host) {
                    const isSecure = !host.includes('localhost') && !host.includes('127.0.0.1');
                    const proto = isSecure ? 'https' : 'http';
                    finalUrl = `${proto}://${host}/proxy/stream/playlist.m3u8?url=${encodeURIComponent(m3u8)}&referer=${encodeURIComponent('https://flow.tvlogy.to/')}&ua=${encodeURIComponent(dsUa)}`;
                }
                return {
                    name: `⚡ [In-App Player] DesiSerials HD Server ${idx + 1}`,
                    title: `Full Episode • 720p Direct HLS`,
                    url: finalUrl,
                    behaviorHints: { notWebReady: false },
                    isWebPlayable: true
                };
            } catch (e) {
                return null;
            }
        });
        const resolved = (await Promise.all(tasks)).filter(Boolean);
        streams.push(...resolved);
        return { streams };
    } catch (e) {
        console.error('DesiSerials stream error:', e.message);
        return { streams: [] };
    }
}

// ============================================================================
// 📻 NATIVE RADIO INDIA FM (Verified 200 OK Hindi, Gujarati, Retro, News FM)
// ============================================================================
let cachedRadioIndia = null;
let lastRadioIndiaFetch = 0;
const nativeRadioStreamMap = new Map();

function probeAudioStream(u, timeoutMs = 3500) {
    return new Promise((resolve) => {
        if (!u || !u.startsWith('https://')) return resolve(false);
        const r = https.get(u, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: timeoutMs }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.destroy();
                return probeAudioStream(res.headers.location, timeoutMs).then(resolve);
            }
            const ct = (res.headers['content-type'] || '').toLowerCase();
            const ok = res.statusCode === 200 && (ct.includes('audio') || ct.includes('mpegurl') || ct.includes('octet-stream') || ct.includes('ogg'));
            res.destroy();
            resolve(ok);
        });
        r.on('error', () => resolve(false));
        r.on('timeout', () => { r.destroy(); resolve(false); });
    });
}

async function getNativeRadioIndiaCatalog() {
    const now = Date.now();
    if (cachedRadioIndia && (now - lastRadioIndiaFetch < 1800000)) {
        return cachedRadioIndia;
    }
    try {
        const [inStations, gujStations] = await Promise.all([
            fetchJson('https://de1.api.radio-browser.info/json/stations/bycountrycodeexact/IN?limit=55&order=votes&reverse=true&hidebroken=true', {}, 10000).catch(() => []),
            fetchJson('https://de1.api.radio-browser.info/json/stations/bylanguage/gujarati?limit=20&order=votes&reverse=true&hidebroken=true', {}, 8000).catch(() => [])
        ]);
        const combined = [...(Array.isArray(gujStations) ? gujStations : []), ...(Array.isArray(inStations) ? inStations : [])];
        const seenUrls = new Set();
        const candidates = [];
        for (const s of combined) {
            const u = (s.url_resolved || s.url || '').trim();
            if (!u.startsWith('https://') || u.includes('zeno.fm') || seenUrls.has(u) || !s.name) continue;
            seenUrls.add(u);
            candidates.push({
                name: s.name.trim(),
                url: u,
                logo: (s.favicon && s.favicon.startsWith('https://')) ? s.favicon : BRAND_LOGO,
                lang: (s.language || 'Hindi / Indian').trim(),
                tags: (s.tags || 'FM Radio').trim()
            });
        }
        const checked = await Promise.all(candidates.slice(0, 24).map(async (st) => {
            const ok = await probeAudioStream(st.url, 2500);
            if (!ok) return null;
            const hash = crypto.createHash('md5').update(st.url).digest('hex').slice(0, 12);
            const id = `native:radio:${hash}`;
            const item = {
                id,
                name: `📻 ${st.name}`,
                type: 'tv',
                poster: st.logo,
                background: st.logo,
                cat: 'RADIO',
                url: st.url,
                quality: 'FM Live',
                description: `${st.name} • ${st.lang} • Live Verified Indian FM Radio`,
                isWebPlayable: true
            };
            nativeRadioStreamMap.set(id, item);
            return item;
        }));
        const verified = checked.filter(Boolean);
        if (verified.length > 0) {
            cachedRadioIndia = verified;
            lastRadioIndiaFetch = now;
        }
        return verified.length > 0 ? verified : (cachedRadioIndia || []);
    } catch (e) {
        console.error('Radio India catalog error:', e.message);
        return cachedRadioIndia || [];
    }
}

async function getNativeRadioStream(radioId) {
    let st = nativeRadioStreamMap.get(radioId);
    if (!st) {
        await getNativeRadioIndiaCatalog();
        st = nativeRadioStreamMap.get(radioId);
    }
    if (!st || !st.url) return { streams: [] };
    return {
        streams: [{
            name: `📻 [Live Radio] ${st.name.replace(/^📻\s*/, '')}`,
            title: `${st.description} • Direct Audio Stream`,
            url: st.url,
            behaviorHints: { notWebReady: false },
            isWebPlayable: true
        }]
    };
}

// ============================================================================
// 🎧 NATIVE GOLDEN AUDIOBOOKS (Modern Bestsellers • Direct MP3 Chapters)
// ============================================================================
let cachedGoldenBooks = null;
let lastGoldenBooksFetch = 0;
const goldenBookCache = new Map();

function decodeHtmlEntitiesSimple(s) {
    return (s || '')
        .replace(/&#8211;|&#8212;/g, '–')
        .replace(/&#8217;|&#8216;/g, "'")
        .replace(/&#8220;|&#8221;/g, '"')
        .replace(/&#038;|&amp;/g, '&')
        .replace(/<[^>]+>/g, '')
        .trim();
}

async function getNativeGoldenAudiobooksCatalog(searchQuery = '') {
    const q = (searchQuery || '').trim();
    const now = Date.now();
    if (!q && cachedGoldenBooks && (now - lastGoldenBooksFetch < 3600000)) {
        return cachedGoldenBooks;
    }
    try {
        const apiUrl = q
            ? `https://goldenaudiobooks.com/wp-json/wp/v2/posts?per_page=12&_fields=id,title,content,excerpt,_links&_embed=wp:featuredmedia&search=${encodeURIComponent(q)}`
            : 'https://goldenaudiobooks.com/wp-json/wp/v2/posts?per_page=18&_fields=id,title,content,excerpt,_links&_embed=wp:featuredmedia';
        const posts = await fetchJson(apiUrl, {}, 12000);
        if (!Array.isArray(posts)) return cachedGoldenBooks || [];
        const items = [];
        for (const p of posts) {
            if (!p || !p.id || !p.title?.rendered) continue;
            const rawHtml = p.content?.rendered || '';
            const mp3s = [...new Set((rawHtml.match(/https?:\/\/[^"'\s<>]+\.mp3[^"'\s<>]*/gi) || []))];
            if (mp3s.length === 0) continue;
            const cleanTitle = decodeHtmlEntitiesSimple(p.title.rendered).replace(/\s*Audiobook\s*$/i, '').trim();
            const poster = p._embedded?.['wp:featuredmedia']?.[0]?.source_url || BRAND_LOGO;
            const desc = decodeHtmlEntitiesSimple(p.excerpt?.rendered || '').slice(0, 220) || `${cleanTitle} • ${mp3s.length} MP3 Chapters`;
            const id = `native:ga:${p.id}`;
            const item = {
                id,
                name: `🎧 ${cleanTitle}`,
                type: 'series',
                poster,
                background: poster,
                cat: 'AUDIOBOOKS',
                imdbRating: '9.2',
                description: `${cleanTitle} • ${mp3s.length} Chapters • Modern Bestseller MP3`,
                isWebPlayable: true
            };
            goldenBookCache.set(String(p.id), {
                meta: {
                    id,
                    type: 'series',
                    name: cleanTitle,
                    poster,
                    background: poster,
                    description: desc,
                    videos: mp3s.map((u, idx) => ({
                        id: `native:gach:${p.id}:${encodeURIComponent(u)}`,
                        title: `Part ${idx + 1}`,
                        season: 1,
                        episode: idx + 1,
                        thumbnail: poster
                    }))
                },
                mp3s
            });
            items.push(item);
        }
        if (!q && items.length > 0) {
            cachedGoldenBooks = items;
            lastGoldenBooksFetch = now;
        }
        return items;
    } catch (e) {
        console.error('GoldenAudiobook catalog error:', e.message);
        return cachedGoldenBooks || [];
    }
}

async function getNativeGoldenAudiobookMeta(postId) {
    const cached = goldenBookCache.get(String(postId));
    if (cached?.meta) return cached.meta;
    try {
        const p = await fetchJson(`https://goldenaudiobooks.com/wp-json/wp/v2/posts/${encodeURIComponent(postId)}?_embed=1`, {}, 10000);
        if (!p || !p.id) return null;
        const mp3s = [...new Set(((p.content?.rendered || '').match(/https?:\/\/[^"'\s<>]+\.mp3[^"'\s<>]*/gi) || []))];
        const cleanTitle = decodeHtmlEntitiesSimple(p.title?.rendered || 'Audiobook').replace(/\s*Audiobook\s*$/i, '').trim();
        const poster = p._embedded?.['wp:featuredmedia']?.[0]?.source_url || BRAND_LOGO;
        const meta = {
            id: `native:ga:${p.id}`,
            type: 'series',
            name: cleanTitle,
            poster,
            background: poster,
            description: decodeHtmlEntitiesSimple(p.excerpt?.rendered || '').slice(0, 220) || cleanTitle,
            videos: mp3s.map((u, idx) => ({
                id: `native:gach:${p.id}:${encodeURIComponent(u)}`,
                title: `Part ${idx + 1}`,
                season: 1,
                episode: idx + 1,
                thumbnail: poster
            }))
        };
        goldenBookCache.set(String(p.id), { meta, mp3s });
        return meta;
    } catch (e) {
        return null;
    }
}

// ============================================================================
// 🎧 NATIVE LIBRIVOX AUDIOBOOKS (Direct archive.org MP3 Chapter Streams)
// ============================================================================
let cachedAudiobooks = null;
let lastAudiobooksFetch = 0;

async function getNativeAudiobooksCatalog(searchQuery = '') {
    const q = (searchQuery || '').trim();
    const now = Date.now();
    if (!q && cachedAudiobooks && (now - lastAudiobooksFetch < 3600000)) {
        return cachedAudiobooks;
    }
    try {
        const apiUrl = q
            ? `https://librivox.org/api/feed/audiobooks/?format=json&coverart=1&title=^${encodeURIComponent(q)}&limit=25`
            : 'https://librivox.org/api/feed/audiobooks/?format=json&coverart=1&limit=40&offset=0';
        const data = await fetchJson(apiUrl, {}, 12000);
        const books = Array.isArray(data?.books) ? data.books : [];
        const items = books.filter(b => b && b.id && b.title).map(b => {
            const author = Array.isArray(b.authors) && b.authors[0]
                ? `${b.authors[0].first_name || ''} ${b.authors[0].last_name || ''}`.trim()
                : 'LibriVox';
            const rawCover = b.coverart_jpg || b.coverart_thumbnail || '';
            const poster = rawCover ? rawCover.replace(/^http:\/\//i, 'https://') : BRAND_LOGO;
            return {
                id: `native:ab:${b.id}`,
                name: `🎧 ${b.title}`,
                type: 'series',
                poster,
                background: poster,
                cat: 'AUDIOBOOKS',
                imdbRating: '9.0',
                description: `${b.title} by ${author} • ${b.totaltime || 'Full Audiobook'} • Free MP3 Chapters`,
                isWebPlayable: true
            };
        });
        if (!q && items.length > 0) {
            cachedAudiobooks = items;
            lastAudiobooksFetch = now;
        }
        return items;
    } catch (e) {
        console.error('LibriVox catalog error:', e.message);
        return cachedAudiobooks || [];
    }
}

const librivoxMetaCache = new Map();

async function getNativeAudiobookMeta(bookId) {
    const cached = librivoxMetaCache.get(bookId);
    if (cached && (Date.now() - cached.ts < 3600000)) { // 60 mins TTL cache
        return cached.data;
    }
    try {
        const data = await fetchJson(`https://librivox.org/api/feed/audiobooks/?format=json&coverart=1&id=${encodeURIComponent(bookId)}&extended=1`, {}, 12000);
        const b = Array.isArray(data?.books) ? data.books[0] : null;
        if (!b) return null;
        const rawCover = b.coverart_jpg || b.coverart_thumbnail || '';
        const poster = rawCover ? rawCover.replace(/^http:\/\//i, 'https://') : BRAND_LOGO;
        const sections = Array.isArray(b.sections) ? b.sections : [];
        const videos = sections.filter(s => s && s.listen_url).map((s, idx) => ({
            id: `native:abch:${bookId}:${encodeURIComponent(s.listen_url)}`,
            title: s.title || `Chapter ${idx + 1}`,
            season: 1,
            episode: Number(s.section_number) || (idx + 1),
            thumbnail: poster
        }));
        const metaObj = {
            id: `native:ab:${bookId}`,
            type: 'series',
            name: b.title,
            poster,
            background: poster,
            description: (b.description || '').replace(/<[^>]+>/g, '').trim() || `${b.title} • LibriVox Audiobook`,
            videos
        };
        if (librivoxMetaCache.size > 200) {
            const firstKey = librivoxMetaCache.keys().next().value;
            if (firstKey) librivoxMetaCache.delete(firstKey);
        }
        librivoxMetaCache.set(bookId, { ts: Date.now(), data: metaObj });
        return metaObj;
    } catch (e) {
        return null;
    }
}

const CASTLE_CURATED_SERIES = [{"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS8xMDI2MjI0Mjc4OTcwMzIwNw==", "name": "Panchayat", "type": "series", "poster": "https://img1.fodcyy.com/image/cae47aafa442ab9d6f78541d4ab9a38a1f8e5edc.jpg", "cat": "SERIES", "imdbRating": "8.6", "description": "Panchayat • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS83ODQ3MTQzMjUyNTM1Mjk2", "name": "Mirzapur", "type": "series", "poster": "https://img1.fhxod.com/7d0be6c4-fbfe-4746-8324-4978b621a087.jpg", "cat": "SERIES", "imdbRating": "8.6", "description": "Mirzapur • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS85MjIzMTYxNDc5NzA0NTM0", "name": "The Family Man", "type": "series", "poster": "https://img1.fhxod.com/d8abc2fc-9386-477f-8ef2-2ec8ba0d022d.webp", "cat": "SERIES", "imdbRating": "8.6", "description": "The Family Man • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS84ODQ2NjQyNjk2MzkxNjgw", "name": "Special OPS", "type": "series", "poster": "https://img1.bhcxy.com/45853c67-c80c-46fe-a9e6-064716457ca2.jpeg", "cat": "SERIES", "imdbRating": "8.6", "description": "Special OPS • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS81NTkwMTA4MDIyNjUxOTA0", "name": "Sacred Games", "type": "series", "poster": "https://img1.bhcxy.com/film-movie-photo/e2f9f17524ef4decac90c6cfccbf8040.jpg", "cat": "SERIES", "imdbRating": "8.6", "description": "Sacred Games • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS81Njk5MzM2NTQxNzg5MTg0", "name": "Scam 1992 - The Harshad Mehta Story", "type": "series", "poster": "https://img1.bhcxy.com/image/4dc813cba366712f14529f18ca46a3c5.jpg", "cat": "SERIES", "imdbRating": "8.6", "description": "Scam 1992 - The Harshad Mehta Story • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS83OTM3MzcyODI1MTcyOTky", "name": "Farzi", "type": "series", "poster": "https://img1.fodcyy.com/image/fce2ce0a6aa3cbb6582556a1f907eb40.jpg", "cat": "SERIES", "imdbRating": "8.6", "description": "Farzi • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS82ODk4NjIwNTkxMDQ4NzA0", "name": "Asur: Welcome to Your Dark Side", "type": "series", "poster": "https://img1.fhxod.com/image/b947a3f59734b1991b284d86ad21cbca228dca88.jpg", "cat": "SERIES", "imdbRating": "8.6", "description": "Asur: Welcome to Your Dark Side • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS85ODQ1NTAxMDE4MjUyOTA5", "name": "Gullak", "type": "series", "poster": "https://img1.fhxod.com/image/06b65b2d5cc59c3f95a5fb3125356242f0f2982d.jpg", "cat": "SERIES", "imdbRating": "8.6", "description": "Gullak • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS83ODIyMDk0MzcyODQxNDcy", "name": "Kota Factory", "type": "series", "poster": "https://img1.fhxod.com/09397378-9ae0-4736-8c9c-49d45efe72fd.jpg", "cat": "SERIES", "imdbRating": "8.6", "description": "Kota Factory • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS85NTk5MDc3OTkyMzc5MTA1", "name": "Aspirants", "type": "series", "poster": "https://img1.fhxod.com/4274a2a0-c2c5-4b89-816c-1d60dd0b8b8c.jpg", "cat": "SERIES", "imdbRating": "8.6", "description": "Aspirants • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS84MTAxNDM5MTY4OTQ2MTc2", "name": "Taaza Khabar", "type": "series", "poster": "https://img1.fhxod.com/68e929b7-5846-4c5e-918b-c6eceb3e855e.jfif", "cat": "SERIES", "imdbRating": "8.6", "description": "Taaza Khabar • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS82OTQzNTg5NTU1OTAzNDg4", "name": "Loki", "type": "series", "poster": "https://img1.fhxod.com/image/e4f6d043cb4395c8f273a8e272bae6e088e6b791.jpg", "cat": "SERIES", "imdbRating": "8.6", "description": "Loki • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS84NjkzMjMyMzk3NjQ5OTIw", "name": "Wednesday", "type": "series", "poster": "https://img1.fodcyy.com/image/0637ed23d6ac03ca0dfd87a0469d9171b51900b7.jpg", "cat": "SERIES", "imdbRating": "8.6", "description": "Wednesday • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS85NDI3MjM4OTA4ODExNjU3", "name": "The Boys", "type": "series", "poster": "https://img1.fhxod.com/image/9017d5902c8a2a02f7aeb180456cabbc02bce00c.jpg", "cat": "SERIES", "imdbRating": "8.6", "description": "The Boys • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS84ODE5MzMxMDAwODE1NjE2", "name": "Stranger Things", "type": "series", "poster": "https://img1.fodcyy.com/image/5bbda328b46682363a3c940466d2e0617b53a2e0.jpg", "cat": "SERIES", "imdbRating": "8.6", "description": "Stranger Things • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS81NjU4MDk4MDk4MTU2NTQ0", "name": "Money Heist", "type": "series", "poster": "https://img1.fodcyy.com/image/0ac7e2779773ad917431254b26e41270.jpg", "cat": "SERIES", "imdbRating": "8.6", "description": "Money Heist • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}, {"id": "cnc:Q2FzdGxlVFY6Omh0dHBzOi8vYXBpLmhsb3diLmNvbS84NzI3Mjc0MTk3NDkwNjg4", "name": "Squid Game", "type": "series", "poster": "https://img1.fodcyy.com/image/9965fc61bd82704357e628fb62377e9acb07fb0a.jpg", "cat": "SERIES", "imdbRating": "8.6", "description": "Squid Game • Castle TV In-App Web Play (No VLC Required)", "isWebPlayable": true}];

let cachedWebSeriesCatalog = null;
let lastWebSeriesCatalogFetch = 0;

async function getNativeWebSeriesCatalog() {
    const now = Date.now();
    if (cachedWebSeriesCatalog && (now - lastWebSeriesCatalogFetch < 900000)) { // 15 mins cache
        return cachedWebSeriesCatalog;
    }

    const items = [...CASTLE_CURATED_SERIES];
    const seenSlugs = new Set(CASTLE_CURATED_SERIES.map(s => s.id));

    try {
        const castleLiveSeries = await getNativeCastleCatalog('', 'series');
        if (Array.isArray(castleLiveSeries)) {
            for (const s of castleLiveSeries) {
                const nameKey = (s.name || '').toLowerCase().trim();
                if (nameKey && !seenSlugs.has(s.id) && !items.some(x => (x.name || '').toLowerCase().trim() === nameKey)) {
                    seenSlugs.add(s.id);
                    items.push(s);
                }
            }
        }
    } catch (e) {}

    try {
        const domains = await getLiveDomains();
        const baseDomain = domains.HDHUB4u || 'https://new19.hdhub4u.cl';

        // Concurrently scrape pages 1, 2, 3 from /category/web-series/
        const pagePromises = [1, 2, 3].map(page => {
            const pageUrl = page === 1 ? `${baseDomain}/category/web-series/` : `${baseDomain}/category/web-series/page/${page}/`;
            return fetchHtml(pageUrl, { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, 8000).catch(() => null);
        });

        const pagesHtml = await Promise.all(pagePromises);
        const regex = /<a[^>]+href="([^"]+)"[^>]+(?:aria-label|title)="([^"]+)"[^>]*>[\s\S]*?<img[^>]+src="([^"]+)"/gi;

        for (const html of pagesHtml) {
            if (!html) continue;
            let match;
            while ((match = regex.exec(html)) !== null) {
                const href = match[1];
                const rawTitle = match[2];
                const poster = match[3];

                if (rawTitle && href && href !== '/' && !href.includes('/disclaimer/') && !href.includes('app-download')) {
                    const slug = href.replace(/^https?:\/\/[^\/]+/, '').replace(/^\//, '').replace(/\/$/, '');
                    if (slug && !seenSlugs.has(slug)) {
                        seenSlugs.add(slug);
                        const cleanTitle = rawTitle.replace(/&#038;/g, '&').replace(/&#8211;/g, '-').replace(/\|.*$/, '').trim();
                        const fullPoster = poster.startsWith('http') ? poster : `${baseDomain}${poster}`;

                        items.push({
                            id: `native:hdhub:${slug}`,
                            name: cleanTitle,
                            type: 'series',
                            poster: fullPoster,
                            background: fullPoster,
                            description: `${cleanTitle} • Complete Seasons & Episodes with Multi-Audio Direct Streams.`,
                            cat: 'SERIES',
                            imdbRating: '8.4',
                            genres: ['Web Series', 'Drama']
                        });
                    }
                }
            }
        }

        if (items.length > 0) {
            cachedWebSeriesCatalog = items;
            lastWebSeriesCatalogFetch = now;
            return items;
        }
    } catch (err) {
        console.error('Error fetching native web series catalog:', err.message);
    }
    return items.length > 0 ? items : (cachedWebSeriesCatalog || CASTLE_CURATED_SERIES);
}

const cachedHDHubSearch = new Map();

function isUrlAlive(targetUrl, extraHeaders = {}, timeoutMs = 2600) {
    return new Promise((resolve) => {
        if (!targetUrl || !targetUrl.startsWith('http')) return resolve(false);
        try {
            const parsed = url.parse(targetUrl);
            const client = parsed.protocol === 'https:' ? https : http;
            const req = client.request({
                hostname: parsed.hostname,
                port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
                path: parsed.path,
                method: 'GET',
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                    'Range': 'bytes=0-0',
                    ...extraHeaders
                },
                timeout: timeoutMs
            }, (res) => {
                res.resume();
                const ok = res.statusCode >= 200 && res.statusCode < 400;
                resolve(ok);
            });
            req.on('error', () => resolve(false));
            req.on('timeout', () => { req.destroy(); resolve(false); });
            req.end();
        } catch (e) {
            resolve(false);
        }
    });
}

async function getNativeHDHub4uCatalog(query = '') {
    const q = (query || '').trim();
    const now = Date.now();
    if (!q && cachedHDHubCatalog && (now - lastHDHubCatalogFetch < 900000)) { // 15 mins cache
        return cachedHDHubCatalog;
    }
    if (q) {
        const hit = cachedHDHubSearch.get(q.toLowerCase());
        if (hit && (now - hit.ts < 900000)) return hit.metas;
    }

    try {
        const domains = await getLiveDomains();
        const baseDomain = domains.HDHUB4u || 'https://new19.hdhub4u.cl';
        const targetUrl = q ? `${baseDomain}/?s=${encodeURIComponent(q)}` : baseDomain;
        const html = await fetchHtml(targetUrl, { 'Referer': baseDomain }, 7000);
        
        const regex = /<a[^>]+href="([^"]+)"[^>]+(?:aria-label|title)="([^"]+)"[^>]*>[\s\S]*?<img[^>]+src="([^"]+)"/gi;
        let match;
        const items = [];
        const seenSlugs = new Set();
        
        while ((match = regex.exec(html)) !== null) {
            const href = match[1];
            const rawTitle = match[2];
            const poster = match[3];
            
            if (rawTitle && href && href !== '/' && !href.includes('/disclaimer/') && !href.includes('app-download')) {
                const slug = href.replace(/^https?:\/\/[^\/]+/, '').replace(/^\//, '').replace(/\/$/, '');
                if (slug && !seenSlugs.has(slug)) {
                    seenSlugs.add(slug);
                    const cleanTitle = rawTitle.replace(/&#038;/g, '&').replace(/\|.*$/, '').trim();
                    if (q) {
                        const qLow = q.toLowerCase();
                        if (!cleanTitle.toLowerCase().includes(qLow) && !slug.toLowerCase().includes(qLow)) continue;
                    }
                    const isSeries = cleanTitle.toLowerCase().includes('season') || cleanTitle.toLowerCase().includes('series') || cleanTitle.toLowerCase().includes('ep-');
                    const fullPoster = poster.startsWith('http') ? poster : `${baseDomain}${poster}`;
                    
                    items.push({
                        id: `native:hdhub:${slug}`,
                        name: cleanTitle,
                        type: isSeries ? 'series' : 'movie',
                        poster: fullPoster,
                        background: fullPoster,
                        description: `${cleanTitle} • Available in 4K UHD & 1080p Multi-Audio directly extracted from HDHub4u high-speed mirrors.`,
                        genres: isSeries ? ['Web Series', 'Drama'] : ['Movie', 'Action']
                    });
                }
            }
        }
        
        if (items.length > 0) {
            if (q) {
                if (cachedHDHubSearch.size > 40) cachedHDHubSearch.clear();
                cachedHDHubSearch.set(q.toLowerCase(), { ts: now, metas: items });
            } else {
                cachedHDHubCatalog = items;
                lastHDHubCatalogFetch = now;
            }
            return items;
        }
    } catch(err) {
        console.error('Error fetching native HDHub4u catalog:', err.message);
    }
    return q ? [] : (cachedHDHubCatalog || []);
}

async function getNativeHDHub4uStreams(slug, host = '') {
    try {
        const domains = await getLiveDomains();
        const baseDomain = domains.HDHUB4u || 'https://new19.hdhub4u.cl';
        const moviePageUrl = `${baseDomain}/${slug}/`;
        const pageHtml = await fetchHtml(moviePageUrl, { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });

        const streams = [];

        // 1. Direct HLS 1080p via hdstream4u / hubstream player unpacker (proxied with Referer/UA to prevent 403!)
        const streamLinkMatch = pageHtml.match(/https?:\/\/(?:[a-zA-Z0-9-]+\.)?(?:hdstream4u|hubstream)\.[a-z]+\/file\/[a-zA-Z0-9]+/i);
        if (streamLinkMatch) {
            try {
                const streamUrl = streamLinkMatch[0];
                const hdUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
                const streamPageHtml = await fetchHtml(streamUrl, {
                    'User-Agent': hdUa,
                    'Referer': moviePageUrl
                }, 5000);

                const scripts = streamPageHtml.match(/<script[^>]*>([\s\S]*?)<\/script>/gi) || [];
                for (const s of scripts) {
                    if (s.includes('eval(function(p,a,c,k,e,d)')) {
                        const unpacked = unpackDeanEdwards(s);
                        if (unpacked) {
                            const m3u8Match = unpacked.match(/https?:\/\/[^\s"']+\.m3u8[^\s"']*/);
                            if (m3u8Match) {
                                const isSecure = host && !host.includes('localhost') && !host.includes('127.0.0.1');
                                const proto = isSecure ? 'https' : 'http';
                                const proxiedM3u8 = host
                                    ? `${proto}://${host}/proxy/stream/playlist.m3u8?url=${encodeURIComponent(m3u8Match[0])}&referer=${encodeURIComponent(streamUrl)}&ua=${encodeURIComponent(hdUa)}`
                                    : m3u8Match[0];
                                streams.push({
                                    name: '⚡ [In-App Player] HDHub4u 1080p HLS',
                                    title: 'Full HD 1080p • Multi-Audio (Hindi / Gujarati / English)',
                                    url: proxiedM3u8,
                                    isWebPlayable: true,
                                    behaviorHints: {
                                        notWebReady: false
                                    }
                                });
                                break;
                            }
                        }
                    }
                }
            } catch(e) {
                console.error('Error resolving hdstream4u for slug:', slug, e.message);
            }
        }

        // 2. Quality mirrors (hubcdn, hubdrive, hubcloud, etc.) — skip trailer-only links
        const linkRegex = /href="([^"]+)"[^>]*>([^<]+)<\/a>/gi;
        let lMatch;
        const qualityLinks = [];
        while ((lMatch = linkRegex.exec(pageHtml)) !== null) {
            const lHref = lMatch[1];
            const lText = lMatch[2].trim();
            if (/trailer|teaser|sample/i.test(lText) || /trailer/i.test(lHref)) continue;
            if (lHref.includes('hubcdn') || lHref.includes('hubdrive') || lHref.includes('hubcloud') || lHref.includes('greenmotors')) {
                qualityLinks.push({ url: lHref, text: lText });
            }
        }

        // Resolve each hub file link to direct video bucket (e.g. Cloudflare R2 / HubCDN direct)
        for (const item of qualityLinks.slice(0, 4)) {
            try {
                const hubHtml = await fetchHtml(item.url, { 'Referer': moviePageUrl }, 4500);
                const base64Match = hubHtml.match(/\?r=([a-zA-Z0-9+/=]+)/);
                if (base64Match) {
                    const decoded = Buffer.from(base64Match[1], 'base64').toString('utf8');
                    const linkParam = decoded.match(/link=([^&]+)/);
                    if (linkParam) {
                        const directUrl = decodeURIComponent(linkParam[1]);
                        const qName = item.text.replace(/⚡/g, '').trim() || 'Direct Video';
                        streams.push({
                            name: `💎 [Direct R2] ${qName}`,
                            title: `${qName} • High-Speed Direct Stream (Multi-Audio)`,
                            url: directUrl,
                            isWebPlayable: true,
                            behaviorHints: { notWebReady: false }
                        });
                    }
                }
            } catch(e) {
                // If resolving direct link times out, skip to next
            }
        }

        // Verify extracted streams are alive (drop 404/429/502 dead links before returning)
        let verifiedStreams = streams;
        if (streams.length > 0) {
            const checks = await Promise.all(streams.map(s => isUrlAlive(s.hlsUrl || s.url, s.behaviorHints?.proxyHeaders?.request || {}, 2800)));
            verifiedStreams = streams.filter((_, idx) => checks[idx]);
        }

        // If no alive HLS/R2 stream was extracted (e.g. dead 429/502 host or trailer-only), fall back to Castle HLS + MoviesDrive R2
        if (verifiedStreams.length === 0) {
            const fallback = await resolveByTitleMultiEngine(slug, false);
            if (fallback?.streams?.length) {
                verifiedStreams.push(...fallback.streams);
            }
        }

        return { streams: verifiedStreams };
    } catch(err) {
        console.error(`Error resolving HDHub4u stream for ${slug}:`, err.message);
        return { streams: [] };
    }
}

// 🍿 Native In-House Scraper: VegaMovies 4K UHD & Dual Audio Direct Extractor (Zero Bridge Dependency)
let cachedVegaCatalog = null;
let lastVegaCatalogFetch = 0;

async function getNativeVegaMoviesCatalog() {
    const now = Date.now();
    if (cachedVegaCatalog && (now - lastVegaCatalogFetch < 900000)) { // 15 mins cache
        return cachedVegaCatalog;
    }

    try {
        const domains = await getLiveDomains();
        const baseDomain = domains.vegamovies || 'https://vegamoviez.im';
        const html = await fetchHtml(baseDomain);

        const regex = /<a[^>]+href="([^"]+)"[^>]*>[\s\S]*?<img[^>]+src="([^"]+)"[^>]*alt="([^"]*)"/gi;
        let match;
        const items = [];
        const seenSlugs = new Set();

        while ((match = regex.exec(html)) !== null) {
            const href = match[1];
            const poster = match[2];
            const rawTitle = match[3];

            if (rawTitle && href && href.includes('/download-')) {
                const slug = href.replace(/^https?:\/\/[^\/]+/, '').replace(/^\//, '').replace(/\/$/, '');
                if (slug && !seenSlugs.has(slug)) {
                    seenSlugs.add(slug);
                    const cleanTitle = rawTitle.replace(/^Download\s+/i, '').replace(/&#038;/g, '&').replace(/WEB-DL.*$/i, '').replace(/BluRay.*$/i, '').trim();
                    const isSeries = slug.includes('season') || cleanTitle.toLowerCase().includes('season');
                    const fullPoster = poster.startsWith('http') ? poster : `${baseDomain}${poster}`;

                    items.push({
                        id: `native:vega:${slug}`,
                        name: cleanTitle,
                        type: isSeries ? 'series' : 'movie',
                        poster: fullPoster,
                        background: fullPoster,
                        description: `${cleanTitle} • Available in 4K UHD, HDR & Dual Audio directly extracted from VegaMovies.`,
                        genres: isSeries ? ['Web Series', 'Dual Audio'] : ['Movie', '4K UHD']
                    });
                }
            }
        }

        if (items.length > 0) {
            cachedVegaCatalog = items;
            lastVegaCatalogFetch = now;
            return items;
        }
    } catch(err) {
        console.error('Error fetching native VegaMovies catalog:', err.message);
    }
    return cachedVegaCatalog || [];
}

async function getNativeVegaMoviesStreams(slug) {
    try {
        const streams = [];

        // 1. Run strict multi-engine resolution in parallel with VegaMovies nexdrive -> HubCloud-Direct & Google Fast mirrors
        const [multiRes, vegaDirect] = await Promise.all([
            resolveByTitleMultiEngine(slug, false).catch(() => ({ streams: [] })),
            (async () => {
                const found = [];
                const seenUrl = new Set();
                try {
                    const domains = await getLiveDomains();
                    const baseDomain = (domains.vegamovies || 'https://vegamoviez.im').replace(/\/+$/, '');
                    const moviePageUrl = `${baseDomain}/${slug}/`;
                    const pageHtml = await fetchHtml(moviePageUrl, { 'User-Agent': REDOWAN_BROWSER_UA }, 6500);
                    const nexRegex = /href=["']([^"']*nexdrive[^"']*)["']/gi;
                    let nMatch;
                    const nexLinks = [];
                    while ((nMatch = nexRegex.exec(pageHtml)) !== null) {
                        const nu = nMatch[1].replace(/&amp;/g, '&').trim();
                        if (nu && !nexLinks.includes(nu)) nexLinks.push(nu);
                    }
                    await Promise.all(nexLinks.slice(0, 3).map(async (nexUrl) => {
                        try {
                            const nexHtml = await fetchHtml(nexUrl, { 'User-Agent': REDOWAN_BROWSER_UA, 'Referer': moviePageUrl }, 5500);
                            // Extract HubCloud-Direct (/box/ or /drive/) links via shared HubCloud extractor
                            const hubMatches = [...nexHtml.matchAll(/href=["'](https?:\/\/hubcloud\.[^"']+)["']/gi)]
                                .map(m => m[1].replace(/&amp;/g, '&').trim());
                            const uniqueHubs = [...new Set(hubMatches)].slice(0, 2);
                            const hubStreamsList = await Promise.all(
                                uniqueHubs.map(hu => extractHubCloudDirect(hu, '', 'VegaMovies').catch(() => []))
                            );
                            for (const list of hubStreamsList) {
                                for (const s of list) {
                                    if (s && s.url && !seenUrl.has(s.url)) {
                                        seenUrl.add(s.url);
                                        found.push(s);
                                    }
                                }
                            }
                            // Also keep fastdl Google Direct fallback
                            const fastMatch = /href=["']([^"']*fastdl[^"']*)["']/i.exec(nexHtml);
                            if (fastMatch) {
                                const fastHtml = await fetchHtml(fastMatch[1].replace(/&amp;/g, '&'), { 'User-Agent': REDOWAN_BROWSER_UA, 'Referer': nexUrl }, 4500);
                                const linkMatch = /link=(https:\/\/video-downloads\.googleusercontent\.com\/[^"&]+)/i.exec(fastHtml);
                                if (linkMatch && !seenUrl.has(linkMatch[1])) {
                                    seenUrl.add(linkMatch[1]);
                                    found.push({
                                        name: `🚀 [4K / VLC] VegaMovies Google Fast ${found.length + 1}`,
                                        title: `Google Direct High-Speed Server ${found.length + 1}`,
                                        url: linkMatch[1],
                                        behaviorHints: { notWebReady: false }
                                    });
                                }
                            }
                        } catch(e) {}
                    }));
                } catch(e) {}
                return found;
            })()
        ]);

        if (Array.isArray(vegaDirect)) streams.push(...vegaDirect);
        if (Array.isArray(multiRes?.streams)) {
            const seen = new Set(streams.map(s => s.url));
            for (const s of multiRes.streams) {
                if (s && s.url && !seen.has(s.url)) {
                    seen.add(s.url);
                    streams.push(s);
                }
            }
        }

        return { streams };
    } catch(err) {
        console.error(`Error resolving VegaMovies stream for ${slug}:`, err.message);
        return { streams: [] };
    }
}

// ========================================================
// 🚀 Native In-House Scraper: RogMovies Bollywood, South Hindi Dubbed & Regional Provider
// ========================================================
let cachedRogCatalog = null;
let lastRogCatalogFetch = 0;

function parseRogMoviesCards(html, baseDomain) {
    const metas = [];
    const seenSlugs = new Set();
    if (!html) return metas;
    // Schema.org structured poster cards on rogmovies.hair
    const cardRegex = /<a[^>]+href=["'](https?:\/\/[^"']*\/download-[^"']+)["'][^>]*itemprop=["']itemListElement["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = cardRegex.exec(html)) !== null) {
        const href = m[1].trim();
        const block = m[2];
        const slug = href.replace(/^https?:\/\/[^\/]+/, '').replace(/^\/+|\/+$/g, '');
        if (!slug || seenSlugs.has(slug)) continue;
        const imgM = block.match(/<img[^>]+src=["'](https?:\/\/[^"']+)["'][^>]*alt=["']([^"']*)["']/i) ||
                     block.match(/<img[^>]+alt=["']([^"']*)["'][^>]*src=["'](https?:\/\/[^"']+)["']/i);
        const poster = imgM ? (imgM[1].startsWith('http') ? imgM[1] : imgM[2]) : BRAND_LOGO;
        const altRaw = imgM ? (imgM[1].startsWith('http') ? imgM[2] : imgM[1]) : '';
        const pTextM = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
        const rawTitle = (altRaw || (pTextM ? pTextM[1].replace(/<[^>]+>/g, '') : ''))
            .replace(/^(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s*\d{4}\s*/i, '')
            .replace(/^Download\s+/i, '')
            .replace(/&#038;|&amp;/g, '&')
            .replace(/&#8211;|&#8212;|&ndash;|&mdash;/g, '-')
            .replace(/&#8217;|&#039;/g, "'")
            .replace(/\s+/g, ' ')
            .trim();
        if (!rawTitle) continue;
        // Strict Family Safe Mode filter
        if (/\b(18\+|adult|ullu|kooku|hot\s*web|desiflix|porn|xxx|erotic|uncut\s*hot)\b/i.test(rawTitle)) continue;
        seenSlugs.add(slug);
        const isSeries = /\b(season\s*\d+|s0?\d+e?\d*|web\s*series|complete\s*series|episode\s*\d+)\b/i.test(rawTitle) || slug.includes('season');
        metas.push({
            id: `native:rog:${slug}`,
            name: rawTitle,
            type: isSeries ? 'series' : 'movie',
            poster: poster || BRAND_LOGO,
            background: poster || BRAND_LOGO,
            imdbRating: '8.0',
            source: 'RogMovies',
            description: `${rawTitle} • RogMovies Direct HD (Bollywood, South Hindi Dubbed & Regional)`
        });
    }
    return metas;
}

async function getNativeRogMoviesCatalog(searchQuery = '') {
    const q = String(searchQuery || '').trim();
    const now = Date.now();
    if (!q && cachedRogCatalog && (now - lastRogCatalogFetch < 900000)) {
        return cachedRogCatalog;
    }
    try {
        const domains = await getLiveDomains();
        const baseDomain = (domains.rogmovies || 'https://rogmovies.hair').replace(/\/+$/, '');
        const urls = q
            ? [`${baseDomain}/?s=${encodeURIComponent(q)}`]
            : [`${baseDomain}/`, `${baseDomain}/page/2/`, `${baseDomain}/page/3/`, `${baseDomain}/page/4/`];
        const htmlPages = await Promise.all(
            urls.map(u => fetchHtml(u, { 'User-Agent': REDOWAN_BROWSER_UA, 'Referer': `${baseDomain}/` }, 6500).catch(() => ''))
        );
        const combined = htmlPages.flatMap(h => parseRogMoviesCards(h, baseDomain));
        const dedup = [];
        const seen = new Set();
        for (const item of combined) {
            if (!seen.has(item.id)) { seen.add(item.id); dedup.push(item); }
        }
        if (!q && dedup.length > 0) {
            cachedRogCatalog = dedup;
            lastRogCatalogFetch = now;
        }
        return dedup.length > 0 ? dedup : (!q ? (cachedRogCatalog || []) : []);
    } catch (err) {
        console.error('Error fetching RogMovies catalog:', err.message);
        return !q ? (cachedRogCatalog || []) : [];
    }
}

async function getNativeRogMoviesStreams(slug, host = '', skipMulti = false) {
    try {
        const streams = [];
        const [rogDirect, multiRes] = await Promise.all([
            (async () => {
                const found = [];
                const seenUrl = new Set();
                try {
                    const domains = await getLiveDomains();
                    const baseDomain = (domains.rogmovies || 'https://rogmovies.hair').replace(/\/+$/, '');
                    const moviePageUrl = `${baseDomain}/${slug}/`;
                    const pageHtml = await fetchHtml(moviePageUrl, { 'User-Agent': REDOWAN_BROWSER_UA, 'Referer': `${baseDomain}/` }, 7000);
                    if (!pageHtml) return [];

                    const nexLinks = [];
                    for (const m of pageHtml.matchAll(/href=["'](https?:\/\/[^"']*nexdrive[^"']*)["']/gi)) {
                        const nu = m[1].replace(/&amp;/g, '&').trim();
                        if (nu && !nexLinks.includes(nu)) nexLinks.push(nu);
                    }

                    // Also extract any direct hubcloud links right on the post page
                    const directHubs = [...pageHtml.matchAll(/href=["'](https?:\/\/hubcloud\.[^"']+)["']/gi)]
                        .map(m => m[1].replace(/&amp;/g, '&').trim());

                    await Promise.all([
                        ...nexLinks.slice(0, 4).map(async (nexUrl) => {
                            try {
                                const nexHtml = await fetchHtml(nexUrl, { 'User-Agent': REDOWAN_BROWSER_UA, 'Referer': moviePageUrl }, 6000);
                                if (!nexHtml) return;
                                const titleM = nexHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
                                const qLabel = inferQualityLabel(titleM ? titleM[1] : nexUrl);

                                // 1. HubCloud-Direct (/box/ or /drive/) -> Cloudflare R2 / PixelDrain
                                const hubMatches = [...nexHtml.matchAll(/href=["'](https?:\/\/hubcloud\.[^"']+)["']/gi)]
                                    .map(m => m[1].replace(/&amp;/g, '&').trim());
                                const uniqueHubs = [...new Set(hubMatches)].slice(0, 2);
                                const hubResults = await Promise.all(
                                    uniqueHubs.map(hu => extractHubCloudDirect(hu, qLabel, 'RogMovies').catch(() => []))
                                );
                                for (const list of hubResults) {
                                    for (const s of list) {
                                        if (s && s.url && !seenUrl.has(s.url)) {
                                            seenUrl.add(s.url);
                                            found.push(s);
                                        }
                                    }
                                }

                                // 2. FastDL G-Direct -> Google CDN direct video URL (instant on Android ExoPlayer!)
                                const fastMatches = [...nexHtml.matchAll(/href=["'](https?:\/\/[^"']*fastdl[^"']*)["']/gi)]
                                    .map(m => m[1].replace(/&amp;/g, '&').trim());
                                for (const fastUrl of [...new Set(fastMatches)].slice(0, 2)) {
                                    try {
                                        const fastHtml = await fetchHtml(fastUrl, { 'User-Agent': REDOWAN_BROWSER_UA, 'Referer': nexUrl }, 5500);
                                        const gMatch = fastHtml.match(/link=(https:\/\/video-downloads\.googleusercontent\.com\/[^"'\s&<>]+)/i) ||
                                                       fastHtml.match(/href=["'](https:\/\/video-downloads\.googleusercontent\.com\/[^"']+)["']/i);
                                        if (gMatch && gMatch[1] && !seenUrl.has(gMatch[1])) {
                                            seenUrl.add(gMatch[1]);
                                            found.push({
                                                name: `🚀 [RogMovies G-Direct] ${qLabel}`,
                                                title: `RogMovies • ${qLabel} Google Direct HD Stream`,
                                                url: gMatch[1],
                                                isWebPlayable: false,
                                                behaviorHints: { notWebReady: true }
                                            });
                                        }
                                    } catch (e) {}
                                }
                            } catch (e) {}
                        }),
                        ...[...new Set(directHubs)].slice(0, 2).map(async (hu) => {
                            const list = await extractHubCloudDirect(hu, '', 'RogMovies').catch(() => []);
                            for (const s of list) {
                                if (s && s.url && !seenUrl.has(s.url)) {
                                    seenUrl.add(s.url);
                                    found.push(s);
                                }
                            }
                        })
                    ]);
                } catch (e) {}
                return found;
            })(),
            skipMulti ? Promise.resolve({ streams: [] }) : resolveByTitleMultiEngine(slug, false, host).catch(() => ({ streams: [] }))
        ]);

        const seenAll = new Set();
        for (const s of [...(multiRes?.streams || []), ...rogDirect]) {
            if (s && s.url && !seenAll.has(s.url)) {
                seenAll.add(s.url);
                streams.push(s);
            }
        }

        // Rank: Web-playable HLS/MP4 first, then HubCloud R2 / UploadFlix, then Google Direct 1080p -> 720p -> 480p
        const rankStream = (s) => {
            const txt = `${s.name || ''} ${s.title || ''}`.toLowerCase();
            return (s.isWebPlayable ? 25 : 0) +
                   (txt.includes('castle') || txt.includes('hls') ? 15 : 0) +
                   (txt.includes('uploadflix') || txt.includes('hubcloud') ? 8 : 0) +
                   (txt.includes('2160') || txt.includes('4k') ? 6 : txt.includes('1080') ? 5 : txt.includes('720') ? 3 : 1);
        };
        streams.sort((a, b) => rankStream(b) - rankStream(a));
        return { streams };
    } catch (err) {
        console.error(`Error resolving RogMovies stream for ${slug}:`, err.message);
        return { streams: [] };
    }
}


// ========================================================
// 💎 Native In-House Scraper: MoviesDrive High-Speed Cloud & Gujarati Provider
// ========================================================
const cachedMoviesDriveSearch = new Map();

async function getNativeMoviesDriveCatalog(searchQuery = '') {
    const q = (searchQuery || '2026').trim();
    const cacheKey = q.toLowerCase();
    const cached = cachedMoviesDriveSearch.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < 600000)) { // 10 mins cache
        return cached.metas;
    }

    try {
        const domains = await getLiveDomains();
        const baseDomain = domains.moviesdrive || 'https://new8.moviesdrive.cyou';
        const page1Url = `${baseDomain}/search.php?q=${encodeURIComponent(q)}&page=1`;
        const page1Data = await fetchJson(page1Url, { 'Referer': baseDomain });
        const totalFound = page1Data?.found || 0;
        let hits = Array.isArray(page1Data?.hits) ? [...page1Data.hits] : [];

        // If more than 15 items exist (e.g. 93 Gujarati movies), fetch all remaining pages concurrently!
        const totalPages = Math.min(Math.ceil(totalFound / 15), 8);
        if (totalPages > 1) {
            const pagePromises = [];
            for (let p = 2; p <= totalPages; p++) {
                pagePromises.push(
                    fetchJson(`${baseDomain}/search.php?q=${encodeURIComponent(q)}&page=${p}`, { 'Referer': baseDomain })
                        .then(d => Array.isArray(d?.hits) ? d.hits : [])
                        .catch(() => [])
                );
            }
            const pageResults = await Promise.allSettled(pagePromises);
            pageResults.forEach(res => {
                if (res.status === 'fulfilled' && Array.isArray(res.value)) {
                    hits.push(...res.value);
                }
            });
        }
        const metas = [];
        const seenSlugs = new Set();

        for (const h of hits) {
            const doc = h?.document || {};
            const rawTitle = doc.post_title || '';
            const permalink = doc.permalink || '';
            if (!rawTitle || !permalink) continue;

            const cleanSlug = permalink.replace(/^https?:\/\/[^\/]+/, '').replace(/^\//, '').replace(/\/$/, '');
            if (!cleanSlug || seenSlugs.has(cleanSlug)) continue;
            seenSlugs.add(cleanSlug);

            const isSeries = cleanSlug.includes('season') || rawTitle.toLowerCase().includes('season') || rawTitle.toLowerCase().includes('series');
            const poster = doc.post_thumbnail || 'https://raw.githubusercontent.com/shahrukh-hack/yogesh-streamer-plugins/builds/logo.jpg';
            const yearMatch = rawTitle.match(/\b(19\d\d|20\d\d)\b/);
            const year = yearMatch ? yearMatch[1] : '';

            metas.push({
                id: `native:mdrive:${cleanSlug}`,
                name: rawTitle,
                type: isSeries ? 'series' : 'movie',
                poster: poster,
                background: poster,
                year: year,
                imdb_id: doc.imdb_id || undefined,
                description: `${rawTitle} • High-speed cloud streaming directly extracted from MoviesDrive. Available in 480p, 720p, 1080p and 4K SDR with multi-audio support.`,
                genres: Array.isArray(doc.category) ? doc.category : ['Movie', 'Dual Audio']
            });
        }

        if (metas.length > 0) {
            cachedMoviesDriveSearch.set(cacheKey, { timestamp: Date.now(), metas });
        }
        return metas;
    } catch (err) {
        console.error('Error fetching MoviesDrive catalog:', err.message);
        return [];
    }
}

async function getNativeMoviesDriveStreams(slug) {
    try {
        const domains = await getLiveDomains();
        const baseDomain = domains.moviesdrive || 'https://new8.moviesdrive.cyou';
        const pageUrl = `${baseDomain}/${slug}/`;
        const pageHtml = await fetchHtml(pageUrl, { 'Referer': baseDomain }, 6000);
        const mdriveLinks = pageHtml.match(/https?:\/\/mdrive\.lol\/archive\/\d+\/?/g) || [];
        const uniqueMdrive = [...new Set(mdriveLinks)];
        const streams = [];

        for (let i = 0; i < uniqueMdrive.length; i++) {
            const mUrl = uniqueMdrive[i];
            let qualityLabel = '1080p Full HD';
            if (uniqueMdrive.length === 3) {
                if (i === 0) qualityLabel = '480p SD';
                else if (i === 1) qualityLabel = '720p HD';
                else qualityLabel = '1080p Full HD';
            } else if (uniqueMdrive.length === 2) {
                if (i === 0) qualityLabel = '720p HD';
                else qualityLabel = '1080p Full HD';
            }

            try {
                const mHtml = await fetchHtml(mUrl, { 'Referer': pageUrl }, 5000);
                const hubMatch = mHtml.match(/https?:\/\/hubcloud\.[a-z0-9.]+\/drive\/[a-zA-Z0-9]+/i);
                if (!hubMatch) continue;

                const hubUrl = hubMatch[0];
                const hubHtml = await fetchHtml(hubUrl, { 'Referer': mUrl }, 5000);
                const gamerMatch = hubHtml.match(/href="(https?:\/\/gamerxyt\.com\/hubcloud\.php[^"]+)"/i);
                if (!gamerMatch) continue;

                const gamerUrl = gamerMatch[1].replace(/&amp;/g, '&');
                const gamerHtml = await fetchHtml(gamerUrl, { 'Referer': hubUrl }, 5000);

                const r2Match = gamerHtml.match(/href="([^"]*r2\.cloudflarestorage\.com[^"]*)"/i);
                if (r2Match) {
                    const directR2 = r2Match[1].replace(/&amp;/g, '&');
                    streams.push({
                        name: `💎 [Cloudflare R2] ${qualityLabel}`,
                        title: `MoviesDrive • ${qualityLabel} High-Speed Direct Stream (Multi-Audio)`,
                        url: directR2,
                        isWebPlayable: true,
                        behaviorHints: {
                            notWebReady: false,
                            proxyHeaders: {
                                request: {
                                    'Referer': 'https://hbplay.pages.dev/',
                                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
                                }
                            }
                        }
                    });
                }

                const pxMatch = gamerHtml.match(/href="([^"]*pixeldrain\.dev\/u\/[a-zA-Z0-9]+)"/i);
                if (pxMatch) {
                    const pxId = pxMatch[1].split('/u/')[1];
                    streams.push({
                        name: `⚡ [PixelDrain CDN] ${qualityLabel}`,
                        title: `MoviesDrive • ${qualityLabel} PixelDrain Direct CDN`,
                        url: `https://pixeldrain.com/api/file/${pxId}`,
                        isWebPlayable: true,
                        behaviorHints: { notWebReady: false }
                    });
                }
            } catch (e) {}
        }

        // Filter out dead PixelDrain (404) links before returning to user
        let aliveStreams = streams;
        if (streams.some(s => (s.url || '').includes('pixeldrain.com'))) {
            const checks = await Promise.all(streams.map(s =>
                (s.url || '').includes('pixeldrain.com') ? isUrlAlive(s.url, {}, 2500) : Promise.resolve(true)
            ));
            aliveStreams = streams.filter((_, idx) => checks[idx]);
        }

        // If MoviesDrive links are all dead (e.g. 404 PixelDrain), use strict multi-engine fallback (with Gujarati language guard!)
        if (aliveStreams.length === 0) {
            const fallbackRes = await resolveByTitleMultiEngine(slug, false);
            if (Array.isArray(fallbackRes?.streams) && fallbackRes.streams.length > 0) {
                aliveStreams.push(...fallbackRes.streams);
            }
        }
        return { streams: aliveStreams };
    } catch(err) {
        console.error(`Error resolving MoviesDrive stream for ${slug}:`, err.message);
        return { streams: [] };
    }
}

// ========================================================
// 👑 Native In-House Scraper: UHDMovies 4K UHD & 2160p HEVC Provider
// ========================================================
let cachedUhdCatalog = null;
let lastUhdCatalogFetch = 0;

async function getNativeUHDMoviesCatalog(query = '') {
    const q = String(query || '').trim();
    const now = Date.now();
    if (!q && cachedUhdCatalog && (now - lastUhdCatalogFetch < 900000)) {
        return cachedUhdCatalog;
    }
    try {
        const domains = await getLiveDomains();
        const baseDomain = (domains.UHDMovies || 'https://uhdmovies.forum').replace(/\/+$/, '');
        const urls = q
            ? [`${baseDomain}/?s=${encodeURIComponent(q)}`]
            : [`${baseDomain}/`, `${baseDomain}/page/2/`, `${baseDomain}/page/3/`];
        const htmlPages = await Promise.all(
            urls.map(u => fetchHtml(u, { 'User-Agent': REDOWAN_BROWSER_UA, 'Referer': `${baseDomain}/` }, 6500).catch(() => ''))
        );

        const metas = [];
        const seenSlugs = new Set();

        for (const html of htmlPages) {
            if (!html) continue;
            const articles = [...html.matchAll(/<article[^>]*>([\s\S]*?)<\/article>/gi)];
            for (const m of articles) {
                const block = m[1];
                const a = block.match(/<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*title=["']([^"']+)["']/i) ||
                          block.match(/<h[1-3][^>]*>[\s\S]*?<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
                if (!a) continue;
                const href = a[1].trim();
                const rawTitle = a[2].replace(/<[^>]+>/g, '').trim();
                if (!href || !rawTitle || /\/(category|tag|author|page)\//i.test(href)) continue;
                const slug = href.replace(/^https?:\/\/[^\/]+/, '').replace(/^\//, '').replace(/\/$/, '');
                if (!slug || seenSlugs.has(slug)) continue;
                seenSlugs.add(slug);

                const imgM = block.match(/<img[^>]+(?:data-src|data-lazy-src|src)=["'](https?:\/\/[^"']+)["']/i);
                const poster = (imgM && !imgM[1].startsWith('data:')) ? imgM[1] : BRAND_LOGO;
                const cleanTitle = rawTitle
                    .replace(/^Download\s+/i, '')
                    .replace(/&#038;|&amp;/g, '&')
                    .replace(/&#8211;|&#8212;|&ndash;|&mdash;/g, '-')
                    .replace(/&#8217;|&#039;/g, "'")
                    .trim();
                const isSeries = /\b(season\s*\d+|s0?\d+e?\d*|series)\b/i.test(cleanTitle) || slug.includes('season');

                metas.push({
                    id: `native:uhd:${slug}`,
                    name: cleanTitle,
                    type: isSeries ? 'series' : 'movie',
                    poster,
                    background: poster,
                    description: `${cleanTitle} • Premium 4K UHD, 2160p HEVC, 10Bit HDR & Dual Audio from UHDMovies.`,
                    genres: isSeries ? ['Web Series', '4K UHD'] : ['Movie', '4K UHD', 'Dual Audio']
                });
            }
        }
        if (!q && metas.length > 0) {
            cachedUhdCatalog = metas;
            lastUhdCatalogFetch = now;
        }
        return metas.length > 0 ? metas : (!q ? (cachedUhdCatalog || []) : []);
    } catch (err) {
        console.error('Error fetching UHDMovies catalog:', err.message);
        return !q ? (cachedUhdCatalog || []) : [];
    }
}

const REDOWAN_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const NINEK_BASES = ['https://9kmovies.info', 'https://9kmovies.org'];
const SOUTHFREAK_BASE = 'https://southfreak.app';

let cached9kGujarati = null;
let last9kGujaratiFetch = 0;
let cached9kMovies = null;
let last9kMoviesFetch = 0;
let cached9kSeries = null;
let last9kSeriesFetch = 0;
let cachedSouthFreak = null;
let lastSouthFreakFetch = 0;

function extractTitleYear(raw) {
    const m = String(raw || '').match(/\b(19[5-9]\d|20[0-3]\d)\b/);
    return m ? parseInt(m[1], 10) : null;
}

function normalizeMatchTitle(raw) {
    return String(raw || '')
        .toLowerCase()
        .replace(/^series\//, '')
        .replace(/^download[-_\s]+/, '')
        .replace(/[-_\s]+(?:19[5-9]\d|20[0-3]\d)[\s\S]*$/, '')
        .replace(/[-_\s]+(?:dual[-_\s]?audio|hindi|gujarati|marathi|punjabi|tamil|telugu|malayalam|kannada|english|org|amzn|cleaned|web[-_\s]?dl|webrip|hdrip|bluray|bdrip|hdcam|hdtc|dvdrip|2160p|1080p|720p|480p|360p|4k|x264|hevc|esubs?|hc[-_\s]?esub|full[-_\s]?movie|season|s\d+)[\s\S]*$/, '')
        .replace(/&(?:amp|#038);/g, ' and ')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

const CONFLICTING_LANG_REGEX = /\b(tamil|telugu|malayalam|kannada|bengali|bangla|punjabi|marathi|bhojpuri|korean|japanese|chinese|mandarin|cantonese|spanish|french|german|turkish|russian)\b/i;

function hasConflictingLanguage(requestedRaw, candidateRaw) {
    const reqLow = String(requestedRaw || '').toLowerCase();
    const candLow = String(candidateRaw || '').toLowerCase();
    if (/\b(gujarati|gujrati)\b/.test(reqLow)) {
        if (CONFLICTING_LANG_REGEX.test(candLow) && !/\b(gujarati|gujrati)\b/.test(candLow)) {
            return true;
        }
    }
    return false;
}

function isStrictTitleMatch(requestedRaw, candidateRaw) {
    if (hasConflictingLanguage(requestedRaw, candidateRaw)) return false;

    const reqNorm = normalizeMatchTitle(requestedRaw);
    const candNorm = normalizeMatchTitle(candidateRaw);
    if (!reqNorm || !candNorm) return false;

    const reqYear = extractTitleYear(requestedRaw);
    const candYear = extractTitleYear(candidateRaw);
    if (reqYear && candYear && Math.abs(reqYear - candYear) > 1) return false;

    if (reqNorm === candNorm) return true;

    const stop = new Set(['the', 'a', 'an', 'of', 'in', 'on', 'to', 'and', 'movie', 'full']);
    const reqTokens = reqNorm.split(' ').filter(t => t.length > 1 && !stop.has(t));
    const candTokens = candNorm.split(' ').filter(t => t.length > 1 && !stop.has(t));
    if (reqTokens.length === 0 || candTokens.length === 0) return reqNorm === candNorm;

    // For short 1-2 word titles (e.g. "Hello", "Vash", "Common Man"), require exact token match
    if (reqTokens.length <= 2) {
        return reqTokens.length === candTokens.length && reqTokens.every(t => candTokens.includes(t));
    }

    const reqSet = new Set(reqTokens);
    const candSet = new Set(candTokens);
    let hits = 0;
    for (const t of reqSet) if (candSet.has(t)) hits++;
    const reqRatio = hits / reqSet.size;
    const candRatio = hits / candSet.size;
    return hits >= 2 && reqRatio >= 0.85 && candRatio >= 0.80;
}

function encodeB64Url(str) {
    return Buffer.from(String(str || ''), 'utf8').toString('base64url');
}

function decodeB64Url(str) {
    try {
        return Buffer.from(String(str || ''), 'base64url').toString('utf8');
    } catch (e) {
        return '';
    }
}

function inferQualityLabel(text) {
    const m = String(text || '').match(/\b(2160p|4k|1440p|1080p|720p|480p|360p)\b/i);
    if (!m) return 'HD';
    const q = m[1].toUpperCase();
    return q === '4K' ? '2160p 4K' : q;
}

async function probeDirectVideo206(startUrl, extraHeaders = {}, timeoutMs = 5500) {
    let current = String(startUrl || '').trim().replace(/ /g, '%20');
    if (!current.startsWith('http')) return null;

    for (let hop = 0; hop < 5; hop++) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const resp = await fetch(current, {
                method: 'GET',
                redirect: 'manual',
                signal: ctrl.signal,
                headers: {
                    'User-Agent': REDOWAN_BROWSER_UA,
                    'Range': 'bytes=0-1',
                    ...extraHeaders
                }
            });
            clearTimeout(timer);
            try { resp.body && resp.body.cancel && resp.body.cancel(); } catch (e) {}

            if (resp.status >= 300 && resp.status < 400) {
                const loc = resp.headers.get('location');
                if (!loc) return null;
                current = new URL(loc, current).toString().replace(/ /g, '%20');
                continue;
            }
            const ct = (resp.headers.get('content-type') || '').toLowerCase();
            if ((resp.status === 206 || resp.status === 200) &&
                !ct.startsWith('text/html') &&
                !ct.startsWith('text/css') &&
                !ct.startsWith('application/json') &&
                !ct.startsWith('image/')) {
                return { url: current, contentType: ct, verified: true };
            }
            // Explicit HTTP 404/403/410/HTML/JSON -> definitely dead, never emit!
            return null;
        } catch (e) {
            clearTimeout(timer);
            // Network timeout only (e.g. datacenter throttled): allow trusted direct CDN URLs for ExoPlayer
            if (e && (e.name === 'AbortError' || String(e.message || '').toLowerCase().includes('timeout')) && isTrustedDirectMediaUrl(current)) {
                return { url: current, contentType: '', verified: false };
            }
            return null;
        }
    }
    return null;
}

function isTrustedDirectMediaUrl(rawUrl) {
    const low = String(rawUrl || '').toLowerCase();
    if (!low.startsWith('http') || low.includes('pixeldrain')) return false;
    if (/\.(mkv|mp4|m3u8)(\?|$)/i.test(low)) return true;
    return low.includes('uploadflix.net:8080/d/') ||
           low.includes('r2.cloudflarestorage.com') ||
           low.includes('r2.dev/') ||
           low.includes('googleusercontent.com') ||
           low.includes('fsl.');
}

async function extractUploadFlixDirect(rawUrl, qualityHint = '') {
    try {
        const initRes = await fetch(rawUrl, {
            headers: { 'User-Agent': REDOWAN_BROWSER_UA },
            redirect: 'follow',
            signal: AbortSignal.timeout(7000)
        });
        if (!initRes.ok) return [];
        const initHtml = await initRes.text();
        const resolvedUrl = initRes.url || rawUrl;
        const cookie = (initRes.headers.get('set-cookie') || '').split(';')[0];

        const findCandidates = (html) => {
            const out = [];
            for (const m of html.matchAll(/href=["'](https?:\/\/[^"']+)["']/gi)) {
                const u = m[1].replace(/&amp;/g, '&').trim();
                const low = u.toLowerCase();
                if ((low.includes('/d/') || low.endsWith('.mkv') || low.endsWith('.mp4')) &&
                    !low.includes('1uploadflix.net/f/') && !low.includes('dl.uploadflix.com/')) {
                    out.push(u);
                }
            }
            return [...new Set(out)];
        };

        let candidates = findCandidates(initHtml);
        if (candidates.length === 0) {
            const formParams = new URLSearchParams();
            const inputs = [...initHtml.matchAll(/<input[^>]+name=["']([^"']+)["'][^>]*value=["']([^"']*)["']/gi)];
            if (inputs.length > 0) {
                inputs.forEach(m => formParams.set(m[1], m[2]));
            } else {
                const fileId = resolvedUrl.split('/').pop().split('?')[0];
                formParams.set('op', 'download2');
                formParams.set('id', fileId);
            }
            const postRes = await fetch(resolvedUrl, {
                method: 'POST',
                body: formParams,
                redirect: 'follow',
                signal: AbortSignal.timeout(7000),
                headers: {
                    'User-Agent': REDOWAN_BROWSER_UA,
                    'Referer': resolvedUrl,
                    ...(cookie ? { 'Cookie': cookie } : {})
                }
            });
            if (postRes.ok) {
                const postHtml = await postRes.text();
                candidates = findCandidates(postHtml);
            }
        }

        const results = [];
        for (const cand of candidates.slice(0, 3)) {
            const probed = await probeDirectVideo206(cand);
            if (probed && probed.url) {
                const q = qualityHint || inferQualityLabel(probed.url);
                const isMp4 = /\.mp4(\?|$)/i.test(probed.url) || (probed.contentType || '').includes('mp4');
                results.push({
                    name: `⚡ [UploadFlix ${q}] ${isMp4 ? 'Direct MP4' : 'Direct HD'}`,
                    title: `9kMovies • UploadFlix ${q} ${probed.verified ? 'Verified' : 'Direct ExoPlayer'} Stream`,
                    url: probed.url,
                    isWebPlayable: isMp4,
                    behaviorHints: { notWebReady: !isMp4 }
                });
            }
        }
        return results;
    } catch (e) {
        return [];
    }
}

async function extractHubCloudDirect(hubUrl, qualityHint = '', sourceLabel = '9kMovies') {
    try {
        const hcHtml = await fetchHtml(hubUrl, { 'User-Agent': REDOWAN_BROWSER_UA }, 6000);
        const gm = hcHtml.match(/href=["'](https?:\/\/gamerxyt\.com\/hubcloud\.php[^"']+)["']/i) ||
                   hcHtml.match(/href=["'](https?:\/\/[^"']*hubcloud\.php[^"']+)["']/i) ||
                   hcHtml.match(/href=["'](https?:\/\/[^"']*\/box\/[^"']+\?t=[^"']+)["']/i) ||
                   hcHtml.match(/var\s+url\s*=\s*['"](https?:\/\/[^'"]+)['"]/i);
        const targetUrl = gm ? gm[1].replace(/&amp;/g, '&') : hubUrl;
        const gHtml = targetUrl === hubUrl ? hcHtml : await fetchHtml(targetUrl, { 'User-Agent': REDOWAN_BROWSER_UA, 'Referer': hubUrl }, 6000);

        const rawLinks = [...gHtml.matchAll(/href=["'](https?:\/\/[^"']+)["']/gi)]
            .map(m => m[1].replace(/&amp;/g, '&').trim());

        const candidates = [];
        const seenCand = new Set();
        for (const u of rawLinks) {
            const low = u.toLowerCase();
            if (low.includes('jsdelivr') || low.includes('.css') || low.includes('.js') || low.includes('t.me/') || low.includes('/admin') || low.includes('winexch') || low.includes('tinyurl') || low.includes('google.com/search')) continue;
            let candObj = null;
            if (low.includes('r2.cloudflarestorage.com') || low.includes('r2.dev') || low.includes('workers.dev') || low.includes('fsl.') || low.includes('fsl-') || low.includes('hubcdn') || low.includes('gpdl') || low.includes('pub-') || low.includes('googleusercontent.com')) {
                candObj = { url: u, tag: 'Cloud CDN' };
            } else if (low.includes('pixeldrain') && low.includes('/u/')) {
                const pxId = u.split('/u/')[1].split(/[/?]/)[0];
                if (pxId) candObj = { url: `https://pixeldrain.com/api/file/${pxId}`, tag: 'PixelDrain' };
            }
            if (candObj && !seenCand.has(candObj.url)) {
                seenCand.add(candObj.url);
                candidates.push(candObj);
            }
        }

        const checked = await Promise.all(candidates.slice(0, 6).map(async (c) => {
            const probed = await probeDirectVideo206(c.url);
            if (!probed || !probed.url) return null;
            const q = qualityHint || inferQualityLabel(probed.url);
            const isMp4 = /\.mp4(\?|$)/i.test(probed.url) || (probed.contentType || '').includes('mp4');
            return {
                name: `💎 [HubCloud ${c.tag}] ${q}`,
                title: `${sourceLabel} • HubCloud ${c.tag} ${q} ${probed.verified ? 'Verified' : 'Direct ExoPlayer'} Stream`,
                url: probed.url,
                isWebPlayable: isMp4,
                behaviorHints: { notWebReady: !isMp4 }
            };
        }));
        return checked.filter(Boolean);
    } catch (e) {
        return [];
    }
}

async function extractGDFlixDirect(gdUrl, qualityHint = '', sourceLabel = '9kMovies') {
    try {
        const res = await fetch(gdUrl, {
            headers: { 'User-Agent': REDOWAN_BROWSER_UA },
            redirect: 'follow',
            signal: AbortSignal.timeout(6500)
        });
        if (!res.ok) return [];
        const resolvedUrl = res.url || gdUrl;
        const base = new URL(resolvedUrl).origin;
        const html = await res.text();
        const rawLinks = [...html.matchAll(/href=["']([^"']+)["']/gi)].map(m => m[1].replace(/&amp;/g, '&').trim());

        const candidates = [];
        const seenCand = new Set();
        for (const href of rawLinks) {
            if (!href || href === '#' || href.includes('.css') || href.includes('.js') || href.includes('/login')) continue;
            const abs = href.startsWith('http') ? href : `${base}${href.startsWith('/') ? '' : '/'}${href}`;
            const low = abs.toLowerCase();
            let candObj = null;
            if (low.includes('r2.dev') || low.includes('r2.cloudflarestorage.com') || low.includes('instadl.') || low.includes('pub-') || (low.includes('workers.dev') && !low.includes('multiup'))) {
                candObj = { url: abs, tag: 'GDFlix R2' };
            } else if (low.includes('pixeldrain') && low.includes('/u/')) {
                const pxId = abs.split('/u/')[1].split(/[/?]/)[0];
                if (pxId) candObj = { url: `https://pixeldrain.com/api/file/${pxId}`, tag: 'GDFlix PixelDrain' };
            }
            if (candObj && !seenCand.has(candObj.url)) {
                seenCand.add(candObj.url);
                candidates.push(candObj);
            }
        }

        const checked = await Promise.all(candidates.slice(0, 5).map(async (c) => {
            const probed = await probeDirectVideo206(c.url);
            if (!probed || !probed.url) return null;
            const q = qualityHint || inferQualityLabel(probed.url);
            const isMp4 = /\.mp4(\?|$)/i.test(probed.url) || (probed.contentType || '').includes('mp4');
            return {
                name: `🚀 [${c.tag}] ${q}`,
                title: `${sourceLabel} • ${c.tag} ${q} ${probed.verified ? 'Verified' : 'Direct ExoPlayer'} Stream`,
                url: probed.url,
                isWebPlayable: isMp4,
                behaviorHints: { notWebReady: !isMp4 }
            };
        }));
        return checked.filter(Boolean);
    } catch (e) {
        return [];
    }
}

function parseWordPressArticleCards(html, prefixId, sourceLabel, catLabel) {
    const metas = [];
    const seen = new Set();
    let articles = [...html.matchAll(/<article[^>]*>([\s\S]*?)<\/article>/gi)];
    if (articles.length === 0) {
        articles = [...html.matchAll(/<figure[^>]*>([\s\S]*?)<\/figure>/gi)];
    }
    for (const m of articles) {
        const block = m[1];
        const a = block.match(/<h[1-3][^>]*>[\s\S]*?<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i) ||
                  block.match(/<figcaption[^>]*>[\s\S]*?<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i) ||
                  block.match(/<a[^>]+href="(https?:\/\/[^"]+)"[^>]*title="([^"]+)"/i);
        if (!a) continue;
        const postUrl = a[1].trim();
        const title = a[2].replace(/<[^>]+>/g, '').replace(/&#8211;|&#8212;|&ndash;|&mdash;/g, '-').replace(/&#038;|&amp;/g, '&').replace(/&#8217;|&#039;/g, "'").trim();
        if (!postUrl || !title || seen.has(postUrl)) continue;
        if (/\/(category|tag|author|page)\//i.test(postUrl)) continue;
        // Strict Family Safe Mode filter
        if (/\b(18\+|adult|ullu|kooku|hot\s*web|desiflix|porn|xxx|erotic|uncut\s*hot)\b/i.test(title)) continue;
        seen.add(postUrl);

        const imgM = block.match(/<img[^>]+(?:data-src|data-lazy-src|src)="(https?:\/\/[^"]+)"/i);
        const poster = (imgM && !imgM[1].startsWith('data:')) ? imgM[1] : BRAND_LOGO;
        const isSeries = /\b(season\s*\d+|s0?\d+|web\s*series|complete\s*series|all\s*episodes)\b/i.test(title);
        metas.push({
            id: `${prefixId}${encodeB64Url(postUrl)}`,
            name: title,
            type: isSeries ? 'series' : 'movie',
            poster,
            background: poster,
            imdbRating: '8.0',
            cat: catLabel,
            source: sourceLabel,
            description: `${title} • ${sourceLabel} Direct HD (UploadFlix + HubCloud + GDFlix)`
        });
    }
    return metas;
}

async function fetch9kMoviesHtml(relPath) {
    for (const base of NINEK_BASES) {
        try {
            const html = await fetchHtml(`${base}${relPath}`, { 'User-Agent': REDOWAN_BROWSER_UA, 'Referer': `${base}/` }, 6500);
            if (html && html.includes('<article')) return html;
        } catch (e) {}
    }
    return '';
}

async function getNative9kMoviesCatalog(category = 'gujarati', searchQuery = '') {
    const q = String(searchQuery || '').trim();
    if (q) {
        const html = await fetch9kMoviesHtml(`/?s=${encodeURIComponent(q)}`);
        return parseWordPressArticleCards(html, 'native:9k:', '9kMovies', '9KMOVIES');
    }

    const now = Date.now();
    if (category === 'gujarati') {
        if (cached9kGujarati && (now - last9kGujaratiFetch < 900000)) return cached9kGujarati;
        const gujPages = await Promise.all([
            fetch9kMoviesHtml('/category/gujarati-movies/'),
            fetch9kMoviesHtml('/category/gujarati-movies/page/2/'),
            fetch9kMoviesHtml('/category/gujarati-movies/page/3/'),
            fetch9kMoviesHtml('/category/gujarati-movies/page/4/'),
            fetch9kMoviesHtml('/category/gujarati-movies/page/5/'),
            fetch9kMoviesHtml('/category/gujarati-movies/page/6/'),
            fetch9kMoviesHtml('/category/gujarati-movies/page/7/'),
            fetch9kMoviesHtml('/category/gujarati-movies/page/8/')
        ]);
        const combined = gujPages.flatMap(html => parseWordPressArticleCards(html, 'native:9k:', '9kMovies Gujarati', 'GUJARATI'));
        const dedup = [];
        const seen = new Set();
        for (const item of combined) {
            if (!seen.has(item.id)) { seen.add(item.id); dedup.push(item); }
        }
        if (dedup.length > 0) {
            cached9kGujarati = dedup;
            last9kGujaratiFetch = now;
        }
        return dedup.length > 0 ? dedup : (cached9kGujarati || []);
    }

    if (category === 'series') {
        if (cached9kSeries && (now - last9kSeriesFetch < 900000)) return cached9kSeries;
        const serPages = await Promise.all([
            fetch9kMoviesHtml('/category/web-series/'),
            fetch9kMoviesHtml('/category/web-series/page/2/'),
            fetch9kMoviesHtml('/category/web-series/page/3/'),
            fetch9kMoviesHtml('/category/web-series/page/4/'),
            fetch9kMoviesHtml('/category/web-series/page/5/')
        ]);
        const combined = serPages.flatMap(html =>
            parseWordPressArticleCards(html, 'native:9k:', '9kMovies Series', 'WEB SERIES').map(m => ({ ...m, type: 'series' }))
        );
        const dedup = [];
        const seen = new Set();
        for (const item of combined) {
            if (!seen.has(item.id)) { seen.add(item.id); dedup.push(item); }
        }
        if (dedup.length > 0) {
            cached9kSeries = dedup;
            last9kSeriesFetch = now;
        }
        return dedup.length > 0 ? dedup : (cached9kSeries || []);
    }

    if (cached9kMovies && (now - last9kMoviesFetch < 900000)) return cached9kMovies;
    const catDefs = [
        ['/', '9KMOVIES'],
        ['/page/2/', '9KMOVIES'],
        ['/category/bollywood-movies/', 'BOLLYWOOD'],
        ['/category/dual-audio/', 'DUAL AUDIO'],
        ['/category/hindi-dubbed-movies/', 'HINDI DUBBED'],
        ['/category/south-indian-movies/', 'SOUTH'],
        ['/category/hollywood-movies/', 'HOLLYWOOD'],
        ['/category/punjabi-movies/', 'PUNJABI'],
        ['/category/marathi-movies/', 'MARATHI']
    ];
    const catHtmls = await Promise.all(catDefs.map(([p]) => fetch9kMoviesHtml(p)));
    const combined = catHtmls.flatMap((html, i) => parseWordPressArticleCards(html, 'native:9k:', '9kMovies', catDefs[i][1]));
    const dedup = [];
    const seen = new Set();
    for (const item of combined) {
        if (!seen.has(item.id)) { seen.add(item.id); dedup.push(item); }
    }
    if (dedup.length > 0) {
        cached9kMovies = dedup;
        last9kMoviesFetch = now;
    }
    return dedup.length > 0 ? dedup : (cached9kMovies || []);
}

async function getNative9kMoviesStreams(rawId) {
    const encoded = String(rawId || '').replace(/^native:9k:/, '');
    const postUrl = decodeB64Url(encoded);
    if (!postUrl || !postUrl.startsWith('http')) return { streams: [] };

    try {
        const html = await fetchHtml(postUrl, { 'User-Agent': REDOWAN_BROWSER_UA }, 7000);
        if (!html) return { streams: [] };

        // Extract entry links (linkszilla, or direct hubcloud/uploadflix/gdflix/gdlink)
        const entryLinks = [];
        const seenEntry = new Set();
        for (const m of html.matchAll(/<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
            const href = m[1].replace(/&amp;/g, '&').trim();
            const text = m[2].replace(/<[^>]+>/g, '').trim();
            if (!href || seenEntry.has(href)) continue;
            if (/9kmovies\.|t\.me\/|desilinks\.|facebook|twitter|whatsapp|instagram|google\.com|\/category\/|\/tag\/|\/author\/|\.(?:jpg|jpeg|png|webp|css|js)$/i.test(href)) continue;
            if (/linkszilla\.|uploadflix\.|hubcloud\.|gdflix\.|gdlink\./i.test(href)) {
                seenEntry.add(href);
                entryLinks.push({ url: href, quality: inferQualityLabel(text) });
            }
        }

        // Unwrap up to 4 quality groups (1080p, 720p, 480p, extra) in parallel
        const mirrorJobs = [];
        const seenMirrors = new Set();

        await Promise.all(entryLinks.slice(0, 4).map(async (entry) => {
            try {
                if (/linkszilla\./i.test(entry.url)) {
                    const lzHtml = await fetchHtml(entry.url, { 'User-Agent': REDOWAN_BROWSER_UA, 'Referer': postUrl }, 6500);
                    for (const lm of lzHtml.matchAll(/href=["'](https?:\/\/[^"']+)["']/gi)) {
                        const u = lm[1].replace(/&amp;/g, '&').trim();
                        if (/uploadflix\.|hubcloud\.|gdflix\.|gdlink\./i.test(u) && !seenMirrors.has(u)) {
                            seenMirrors.add(u);
                            mirrorJobs.push({ url: u, quality: entry.quality });
                        }
                    }
                } else if (/uploadflix\.|hubcloud\.|gdflix\.|gdlink\./i.test(entry.url)) {
                    if (!seenMirrors.has(entry.url)) {
                        seenMirrors.add(entry.url);
                        mirrorJobs.push({ url: entry.url, quality: entry.quality });
                    }
                }
            } catch (e) {}
        }));

        const extracted = await Promise.all(mirrorJobs.slice(0, 12).map(async (job) => {
            if (/uploadflix\./i.test(job.url)) return extractUploadFlixDirect(job.url, job.quality);
            if (/hubcloud\./i.test(job.url)) return extractHubCloudDirect(job.url, job.quality, '9kMovies');
            if (/gdflix\.|gdlink\./i.test(job.url)) return extractGDFlixDirect(job.url, job.quality, '9kMovies');
            return [];
        }));

        const streams = [];
        const seenUrl = new Set();
        for (const list of extracted) {
            for (const s of list) {
                if (s && s.url && !seenUrl.has(s.url)) {
                    seenUrl.add(s.url);
                    streams.push(s);
                }
            }
        }

        // Rank verified + MP4/web-playable first, then 1080p -> 720p -> 480p
        const qRank = (s) => {
            const n = `${s.name} ${s.title}`.toLowerCase();
            return (s.isWebPlayable ? 12 : 0) + (n.includes('verified') ? 6 : 0) + (n.includes('1080') ? 5 : n.includes('720') ? 3 : 1);
        };
        streams.sort((a, b) => qRank(b) - qRank(a));
        return { streams };
    } catch (e) {
        console.error('9kMovies stream error:', e.message);
        return { streams: [] };
    }
}

async function getNativeSouthFreakCatalog(searchQuery = '') {
    const q = String(searchQuery || '').trim();
    if (q) {
        try {
            const html = await fetchHtml(`${SOUTHFREAK_BASE}/?s=${encodeURIComponent(q)}`, { 'User-Agent': REDOWAN_BROWSER_UA }, 6500);
            return parseWordPressArticleCards(html, 'native:sf:', 'SouthFreak', 'SOUTHFREAK');
        } catch (e) { return []; }
    }
    const now = Date.now();
    if (cachedSouthFreak && (now - lastSouthFreakFetch < 900000)) return cachedSouthFreak;
    try {
        const [p1, p2] = await Promise.all([
            fetchHtml(`${SOUTHFREAK_BASE}/category/hindi-dubbed/`, { 'User-Agent': REDOWAN_BROWSER_UA }, 6500).catch(() => ''),
            fetchHtml(`${SOUTHFREAK_BASE}/category/bollywood/`, { 'User-Agent': REDOWAN_BROWSER_UA }, 6500).catch(() => '')
        ]);
        const combined = [
            ...parseWordPressArticleCards(p1, 'native:sf:', 'SouthFreak', 'HINDI DUBBED'),
            ...parseWordPressArticleCards(p2, 'native:sf:', 'SouthFreak', 'BOLLYWOOD')
        ];
        const dedup = [];
        const seen = new Set();
        for (const item of combined) {
            if (!seen.has(item.id)) { seen.add(item.id); dedup.push(item); }
        }
        if (dedup.length > 0) {
            cachedSouthFreak = dedup;
            lastSouthFreakFetch = now;
        }
        return dedup.length > 0 ? dedup : (cachedSouthFreak || []);
    } catch (e) {
        return cachedSouthFreak || [];
    }
}

async function getNativeSouthFreakStreams(rawId) {
    const encoded = String(rawId || '').replace(/^native:sf:/, '');
    const postUrl = decodeB64Url(encoded);
    if (!postUrl || !postUrl.startsWith('http')) return { streams: [] };

    try {
        const html = await fetchHtml(postUrl, { 'User-Agent': REDOWAN_BROWSER_UA }, 7000);
        if (!html) return { streams: [] };

        const mirrors = [];
        const seen = new Set();
        for (const m of html.matchAll(/<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
            const u = m[1].replace(/&amp;/g, '&').trim();
            const txt = m[2].replace(/<[^>]+>/g, '').trim();
            if (/hubcloud\.|gdflix\.|gdlink\.|uploadflix\./i.test(u) && !seen.has(u)) {
                seen.add(u);
                mirrors.push({ url: u, quality: inferQualityLabel(txt) });
            }
        }

        const extracted = await Promise.all(mirrors.slice(0, 8).map(async (job) => {
            if (/uploadflix\./i.test(job.url)) return extractUploadFlixDirect(job.url, job.quality);
            if (/hubcloud\./i.test(job.url)) return extractHubCloudDirect(job.url, job.quality, 'SouthFreak');
            if (/gdflix\.|gdlink\./i.test(job.url)) return extractGDFlixDirect(job.url, job.quality, 'SouthFreak');
            return [];
        }));

        const streams = [];
        const seenUrl = new Set();
        for (const list of extracted) {
            for (const s of list) {
                if (s && s.url && !seenUrl.has(s.url)) {
                    seenUrl.add(s.url);
                    streams.push(s);
                }
            }
        }
        return { streams };
    } catch (e) {
        return { streams: [] };
    }
}

async function resolveByTitleMultiEngine(rawSlug, preferSeries = false, host = '') {
    const rawStr = String(rawSlug || '');
    const isGujaratiReq = /\b(gujarati|gujrati)\b/i.test(rawStr);
    // Support parenthetical alternate titles like "Chhello Show (Last Film Show) (2021)"
    const primaryTitlePart = rawStr.replace(/\([^)]*\)/g, ' ');
    const parenMatch = rawStr.match(/\(([A-Za-z][A-Za-z0-9\s:'&-]{2,})\)/);
    const altTitlePart = parenMatch ? parenMatch[1] : '';

    const clean = normalizeMatchTitle(primaryTitlePart) || normalizeMatchTitle(rawStr);
    const altClean = altTitlePart ? normalizeMatchTitle(altTitlePart) : '';
    if (!clean) return { streams: [] };
    const shortQ = clean.split(/\s+/).slice(0, 4).join(' ');
    const reqYear = extractTitleYear(rawStr);
    const matchTarget = `${clean}${reqYear ? ' ' + reqYear : ''}${isGujaratiReq ? ' gujarati' : ''}`;
    const altMatchTarget = altClean ? `${altClean}${reqYear ? ' ' + reqYear : ''}${isGujaratiReq ? ' gujarati' : ''}` : '';
    const isMatch = (candName) => isStrictTitleMatch(matchTarget, candName) || (altMatchTarget && isStrictTitleMatch(altMatchTarget, candName));
    const streams = [];

    const [nineKRes, castleRes, mdriveRes, hdhubRes, rogRes] = await Promise.all([
        (async () => {
            try {
                let matches = await getNative9kMoviesCatalog('search', clean);
                let exact = (matches || []).find(m => isMatch(m.name));
                if (!exact && altClean && altClean !== clean) {
                    matches = await getNative9kMoviesCatalog('search', altClean);
                    exact = (matches || []).find(m => isMatch(m.name));
                }
                if (exact) {
                    const res9k = await getNative9kMoviesStreams(exact.id);
                    return res9k?.streams || [];
                }
            } catch (e) {}
            return [];
        })(),
        (async () => {
            try {
                let matches = await getNativeCastleCatalog(clean, null);
                if ((!matches || !matches.length) && shortQ !== clean) {
                    matches = await getNativeCastleCatalog(shortQ, null);
                }
                if ((!matches || !matches.length) && altClean && altClean !== clean) {
                    matches = await getNativeCastleCatalog(altClean, null);
                }
                const exact = (matches || []).find(m => isMatch(m.name));
                if (exact) {
                    const cParsed = parseCastleId(exact.id);
                    if (cParsed) {
                        const cStreams = await getNativeCastleStreams(cParsed.movieId, null);
                        const rawCStreams = cStreams?.streams || [];
                        // Strict language guard: never return Tamil/Telugu/Malayalam/etc. Castle streams for a Gujarati movie!
                        if (isGujaratiReq) {
                            return rawCStreams.filter(s => {
                                const info = `${s.name || ''} ${s.title || ''} ${s.url || ''}`.toLowerCase();
                                if (/\b(gujarati|gujrati|guj)\b/.test(info)) return true;
                                if (CONFLICTING_LANG_REGEX.test(info)) return false;
                                return true;
                            });
                        }
                        return rawCStreams;
                    }
                }
            } catch (e) {}
            return [];
        })(),
        (async () => {
            if (preferSeries) return [];
            try {
                let md = await getNativeMoviesDriveCatalog(shortQ);
                let exact = (md || []).find(m => m.id.startsWith('native:mdrive:') && isMatch(m.name));
                if (!exact && altClean && altClean !== clean) {
                    md = await getNativeMoviesDriveCatalog(altClean);
                    exact = (md || []).find(m => m.id.startsWith('native:mdrive:') && isMatch(m.name));
                }
                if (exact) {
                    const mdSlug = exact.id.slice('native:mdrive:'.length);
                    const mdStreams = await getNativeMoviesDriveStreams(mdSlug);
                    return mdStreams?.streams || [];
                }
            } catch (e) {}
            return [];
        })(),
        (async () => {
            if (preferSeries) return [];
            try {
                let hd = await getNativeHDHub4uCatalog(shortQ);
                let exact = (hd || []).find(m => m.id.startsWith('native:hdhub:') && isMatch(m.name));
                if (!exact && altClean && altClean !== clean) {
                    hd = await getNativeHDHub4uCatalog(altClean);
                    exact = (hd || []).find(m => m.id.startsWith('native:hdhub:') && isMatch(m.name));
                }
                if (exact) {
                    const hdSlug = exact.id.slice('native:hdhub:'.length);
                    const hdStreams = await getNativeHDHub4uStreams(hdSlug, host);
                    return hdStreams?.streams || [];
                }
            } catch (e) {}
            return [];
        })(),
        (async () => {
            try {
                let rog = await getNativeRogMoviesCatalog(shortQ);
                let exact = (rog || []).find(m => m.id.startsWith('native:rog:') && isMatch(m.name));
                if (!exact && altClean && altClean !== clean) {
                    rog = await getNativeRogMoviesCatalog(altClean);
                    exact = (rog || []).find(m => m.id.startsWith('native:rog:') && isMatch(m.name));
                }
                if (exact) {
                    const rogSlug = exact.id.slice('native:rog:'.length);
                    const rogStreams = await getNativeRogMoviesStreams(rogSlug, host, true);
                    return rogStreams?.streams || [];
                }
            } catch (e) {}
            return [];
        })()
    ]);

    // For Gujarati titles, prioritize verified 9kMovies, HDHub4u, MoviesDrive & RogMovies alongside verified Gujarati Castle streams
    if (isGujaratiReq) {
        streams.push(...nineKRes, ...hdhubRes, ...mdriveRes, ...rogRes, ...castleRes);
    } else {
        streams.push(...castleRes, ...nineKRes, ...hdhubRes, ...mdriveRes, ...rogRes);
    }
    return { streams };
}

// ========================================================
// 🎨 Native In-House Scraper: Toonstream Multi-Language Cartoons & Anime
// ========================================================
let cachedToonstreamCatalog = null;
let lastToonstreamCatalogFetch = 0;

async function getNativeToonstreamCatalog(query = '') {
    const now = Date.now();
    if (!query && cachedToonstreamCatalog && (now - lastToonstreamCatalogFetch < 900000)) {
        return cachedToonstreamCatalog;
    }
    try {
        const domains = await getLiveDomains();
        const baseDomain = domains.toonstream || 'https://toonstream.us';
        const targetUrl = query ? `${baseDomain}/?s=${encodeURIComponent(query)}` : `${baseDomain}/category/hindi/`;
        const html = await fetchHtml(targetUrl, { 'Referer': baseDomain }, 6000);

        const regex = /<article[^>]*>[\s\S]*?<a\s+href="([^"]+)"[^>]*>[\s\S]*?<img[^>]+src="([^"]+)"[^>]*alt="([^"]*)"/gi;
        let match;
        const metas = [];
        const seenSlugs = new Set();

        while ((match = regex.exec(html)) !== null) {
            const href = match[1];
            const poster = match[2];
            const rawTitle = match[3];

            if (href && rawTitle && !href.includes('/category/') && !href.includes('/tag/')) {
                const slug = href.replace(/^https?:\/\/[^\/]+/, '').replace(/^\//, '').replace(/\/$/, '');
                if (slug && !seenSlugs.has(slug)) {
                    seenSlugs.add(slug);
                    const cleanTitle = rawTitle.replace(/&#038;/g, '&').trim();
                    const fullPoster = poster.startsWith('http') ? poster : `${baseDomain}${poster}`;

                    metas.push({
                        id: `native:toonstream:${slug}`,
                        name: cleanTitle,
                        type: 'series',
                        poster: fullPoster,
                        background: fullPoster,
                        description: `${cleanTitle} • Classic & Modern Hindi/Tamil/Telugu Dubbed Cartoons & Anime from Toonstream.`,
                        genres: ['Cartoon', 'Animation', 'Hindi Dubbed']
                    });
                }
            }
        }

        if (!query && metas.length > 0) {
            cachedToonstreamCatalog = metas;
            lastToonstreamCatalogFetch = now;
        }
        return metas;
    } catch (err) {
        console.error('Error fetching Toonstream catalog:', err.message);
        return cachedToonstreamCatalog || [];
    }
}


// ========================================================
// 🔴 YogTube: Ad-Free SmartTube & YouTube Streaming Engine
// ========================================================
const PIPED_INSTANCES = [
    'https://api.piped.private.coffee',
    'https://pipedapi.leptons.xyz',
    'https://piped-api.garudalinux.org'
];

let cachedYogTubeTrending = { data: null, timestamp: 0 };
const cachedYogTubeSearch = new Map();

const cachedYogTubeAudio = new Map();

function postJsonRaw(targetUrl, payloadObj, headers = {}, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
        const u = new URL(targetUrl);
        const body = JSON.stringify(payloadObj);
        const req = https.request({
            hostname: u.hostname,
            port: u.port || 443,
            path: u.pathname + u.search,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
                ...headers
            },
            timeout: timeoutMs
        }, (res) => {
            let chunks = '';
            res.setEncoding('utf8');
            res.on('data', c => chunks += c);
            res.on('end', () => {
                try { resolve(JSON.parse(chunks)); }
                catch (e) { reject(new Error('Invalid JSON from ' + u.hostname)); }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
        req.write(body);
        req.end();
    });
}

async function getInnerTubeSearch(query) {
    try {
        const data = await postJsonRaw('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
            context: {
                client: {
                    clientName: 'WEB',
                    clientVersion: '2.20250101.00.00',
                    hl: 'en',
                    gl: 'IN'
                }
            },
            query: query || 'latest bollywood hindi songs 2026'
        }, { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36' }, 9000);

        const items = [];
        const seen = new Set();
        const walk = (node) => {
            if (!node || typeof node !== 'object' || items.length >= 30) return;
            if (node.videoRenderer && node.videoRenderer.videoId) {
                const vr = node.videoRenderer;
                const vid = vr.videoId;
                if (!seen.has(vid)) {
                    seen.add(vid);
                    const title = vr.title?.runs?.map(r => r.text).join('') || vr.title?.simpleText || 'YouTube Track';
                    const uploader = vr.ownerText?.runs?.[0]?.text || vr.longBylineText?.runs?.[0]?.text || 'YouTube';
                    const duration = vr.lengthText?.simpleText || 'HD';
                    const views = vr.shortViewCountText?.simpleText || '';
                    const thumb = (vr.thumbnail?.thumbnails || []).slice(-1)[0]?.url || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`;
                    items.push({ id: vid, title, uploader, uploaderAvatar: '', thumbnail: thumb, duration, views });
                }
                return;
            }
            if (Array.isArray(node)) {
                for (const el of node) walk(el);
            } else {
                for (const k of Object.keys(node)) walk(node[k]);
            }
        };
        walk(data);
        return items;
    } catch (e) {
        return [];
    }
}

async function getYogTubeDirectAudio(videoId) {
    const vid = String(videoId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 15);
    if (!vid || vid.length < 8) return null;
    const cached = cachedYogTubeAudio.get(vid);
    if (cached && (Date.now() - cached.ts < 1200000)) { // 20 mins TTL
        return cached.data;
    }

    const clients = [
        {
            ctx: { clientName: 'IOS', clientVersion: '20.10.4', deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82', hl: 'en', gl: 'IN' },
            ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)'
        },
        {
            ctx: { clientName: 'ANDROID_VR', clientVersion: '1.60.19', deviceMake: 'Oculus', deviceModel: 'Quest 3', osName: 'Android', osVersion: '12L', androidSdkVersion: 32, hl: 'en', gl: 'IN' },
            ua: 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip'
        }
    ];

    for (const c of clients) {
        try {
            const data = await postJsonRaw('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
                context: { client: c.ctx },
                videoId: vid,
                contentCheckOk: true,
                racyCheckOk: true
            }, { 'User-Agent': c.ua }, 9000);

            if (data?.playabilityStatus?.status !== 'OK') continue;
            const formats = Array.isArray(data?.streamingData?.adaptiveFormats) ? data.streamingData.adaptiveFormats : [];
            // Prefer AAC audio/mp4 (universally supported by iPhone Safari, Android Chrome, Desktop)
            const mp4Audio = formats
                .filter(f => f && f.url && /audio\/mp4/i.test(f.mimeType || ''))
                .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
            const anyAudio = mp4Audio.length > 0
                ? mp4Audio
                : formats.filter(f => f && f.url && /audio\//i.test(f.mimeType || '')).sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));

            if (anyAudio.length > 0) {
                const best = anyAudio[0];
                const vd = data.videoDetails || {};
                const result = {
                    videoId: vid,
                    title: vd.title || 'YouTube Audio',
                    author: vd.author || 'YogTube Music',
                    duration: Number(vd.lengthSeconds) || 0,
                    thumbnail: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
                    url: best.url,
                    mimeType: (best.mimeType || 'audio/mp4').split(';')[0].trim(),
                    contentLength: best.contentLength || null,
                    ua: c.ua
                };
                if (cachedYogTubeAudio.size > 150) {
                    const firstKey = cachedYogTubeAudio.keys().next().value;
                    if (firstKey) cachedYogTubeAudio.delete(firstKey);
                }
                cachedYogTubeAudio.set(vid, { ts: Date.now(), data: result });
                return result;
            }
        } catch (e) {}
    }
    return null;
}

async function getPipedTrending() {
    const now = Date.now();
    if (cachedYogTubeTrending.data && (now - cachedYogTubeTrending.timestamp < 300000)) { // 5 mins
        return cachedYogTubeTrending.data;
    }

    // Fast native YouTube InnerTube first (Piped public instances frequently time out)
    const ytItems = await getInnerTubeSearch('trending bollywood songs india 2026');
    if (ytItems.length > 0) {
        cachedYogTubeTrending.data = ytItems;
        cachedYogTubeTrending.timestamp = now;
        return ytItems;
    }

    for (const base of PIPED_INSTANCES) {
        try {
            const url = `${base}/trending?region=IN`;
            const data = await fetchJson(url, { 'User-Agent': 'Mozilla/5.0' });
            if (Array.isArray(data) && data.length > 0) {
                const items = data.slice(0, 30).map(i => {
                    const videoId = (i.url || '').replace('/watch?v=', '');
                    return {
                        id: videoId,
                        title: i.title || 'YouTube Video',
                        uploader: i.uploaderName || '',
                        uploaderAvatar: i.uploaderAvatar || '',
                        thumbnail: i.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
                        duration: i.duration ? Math.floor(i.duration / 60) + ' min' : 'Video',
                        views: i.views ? (i.views > 1000000 ? (i.views / 1000000).toFixed(1) + 'M' : (i.views / 1000).toFixed(0) + 'K') : ''
                    };
                });
                cachedYogTubeTrending.data = items;
                cachedYogTubeTrending.timestamp = now;
                return items;
            }
        } catch (e) {}
    }
    return cachedYogTubeTrending.data || [];
}

async function getPipedSearch(query) {
    const q = (query || '').trim();
    if (!q) return getPipedTrending();

    const cacheKey = q.toLowerCase();
    const cached = cachedYogTubeSearch.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < 600000)) { // 10 mins
        return cached.items;
    }

    // Fast native YouTube InnerTube search first (zero Piped timeout)
    const ytItems = await getInnerTubeSearch(q);
    if (ytItems.length > 0) {
        cachedYogTubeSearch.set(cacheKey, { timestamp: Date.now(), items: ytItems });
        return ytItems;
    }

    for (const base of PIPED_INSTANCES) {
        try {
            const url = `${base}/search?q=${encodeURIComponent(q)}&filter=all`;
            const data = await fetchJson(url, { 'User-Agent': 'Mozilla/5.0' });
            const rawItems = (data.items || []).filter(i => i.type === 'stream' || (i.url && i.url.includes('/watch?v=')));
            if (rawItems.length > 0) {
                const items = rawItems.slice(0, 30).map(i => {
                    const videoId = (i.url || '').replace('/watch?v=', '');
                    return {
                        id: videoId,
                        title: i.title || 'YouTube Video',
                        uploader: i.uploaderName || '',
                        uploaderAvatar: i.uploaderAvatar || '',
                        thumbnail: i.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
                        duration: i.duration ? Math.floor(i.duration / 60) + ' min' : 'Video',
                        views: i.views ? (i.views > 1000000 ? (i.views / 1000000).toFixed(1) + 'M' : (i.views / 1000).toFixed(0) + 'K') : ''
                    };
                });
                cachedYogTubeSearch.set(cacheKey, { timestamp: Date.now(), items });
                return items;
            }
        } catch (e) {}
    }
    return [];
}

// ========================================================
// ⚔️ Native In-House Scraper: AniKoto Multi-Audio Direct HLS Extractor (Reverse-Engineered from CS3 & MegaPlay AES)
// ========================================================
function decryptMegaPlay(enc) {
    if (!enc || typeof enc !== 'string') return null;
    try {
        let b64 = enc.replace(/-/g, '+').replace(/_/g, '/');
        const rem = b64.length % 4;
        if (rem) {
            b64 += '='.repeat(4 - rem);
        }
        const ciphertext = Buffer.from(b64, 'base64');
        const key = Buffer.alloc(32);
        Buffer.from("i?LMTAx0Q6,:}50U", 'utf8').copy(key);
        const iv = Buffer.from("W0;27ToaUpl_P%'c", 'utf8');
        const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
        decipher.setAutoPadding(true);
        let decrypted = decipher.update(ciphertext, null, 'utf8');
        decrypted += decipher.final('utf8');
        return JSON.parse(decrypted);
    } catch (err) {
        console.error('MegaPlay decryption error:', err.message);
        return null;
    }
}

const NATIVE_CARTOONS_AND_ANIME_CATALOG = [
    {
        "id": "native:cartoon:doraemon",
        "name": "Doraemon",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/321/803650.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/321/803650.jpg",
        "imdbRating": "8.8",
        "description": "A robot cat Doraemon is sent back in time to help make Nobita Nobi, a boy without much talent, a better person.",
        "genres": [
            "Cartoon",
            "Kids",
            "Comedy",
            "Hindi Dubbed"
        ]
    },
    {
        "id": "native:cartoon:shinchan",
        "name": "Crayon Shin-chan",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/116/291841.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/116/291841.jpg",
        "imdbRating": "5.7",
        "description": "Young Shinnosuke, or Shin-chan for short, is a very creative young boy that lives with his eccentric parents, Misae and Hiroshi, as well as his Prima Donna younger sister, Himawari",
        "genres": [
            "Cartoon",
            "Kids",
            "Comedy",
            "Hindi Dubbed"
        ]
    },
    {
        "id": "native:cartoon:ben-10",
        "name": "Ben 10",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/80/201155.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/80/201155.jpg",
        "imdbRating": "6.9",
        "description": "Cartoon Network's fresh take on Ben 10 will center upon a new animated series re-introducing the energetic, fun-loving, 10-year-old Ben Tennyson. At the core of the new Ben is a he",
        "genres": [
            "Cartoon",
            "Kids",
            "Action",
            "Hindi Dubbed"
        ]
    },
    {
        "id": "native:cartoon:pokemon",
        "name": "Pok\u00e9mon",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/630/1576025.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/630/1576025.jpg",
        "imdbRating": "7.4",
        "description": "Pocket Monsters, or Pok\u00e9mon for short. These are<br />the mysterious and wondrous creatures of this planet. They can be seen everywhere in the world\u2014in the sky, in the sea, in the ",
        "genres": [
            "Cartoon",
            "Kids",
            "Adventure",
            "Hindi Dubbed"
        ]
    },
    {
        "id": "native:cartoon:oggy-and-the-cockroaches",
        "name": "Oggy et les Cafards",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/417/1043665.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/417/1043665.jpg",
        "imdbRating": "7.6",
        "description": "The show centers on Oggy, a content and lazy, albeit very tender fat blue cat, who would usually spend his days watching TV and cooking - if it wasn't for the three pesky roaches i",
        "genres": [
            "Cartoon",
            "Kids",
            "Comedy",
            "Hindi Dubbed"
        ]
    },
    {
        "id": "native:cartoon:dragon-ball-z",
        "name": "Dragon Ball Z",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/11/29190.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/11/29190.jpg",
        "imdbRating": "8",
        "description": "Part 2 of the Dragonball madness, this story starts when Goku is an adult and introduces him to his Saiyan origin. The main theme of Dragonball Z is fighting although it still reta",
        "genres": [
            "Anime",
            "Action",
            "Shonen",
            "Hindi Dubbed"
        ]
    },
    {
        "id": "native:cartoon:naruto",
        "name": "Naruto",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/3/9744.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/3/9744.jpg",
        "imdbRating": "7.8",
        "description": "Naruto closely follows the life of a boy who is feared and detested by the villagers of the hidden leaf village of Konoha. The distrust of the boy has little to do with the boy him",
        "genres": [
            "Anime",
            "Action",
            "Ninja",
            "Hindi Dubbed"
        ]
    },
    {
        "id": "native:cartoon:tom-and-jerry",
        "name": "Tom and Jerry",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/483/1209807.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/483/1209807.jpg",
        "imdbRating": "8.8",
        "description": "An all-new Tom and Jerry series produced in Asia: Journey into the heart of Singapore with Tom and Jerry as they weave through the labyrinth of towering estates and skyscrapers and",
        "genres": [
            "Cartoon",
            "Kids",
            "Comedy",
            "Classic"
        ]
    },
    {
        "id": "native:cartoon:ninja-hattori",
        "name": "Ninja Hattori-Kun",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/83/207765.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/83/207765.jpg",
        "imdbRating": "8.8",
        "description": "10-year old Ken'ichi Mitsuba is an average kid who goes to elementary school and struggles with his studies. Meanwhile a little ninja named Kanzo Hattori, Shishi-maru (a ninja dog)",
        "genres": [
            "Cartoon",
            "Kids",
            "Comedy",
            "Hindi Dubbed"
        ]
    },
    {
        "id": "native:cartoon:beyblade",
        "name": "Beyblade",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/253/634524.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/253/634524.jpg",
        "imdbRating": "6.4",
        "description": "Thirteen-year-old Tyson Granger (Takao Kinomiya), along with his fellow teammates, Kai Hiwatari, Max Tate (Max Mizuhura), and Ray Kon (Rei Kon), strive to become the greatest Beybl",
        "genres": [
            "Anime",
            "Kids",
            "Action",
            "Hindi Dubbed"
        ]
    },
    {
        "id": "native:cartoon:spiderman-animated",
        "name": "Spider-Man",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/8/21945.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/8/21945.jpg",
        "imdbRating": "8.1",
        "description": "Spider-Man (1994) tells the story of a 19-year-old Peter Parker in his first year at Empire State University, and his alter-ego Spider-Man. The show features Spider-Man's classic v",
        "genres": [
            "Cartoon",
            "Action",
            "Superhero",
            "Marvel"
        ]
    },
    {
        "id": "native:cartoon:batman-animated",
        "name": "Batman: The Animated Series",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/80/202273.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/80/202273.jpg",
        "imdbRating": "8.5",
        "description": "Experience the thrills of vigilante justice as millionaire playboy Bruce Wayne and alter-ego Batman protect the streets of Gotham City from a host of villains including archnemesis",
        "genres": [
            "Cartoon",
            "Action",
            "Superhero",
            "DC"
        ]
    },
    {
        "id": "native:cartoon:avatar-the-last-airbender",
        "name": "Avatar: The Last Airbender",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/633/1582667.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/633/1582667.jpg",
        "imdbRating": "7.4",
        "description": "A young boy known as the Avatar must master the four elemental powers to save a world at war \u2014 and fight a ruthless enemy bent on stopping him.",
        "genres": [
            "Cartoon",
            "Anime",
            "Action",
            "Adventure"
        ]
    },
    {
        "id": "native:cartoon:phineas-and-ferb",
        "name": "Phineas and Ferb",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/595/1489325.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/595/1489325.jpg",
        "imdbRating": "7.3",
        "description": "Phineas and Ferb are Phineas Flynn and his stepbrother, Ferb Fletcher who are determined to make every day of their summer vacation fun. They try building a full-scale roller coast",
        "genres": [
            "Cartoon",
            "Kids",
            "Comedy",
            "Disney"
        ]
    },
    {
        "id": "native:cartoon:courage-the-cowardly-dog",
        "name": "Courage the Cowardly Dog",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/609/1523655.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/609/1523655.jpg",
        "imdbRating": "7.8",
        "description": "The things he does for love! Welcome to the middle of Nowhere, Kansas. Population: one kind old lady, one crabby old man, one timid dog and all sorts of creepy creatures, scary mon",
        "genres": [
            "Cartoon",
            "Kids",
            "Horror",
            "Comedy"
        ]
    },
    {
        "id": "native:cartoon:scooby-doo",
        "name": "Scooby-Doo! Mystery Incorporated",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/14/36568.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/14/36568.jpg",
        "imdbRating": "8",
        "description": "A sleepy little village, Crystal Cove boasts a long history of ghost sightings, poltergeists, demon possessions, phantoms and other paranormal occurrences. The renowned sleuthing t",
        "genres": [
            "Cartoon",
            "Kids",
            "Mystery",
            "Comedy"
        ]
    },
    {
        "id": "native:cartoon:motu-patlu",
        "name": "Motu Patlu",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/147/369024.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/147/369024.jpg",
        "imdbRating": "8.8",
        "description": "Motu Patlu is an Indian animated children's television series about two friends, a rotund man named Motu and a skinny one named Patlu, living in the fictional city Furfuri Nagar. I",
        "genres": [
            "Cartoon",
            "Kids",
            "Comedy",
            "Hindi Dubbed"
        ]
    },
    {
        "id": "native:cartoon:dexters-laboratory",
        "name": "Dexter's Laboratory",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/11/27891.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/11/27891.jpg",
        "imdbRating": "7.3",
        "description": "Deep in the depths of his secret laboratory, boy genius Dexter computes, experiments, invents and builds incredible creations like mom robots, interdimensional portals, talking ani",
        "genres": [
            "Cartoon",
            "Kids",
            "Comedy",
            "Classic"
        ]
    },
    {
        "id": "native:cartoon:powerpuff-girls",
        "name": "The Powerpuff Girls",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/11/27896.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/11/27896.jpg",
        "imdbRating": "6.9",
        "description": "The Powerpuff Girls is an award-winning animated action series about three super-powered little girls Bubbles, Blossom and Buttercup with one very big mission: saving the world bef",
        "genres": [
            "Cartoon",
            "Kids",
            "Action",
            "Superhero"
        ]
    },
    {
        "id": "native:cartoon:transformers",
        "name": "Transformers",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/62/156745.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/62/156745.jpg",
        "imdbRating": "7.7",
        "description": "Transformers is an animated television series depicting a war between giant robots who could transform into vehicles, animals, and other objects.",
        "genres": [
            "Cartoon",
            "Action",
            "Sci-Fi"
        ]
    },
    {
        "id": "native:cartoon:teen-titans",
        "name": "Teen Titans",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/6/15290.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/6/15290.jpg",
        "imdbRating": "7.3",
        "description": "Five teen superheroes led by Robin the Boy Wonder team up to protect Earth from a new generation of villains. His partners are Starfire, an alien who can fly; Cyborg, a half-human,",
        "genres": [
            "Cartoon",
            "Action",
            "Superhero",
            "DC"
        ]
    },
    {
        "id": "native:cartoon:demon-slayer",
        "name": "Demon Slayer",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/456/1140750.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/456/1140750.jpg",
        "imdbRating": "7.9",
        "description": "Since ancient times, rumors have abounded of man-eating demons lurking in the woods. Because of this, the local townsfolk never venture outside at night. Legend has it that a demon",
        "genres": [
            "Anime",
            "Action",
            "Dark Fantasy",
            "Sub & Dub"
        ]
    },
    {
        "id": "native:cartoon:jujutsu-kaisen",
        "name": "Jujutsu Kaisen",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/608/1521905.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/608/1521905.jpg",
        "imdbRating": "7.6",
        "description": "Although Yuji Itadori looks like your average teenager, his immense physical strength is something to behold! Every sports club wants him to join, but Itadori would rather hang out",
        "genres": [
            "Anime",
            "Action",
            "Supernatural",
            "Sub & Dub"
        ]
    },
    {
        "id": "native:cartoon:solo-leveling",
        "name": "Solo Leveling",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/497/1244908.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/497/1244908.jpg",
        "imdbRating": "8",
        "description": "Ten years ago, \"the Gate\" appeared and connected the real world with the realm of magic and monsters. To combat these vile beasts, ordinary people received superhuman powers and be",
        "genres": [
            "Anime",
            "Action",
            "Fantasy",
            "Sub & Dub"
        ]
    },
    {
        "id": "native:cartoon:one-piece",
        "name": "One Piece",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/617/1543011.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/617/1543011.jpg",
        "imdbRating": "7.7",
        "description": "With his straw hat and ragtag crew, young pirate Monkey D. Luffy goes on an epic voyage for treasure in this live-action adaptation of the popular manga.",
        "genres": [
            "Anime",
            "Action",
            "Adventure",
            "Sub & Dub"
        ]
    },
    {
        "id": "native:cartoon:death-note",
        "name": "Death Note",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/499/1249019.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/499/1249019.jpg",
        "imdbRating": "8.8",
        "description": "Death Note is an anime series based around a manga of the same name whereby a human finds a death god's notebook. Any person's name written in this notebook will die. The main char",
        "genres": [
            "Anime",
            "Mystery",
            "Psychological",
            "Sub & Dub"
        ]
    },
    {
        "id": "native:cartoon:attack-on-titan",
        "name": "Attack on Titan",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/632/1582290.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/632/1582290.jpg",
        "imdbRating": "8.9",
        "description": "Known in Japan as Shingeki no Kyojin, many years ago, the last remnants of humanity were forced to retreat behind the towering walls of a fortified city to escape the massive, man-",
        "genres": [
            "Anime",
            "Action",
            "Dark Fantasy",
            "Sub & Dub"
        ]
    },
    {
        "id": "native:cartoon:chainsaw-man",
        "name": "Chainsaw Man",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/422/1056726.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/422/1056726.jpg",
        "imdbRating": "7.8",
        "description": "Denji has a simple dream\u2014to live a happy and peaceful life, spending time with a girl he likes. This is a far cry from reality, however, as Denji is forced by the yakuza into killi",
        "genres": [
            "Anime",
            "Action",
            "Gore",
            "Sub & Dub"
        ]
    },
    {
        "id": "native:cartoon:bleach",
        "name": "Bleach",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/459/1148800.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/459/1148800.jpg",
        "imdbRating": "7.9",
        "description": "Ichigo Kurosaki is a teenager gifted with the ability to see spirits. His life is drastically changed by the sudden appearance of a Soul Reaper\u2014one who governs the flow of souls be",
        "genres": [
            "Anime",
            "Action",
            "Supernatural",
            "Sub & Dub"
        ]
    },
    {
        "id": "native:cartoon:dragon-ball-super",
        "name": "Dragon Ball Super",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/498/1247253.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/498/1247253.jpg",
        "imdbRating": "7.8",
        "description": "Dragon Ball Super, a brand new television anime inspired by Akira Toriyama's Dragon Ball manga, will premiere on Fuji TV and other channels in July on Sundays at 9:00 a.m. This wil",
        "genres": [
            "Anime",
            "Action",
            "Shonen",
            "Sub & Dub"
        ]
    },
    {
        "id": "native:cartoon:hunter-x-hunter",
        "name": "Hunter x Hunter",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/223/559165.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/223/559165.jpg",
        "imdbRating": "8.6",
        "description": "Remake of the 1999 TV series of Hunter x Hunter based on the manga by Togashi Yoshihiro. A Hunter is one who travels the world doing all sorts of dangerous tasks. From capturing cr",
        "genres": [
            "Anime",
            "Action",
            "Adventure",
            "Sub & Dub"
        ]
    },
    {
        "id": "native:cartoon:spy-x-family",
        "name": "Spy\u00d7Family",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/590/1477119.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/590/1477119.jpg",
        "imdbRating": "7.4",
        "description": "Master spy Twilight is the best at what he does when it comes to going undercover on dangerous missions in the name of a better world. But when he receives the ultimate impossible ",
        "genres": [
            "Anime",
            "Comedy",
            "Action",
            "Sub & Dub"
        ]
    },
    {
        "id": "native:cartoon:tokyo-ghoul",
        "name": "Tokyo Ghoul",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/604/1510953.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/604/1510953.jpg",
        "imdbRating": "7.4",
        "description": "The story follows Ken Kaneki, a college student who meets a woman named Rize Kamishiro at Anteiku, a coffee shop. They share an interest in literature and plan a date. While walkin",
        "genres": [
            "Anime",
            "Action",
            "Dark Fantasy",
            "Sub & Dub"
        ]
    },
    {
        "id": "native:cartoon:fullmetal-alchemist-brotherhood",
        "name": "Fullmetal Alchemist: Brotherhood",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/485/1214095.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/485/1214095.jpg",
        "imdbRating": "7.8",
        "description": "Fullmetal Alchemist: Brotherhood is set in a fictional world where alchemy \u2013 the transmutation of raw materials into objects \u2013 is science, and the way of life. The series follows t",
        "genres": [
            "Anime",
            "Action",
            "Adventure",
            "Sub & Dub"
        ]
    },
    {
        "id": "native:cartoon:my-hero-academia",
        "name": "My Hero Academia",
        "type": "series",
        "poster": "https://static.tvmaze.com/uploads/images/original_untouched/599/1499141.jpg",
        "background": "https://static.tvmaze.com/uploads/images/original_untouched/599/1499141.jpg",
        "imdbRating": "7.5",
        "description": "People are not born equal, a realization that 4-year-old Midoriya Izuku faced when bullied by his classmates who had unique special powers. Izuku was one of the rare cases where he",
        "genres": [
            "Anime",
            "Action",
            "Superhero",
            "Sub & Dub"
        ]
    }
];

async function getNativeCartoonsCatalog() {
    return NATIVE_CARTOONS_AND_ANIME_CATALOG;
}

let cachedAniKotoCatalog = null;
let lastAniKotoCatalogFetch = 0;

async function getNativeAniKotoCatalog() {
    const now = Date.now();
    if (cachedAniKotoCatalog && (now - lastAniKotoCatalogFetch < 900000)) { // 15 mins cache
        return cachedAniKotoCatalog;
    }

    try {
        const domains = await getLiveDomains();
        const baseDomain = domains.anikoto || 'https://anikototv.to';

        const pagesToFetch = [
            `${baseDomain}/home`,
            `${baseDomain}/filter?sort=trending&page=1`,
            `${baseDomain}/filter?sort=trending&page=2`
        ];

        const htmlResults = await Promise.allSettled(pagesToFetch.map(url => fetchHtml(url).catch(() => '')));
        const items = [];
        const seenSlugs = new Set();

        htmlResults.forEach(res => {
            const html = res.status === 'fulfilled' ? res.value : '';
            if (!html) return;

            // Pattern 1: Home page cards
            const cardMatches = html.match(/<div class="item">[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/gi) || [];
            for (const card of cardMatches) {
                const aMatch = /href="https?:\/\/[^\/]+\/watch\/([^"/?]+)(?:\/[^"]*)?"/i.exec(card);
                let imgMatch = /src="([^"]+)"\s*alt="([^"]+)"/i.exec(card) || /alt="([^"]+)"\s*src="([^"]+)"/i.exec(card);
                if (aMatch && imgMatch) {
                    const slug = aMatch[1].trim();
                    let title = (imgMatch[2] || imgMatch[1]).replace(/&#039;/g, "'").replace(/&amp;/g, '&').trim();
                    let poster = imgMatch[1].startsWith('http') ? imgMatch[1] : imgMatch[2];
                    if (slug && !seenSlugs.has(slug)) {
                        seenSlugs.add(slug);
                        items.push({
                            id: `native:anikoto:${slug}`,
                            name: title,
                            type: 'series',
                            poster: poster,
                            background: poster,
                            description: `${title} • Multi-Audio Anime with Japanese SUB & English DUB direct HLS master streams.`,
                            genres: ['Anime', 'Animation', 'Action', 'Sub & Dub']
                        });
                    }
                }
            }

            // Pattern 2: Filter page cards
            const filterRegex = /<a\s+[^>]*href="https?:\/\/[^\/]+\/watch\/([^"/?]+)(?:\/ep-[0-9]+)?"[^>]*>\s*<img\s+[^>]*src="([^"]+)"[^>]*alt="([^"]+)"/gi;
            let m;
            while ((m = filterRegex.exec(html)) !== null) {
                const slug = m[1].trim();
                let poster = m[2];
                let title = m[3].replace(/&#039;/g, "'").replace(/&amp;/g, '&').trim();
                if (slug && !seenSlugs.has(slug)) {
                    seenSlugs.add(slug);
                    items.push({
                        id: `native:anikoto:${slug}`,
                        name: title,
                        type: 'series',
                        poster: poster,
                        background: poster,
                        description: `${title} • High-definition Anime Master with Multi-Audio SUB & DUB streams.`,
                        genres: ['Anime', 'Animation', 'Trending', 'Sub & Dub']
                    });
                }
            }
        });

        if (items.length > 0) {
            cachedAniKotoCatalog = items;
            lastAniKotoCatalogFetch = now;
            return items;
        }
    } catch(err) {
        console.error('Error fetching native AniKoto catalog:', err.message);
    }
    return cachedAniKotoCatalog || [];
}

const getNativeAnimeWorldCatalog = getNativeAniKotoCatalog;

async function getNativeAniKotoStreams(rawSlug) {
    console.log(`[AniKoto] Resolving stream for slug: ${rawSlug}`);
    try {
        const domains = await getLiveDomains();
        const baseDomain = domains.anikoto || 'https://anikototv.to';

        let animeSlug = rawSlug || '';
        let epNum = '1';
        if (animeSlug.includes(':')) {
            const parts = animeSlug.split(':');
            animeSlug = parts[0];
            if (parts.length >= 3) {
                epNum = parts[2];
            } else if (parts.length === 2) {
                epNum = parts[1];
            }
        } else if (animeSlug.includes('/ep-')) {
            const parts = animeSlug.split('/ep-');
            animeSlug = parts[0];
            epNum = parts[1];
        }
        animeSlug = animeSlug.replace(/\.json$/, '').replace(/^\//, '').replace(/\/$/, '');

        const watchUrl = `${baseDomain}/watch/${animeSlug}`;
        const watchHtml = await fetchHtml(watchUrl);
        const idMatch = /data-id="([0-9]+)"/i.exec(watchHtml);
        if (!idMatch) {
            console.warn(`[AniKoto] data-id not found for ${watchUrl}`);
            return { streams: [] };
        }
        const animeId = idMatch[1];

        const epListRes = await fetchJson(`${baseDomain}/ajax/episode/list/${animeId}`, {
            'X-Requested-With': 'XMLHttpRequest',
            'Referer': watchUrl
        });
        const epHtml = epListRes?.result || '';

        let targetIds = '';
        let foundEpNum = epNum;
        const epRegex = new RegExp(`<a href="#"[^>]*data-num="${epNum}"[^>]*data-ids="([^"]+)"`, 'i');
        let epMatch = epRegex.exec(epHtml);
        if (!epMatch) {
            epMatch = /<a href="#"[^>]*data-num="([^"]+)"[^>]*data-ids="([^"]+)"/i.exec(epHtml);
            if (epMatch) {
                foundEpNum = epMatch[1];
                targetIds = epMatch[2];
            }
        } else {
            targetIds = epMatch[1];
        }

        if (!targetIds) {
            console.warn(`[AniKoto] No episode items found for animeId ${animeId}`);
            return { streams: [] };
        }

        const serverListRes = await fetchJson(`${baseDomain}/ajax/server/list?servers=${encodeURIComponent(targetIds)}`, {
            'X-Requested-With': 'XMLHttpRequest',
            'Referer': watchUrl
        });
        const serverHtml = serverListRes?.result || '';

        const servers = [];
        const typeSections = serverHtml.split(/data-type=["']/i);
        for (const sec of typeSections) {
            const mode = sec.toLowerCase().startsWith('sub') ? 'SUB' : (sec.toLowerCase().startsWith('dub') ? 'DUB' : null);
            if (!mode) continue;
            const itemRegex = /data-link-id=["']([^"']+)["'][^>]*>([^<]+)<\/li>/gi;
            let itemMatch;
            while ((itemMatch = itemRegex.exec(sec)) !== null) {
                servers.push({
                    mode,
                    server: itemMatch[2].trim(),
                    linkId: itemMatch[1]
                });
            }
        }

        if (servers.length === 0) {
            const anyRegex = /data-link-id=["']([^"']+)["'][^>]*>([^<]+)<\/li>/gi;
            let m;
            while ((m = anyRegex.exec(serverHtml)) !== null) {
                servers.push({
                    mode: 'SUB',
                    server: m[2].trim(),
                    linkId: m[1]
                });
            }
        }

        const streams = [];
        const selectedServers = [];
        let subCount = 0;
        let dubCount = 0;
        for (const s of servers) {
            if (s.mode === 'SUB' && subCount < 2) {
                selectedServers.push(s);
                subCount++;
            } else if (s.mode === 'DUB' && dubCount < 2) {
                selectedServers.push(s);
                dubCount++;
            }
        }

        for (const s of selectedServers) {
            try {
                const sIframe = await fetchJson(`${baseDomain}/ajax/server?get=${encodeURIComponent(s.linkId)}`, {
                    'X-Requested-With': 'XMLHttpRequest',
                    'Referer': watchUrl
                });
                const embedUrl = sIframe?.result?.url || '';
                if (!embedUrl) continue;

                let fileId = null;
                const sParam = embedUrl.includes('?s=') ? embedUrl.split('?s=')[1].split('&')[0] : 'tcdn';

                try {
                    const embedHtml = await fetchHtml(embedUrl, {
                        'Referer': `${baseDomain}/`,
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
                    });
                    const fileIdMatch = /File\s+([0-9]+)/i.exec(embedHtml);
                    if (fileIdMatch) {
                        fileId = fileIdMatch[1];
                    }
                } catch(ehErr) {}

                if (!fileId) {
                    const streamIdMatch = /\/(?:stream|embed)\/[^\/]+\/([^/?]+)/i.exec(embedUrl);
                    if (streamIdMatch) fileId = streamIdMatch[1];
                }

                let srcData = null;
                if (fileId) {
                    try {
                        srcData = await fetchJson(`https://megaplay.buzz/stream/getSources?id=${fileId}&platform=OTHER&s=${sParam}`, {
                            'X-Requested-With': 'XMLHttpRequest',
                            'Referer': embedUrl
                        });
                    } catch(srcErr) {
                        try {
                            srcData = await fetchJson(`https://megaplay.buzz/stream/getSources?id=${fileId}`, {
                                'X-Requested-With': 'XMLHttpRequest',
                                'Referer': embedUrl
                            });
                        } catch(e2) {}
                    }
                }

                let decrypted = null;
                if (srcData && srcData.enc) {
                    decrypted = decryptMegaPlay(srcData.enc);
                }

                if (decrypted && decrypted.file) {
                    const subTracks = (srcData.tracks || []).map(t => ({
                        id: t.file,
                        url: t.file,
                        lang: t.label || 'English'
                    }));

                    streams.push({
                        name: `⚔️ AniKoto ${s.mode} • ${s.server}`,
                        title: `Episode ${foundEpNum} • Direct HLS Master (1080p Multi-Track)`,
                        url: decrypted.file,
                        behaviorHints: {
                            notWebReady: false,
                            proxyHeaders: {
                                request: {
                                    'Referer': 'https://megaplay.buzz/',
                                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
                                }
                            }
                        },
                        subtitles: subTracks
                    });
                } else if (embedUrl) {
                    streams.push({
                        name: `⚔️ AniKoto ${s.mode} • ${s.server}`,
                        title: `Episode ${foundEpNum} • Cloud Stream (${s.server} Mirror)`,
                        url: embedUrl,
                        behaviorHints: {
                            notWebReady: false
                        }
                    });
                }
            } catch (sErr) {
                console.warn(`[AniKoto] Server error ${s.mode} ${s.server}:`, sErr.message);
            }
        }

        return { streams };
    } catch(err) {
        console.error(`Error resolving AniKoto stream for ${rawSlug}:`, err.message);
        return { streams: [] };
    }
}

const getNativeAnimeWorldStreams = getNativeAniKotoStreams;

const animeMetaCache = new Map();

async function getNativeAnimeEpisodesMeta(prefix, rawSlug, baseItem = null) {
    const cleanSlug = String(rawSlug || '').split(':')[0].replace(/\.json$/i, '').trim();
    const cacheKey = `${prefix}:${cleanSlug}`;
    const cached = animeMetaCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts < 3600000)) { // 60 mins TTL cache
        return cached.data;
    }

    const poster = baseItem?.poster || BRAND_LOGO;
    const name = baseItem?.name || cleanSlug.replace(/^series\//i, '').replace(/-/g, ' ');
    let videos = [];

    try {
        const domains = await getLiveDomains();
        const baseDomain = domains.anikoto || 'https://anikototv.to';
        let targetAniSlug = cleanSlug;

        if (prefix !== 'native:anikoto' && prefix !== 'native:anime') {
            const qKeyword = cleanSlug.replace(/^series\//i, '').replace(/-/g, ' ').trim();
            const searchHtml = await fetchHtml(`${baseDomain}/filter?keyword=${encodeURIComponent(qKeyword)}`).catch(() => '');
            const m = /href="https?:\/\/[^\/]+\/watch\/([^"/?]+)/i.exec(searchHtml);
            if (m && m[1]) targetAniSlug = m[1];
        }

        const watchUrl = `${baseDomain}/watch/${targetAniSlug}`;
        const watchHtml = await fetchHtml(watchUrl).catch(() => '');
        const idMatch = /data-id="([0-9]+)"/i.exec(watchHtml);
        if (idMatch) {
            const epListRes = await fetchJson(`${baseDomain}/ajax/episode/list/${idMatch[1]}`, {
                'X-Requested-With': 'XMLHttpRequest',
                'Referer': watchUrl
            }).catch(() => null);
            const epHtml = epListRes?.result || '';
            const tagRe = /<a\s+[^>]*data-num="([0-9]+)"[^>]*>/gi;
            const seenEp = new Set();
            let tm;
            while ((tm = tagRe.exec(epHtml)) !== null && videos.length < 200) {
                const epNum = Number(tm[1]);
                if (!epNum || seenEp.has(epNum)) continue;
                seenEp.add(epNum);
                const tagStr = tm[0];
                const titleAttr = /title="([^"]+)"/i.exec(tagStr);
                const rawEpTitle = titleAttr ? titleAttr[1].replace(/&#039;/g, "'").replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim() : '';
                videos.push({
                    id: `${prefix}:${cleanSlug}:1:${epNum}`,
                    title: rawEpTitle && !/^\d+$/.test(rawEpTitle) ? `Episode ${epNum} — ${rawEpTitle}` : `Episode ${epNum}`,
                    season: 1,
                    episode: epNum,
                    thumbnail: poster
                });
            }
        }
    } catch (e) {}

    if (videos.length === 0) {
        for (let ep = 1; ep <= 12; ep++) {
            videos.push({
                id: `${prefix}:${cleanSlug}:1:${ep}`,
                title: `Episode ${ep}`,
                season: 1,
                episode: ep,
                thumbnail: poster
            });
        }
    }

    const metaObj = {
        ...(baseItem || {}),
        id: `${prefix}:${cleanSlug}`,
        type: 'series',
        name,
        poster,
        background: baseItem?.background || poster,
        description: baseItem?.description || `${name} • Instant In-App HD Stream`,
        videos
    };
    if (animeMetaCache.size > 200) {
        const firstKey = animeMetaCache.keys().next().value;
        if (firstKey) animeMetaCache.delete(firstKey);
    }
    animeMetaCache.set(cacheKey, { ts: Date.now(), data: metaObj });
    return metaObj;
}

async function getNativeCartoonStreams(rawSlug) {
    const rawClean = (rawSlug || '').replace('native:cartoon:', '');
    const parts = rawClean.split(':');
    const slug = (parts[0] || '').toLowerCase();
    const epSuffix = parts.length >= 3 ? `:${parts[1]}:${parts[2]}` : (parts.length === 2 ? `:1:${parts[1]}` : '');
    const keywordMap = {
        'doraemon': 'doraemon',
        'pokemon': 'pokemon',
        'shinchan': 'shinchan',
        'naruto': 'naruto',
        'dragon-ball-z': 'dragon ball z',
        'dragon-ball-super': 'dragon ball super',
        'ben-10': 'ben 10',
        'avatar-the-last-airbender': 'avatar the last airbender',
        'one-piece': 'one piece',
        'demon-slayer': 'demon slayer',
        'jujutsu-kaisen': 'jujutsu kaisen',
        'solo-leveling': 'solo leveling',
        'attack-on-titan': 'attack on titan',
        'chainsaw-man': 'chainsaw man',
        'death-note': 'death note',
        'bleach': 'bleach',
        'hunter-x-hunter': 'hunter x hunter',
        'spy-x-family': 'spy x family',
        'tokyo-ghoul': 'tokyo ghoul',
        'fullmetal-alchemist-brotherhood': 'fullmetal alchemist',
        'my-hero-academia': 'my hero academia'
    };

    const keyword = keywordMap[slug] || slug.replace(/-/g, ' ');

    try {
        const domains = await getLiveDomains();
        const baseDomain = domains.anikoto || 'https://anikototv.to';
        const searchHtml = await fetchHtml(`${baseDomain}/filter?keyword=${encodeURIComponent(keyword)}`);
        const match = /href="https?:\/\/[^\/]+\/watch\/([^"/?]+)/i.exec(searchHtml);
        if (match) {
            const matchedSlug = match[1];
            return await getNativeAniKotoStreams(`${matchedSlug}${epSuffix}`);
        }
    } catch(e) {}

    return await getNativeAniKotoStreams(`${slug}${epSuffix}`);
}

async function getRebrandedManifest() {
    const now = Date.now();
    if (cachedManifest && (now - lastManifestFetch) < MANIFEST_CACHE_TTL) {
        return cachedManifest;
    }

    try {
        const upstream = await fetchJsonWithFailover('/manifest.json');
        if (upstream && Array.isArray(upstream.catalogs)) {
            // Rebrand catalogs: convert "other" into "movie" so Stremio can display them in Discover
            const rebrandedCatalogs = upstream.catalogs.map(c => {
                let clean = (c.name || '').replace(/•?\s*CNCVerse Bridge/gi, '').replace(/\(other\)|\(tv\)/g, '').trim();
                let type = c.type === 'other' ? 'movie' : c.type;

                if (c.id === 'cnc_CastleTVUseVLC_other') {
                    clean = '🏰 Castle Cinema (Instant Web Play • 1080p)';
                } else if (c.id === 'cnc_Kisskh_other') {
                    clean = '🌟 Kisskh Series & Cinema (Instant Web Play)';
                } else if (c.id === 'cnc_SportzXLiveEvents_tv') {
                    clean = '⚡ SportzX Live Events & Cricket';
                } else if (c.id === 'cnc_SportzXHighlights_tv') {
                    clean = '🎬 SportzX Highlights';
                } else if (c.id === 'cnc_VegaMovies_other') {
                    clean = '🚀 VegaMovies (Ultra HD MKV • Use VLC)';
                } else if (c.id === 'cnc_Rogmovies_other') {
                    clean = '🚀 Rogmovies (Ultra HD MKV • Use VLC)';
                } else if (c.id === 'cnc_4KHDHUB_other') {
                    clean = '🚀 4K HDHUB (Ultra HD MKV • Use VLC)';
                } else if (c.id === 'cnc_HDHub4U_other') {
                    clean = '🚀 HDHub4U (Ultra HD MKV • Use VLC)';
                } else if (c.id === 'cnc_Cinefreak_other') {
                    clean = '🚀 Cinefreak (HD MKV • Use VLC)';
                } else if (c.id === 'cnc_Movies4u_other') {
                    clean = '🚀 Movies4u (HD MKV • Use VLC)';
                } else if (c.id === 'cnc_RingZ_other') {
                    clean = '🚀 RingZ (HD MKV • Use VLC)';
                } else {
                    clean = `🌟 ${clean}`;
                }

                return {
                    ...c,
                    type: type,
                    name: clean
                };
            });

            // Filter out dead/abandoned NetMirror scrapers upstream (0 streams, blank titles)
            const deadCatalogIds = new Set([
                'cnc_Netflix_other',
                'cnc_PrimeVideo_other',
                'cnc_Hotstar_other',
                'cnc_Disney_other',
                'cnc_Marvel_other',
                'cnc_StarWars_other',
                'cnc_Pixar_other',
                'cnc_Kisskh_other'
            ]);
            const filteredCatalogs = rebrandedCatalogs.filter(c => !deadCatalogIds.has(c.id));

            // Priority sorting: verified working streaming catalogs & live sports first
            const priorityIds = [
                'cnc_CastleTVUseVLC_other',
                'cnc_PlayFyLiveEvents_tv',
                'cnc_PlayFyHighlights_tv',
                'cnc_HDHub4U_other',
                'cnc_Rogmovies_other',
                'cnc_LivXowLiveEvents_tv',
                'cnc_PlayZTVLiveEvents_tv',
                'cnc_JIOTVPlusWW_tv',
                'cnc_ReANIME_Reanime_other',
                'cnc_RingZ_other',
                'cnc_IPTV_tv',
                'cnc_MovieBoxIN_other',
                'cnc_MultiMovies_other',
                'cnc_SportzXLiveEvents_tv',
                'cnc_SportzXHighlights_tv'
            ];

            filteredCatalogs.sort((a, b) => {
                const idxA = priorityIds.indexOf(a.id);
                const idxB = priorityIds.indexOf(b.id);
                if (idxA !== -1 && idxB !== -1) return idxA - idxB;
                if (idxA !== -1) return -1;
                if (idxB !== -1) return 1;
                return 0;
            });

                        // Prepend Native In-House Scraper Catalog (Reverse-Engineered from CS3)
            const nativeSportsCatalog = {
                type: 'tv',
                id: 'native_live_sports_tv',
                name: '⚡ Live Cricket & Sports (Direct 0ms HD)',
                extra: [
                    { name: 'search', isRequired: false },
                    { name: 'skip', isRequired: false }
                ]
            };
            const nativeHDHubCatalog = {
                type: 'movie',
                id: 'native_hdhub4u_movies',
                name: '💎 HDHub4u (4K & 1080p Direct Engine)',
                extra: [
                    { name: 'search', isRequired: false },
                    { name: 'skip', isRequired: false }
                ]
            };
            const nativeVegaCatalog = {
                type: 'movie',
                id: 'native_vegamovies_movies',
                name: '🍿 VegaMovies (4K HDR & Dual Audio)',
                extra: [
                    { name: 'search', isRequired: false },
                    { name: 'skip', isRequired: false }
                ]
            };
                        const nativeGujaratiCatalog = {
                type: 'movie',
                id: 'native_gujarati_movies',
                name: '🦁 Gujarati Cinema Vault (140+ Blockbusters & Series)',
                extra: [
                    { name: 'search', isRequired: false },
                    { name: 'skip', isRequired: false }
                ]
            };
const nativeAnimeCatalog = {
                type: 'series',
                id: 'native_anikoto_series',
                name: '⚔️ AniKoto & Anime (Multi-Audio HD Anime)',
                extra: [
                    { name: 'search', isRequired: false },
                    { name: 'skip', isRequired: false }
                ]
            };
                        const nativeCartoonsCatalog = {
                type: 'series',
                id: 'native_cartoons_series',
                name: '👶 Kids & Hindi Cartoons (Doraemon, Shinchan, Ben 10)',
                extra: [
                    { name: 'search', isRequired: false },
                    { name: 'skip', isRequired: false }
                ]
            };

const nativeWebSeriesCatalog = {
                type: 'series',
                id: 'native_web_series',
                name: '🔥 Top Trending Web Series (Netflix, Prime, Hotstar)',
                extra: [
                    { name: 'search', isRequired: false },
                    { name: 'skip', isRequired: false }
                ]
            };
const native9kGujaratiCatalog = {
                type: 'movie',
                id: 'native_9kmovies_gujarati',
                name: '🎬 9kMovies Gujarati (Fast Direct HD)',
                extra: [
                    { name: 'search', isRequired: false },
                    { name: 'skip', isRequired: false }
                ]
            };
const native9kMoviesCatalog = {
                type: 'movie',
                id: 'native_9kmovies_movies',
                name: '🎬 9kMovies Cinema (Bollywood, Dual-Audio & Gujarati)',
                extra: [
                    { name: 'search', isRequired: false },
                    { name: 'skip', isRequired: false }
                ]
            };
const native9kSeriesCatalog = {
                type: 'series',
                id: 'native_9kmovies_series',
                name: '📺 9kMovies Web Series (Netflix, Prime, Hotstar • Dual Audio)',
                extra: [
                    { name: 'search', isRequired: false },
                    { name: 'skip', isRequired: false }
                ]
            };
const nativeRogMoviesCatalog = {
                type: 'movie',
                id: 'native_rogmovies_movies',
                name: '🚀 RogMovies (Bollywood, South Hindi Dubbed & Regional)',
                extra: [
                    { name: 'search', isRequired: false },
                    { name: 'skip', isRequired: false }
                ]
            };
const nativeSouthFreakCatalog = {
                type: 'movie',
                id: 'native_southfreak_movies',
                name: '🔥 SouthFreak (South Hindi Dubbed & Bollywood)',
                extra: [
                    { name: 'search', isRequired: false },
                    { name: 'skip', isRequired: false }
                ]
            };
const nativeNetMirrorNetflixCatalog = {
                type: 'movie',
                id: 'native_netmirror_netflix',
                name: '🎬 NetMirror Netflix (Multi-Audio Direct HLS)',
                extra: [
                    { name: 'search', isRequired: false },
                    { name: 'skip', isRequired: false }
                ]
            };
const nativeNetMirrorPrimeCatalog = {
                type: 'movie',
                id: 'native_netmirror_prime',
                name: '🎬 NetMirror Prime Video (Multi-Audio Direct HLS)',
                extra: [
                    { name: 'search', isRequired: false },
                    { name: 'skip', isRequired: false }
                ]
            };
const nativeNetMirrorHotstarCatalog = {
                type: 'movie',
                id: 'native_netmirror_hotstar',
                name: '🎬 NetMirror Disney+ Hotstar (Multi-Audio Direct HLS)',
                extra: [
                    { name: 'search', isRequired: false },
                    { name: 'skip', isRequired: false }
                ]
            };
            const finalCatalogs = [nativeSportsCatalog, nativeNetMirrorNetflixCatalog, nativeNetMirrorPrimeCatalog, nativeNetMirrorHotstarCatalog, nativeWebSeriesCatalog, native9kSeriesCatalog, nativeAnimeCatalog, nativeCartoonsCatalog, nativeGujaratiCatalog, native9kGujaratiCatalog, native9kMoviesCatalog, nativeRogMoviesCatalog, nativeSouthFreakCatalog, nativeHDHubCatalog, nativeVegaCatalog, ...filteredCatalogs];
            cachedManifest = {
                id: 'org.yogeshstreamer.addon',
                version: '1.2.1',
                name: 'Yogesh Streamer',
                description: 'Official Multi-Device Addon for Movies, Web Series, Bollywood & Live Sports',
                logo: BRAND_LOGO,
                background: BRAND_LOGO,
                types: ['movie', 'series', 'tv'],
                idPrefixes: ['tt', 'cnc:', 'native:'],
                catalogs: finalCatalogs,
                resources: [
                    'stream',
                    'catalog',
                    {
                        name: 'meta',
                        types: ['movie', 'series', 'tv'],
                        idPrefixes: ['cnc:', 'native:']
                    },
                    'subtitles'
                ],
                behaviorHints: {
                    configurable: false,
                    configurationRequired: false,
                    adult: false
                }
            };
            lastManifestFetch = now;
            return cachedManifest;
        }
    } catch (err) {
        console.error('Error fetching upstream manifest:', err.message);
    }

    // Safe fallback if upstream is unreachable — still expose all native catalogs!
    const fallbackNativeCatalogs = [
        { type: 'tv', id: 'native_live_sports_tv', name: '⚡ Live Cricket & Sports (Direct 0ms HD)', extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
        { type: 'movie', id: 'native_netmirror_netflix', name: '🎬 NetMirror Netflix (Multi-Audio Direct HLS)', extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
        { type: 'movie', id: 'native_netmirror_prime', name: '🎬 NetMirror Prime Video (Multi-Audio Direct HLS)', extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
        { type: 'movie', id: 'native_netmirror_hotstar', name: '🎬 NetMirror Disney+ Hotstar (Multi-Audio Direct HLS)', extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
        { type: 'series', id: 'native_web_series', name: '🔥 Top Trending Web Series (Netflix, Prime, Hotstar)', extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
        { type: 'series', id: 'native_9kmovies_series', name: '📺 9kMovies Web Series (Netflix, Prime, Hotstar • Dual Audio)', extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
        { type: 'series', id: 'native_anikoto_series', name: '⚔️ AniKoto & Anime (Multi-Audio HD Anime)', extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
        { type: 'series', id: 'native_cartoons_series', name: '👶 Kids & Hindi Cartoons (Doraemon, Shinchan, Ben 10)', extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
        { type: 'movie', id: 'native_gujarati_movies', name: '🦁 Gujarati Cinema Vault (140+ Blockbusters & Series)', extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
        { type: 'movie', id: 'native_9kmovies_gujarati', name: '🎬 9kMovies Gujarati (Fast Direct HD)', extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
        { type: 'movie', id: 'native_9kmovies_movies', name: '🎬 9kMovies Cinema (Bollywood, Dual-Audio & Gujarati)', extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
        { type: 'movie', id: 'native_rogmovies_movies', name: '🚀 RogMovies (Bollywood, South Hindi Dubbed & Regional)', extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
        { type: 'movie', id: 'native_southfreak_movies', name: '🔥 SouthFreak (South Hindi Dubbed & Bollywood)', extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
        { type: 'movie', id: 'native_hdhub4u_movies', name: '💎 HDHub4u (4K & 1080p Direct Engine)', extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] },
        { type: 'movie', id: 'native_vegamovies_movies', name: '🍿 VegaMovies (4K HDR & Dual Audio)', extra: [{ name: 'search', isRequired: false }, { name: 'skip', isRequired: false }] }
    ];
    return {
        id: 'org.yogeshstreamer.addon',
        version: '1.2.1',
        name: 'Yogesh Streamer',
        description: 'Official Multi-Device Addon for Movies, Web Series, Bollywood & Live Sports',
        logo: BRAND_LOGO,
        background: BRAND_LOGO,
        types: ['movie', 'series', 'tv'],
        idPrefixes: ['tt', 'cnc:', 'native:'],
        resources: ['stream', 'catalog', 'meta', 'subtitles'],
        behaviorHints: {
            configurable: false,
            configurationRequired: false,
            adult: false
        },
        catalogs: fallbackNativeCatalogs
    };
}

function setCorsHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, X-App-Pin');
}

function renderLandingHtml(host) {
    const protocol = host.includes('localhost') || host.includes('127.0.0.1') ? 'http' : 'https';
    const manifestUrl = `${protocol}://${host}/manifest.json`;
    const stremioProtocolUrl = `stremio://${host}/manifest.json`;
    const stremioWebUrl = `https://web.stremio.com/#/addons?addon=${encodeURIComponent(manifestUrl)}`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Yogesh Streamer • Multi-Device Addon</title>
    <link rel="icon" href="${BRAND_LOGO}">
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
            background: linear-gradient(135deg, #0b0914 0%, #000000 100%);
            color: #ffffff;
            min-height: 100vh;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            padding: 24px;
        }
        .card {
            background: rgba(255, 255, 255, 0.04);
            border: 1px solid rgba(255, 215, 0, 0.28);
            box-shadow: 0 16px 40px rgba(0, 0, 0, 0.8), 0 0 24px rgba(255, 215, 0, 0.12);
            border-radius: 24px;
            max-width: 640px;
            width: 100%;
            padding: 40px 32px;
            text-align: center;
            backdrop-filter: blur(14px);
        }
        .logo-img {
            width: 100px;
            height: 100px;
            border-radius: 22px;
            object-fit: cover;
            border: 2px solid #FFD700;
            box-shadow: 0 0 20px rgba(255, 215, 0, 0.45);
            margin-bottom: 20px;
        }
        h1 {
            font-size: 30px;
            font-weight: 800;
            background: linear-gradient(90deg, #FFD700, #FFA500);
            -webkit-background-clip: text;
            -webkit-text-fill-color: transparent;
            margin-bottom: 8px;
            letter-spacing: -0.5px;
        }
        p.subtitle {
            color: #b5b5c0;
            font-size: 15px;
            margin-bottom: 24px;
            line-height: 1.5;
        }
        .status-badge {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            background: rgba(34, 197, 94, 0.15);
            border: 1px solid #22c55e;
            color: #4ade80;
            padding: 6px 16px;
            border-radius: 20px;
            font-size: 13px;
            font-weight: 600;
            margin-bottom: 28px;
        }
        .status-dot {
            width: 8px;
            height: 8px;
            border-radius: 50%;
            background: #22c55e;
            box-shadow: 0 0 8px #22c55e;
        }
        .btn-group {
            display: flex;
            flex-direction: column;
            gap: 12px;
            margin-bottom: 28px;
        }
        .btn-primary {
            background: linear-gradient(135deg, #FFD700 0%, #D4AF37 100%);
            color: #000000;
            font-weight: 800;
            font-size: 16px;
            padding: 15px 24px;
            border-radius: 14px;
            text-decoration: none;
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 10px;
            transition: transform 0.2s, box-shadow 0.2s;
            box-shadow: 0 4px 16px rgba(255, 215, 0, 0.3);
        }
        .btn-primary:hover {
            transform: translateY(-2px);
            box-shadow: 0 8px 24px rgba(255, 215, 0, 0.5);
        }
        .btn-app {
            background: rgba(255, 255, 255, 0.08);
            color: #ffffff;
            font-weight: 600;
            font-size: 14px;
            padding: 12px 20px;
            border-radius: 12px;
            text-decoration: none;
            border: 1px solid rgba(255, 255, 255, 0.2);
            transition: background 0.2s;
        }
        .btn-app:hover {
            background: rgba(255, 255, 255, 0.16);
        }
        .btn-android {
            background: linear-gradient(135deg, #10B981 0%, #059669 100%);
            color: #ffffff;
            font-weight: 800;
            font-size: 16px;
            padding: 15px 24px;
            border-radius: 14px;
            text-decoration: none;
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 10px;
            transition: transform 0.2s, box-shadow 0.2s;
            box-shadow: 0 4px 16px rgba(16, 185, 129, 0.35);
        }
        .btn-android:hover {
            transform: translateY(-2px);
            box-shadow: 0 8px 24px rgba(16, 185, 129, 0.6);
        }
        .btn-secondary {
            background: transparent;
            color: #d1d5db;
            font-weight: 500;
            font-size: 13px;
            padding: 10px 16px;
            border-radius: 10px;
            border: 1px dashed rgba(255, 215, 0, 0.35);
            cursor: pointer;
            transition: all 0.2s;
        }
        .btn-secondary:hover {
            background: rgba(255, 215, 0, 0.08);
            color: #FFD700;
        }
        .guide {
            text-align: left;
            background: rgba(0, 0, 0, 0.45);
            border-radius: 16px;
            padding: 20px 22px;
            margin-top: 8px;
            border: 1px solid rgba(255, 255, 255, 0.08);
        }
        .guide h3 {
            font-size: 15px;
            color: #FFD700;
            margin-bottom: 12px;
            display: flex;
            align-items: center;
            gap: 8px;
        }
        .guide ol {
            padding-left: 20px;
            font-size: 13px;
            color: #cccccc;
            line-height: 1.8;
        }
        .guide b {
            color: #ffffff;
        }
        .code-box {
            background: #111;
            padding: 10px 14px;
            border-radius: 8px;
            font-family: monospace;
            font-size: 12px;
            color: #FFD700;
            word-break: break-all;
            margin-top: 10px;
            border: 1px solid rgba(255, 215, 0, 0.3);
        }
    </style>
</head>
<body>
    <div class="card">
        <img class="logo-img" src="${BRAND_LOGO}" alt="Yogesh Streamer Logo">
        <h1>Yogesh Streamer</h1>
        <p class="subtitle">Official Multi-Device Addon for iPhone, iPad, Mac, Windows, Android & Smart TVs.</p>
        
        <div class="status-badge">
            <span class="status-dot"></span> 24/7 Stremio Cloud Addon Online
        </div>

        <div class="btn-group">
            <a class="btn-primary" href="/app" style="background: linear-gradient(135deg, #00E5FF 0%, #0066FF 100%); color: #FFF; box-shadow: 0 4px 20px rgba(0, 229, 255, 0.4);">
                ✨ Launch Standalone Web App (No Stremio Needed)
            </a>
            <a class="btn-android" href="${ANDROID_APK_URL}">
                🤖 Download Native Android App (APK v5.6.1)
            </a>
            <a class="btn-primary" href="${stremioWebUrl}" target="_blank">📱 1-Tap Install in Stremio Web (iOS / Mac / PC)</a>
            <a class="btn-app" href="${stremioProtocolUrl}">🚀 Open in Stremio App (Android / Windows / Linux)</a>
            <button class="btn-secondary" onclick="navigator.clipboard.writeText('${manifestUrl}'); alert('Copied Manifest URL to Clipboard!')">📋 Copy Addon Manifest URL</button>
        </div>

        <div class="guide" style="border-color: rgba(16, 185, 129, 0.4); margin-top: 14px; background: rgba(6, 78, 59, 0.15);">
            <h3 style="color: #34d399;">🤖 Native Android App (Phone, Tablet, Google TV, Fire TV)</h3>
            <p style="font-size: 13px; color: #b5b5c0; margin-bottom: 12px;">High-performance native Android app built with Google Media3 ExoPlayer hardware decoding for seamless 4K/1080p playback and live streams.</p>
            <div style="display: flex; gap: 10px; flex-wrap: wrap;">
                <a href="${ANDROID_APK_URL}" style="flex: 1; min-width: 170px; background: linear-gradient(135deg, #10B981 0%, #059669 100%); color: #fff; text-decoration: none; padding: 12px 16px; border-radius: 10px; font-weight: 700; font-size: 13px; text-align: center; display: inline-block;">
                    ⬇️ Download APK v5.6.1 (Direct)
                </a>
                <a href="${ANDROID_RELEASES_URL}" target="_blank" style="flex: 1; min-width: 140px; background: rgba(255,255,255,0.08); color: #fff; text-decoration: none; padding: 12px 16px; border-radius: 10px; font-weight: 600; font-size: 13px; text-align: center; border: 1px solid rgba(255,255,255,0.2); display: inline-block;">
                    📦 GitHub Releases
                </a>
            </div>
            <div class="code-box" style="border-color: rgba(16, 185, 129, 0.4); color: #4ade80;">TV Downloader short link: ${ANDROID_SHORT_URL}</div>
        </div>

        <div class="guide">
            <h3>📱 iPhone & iPad (iOS) 2-Minute Setup</h3>
            <ol>
                <li>Install <b>Outplayer</b> or <b>VLC</b> free from the iOS App Store.</li>
                <li>In Safari on your iPhone, visit <b>web.stremio.com</b>.</li>
                <li>Tap Safari Share button (square with arrow up) ➔ <b>Add to Home Screen</b>.</li>
                <li>In Stremio Web: Go to <b>Settings ➔ Player</b> ➔ Set <i>External Player</i> to <b>Outplayer</b>.</li>
                <li>Click the gold <b>"1-Tap Install"</b> button above, then tap <b>Install</b>!</li>
            </ol>
            <div class="code-box">${manifestUrl}</div>
        </div>

        <div class="guide" style="border-color: rgba(0, 229, 255, 0.35); margin-top: 14px;">
            <h3>📺 Smart TV Quick Shortcuts (Samsung, Toshiba, LG, Android TV)</h3>
            <p style="font-size: 13px; color: #b5b5c0; margin-bottom: 8px;">No need to type long URLs on your TV remote! Use these simple shortcuts:</p>
            <div style="display: flex; flex-direction: column; gap: 8px; margin: 12px 0;">
                <div style="background: rgba(0, 240, 255, 0.08); border: 1px solid rgba(0, 240, 255, 0.3); border-radius: 10px; padding: 10px 14px; text-align: left;">
                    <span style="font-size: 11px; color: #aaa; text-transform: uppercase; font-weight: 700; letter-spacing: 0.5px;">1. Direct TV Browser App (Zero Install):</span>
                    <div style="font-size: 16px; font-weight: 800; color: #00F0FF; font-family: monospace; margin-top: 4px;">tinyurl.com/y-stream-tv</div>
                </div>
                <div style="background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(16, 185, 129, 0.3); border-radius: 10px; padding: 10px 14px; text-align: left;">
                    <span style="font-size: 11px; color: #aaa; text-transform: uppercase; font-weight: 700; letter-spacing: 0.5px;">2. Android TV / Fire TV APK Download:</span>
                    <div style="font-size: 16px; font-weight: 800; color: #10B981; font-family: monospace; margin-top: 4px;">${ANDROID_SHORT_URL}</div>
                </div>
                <div style="background: rgba(255, 215, 0, 0.08); border: 1px solid rgba(255, 215, 0, 0.3); border-radius: 10px; padding: 10px 14px; text-align: left;">
                    <span style="font-size: 11px; color: #aaa; text-transform: uppercase; font-weight: 700; letter-spacing: 0.5px;">3. Stremio TV Addon Manifest:</span>
                    <div style="font-size: 16px; font-weight: 800; color: #FFD700; font-family: monospace; margin-top: 4px;">tinyurl.com/y-stremio-tv</div>
                </div>
            </div>
            <div style="display: flex; justify-content: center; gap: 20px; flex-wrap: wrap; margin-top: 14px;">
                <div style="text-align: center;">
                    <img src="https://api.qrserver.com/v1/create-qr-code/?size=130x130&data=https%3A%2F%2Ftinyurl.com%2Fy-stream-tv" alt="Scan to open web app" style="width: 120px; height: 120px; border-radius: 12px; border: 2px solid #00E5FF; box-shadow: 0 0 12px rgba(0, 229, 255, 0.3); display: inline-block;">
                    <div style="font-size: 11px; color: #00E5FF; margin-top: 6px; font-weight: 700;">📱 Web App QR</div>
                </div>
                <div style="text-align: center;">
                    <img src="https://api.qrserver.com/v1/create-qr-code/?size=130x130&data=https%3A%2F%2Ftinyurl.com%2Fy-streamer-apk" alt="Scan to download APK" style="width: 120px; height: 120px; border-radius: 12px; border: 2px solid #10B981; box-shadow: 0 0 12px rgba(16, 185, 129, 0.3); display: inline-block;">
                    <div style="font-size: 11px; color: #34d399; margin-top: 6px; font-weight: 700;">🤖 Android APK QR</div>
                </div>
            </div>
        </div>
    </div>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    const parsedUrl = url.parse(req.url, true);
    const pathname = parsedUrl.pathname || '/';
    const host = req.headers.host || `localhost:${PORT}`;

    // Root landing page
    if (pathname === '/' || pathname === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderLandingHtml(host));
        return;
    }

    // Direct Android APK Download Redirect
    if (pathname === '/apk' || pathname === '/download' || pathname === '/android' || pathname === '/app.apk') {
        res.writeHead(302, { 'Location': ANDROID_APK_URL });
        res.end();
        return;
    }

    // Standalone Web & iOS PWA Streaming App
    if (pathname === '/app' || pathname === '/watch' || pathname === '/app.html') {
        try {
            const htmlPath = fs.existsSync(path.join(__dirname, 'app.html')) 
                ? path.join(__dirname, 'app.html') 
                : path.join(__dirname, 'index.html');
            const appHtml = fs.readFileSync(htmlPath, 'utf8');
            res.writeHead(200, { 
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
                'Pragma': 'no-cache',
                'Expires': '0'
            });
            res.end(appHtml);
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end('Error loading standalone app: ' + e.message);
        }
        return;
    }

    // Static assets (PWA icons, Service Worker, Official Brand Logo)
    if (['/sw.js', '/favicon.ico', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png', '/logo.jpg', '/logo.png'].includes(pathname) || pathname.startsWith('/assets/') || pathname.includes('logo')) {
        let cleanFile = pathname.replace(/^\//, '');
        if (pathname.includes('logo')) {
            cleanFile = fs.existsSync(path.join(__dirname, cleanFile)) ? cleanFile : 'logo.jpg';
        }
        const assetPath = path.join(__dirname, cleanFile);
        if (fs.existsSync(assetPath)) {
            const ext = path.extname(assetPath).toLowerCase();
            const mimeTypes = {
                '.js': 'application/javascript; charset=utf-8',
                '.png': 'image/png',
                '.jpg': 'image/jpeg',
                '.jpeg': 'image/jpeg',
                '.ico': 'image/x-icon',
                '.svg': 'image/svg+xml',
                '.json': 'application/json; charset=utf-8'
            };
            res.writeHead(200, {
                'Content-Type': mimeTypes[ext] || 'application/octet-stream',
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': pathname === '/sw.js' ? 'no-cache, no-store, must-revalidate, max-age=0' : 'public, max-age=86400'
            });
            fs.createReadStream(assetPath).pipe(res);
            return;
        }
    }

    // Security PIN Verification Endpoint
    if (pathname === '/api/auth/pin' || pathname === '/api/auth/verify') {
        if (req.method === 'POST') {
            let body = '';
            req.on('data', chunk => body += chunk);
            req.on('end', () => {
                try {
                    const data = JSON.parse(body || '{}');
                    const pin = String(data.pin || '').trim();
                    if (pin === APP_PIN) {
                        const token = Buffer.from(`family_session_${Date.now()}_${Math.random()}`).toString('base64');
                        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                        res.end(JSON.stringify({ success: true, token, message: 'Access Granted' }));
                    } else {
                        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
                        res.end(JSON.stringify({ success: false, error: 'Incorrect 6-digit security PIN' }));
                    }
                } catch (e) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: 'Invalid request body' }));
                }
            });
            return;
        } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'ok', protected: true }));
            return;
        }
    }

    // PWA Manifest (Progressive Web App Specification)
    if (pathname === '/manifest.webmanifest') {
        res.writeHead(200, { 
            'Content-Type': 'application/manifest+json; charset=utf-8',
            'Cache-Control': 'public, max-age=3600'
        });
        res.end(JSON.stringify({
            id: "/app",
            name: "Yogesh Streamer — Luxury OTT Cinema",
            short_name: "YogeshStreamer",
            description: "Luxury Multi-Device Streaming Platform for 4K Movies, Web Series, Live Cricket & 2,400+ Live Channels",
            start_url: "/app",
            scope: "/",
            display: "standalone",
            orientation: "any",
            background_color: "#070A12",
            theme_color: "#070A12",
            icons: [
                {
                    src: BRAND_LOGO,
                    sizes: "192x192",
                    type: "image/jpeg",
                    purpose: "any"
                },
                {
                    src: BRAND_LOGO,
                    sizes: "512x512",
                    type: "image/jpeg",
                    purpose: "any maskable"
                }
            ],
            shortcuts: [
                {
                    name: "Live TV Channels",
                    short_name: "Live TV",
                    url: "/app#livetv",
                    description: "57+ Verified 24/7 Live Indian TV Channels"
                },
                {
                    name: "Web Series",
                    short_name: "Series",
                    url: "/app#series",
                    description: "Binge Commercial Web Series in High Definition"
                },
                {
                    name: "Gujarati Vault",
                    short_name: "Gujarati",
                    url: "/app#gujarati",
                    description: "108+ Gujarati Blockbusters & Web Series"
                },
                {
                    name: "Live Cricket",
                    short_name: "Sports",
                    url: "/app#sports",
                    description: "Live Sports & Cricket Feeds"
                }
            ]
        }, null, 2));
        return;
    }

    // Health check (Render / cloud container probe endpoints)
    if (pathname === '/health' || pathname === '/healthz' || pathname === '/ping' || pathname === '/api/health') {
        res.writeHead(200, { 
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({ status: 'ok', service: 'yogesh-streamer-bridge', resolvers: UPSTREAM_RESOLVERS.length, uptime: Math.round(process.uptime()) }));
        return;
    }

    // Live Provider & Plugin Health Dashboard endpoint (combines plugins repo health.json + live native engines)
    if (pathname === '/api/health-status') {
        let pluginsHealth = null;
        try {
            const rawHealth = await fetchTextSimple(
                'https://raw.githubusercontent.com/shahrukh-hack/yogesh-streamer-plugins/builds/health.json',
                6000
            );
            pluginsHealth = JSON.parse(rawHealth);
        } catch (_) {}
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=60',
            'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({
            status: 'ok',
            service: 'yogesh-streamer-bridge',
            uptimeSeconds: Math.round(process.uptime()),
            nativeEngines: {
                castle: {
                    mode: 'v2.0.7 + ainit device registration + full HLS',
                    deviceRegistered: Boolean(cachedCastleGuid),
                    catalogCachedItems: Array.isArray(cachedCastleCatalog) ? cachedCastleCatalog.length : 0
                },
                netmirror: {
                    mode: Date.now() < netMirrorBlockedUntil
                        ? 'Auto-Failover: TMDB OTT Catalog + Castle HLS / MovieBox MP4'
                        : 'NewTV API (tv.imgcdn.kim/newtv/) + OTP auth',
                    tokenActive: Boolean(cachedNetMirrorToken),
                    blockedOnHost: Date.now() < netMirrorBlockedUntil,
                    lastError: netMirrorLastError,
                    cachedOtts: Array.from(netMirrorCatalogCache.keys()),
                    fallbackCachedOtts: Array.from(ottFallbackCatalogCache.keys())
                },
                cricify: { apiBase: cachedCricifyBaseUrl, eventsCached: Array.isArray(cachedCricifyEvents) ? cachedCricifyEvents.length : 0 },
                moviebox: { baseUrl: MOVIEBOX_BASE },
                desiserials: { baseUrl: DESI_SERIALS_BASE }
            },
            pluginsHealth
        }, null, 2));
        return;
    }

    // Network Speed Test binary payload for in-app bandwidth diagnostic
    if (pathname === '/api/speedtest' || pathname === '/speedtest.bin') {
        const size = 1024 * 1024; // 1MB payload
        const buf = crypto.randomBytes(size);
        res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': size,
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            'Access-Control-Allow-Origin': '*'
        });
        res.end(buf);
        return;
    }

    // Universal Decompiled Scrapers API (Reverse Engineered from CS3)
    if (pathname === '/api/scrapers' || pathname === '/api/providers') {
        try {
            const localScrapers = path.join(__dirname, 'scrapers.json');
            let data = null;
            if (fs.existsSync(localScrapers)) {
                data = JSON.parse(fs.readFileSync(localScrapers, 'utf8'));
            } else {
                data = await fetchJson(SCRAPERS_MANIFEST_URL);
            }
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'public, max-age=1800'
            });
            res.end(JSON.stringify(data || { scrapers: [] }));
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Failed to fetch scrapers: ' + e.message }));
        }
        return;
    }

    // 🧩 Reverse-Engineered CS3-to-JSON Catalog API
    if (pathname === '/api/plugins/catalog' || pathname === '/api/plugins/reverse-engineered' || pathname === '/plugins_catalog.json') {
        try {
            const localCatPath = path.join(__dirname, 'plugins_catalog.json');
            let catalogData = null;
            if (fs.existsSync(localCatPath)) {
                catalogData = JSON.parse(fs.readFileSync(localCatPath, 'utf8'));
            } else {
                catalogData = await fetchJson('https://raw.githubusercontent.com/shahrukh-hack/yogesh-streamer-plugins/builds/plugins_catalog.json');
            }
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'public, max-age=1800'
            });
            res.end(JSON.stringify(catalogData || []));
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Failed to load plugins catalog: ' + e.message }));
        }
        return;
    }

    // Official Yogesh Streamer Plugins Catalog API (from yogesh-streamer-plugins)
    // 📋 Custom M3U / IPTV Playlist Parser Endpoint (Zero External Dependency)
    if (pathname === '/api/m3u/parse') {
        const targetM3u = (parsedUrl.query.url || '').trim();
        if (!targetM3u || (!targetM3u.startsWith('http://') && !targetM3u.startsWith('https://'))) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Please provide a valid http:// or https:// M3U playlist URL', metas: [] }));
            return;
        }
        try {
            const parsedM3u = url.parse(targetM3u);
            const hLow = (parsedM3u.hostname || '').toLowerCase();
            if (!hLow || hLow === 'localhost' || hLow.startsWith('127.') || hLow.startsWith('10.') || hLow.startsWith('192.168.') || hLow === '0.0.0.0' || hLow.startsWith('169.254.')) {
                res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ error: 'Private network URLs are not allowed', metas: [] }));
                return;
            }
            const rawText = await fetchTextSimple(targetM3u, 12000);
            const parsedChannels = parseM3uPlaylist(rawText, 'custom', 'ENTERTAINMENT').slice(0, 500).map(ch => ({
                ...ch,
                url: wrapLiveChannelUrl(ch.url, host, ch.referer, ch.ua, false)
            }));
            // If the URL itself is a single .m3u8 live stream (no #EXTINF entries), wrap as single playable channel
            if (parsedChannels.length === 0 && rawText.includes('#EXTM3U')) {
                const singleUrl = wrapLiveChannelUrl(targetM3u, host, '', '', false);
                parsedChannels.push({
                    id: `native:iptv:custom_single`,
                    name: 'Custom Live Stream',
                    type: 'tv',
                    poster: BRAND_LOGO,
                    cat: 'CUSTOM M3U',
                    url: singleUrl,
                    quality: 'Live HD',
                    isWebPlayable: true
                });
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas: parsedChannels, count: parsedChannels.length }));
        } catch (err) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: err.message, metas: [] }));
        }
        return;
    }

    if (pathname === '/api/app/latest') {
        try {
            const now = Date.now();
            if (!global._latestApkCache || (now - global._latestApkCache.ts > 900000)) {
                const raw = await fetchTextSimple('https://api.github.com/repos/shahrukh-hack/yogesh-streamer-multiplatform/releases/latest', 6000, 0, {
                    'Accept': 'application/vnd.github+json',
                    'User-Agent': 'YogeshStreamer-Bridge'
                });
                const j = JSON.parse(raw);
                const version = String(j.tag_name || '').replace(/^v/i, '').trim() || '2.2.1';
                const apkAsset = Array.isArray(j.assets) ? j.assets.find(a => a && /\.apk$/i.test(a.name || '')) : null;
                global._latestApkCache = {
                    ts: now,
                    data: {
                        version,
                        apkUrl: apkAsset?.browser_download_url || `https://github.com/shahrukh-hack/yogesh-streamer-multiplatform/releases/latest/download/YogeshStreamer-v${version}.apk`,
                        releaseUrl: j.html_url || 'https://github.com/shahrukh-hack/yogesh-streamer-multiplatform/releases/latest'
                    }
                };
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' });
            res.end(JSON.stringify(global._latestApkCache.data));
        } catch (e) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({
                version: '2.2.1',
                apkUrl: 'https://github.com/shahrukh-hack/yogesh-streamer-multiplatform/releases/download/v2.2.1/YogeshStreamer-v2.2.1.apk',
                releaseUrl: 'https://github.com/shahrukh-hack/yogesh-streamer-multiplatform/releases/latest'
            }));
        }
        return;
    }

    if (pathname === '/api/plugins' || pathname === '/api/extensions') {
        try {
            const localPlugins = path.join(__dirname, 'plugins.json');
            let plugins = null;
            if (fs.existsSync(localPlugins)) {
                plugins = JSON.parse(fs.readFileSync(localPlugins, 'utf8'));
            } else {
                plugins = await fetchJson(PLUGINS_MANIFEST_URL);
            }
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'public, max-age=1800'
            });
            res.end(JSON.stringify(plugins || []));
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Failed to fetch plugins manifest: ' + e.message }));
        }
        return;
    }



    // ☁️ Family PIN-Gated Automatic Cross-Device Sync API (Continue Watching, Watchlist & Pinned Channels)
    if (pathname === '/api/sync/state') {
        const reqPin = String(req.headers['x-app-pin'] || parsedUrl.query.pin || '').trim();
        const familyKey = getFamilySyncBucketKey(APP_PIN);

        if (req.method === 'GET') {
            if (reqPin !== APP_PIN) {
                res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ success: false, error: 'Unauthorized: Valid family PIN required' }));
                return;
            }
            const data = cloudSyncStore.get(familyKey) || { continueWatching: [], favorites: [], pinnedChannels: [], updatedAt: 0 };
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store'
            });
            res.end(JSON.stringify({
                success: true,
                data: {
                    continueWatching: Array.isArray(data.continueWatching) ? data.continueWatching : [],
                    watchlist: Array.isArray(data.favorites) ? data.favorites : [],
                    favorites: Array.isArray(data.favorites) ? data.favorites : [],
                    pinnedChannels: Array.isArray(data.pinnedChannels) ? data.pinnedChannels : [],
                    updatedAt: data.updatedAt || 0
                }
            }));
            return;
        }

        if (req.method === 'POST') {
            let body = '';
            req.on('data', chunk => {
                if (body.length < 524288) body += chunk;
            });
            req.on('end', () => {
                try {
                    const parsed = JSON.parse(body || '{}');
                    const pin = reqPin || String(parsed.pin || '').trim();
                    if (pin !== APP_PIN) {
                        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
                        res.end(JSON.stringify({ success: false, error: 'Unauthorized: Valid family PIN required' }));
                        return;
                    }
                    const existing = cloudSyncStore.get(familyKey) || { continueWatching: [], favorites: [], pinnedChannels: [], updatedAt: 0 };
                    const incomingCw = Array.isArray(parsed.continueWatching) ? parsed.continueWatching : null;
                    const incomingWl = Array.isArray(parsed.watchlist) ? parsed.watchlist : (Array.isArray(parsed.favorites) ? parsed.favorites : null);
                    const incomingPins = Array.isArray(parsed.pinnedChannels) ? parsed.pinnedChannels : null;
                    const shouldMerge = parsed.merge === true;

                    const merged = {
                        continueWatching: incomingCw
                            ? (shouldMerge ? mergeSyncList(incomingCw, existing.continueWatching, i => i.id || i.title || i.url, 20) : incomingCw.slice(0, 20))
                            : (existing.continueWatching || []),
                        favorites: incomingWl
                            ? (shouldMerge ? mergeSyncList(incomingWl, existing.favorites, i => i.id || i.title || i.name, 80) : incomingWl.slice(0, 80))
                            : (existing.favorites || []),
                        pinnedChannels: incomingPins
                            ? (shouldMerge ? mergeSyncList(incomingPins, existing.pinnedChannels, i => i.id || i.url || i.name, 40) : incomingPins.slice(0, 40))
                            : (existing.pinnedChannels || []),
                        updatedAt: Date.now()
                    };
                    setCloudSyncStore(familyKey, merged);
                    res.writeHead(200, {
                        'Content-Type': 'application/json; charset=utf-8',
                        'Cache-Control': 'no-store'
                    });
                    res.end(JSON.stringify({
                        success: true,
                        updatedAt: merged.updatedAt,
                        data: {
                            continueWatching: merged.continueWatching,
                            watchlist: merged.favorites,
                            favorites: merged.favorites,
                            pinnedChannels: merged.pinnedChannels,
                            updatedAt: merged.updatedAt
                        }
                    }));
                } catch (e) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: 'Invalid JSON payload' }));
                }
            });
            return;
        }
    }

    // ☁️ Universal Cross-Device Cloud Sync API (Code-Based Watchlist, Continue Watching & Pinned Channels)
    if (pathname.startsWith('/api/sync/')) {
        const syncCode = pathname.replace('/api/sync/', '').trim().toUpperCase();
        if (!syncCode || syncCode.length < 3) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid sync code' }));
            return;
        }

        if (req.method === 'GET') {
            const data = cloudSyncStore.get(syncCode) || { continueWatching: [], favorites: [], pinnedChannels: [], updatedAt: 0 };
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Access-Control-Allow-Origin': '*'
            });
            res.end(JSON.stringify({ success: true, syncCode, data }));
            return;
        }

        if (req.method === 'POST') {
            let body = '';
            req.on('data', chunk => {
                if (body.length < 524288) body += chunk;
            });
            req.on('end', () => {
                try {
                    const parsed = JSON.parse(body || '{}');
                    const existing = cloudSyncStore.get(syncCode) || { continueWatching: [], favorites: [], pinnedChannels: [] };
                    const incomingWl = Array.isArray(parsed.favorites) ? parsed.favorites : (Array.isArray(parsed.watchlist) ? parsed.watchlist : null);
                    const merged = {
                        continueWatching: Array.isArray(parsed.continueWatching) ? parsed.continueWatching.slice(0, 20) : (existing.continueWatching || []),
                        favorites: incomingWl ? incomingWl.slice(0, 80) : (existing.favorites || []),
                        pinnedChannels: Array.isArray(parsed.pinnedChannels) ? parsed.pinnedChannels.slice(0, 40) : (existing.pinnedChannels || []),
                        updatedAt: Date.now()
                    };
                    setCloudSyncStore(syncCode, merged);
                    res.writeHead(200, {
                        'Content-Type': 'application/json; charset=utf-8',
                        'Access-Control-Allow-Origin': '*'
                    });
                    res.end(JSON.stringify({ success: true, syncCode, updatedAt: merged.updatedAt }));
                } catch(e) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
                }
            });
            return;
        }
    }

    // Stremio Addon Manifest
        // 🔴 YogTube (Ad-Free SmartTube & YouTube Streaming Engine)
    if (pathname === '/api/yogtube/trending') {
        try {
            const data = await getPipedTrending();
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ items: data }));
        } catch (e) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ items: [] }));
        }
        return;
    }

    if (pathname === '/api/yogtube/search') {
        try {
            const q = parsedUrl.query.q || '';
            const data = await getPipedSearch(q);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ items: data }));
        } catch (e) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ items: [] }));
        }
        return;
    }

    // 📱 Apple iPhone / Safari Live ClearKey-to-HLS Relay Routes
    if (pathname.startsWith('/api/ios-hls/mpd/') && pathname.endsWith('.mpd')) {
        const relayId = pathname.slice('/api/ios-hls/mpd/'.length, -4).replace(/[^a-z0-9]/gi, '');
        const relay = iosHlsRelays.get(relayId);
        if (!relay) { res.writeHead(404); res.end('Relay not found'); return; }
        try {
            const rawXml = await fetchTextSimple(relay.mpdUrl, 8000);
            res.writeHead(200, { 'Content-Type': 'application/dash+xml; charset=utf-8', 'Cache-Control': 'no-cache' });
            res.end(stripDashMpdToSingleQuality(rawXml, relay.mpdUrl, relayId));
        } catch (e) {
            relay.upstreamError = e.message || 'Upstream MPD error';
            res.writeHead(502); res.end('Upstream MPD error');
        }
        return;
    }

    // Internal loopback-only HTTPS segment proxy so static ffmpeg-static never hangs in glibc DNS/GnuTLS
    if (pathname.startsWith('/api/ios-hls/up/')) {
        const remoteAddr = String(req.socket?.remoteAddress || '');
        if (!remoteAddr.includes('127.0.0.1') && remoteAddr !== '::1') {
            res.writeHead(403); res.end('Loopback only'); return;
        }
        const rest = req.url.slice('/api/ios-hls/up/'.length);
        const slashIdx = rest.indexOf('/');
        if (slashIdx <= 0) { res.writeHead(400); res.end(); return; }
        const relayId = rest.slice(0, slashIdx).replace(/[^a-z0-9]/gi, '');
        const relPath = rest.slice(slashIdx + 1);
        const relay = iosHlsRelays.get(relayId);
        if (!relay || !relay.upstreamBase || !relPath || relPath.includes('..')) {
            res.writeHead(404); res.end(); return;
        }
        relay.lastAccess = Date.now();
        const targetSegUrl = relay.upstreamBase + relPath;
        const parsedUp = url.parse(targetSegUrl);
        const client = parsedUp.protocol === 'https:' ? https : http;
        const upReq = client.get(targetSegUrl, {
            agent: client === https ? KEEP_ALIVE_HTTPS_AGENT : KEEP_ALIVE_HTTP_AGENT,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                'Accept': '*/*'
            },
            timeout: 8000
        }, (upRes) => {
            const hdrs = { 'Content-Type': upRes.headers['content-type'] || 'application/octet-stream' };
            if (upRes.headers['content-length']) hdrs['Content-Length'] = upRes.headers['content-length'];
            res.writeHead(upRes.statusCode || 502, hdrs);
            upRes.pipe(res);
        });
        upReq.on('error', () => {
            if (!res.headersSent) { res.writeHead(502); res.end(); }
        });
        upReq.on('timeout', () => {
            upReq.destroy();
            if (!res.headersSent) { res.writeHead(504); res.end(); }
        });
        return;
    }

    if (pathname === '/api/ios-hls/stream/index.m3u8') {
        const mpdUrl = String(parsedUrl.query.url || '').trim();
        const keyRaw = String(parsedUrl.query.key || '').trim();
        const firstKeyPair = keyRaw.split(',')[0].trim();
        const keyHex = firstKeyPair.includes(':') ? firstKeyPair.split(':')[1] : firstKeyPair;
        if (!mpdUrl.startsWith('https://') || !/\.mpd(\?|$)/i.test(mpdUrl) || !/^[0-9a-f]{32}$/i.test(keyHex)) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end('Invalid url or key');
            return;
        }
        const parsedMpdHost = (url.parse(mpdUrl).hostname || '').toLowerCase();
        if (!parsedMpdHost || parsedMpdHost === 'localhost' || parsedMpdHost.startsWith('127.') || parsedMpdHost.startsWith('10.') || parsedMpdHost.startsWith('192.168.') || parsedMpdHost.startsWith('169.254.') || parsedMpdHost === '0.0.0.0') {
            res.writeHead(403, { 'Content-Type': 'text/plain' });
            res.end('Forbidden host');
            return;
        }
        try {
            const relay = ensureIosHlsRelay(mpdUrl, keyHex);
            relay.lastAccess = Date.now();
            for (let i = 0; i < 40; i++) {
                if (fs.existsSync(relay.m3u8Path)) {
                    const txt = fs.readFileSync(relay.m3u8Path, 'utf8');
                    if (txt.includes('#EXTINF')) {
                        const rewritten = txt.replace(/^([^#\s][^\r\n]*\.ts)\s*$/gm, `/api/ios-hls/seg/${relay.id}/$1`);
                        res.writeHead(200, {
                            'Content-Type': 'application/vnd.apple.mpegurl',
                            'Access-Control-Allow-Origin': '*',
                            'Cache-Control': 'no-cache, no-store'
                        });
                        res.end(rewritten);
                        return;
                    }
                }
                if (relay.failed || relay.upstreamError || (relay.proc && relay.proc.exitCode !== null)) {
                    stopIosHlsRelay(relay.id);
                    res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                    res.end(relay.upstreamError || 'Upstream stream unavailable');
                    return;
                }
                await new Promise(r => setTimeout(r, 200));
            }
            res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '2', 'Access-Control-Allow-Origin': '*' });
            res.end('HLS relay starting, please retry');
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end(e.message);
        }
        return;
    }

    if (pathname.startsWith('/api/ios-hls/seg/')) {
        const parts = pathname.slice('/api/ios-hls/seg/'.length).split('/');
        const relayId = (parts[0] || '').replace(/[^a-z0-9]/gi, '');
        const segFile = path.basename(parts[1] || '');
        const relay = iosHlsRelays.get(relayId);
        if (!relay || !segFile.endsWith('.ts')) { res.writeHead(404); res.end(); return; }
        relay.lastAccess = Date.now();
        const segPath = path.join(relay.dir, segFile);
        if (!fs.existsSync(segPath)) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=10' });
        fs.createReadStream(segPath).pipe(res);
        return;
    }

    // 🎵 YogTube Background Music Mode: Direct AAC Audio Metadata & Range-Enabled Stream Proxy
    if (pathname === '/api/yogtube/audio') {
        try {
            const vid = parsedUrl.query.id || '';
            const info = await getYogTubeDirectAudio(vid);
            if (!info) {
                res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: false, error: 'Direct audio stream unavailable for this video' }));
                return;
            }
            const proto = (req.headers['x-forwarded-proto'] || (req.socket?.encrypted ? 'https' : 'http')).split(',')[0].trim();
            const hostHdr = req.headers.host || 'yogesh-streamer-bridge.onrender.com';
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({
                ok: true,
                videoId: info.videoId,
                title: info.title,
                author: info.author,
                duration: info.duration,
                thumbnail: info.thumbnail,
                mimeType: info.mimeType,
                streamUrl: `${proto}://${hostHdr}/api/yogtube/audio-stream?id=${encodeURIComponent(info.videoId)}`
            }));
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
    }

    if (pathname === '/api/yogtube/audio-stream') {
        try {
            const vid = parsedUrl.query.id || '';
            const info = await getYogTubeDirectAudio(vid);
            if (!info || !info.url) {
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                res.end('Audio stream not found');
                return;
            }
            const streamUpstream = (targetUrl, depth = 0) => {
                if (depth > 3) {
                    if (!res.headersSent) res.writeHead(502);
                    res.end();
                    return;
                }
                const u = new URL(targetUrl);
                const clientMod = u.protocol === 'https:' ? https : http;
                const upHeaders = {
                    'User-Agent': info.ua || 'Mozilla/5.0',
                    'Accept': '*/*'
                };
                if (req.headers.range) upHeaders['Range'] = req.headers.range;
                const upReq = clientMod.request({
                    hostname: u.hostname,
                    port: u.port || (u.protocol === 'https:' ? 443 : 80),
                    path: u.pathname + u.search,
                    method: 'GET',
                    headers: upHeaders,
                    timeout: 15000
                }, (upRes) => {
                    if ([301, 302, 303, 307, 308].includes(upRes.statusCode) && upRes.headers.location) {
                        upRes.resume();
                        return streamUpstream(upRes.headers.location, depth + 1);
                    }
                    const outHeaders = {
                        'Content-Type': upRes.headers['content-type'] || info.mimeType || 'audio/mp4',
                        'Accept-Ranges': 'bytes',
                        'Access-Control-Allow-Origin': '*',
                        'Cache-Control': 'public, max-age=300'
                    };
                    if (upRes.headers['content-length']) outHeaders['Content-Length'] = upRes.headers['content-length'];
                    if (upRes.headers['content-range']) outHeaders['Content-Range'] = upRes.headers['content-range'];
                    res.writeHead(upRes.statusCode || 200, outHeaders);
                    upRes.pipe(res);
                });
                upReq.on('error', () => {
                    if (!res.headersSent) res.writeHead(502);
                    res.end();
                });
                req.on('close', () => upReq.destroy());
                upReq.end();
            };
            streamUpstream(info.url);
        } catch (e) {
            if (!res.headersSent) res.writeHead(500);
            res.end();
        }
        return;
    }

    if (pathname === '/manifest.json') {
        try {
            const manifest = await getRebrandedManifest();
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(manifest, null, 2));
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e.message }));
        }
        return;
    }

    // Castle MPEG-TS Multi-Audio Proxy: /proxy/castle/master.m3u8, /proxy/castle/playlist.m3u8, /proxy/castle/seg.ts
    if (pathname.startsWith('/proxy/castle/')) {
        await handleCastleAudioProxyRequest(req, res, pathname, parsedUrl, host);
        return;
    }

    // HLS & Mixed Content Stream Proxy: /proxy/stream, /proxy/stream/playlist.m3u8, /proxy/stream/segment.ts
    if (pathname === '/proxy/stream' || pathname.startsWith('/proxy/stream/')) {
        const targetUrl = parsedUrl.query.url;
        if (!targetUrl) {
            res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            res.end('Missing stream url parameter');
            return;
        }

        try {
            const parsedTarget = url.parse(targetUrl);
            const client = parsedTarget.protocol === 'https:' ? https : http;

            const targetReferer = parsedUrl.query.referer || (parsedTarget.protocol + '//' + parsedTarget.host + '/');
            const targetUa = parsedUrl.query.ua || req.headers['user-agent'] || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

            const proxyReqHeaders = {
                'User-Agent': targetUa,
                'Accept': '*/*',
                'Referer': targetReferer
            };
            if (targetReferer.includes('megaplay') || targetUrl.includes('megap') || targetUrl.includes('shiora') || targetUrl.includes('nexabloom')) {
                proxyReqHeaders['Origin'] = 'https://megaplay.buzz';
                proxyReqHeaders['Sec-Fetch-Mode'] = 'cors';
                proxyReqHeaders['Sec-Fetch-Site'] = 'cross-site';
            } else if (targetUrl.includes('hakunaymatata.com') || targetReferer.includes('movie-box.co')) {
                proxyReqHeaders['Origin'] = 'https://movie-box.co';
                proxyReqHeaders['Sec-Fetch-Dest'] = 'video';
                proxyReqHeaders['Sec-Fetch-Mode'] = 'cors';
                proxyReqHeaders['Sec-Fetch-Site'] = 'cross-site';
            }
            if (req.headers.range) {
                proxyReqHeaders['Range'] = req.headers.range;
            }

            const proxyReq = client.get(targetUrl, {
                agent: client === https ? KEEP_ALIVE_HTTPS_AGENT : KEEP_ALIVE_HTTP_AGENT,
                headers: proxyReqHeaders,
                timeout: 20000
            }, (proxyRes) => {
                if (proxyRes.statusCode >= 300 && proxyRes.statusCode < 400 && proxyRes.headers.location) {
                    let redir = proxyRes.headers.location;
                    if (redir.startsWith('/')) {
                        redir = `${parsedTarget.protocol}//${parsedTarget.host}${redir}`;
                    }
                    const refQ = parsedUrl.query.referer ? `&referer=${encodeURIComponent(parsedUrl.query.referer)}` : '';
                    const uaQ = parsedUrl.query.ua ? `&ua=${encodeURIComponent(parsedUrl.query.ua)}` : '';
                    const isRedirM3u8 = redir.includes('.m3u8') || pathname.endsWith('.m3u8');
                    const redirPath = isRedirM3u8 ? '/proxy/stream/playlist.m3u8' : '/proxy/stream/segment.ts';
                    res.writeHead(302, { 'Location': `${redirPath}?url=${encodeURIComponent(redir)}${refQ}${uaQ}`, 'Access-Control-Allow-Origin': '*' });
                    res.end();
                    return;
                }

                const contentType = (proxyRes.headers['content-type'] || '').toLowerCase();
                const isVideoFile = contentType.includes('video/mp4') || contentType.includes('video/x-matroska') || contentType.includes('audio/') || targetUrl.toLowerCase().includes('.mp4') || targetUrl.toLowerCase().includes('.mp3');
                const isM3u8 = !isVideoFile && (contentType.includes('mpegurl') || targetUrl.includes('.m3u8') || pathname.endsWith('.m3u8'));

                if (isM3u8) {
                    let playlistData = '';
                    proxyRes.on('data', chunk => playlistData += chunk);
                    proxyRes.on('end', () => {
                        const baseUrl = targetUrl.substring(0, targetUrl.lastIndexOf('/') + 1);
                        const lines = playlistData.split(/\r?\n/);
                        const extraParams = (parsedUrl.query.referer ? `&referer=${encodeURIComponent(parsedUrl.query.referer)}` : '') +
                                            (parsedUrl.query.ua ? `&ua=${encodeURIComponent(parsedUrl.query.ua)}` : '');
                        const isSecure = !host.includes('localhost') && !host.includes('127.0.0.1');
                        const proto = isSecure ? 'https' : 'http';

                        const rewritten = lines.map(line => {
                            let trimmed = line.trim();
                            if (!trimmed) return line;

                            // Rewrite URIs in HLS directives (#EXT-X-MEDIA, #EXT-X-KEY, #EXT-X-MAP, etc.)
                            if (trimmed.startsWith('#')) {
                                if (trimmed.includes('URI="')) {
                                    return trimmed.replace(/URI="([^"]+)"/g, (match, u) => {
                                        let fullUri = u;
                                        if (!fullUri.startsWith('http://') && !fullUri.startsWith('https://')) {
                                            fullUri = baseUrl + fullUri;
                                        }
                                        const isSubPlaylist = fullUri.includes('.m3u8');
                                        const proxyPath = isSubPlaylist ? '/proxy/stream/playlist.m3u8' : '/proxy/stream/segment.ts';
                                        return `URI="${proto}://${host}${proxyPath}?url=${encodeURIComponent(fullUri)}${extraParams}"`;
                                    });
                                }
                                return line;
                            }

                            let fullChunk = trimmed;
                            if (!fullChunk.startsWith('http://') && !fullChunk.startsWith('https://')) {
                                fullChunk = baseUrl + fullChunk;
                            }
                            const isSubPlaylist = fullChunk.includes('.m3u8');
                            const proxyPath = isSubPlaylist ? '/proxy/stream/playlist.m3u8' : '/proxy/stream/segment.ts';
                            return `${proto}://${host}${proxyPath}?url=${encodeURIComponent(fullChunk)}${extraParams}`;
                        });

                        const out = rewritten.join('\n');
                        res.writeHead(proxyRes.statusCode || 200, {
                            'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
                            'Access-Control-Allow-Origin': '*',
                            'Access-Control-Expose-Headers': 'Content-Length, Content-Range',
                            'Cache-Control': 'no-cache'
                        });
                        res.end(out);
                    });
                } else {
                    let chunkContentType = contentType;
                    const lowerTarget = targetUrl.toLowerCase();
                    if (pathname.endsWith('.ts') || lowerTarget.includes('.ts') || lowerTarget.includes('.jpg') || lowerTarget.includes('.png') || lowerTarget.includes('.jpeg')) {
                        chunkContentType = 'video/MP2T';
                    } else if (pathname.endsWith('.m4s') || lowerTarget.includes('.m4s')) {
                        chunkContentType = 'video/iso.segment';
                    } else if (!chunkContentType || chunkContentType === 'application/octet-stream') {
                        chunkContentType = 'video/MP2T';
                    }

                    const headers = {
                        'Content-Type': chunkContentType,
                        'Accept-Ranges': 'bytes',
                        'Access-Control-Allow-Origin': '*',
                        'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
                        'Cache-Control': 'public, max-age=3600'
                    };
                    if (proxyRes.headers['content-length']) {
                        headers['Content-Length'] = proxyRes.headers['content-length'];
                    }
                    if (proxyRes.headers['content-range']) {
                        headers['Content-Range'] = proxyRes.headers['content-range'];
                    }
                    res.writeHead(proxyRes.statusCode || 200, headers);
                    proxyRes.pipe(res);
                }
            });

            req.on('close', () => {
                if (!proxyReq.destroyed) {
                    proxyReq.destroy();
                }
            });

            proxyReq.on('error', err => {
                console.error('Proxy error for', targetUrl, err.message);
                if (!res.headersSent) {
                    res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                    res.end('Stream Proxy Error: ' + err.message);
                }
            });
            proxyReq.on('timeout', () => {
                proxyReq.destroy();
                if (!res.headersSent) {
                    res.writeHead(504, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                    res.end('Stream Proxy Timeout');
                }
            });
        } catch (e) {
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                res.end('Proxy failure: ' + e.message);
            }
        }
        return;
    }

    // Stream resolver route: /stream/:type/:id.json
    if (pathname.startsWith('/stream/')) {
        const afterPrefix = pathname.slice('/stream/'.length);
        const firstSlash = afterPrefix.indexOf('/');
        if (firstSlash === -1) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ streams: [] }));
            return;
        }

        const type = afterPrefix.slice(0, firstSlash);
        let idRaw = afterPrefix.slice(firstSlash + 1);
        if (idRaw.endsWith('.json')) {
            idRaw = idRaw.slice(0, -5);
        }
        const rawId = decodeURIComponent(idRaw);
        let cleanRawId = rawId;
        if (rawId.startsWith('cnc:Q2FzdGxlVFY') && rawId.includes(':')) {
            const parts = rawId.split(':');
            if (parts.length > 3 && !isNaN(parts[parts.length - 1])) {
                cleanRawId = parts.slice(0, -2).join(':');
            }
        }

        if (!type || !rawId) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ streams: [] }));
            return;
        }
        const cacheKey = `${type}:${rawId}`;

        if (rawId.startsWith('native:tv:')) {
            const result = getNativeLiveTVStream(rawId);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
            return;
        }

        // 🏏 Native Cricify Live Sports Stream Resolver (ClearKey DASH + Live HLS)
        if (rawId.startsWith('native:cricify:')) {
            const result = await getCricifyEventStreams(rawId, host);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
            return;
        }

        // ⚡ Native SKTech Live Sports & Sports World Stream Resolver (ClearKey DASH + Live HLS)
        if (rawId.startsWith('native:sktech:')) {
            const result = await getSktechStreams(rawId, host);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
            return;
        }

        // 📡 Native IPTV Live TV & 24/7 Sports Channel Stream Resolver
        if (rawId.startsWith('native:iptv:')) {
            const result = await getNativeIptvStream(rawId, host);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
            return;
        }

        // 💎 Legacy CNC IDs (HDHub4u, VegaMovies, RogMovies, MoviesDrive, BollyFlix, etc.) -> 100% Native Resolver (Zero CNCVerse)
        if (rawId.startsWith('cnc:') && !rawId.includes('Q2FzdGxlVFY') && !rawId.includes('CastleTV')) {
            try {
                const decodedUrl = Buffer.from(rawId.split(':')[1] || '', 'base64').toString('utf8');
                const urlPart = decodedUrl.includes('::') ? decodedUrl.split('::')[1] : decodedUrl;
                const slug = urlPart.replace(/^https?:\/\/[^\/]+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
                const knownGuj = (typeof NATIVE_GUJARATI_CATALOG !== 'undefined' && Array.isArray(NATIVE_GUJARATI_CATALOG))
                    ? NATIVE_GUJARATI_CATALOG.find(item => item.id === rawId)
                    : null;
                const lookupTitle = knownGuj?.name || slug;
                if (slug || lookupTitle) {
                    let result = { streams: [] };
                    if (rawId.startsWith('cnc:SERIdWI0') && slug) {
                        result = await getNativeHDHub4uStreams(slug, host);
                    } else if (rawId.startsWith('cnc:VmVnYU1vdmllcw') && slug) {
                        result = await getNativeVegaMoviesStreams(slug);
                    } else if ((rawId.startsWith('cnc:Um9nbW92aWVz') || decodedUrl.toLowerCase().includes('rogmovies')) && slug) {
                        result = await getNativeRogMoviesStreams(slug, host);
                    } else if (decodedUrl.toLowerCase().includes('moviesdrive') && slug) {
                        result = await getNativeMoviesDriveStreams(slug);
                    }
                    if (!result?.streams?.length && lookupTitle) {
                        result = await resolveByTitleMultiEngine(lookupTitle, false, host);
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify(result || { streams: [] }));
                    return;
                }
            } catch (e) {}
        }

        if (rawId.startsWith('native:rog:')) {
            const slug = rawId.replace('native:rog:', '');
            const result = await getNativeRogMoviesStreams(slug, host);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result || { streams: [] }));
            return;
        }

        // ⚡ Native Reverse-Engineered Stream Resolver Check
        if (rawId.startsWith('native:fc:')) {
            const matchId = rawId.replace('native:fc:', '');
            const result = await getNativeSportsStream(matchId);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
            return;
        }

        // 🏰 Native Castle Direct Stream Resolver (supports both native:castle: and legacy cnc:Q2FzdGxlVFY IDs)
        const castleParsedStream = parseCastleId(rawId);
        if (castleParsedStream) {
            const castleCacheKey = `${cacheKey}:${host || 'direct'}`;
            const cachedCastle = streamCache.get(castleCacheKey);
            if (cachedCastle && (Date.now() - cachedCastle.ts < STREAM_CACHE_TTL)) {
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ streams: cachedCastle.streams }));
                return;
            }
            const result = await getNativeCastleStreams(castleParsedStream.movieId, castleParsedStream.episodeId, host);
            if (result.streams.length > 0) {
                setStreamCache(castleCacheKey, { streams: result.streams, ts: Date.now() });
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
            return;
        }

        // 🎬 Native NetMirror NewTV Direct HLS Stream Resolver (supports both native:nm: and native:nmep:)
        if (rawId.startsWith('native:nm:') || rawId.startsWith('native:nmep:')) {
            const prefix = rawId.startsWith('native:nmep:') ? 'native:nmep:' : 'native:nm:';
            const parts = rawId.slice(prefix.length).split(':');
            const ottNm = parts[0] || 'nf';
            const idNm = parts[1] || '';
            const result = await getNativeNetMirrorStreams(ottNm, idNm, host);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
            return;
        }

        // 🌐 Automatic OTT Failover Stream Resolver (TMDB OTT -> Castle HLS + MovieBox MP4)
        if (rawId.startsWith('native:ott:') || rawId.startsWith('native:ottep:')) {
            const result = await getNativeOttStreams(rawId, host);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
            return;
        }

        // 🍿 Native MovieBox MP4 Stream Resolver
        if (rawId.startsWith('native:mb:') || rawId.startsWith('native:mbep:')) {
            const result = await getNativeMovieBoxStreams(rawId, host);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
            return;
        }

        // 📺 Native Desi Serials HLS Stream Resolver (supports both show click native:ds: AND specific episode native:dsep:)
        if (rawId.startsWith('native:ds:')) {
            const parts = rawId.split(':');
            const chDs = parts[2] || '';
            const slugDs = parts[3] || '';
            const meta = await getNativeDesiSerialMeta(chDs, slugDs);
            const latestEp = meta?.videos?.[0];
            if (latestEp && latestEp.id.startsWith('native:dsep:')) {
                const epEncoded = latestEp.id.slice('native:dsep:'.length);
                const result = await getNativeDesiSerialStreams(epEncoded, host);
                if (result && Array.isArray(result.streams) && result.streams.length > 0) {
                    result.streams = result.streams.map(s => ({
                        ...s,
                        title: `${latestEp.title} • 720p Direct HLS`
                    }));
                    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify(result));
                    return;
                }
            }
            // Fallback: search Castle Native for the show name if DesiSerials episode host was unreachable
            try {
                const showName = slugDs.replace(/-/g, ' ');
                const castleMatches = await getNativeCastleCatalog(showName, 'series');
                if (castleMatches && castleMatches[0]) {
                    const cParsed = parseCastleId(castleMatches[0].id);
                    if (cParsed) {
                        const cRes = await getNativeCastleStreams(cParsed.movieId, null);
                        if (cRes && cRes.streams && cRes.streams.length > 0) {
                            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                            res.end(JSON.stringify(cRes));
                            return;
                        }
                    }
                }
            } catch (e) {}
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ streams: [] }));
            return;
        }
        if (rawId.startsWith('native:dsep:')) {
            const epEncoded = rawId.slice('native:dsep:'.length);
            const result = await getNativeDesiSerialStreams(epEncoded, host);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
            return;
        }

        // 📻 Native Radio India FM Stream Resolver
        if (rawId.startsWith('native:radio:')) {
            const result = await getNativeRadioStream(rawId);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
            return;
        }

        // 🎧 Native GoldenAudiobooks MP3 Resolver (supports book click native:ga: AND single part native:gach:)
        if (rawId.startsWith('native:ga:')) {
            const postId = rawId.slice('native:ga:'.length);
            const meta = await getNativeGoldenAudiobookMeta(postId);
            const streams = (meta?.videos || []).slice(0, 20).map((ch, idx) => {
                const parts = ch.id.split(':');
                const mp3Url = decodeURIComponent(parts.slice(3).join(':') || '');
                return {
                    name: `🎧 [Part ${idx + 1}] ${meta?.name || 'Audiobook'}`,
                    title: `${ch.title} • Modern Bestseller Direct MP3`,
                    url: mp3Url,
                    behaviorHints: { notWebReady: false },
                    isWebPlayable: true
                };
            }).filter(s => s.url);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ streams }));
            return;
        }
        if (rawId.startsWith('native:gach:')) {
            const parts = rawId.split(':');
            const mp3Url = decodeURIComponent(parts.slice(3).join(':') || '');
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({
                streams: mp3Url ? [{
                    name: '🎧 [Audiobook MP3] GoldenAudiobook',
                    title: 'Direct MP3 Audio • Instant In-App Play',
                    url: mp3Url,
                    behaviorHints: { notWebReady: false },
                    isWebPlayable: true
                }] : []
            }));
            return;
        }

        // 🎧 Native LibriVox Audiobook MP3 Resolver (supports both book click native:ab: AND single chapter native:abch:)
        if (rawId.startsWith('native:ab:')) {
            const bookId = rawId.slice('native:ab:'.length);
            const meta = await getNativeAudiobookMeta(bookId);
            const streams = (meta?.videos || []).slice(0, 15).map((ch, idx) => {
                const parts = ch.id.split(':');
                const mp3Url = decodeURIComponent(parts.slice(3).join(':') || '');
                return {
                    name: `🎧 [Chapter ${idx + 1}] ${ch.title}`,
                    title: `${meta?.name || 'Audiobook'} • Direct MP3`,
                    url: mp3Url,
                    behaviorHints: { notWebReady: false },
                    isWebPlayable: true
                };
            }).filter(s => s.url);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ streams }));
            return;
        }
        if (rawId.startsWith('native:abch:')) {
            const parts = rawId.split(':');
            const mp3Url = decodeURIComponent(parts.slice(3).join(':') || '');
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({
                streams: mp3Url ? [{
                    name: '🎧 [Audiobook MP3] LibriVox Chapter',
                    title: 'Direct Internet Archive MP3 • Instant Audio Play',
                    url: mp3Url,
                    behaviorHints: { notWebReady: false },
                    isWebPlayable: true
                }] : []
            }));
            return;
        }

        if (rawId.startsWith('native:9k:')) {
            let result = await getNative9kMoviesStreams(rawId);
            if (!result?.streams?.length) {
                const postUrl = decodeB64Url(rawId.slice('native:9k:'.length)) || '';
                const fallbackSlug = postUrl.replace(/\/+$/, '').split('/').pop() || '';
                if (fallbackSlug) {
                    result = await resolveByTitleMultiEngine(fallbackSlug, false);
                }
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result || { streams: [] }));
            return;
        }

        if (rawId.startsWith('native:sf:')) {
            let result = await getNativeSouthFreakStreams(rawId);
            if (!result?.streams?.length) {
                const postUrl = decodeB64Url(rawId.slice('native:sf:'.length)) || '';
                const fallbackSlug = postUrl.replace(/\/+$/, '').split('/').pop() || '';
                if (fallbackSlug) {
                    result = await resolveByTitleMultiEngine(fallbackSlug, false);
                }
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result || { streams: [] }));
            return;
        }

        if (rawId.startsWith('native:hdhub:')) {
            const slug = rawId.replace('native:hdhub:', '');
            let result = await getNativeHDHub4uStreams(slug, host);
            if (!result?.streams?.length) {
                result = await resolveByTitleMultiEngine(slug, false);
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
            return;
        }

        if (rawId.startsWith('native:mdrive:')) {
            const slug = rawId.replace('native:mdrive:', '');
            let result = await getNativeMoviesDriveStreams(slug);
            if (!result?.streams?.length) {
                result = await resolveByTitleMultiEngine(slug, false);
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result || { streams: [] }));
            return;
        }

        if (rawId.startsWith('native:uhd:')) {
            const slug = rawId.replace('native:uhd:', '');
            let result = await getNativeVegaMoviesStreams(slug);
            if (!result?.streams?.length) {
                result = await resolveByTitleMultiEngine(slug, false);
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
            return;
        }

        if (rawId.startsWith('native:toonstream:')) {
            const rawToon = rawId.replace('native:toonstream:', '');
            const toonParts = rawToon.split(':');
            const slug = toonParts[0] || '';
            const epSuffix = toonParts.length >= 3 ? `:${toonParts[1]}:${toonParts[2]}` : (toonParts.length === 2 ? `:1:${toonParts[1]}` : '');
            const cleanToon = slug.replace(/^series\//i, '').replace(/-/g, ' ').trim();
            let result = { streams: [] };
            try {
                const aniCatalog = await getNativeAniKotoCatalog();
                const qWords = cleanToon.toLowerCase().split(/\s+/).slice(0, 2).join(' ');
                const match = aniCatalog.find(a => (a.name || '').toLowerCase().includes(qWords));
                if (match) {
                    const aniSlug = match.id.replace(/^native:(?:anikoto|anime|cartoon):/, '');
                    const aniRaw = await getNativeAniKotoStreams(`${aniSlug}${epSuffix}`);
                    const aniStreams = Array.isArray(aniRaw?.streams) ? aniRaw.streams : [];
                    const isSecureT = host && !host.includes('localhost') && !host.includes('127.0.0.1');
                    const protoT = isSecureT ? 'https' : 'http';
                    const defaultUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
                    result = {
                        streams: aniStreams.map(s => {
                            const su = (s.url || '').trim();
                            const rh = s.behaviorHints?.proxyHeaders?.request || {};
                            const ref = rh.Referer || rh.referer || 'https://megaplay.buzz/';
                            const ua = rh['User-Agent'] || rh['user-agent'] || defaultUa;
                            return {
                                ...s,
                                url: su.startsWith('http') ? `${protoT}://${host}/proxy/stream/playlist.m3u8?url=${encodeURIComponent(su)}&referer=${encodeURIComponent(ref)}&ua=${encodeURIComponent(ua)}` : su,
                                isWebPlayable: true
                            };
                        })
                    };
                }
            } catch (e) {}
            if (!result.streams.length) {
                result = await resolveByTitleMultiEngine(slug, true);
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
            return;
        }

        if (rawId.startsWith('native:vega:')) {
            const slug = rawId.replace('native:vega:', '');
            let result = await getNativeVegaMoviesStreams(slug);
            if (!result?.streams?.length) {
                result = await resolveByTitleMultiEngine(slug, false);
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result || { streams: [] }));
            return;
        }

        if (rawId.startsWith('native:cartoon:') || rawId.startsWith('native:anime:') || rawId.startsWith('native:anikoto:')) {
            const isCartoon = rawId.startsWith('native:cartoon:');
            const slug = isCartoon ? rawId.replace('native:cartoon:', '') : rawId.replace('native:anime:', '').replace('native:anikoto:', '');
            const rawResult = isCartoon ? await getNativeCartoonStreams(slug) : await getNativeAniKotoStreams(slug);
            const rawStreams = Array.isArray(rawResult?.streams) ? rawResult.streams : [];
            const isSecure = !host.includes('localhost') && !host.includes('127.0.0.1');
            const proto = isSecure ? 'https' : 'http';
            const proxiedStreams = rawStreams.map(s => {
                const streamUrl = (s.url || '').trim();
                const reqHeaders = s.behaviorHints?.proxyHeaders?.request || {};
                const streamReferer = reqHeaders.Referer || reqHeaders.referer || 'https://megaplay.buzz/';
                const streamUa = reqHeaders['User-Agent'] || reqHeaders['user-agent'] || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
                let finalPlayUrl = streamUrl;
                if (streamUrl.startsWith('http')) {
                    finalPlayUrl = `${proto}://${host}/proxy/stream/playlist.m3u8?url=${encodeURIComponent(streamUrl)}&referer=${encodeURIComponent(streamReferer)}&ua=${encodeURIComponent(streamUa)}`;
                }
                return {
                    ...s,
                    url: finalPlayUrl,
                    hlsUrl: streamUrl,
                    isWebPlayable: true
                };
            });
            streamCache.set(cacheKey, { timestamp: Date.now(), streams: proxiedStreams });
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ streams: proxiedStreams }));
            return;
        }

        // ⚡ In-Memory Stream Cache Check (0ms Instant Delivery with smart TTL)
        const isLive = type === 'tv' || rawId.includes('Live') || rawId.includes('tv') || rawId.includes('Sports');
        const effectiveTtl = isLive ? 30000 : STREAM_CACHE_TTL; // 30s for live sports to ensure fresh signatures, 5m for on-demand movies

        const cached = streamCache.get(cacheKey) || streamCache.get(rawId);
        if (cached && (Date.now() - cached.timestamp < effectiveTtl)) {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ streams: cached.streams }));
            return;
        }

        try {
            let data = null;

            // 🎯 Type Candidate Ordering: Upstream CNCVerse registers movie & web series catalogs
            // under "other", while live sports/TV are under "tv". Querying "other" first for movies/series
            // eliminates 15s-30s upstream timeouts!
            let candidateTypes = [type];
            if (rawId.startsWith('cnc:')) {
                if (type === 'tv') {
                    candidateTypes = ['tv', 'other'];
                } else if (type === 'series' || rawId.includes('CastleTV') || rawId.includes('series') || rawId.includes('Season') || rawId.includes('episode')) {
                    // 🚀 Prioritize 'series' endpoint first: eliminates 15s-30s upstream timeout for Web Series & TV Shows
                    candidateTypes = ['series', 'other', 'movie'];
                } else {
                    candidateTypes = ['movie', 'other', 'series'];
                }
            } else {
                candidateTypes = [type, 'series', 'movie', 'other'].filter((v, i, a) => a.indexOf(v) === i);
            }
            for (const cand of candidateTypes) {
                try {
                    const streamPath = `/stream/${encodeURIComponent(cand)}/${encodeURIComponent(cleanRawId || rawId)}.json`;
                    const result = await fetchJsonWithFailover(streamPath);
                    if (result && Array.isArray(result.streams) && result.streams.length > 0) {
                        data = result;
                        break;
                    }
                } catch (e) {}
            }

            let streams = Array.isArray(data?.streams) ? data.streams : [];

            // 3. Filter out donation ads / externalUrl streams with no playable url
            streams = streams.filter(s => s && s.url && typeof s.url === 'string' && s.url.trim().length > 0 && !s.externalUrl);

            // Filter out known dead CDN hosts (return 404 upstream), dead CF workers (400), and dead sports proxies
            streams = streams.filter(s => {
                const u = (s.url || '').toLowerCase();
                if (u.includes('nm-cdn23.top') || u.includes('freecdn4.top') || u.includes('140.238.244.130/proxy/mpd') || u.includes('129.225.106.195/proxy/mpd') || u.includes('rohitkiskk.workers.dev') || u.includes('tencent-cdn.tapmad.com') || u.includes('multiregion-asia-cdn.tapmad.com') || u.includes('cdn09khi-n.tamashaweb.com') || u.includes('dai-fancode.pages.dev')) {
                    return false;
                }
                return true;
            });

            // 3.1 Prioritize verified high-speed CDNs at the top of stream list
            streams.sort((a, b) => {
                const uA = (a.url || '').toLowerCase();
                const uB = (b.url || '').toLowerCase();
                const isReliableA = uA.includes('msnetworks.net') || uA.includes('cloudfront.net') || uA.includes('liveland.af') || uA.includes('pixeldrain') || uA.includes('r2.dev') || uA.includes('cloudflarestorage') || uA.includes('googleusercontent') || uA.includes('fancode.com') || uA.includes('castle');
                const isReliableB = uB.includes('msnetworks.net') || uB.includes('cloudfront.net') || uB.includes('liveland.af') || uB.includes('pixeldrain') || uB.includes('r2.dev') || uB.includes('cloudflarestorage') || uB.includes('googleusercontent') || uB.includes('fancode.com') || uB.includes('castle');
                if (isReliableA && !isReliableB) return -1;
                if (!isReliableA && isReliableB) return 1;

                // Push unstable/forbidden worker links to the bottom
                const isWorkerA = uA.includes('workers.dev');
                const isWorkerB = uB.includes('workers.dev');
                if (!isWorkerA && isWorkerB) return -1;
                if (isWorkerA && !isWorkerB) return 1;

                const isDrmA = uA.includes('clearkey=') || uA.includes('/d/master.m3u8');
                const isDrmB = uB.includes('clearkey=') || uB.includes('/d/master.m3u8');
                if (!isDrmA && isDrmB) return -1;
                if (isDrmA && !isDrmB) return 1;
                return 0;
            });

            // 4. Apply Luxury Yogesh Streamer Branding, format detection and Mixed Content Proxy
            const brandedStreams = streams.map(stream => {
                let name = stream.name || 'Yogesh Streamer';
                name = name.replace(/•?\s*CNCVerse Bridge/gi, '').replace(/🌟/g, '').trim();

                let title = stream.title || '';
                title = title.replace(/CNCVerse Bridge/gi, 'Yogesh Streamer');

                let streamUrl = (stream.url || '').trim();

                // 🚀 Extract direct MPEG-DASH MPD and ClearKey if wrapped by upstream HLS converter
                let directMpd = null;
                let clearkey = stream.clearkey || null;
                const dMatch = streamUrl.match(/[?&]d=([^&]+)/);
                if (dMatch && dMatch[1]) {
                    directMpd = decodeURIComponent(dMatch[1]);
                }
                if (!clearkey) {
                    const kMatch = streamUrl.match(/[?&]clearkey=([^&]+)/);
                    if (kMatch && kMatch[1]) {
                        clearkey = decodeURIComponent(kMatch[1]);
                    }
                }

                const lowerUrl = (directMpd || streamUrl).toLowerCase();
                const isMkv = lowerUrl.includes('.mkv') || lowerUrl.includes('pub-') || lowerUrl.includes('r2.dev') || lowerUrl.includes('googleusercontent') || lowerUrl.includes('drive.google') || lowerUrl.includes('hubdrive');
                const isCastle = name.toLowerCase().includes('castle') || (title || '').toLowerCase().includes('castle') || lowerUrl.includes('hscow.com') || lowerUrl.includes('hlowb.com');
                const isAnikoto = streamUrl.includes('/api/anime') || name.toLowerCase().includes('anikoto');
                const isSportsOrLive = lowerUrl.includes('/d/master.m3u8') || lowerUrl.includes('sport') || lowerUrl.includes('cricket') || lowerUrl.includes('live') || name.toLowerCase().includes('live') || (title || '').toLowerCase().includes('live') || (title || '').toLowerCase().includes('stream') || lowerUrl.includes('cloudfront.net/live') || lowerUrl.includes('msnetworks.net');
                const isHls = lowerUrl.includes('.m3u8') || lowerUrl.includes('klnwm.com') || lowerUrl.includes('hlscob.com');
                const isDash = lowerUrl.includes('.mpd');

                if (isCastle || isAnikoto || isSportsOrLive) {
                    name = `⚡ [In-App Player] ${name}`;
                } else if (isMkv) {
                    name = `🚀 [4K / VLC] ${name}`;
                } else if (isHls || isDash) {
                    name = `🎬 [Cloud HLS] ${name}`;
                } else {
                    name = `🎬 ${name}`;
                }
                const isSecure = !host.includes('localhost') && !host.includes('127.0.0.1');
                const proto = isSecure ? 'https' : 'http';

                const reqHeaders = stream.behaviorHints?.proxyHeaders?.request || {};
                let streamReferer = reqHeaders.Referer || reqHeaders.referer || '';
                let streamUa = reqHeaders['User-Agent'] || reqHeaders['user-agent'] || '';
                if (!streamReferer && (lowerUrl.includes('tamashaweb.com') || lowerUrl.includes('tamasha'))) {
                    streamReferer = 'https://tamashaweb.com/';
                }
                if (!streamReferer && (lowerUrl.includes('tapmad.com') || lowerUrl.includes('tapmad'))) {
                    streamReferer = 'https://www.tapmad.com/';
                }

                let finalPlayUrl = streamUrl;
                // Rewrite any IP-based or HTTP CNCVerse streams to verified HTTPS domain
                if (streamUrl.includes('129.225.106.195') || streamUrl.includes('140.238.244.130')) {
                    finalPlayUrl = streamUrl
                        .replace(/http:\/\/129\.225\.106\.195/g, 'https://cncverse.dpdns.org')
                        .replace(/https:\/\/129\.225\.106\.195/g, 'https://cncverse.dpdns.org')
                        .replace(/http:\/\/140\.238\.244\.130/g, 'https://cncverse.dpdns.org')
                        .replace(/https:\/\/140\.238\.244\.130/g, 'https://cncverse.dpdns.org');
                } else if (streamUrl.startsWith('http://cncverse.dpdns.org')) {
                    finalPlayUrl = streamUrl.replace('http://cncverse.dpdns.org', 'https://cncverse.dpdns.org');
                } else if (directMpd && directMpd.startsWith('https://') && !clearkey) {
                    finalPlayUrl = directMpd;
                } else if (streamUrl.startsWith('http://') || streamReferer) {
                    let proxyParams = `url=${encodeURIComponent(streamUrl)}`;
                    if (streamReferer) proxyParams += `&referer=${encodeURIComponent(streamReferer)}`;
                    if (streamUa) proxyParams += `&ua=${encodeURIComponent(streamUa)}`;
                    finalPlayUrl = `${proto}://${host}/proxy/stream/playlist.m3u8?${proxyParams}`;
                }

                // Sanitize Subtitle URLs to prevent Mixed Content blocking over HTTPS
                const sanitizedSubtitles = Array.isArray(stream.subtitles) ? stream.subtitles.map(sub => {
                    let subUrl = (sub && sub.url) ? sub.url.trim() : '';
                    if (subUrl.includes('129.225.106.195') || subUrl.includes('140.238.244.130')) {
                        subUrl = subUrl
                            .replace(/http:\/\/129\.225\.106\.195/g, 'https://cncverse.dpdns.org')
                            .replace(/https:\/\/129\.225\.106\.195/g, 'https://cncverse.dpdns.org')
                            .replace(/http:\/\/140\.238\.244\.130/g, 'https://cncverse.dpdns.org')
                            .replace(/https:\/\/140\.238\.244\.130/g, 'https://cncverse.dpdns.org');
                    } else if (subUrl.startsWith('http://')) {
                        subUrl = `${proto}://${host}/proxy/stream/playlist.m3u8?url=${encodeURIComponent(subUrl)}`;
                    }
                    return {
                        ...sub,
                        url: subUrl
                    };
                }) : [];

                return {
                    ...stream,
                    url: finalPlayUrl,
                    hlsUrl: streamUrl,
                    mpdUrl: directMpd,
                    clearkey: clearkey,
                    name,
                    title,
                    isMkv,
                    isWebPlayable: !isMkv,
                    subtitles: sanitizedSubtitles
                };
            });

            // Save to in-memory cache if streams found
            if (brandedStreams.length > 0) {
                setStreamCache(cacheKey, {
                    streams: brandedStreams,
                    timestamp: Date.now()
                });
                setStreamCache(rawId, {
                    streams: brandedStreams,
                    timestamp: Date.now()
                });
            }

            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ streams: brandedStreams }));
        } catch (err) {
            console.error(`Error resolving streams for ${type}/${rawId}:`, err.message);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ streams: [] }));
        }
        return;
    }

    function filterCatalogByQuery(metas, pathname) {
    const searchMatch = pathname.match(/search=([^/.]+)/);
    if (!searchMatch || !Array.isArray(metas)) return metas;
    const q = decodeURIComponent(searchMatch[1]).toLowerCase().trim();
    if (!q) return metas;
    return metas.filter(m => (m.name || '').toLowerCase().includes(q) || (m.description || '').toLowerCase().includes(q));
}

    // Catalog route: /catalog/:type/:id.json or with extra args
    if (pathname.startsWith('/catalog/')) {
                if (pathname.includes('native_web_series') || pathname.includes('native_ott_series')) {
            const rawMetas = await getNativeWebSeriesCatalog();
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_bollyflix_gujarati')) {
            const rawMetas = await getNativeBollyFlixGujaratiVerified();
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_9kmovies_gujarati')) {
            const searchQuery = pathname.includes('search=') ? decodeURIComponent(pathname.split('search=')[1].replace('.json', '')) : '';
            const metas = await getNative9kMoviesCatalog('gujarati', searchQuery);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_9kmovies_movies')) {
            const searchQuery = pathname.includes('search=') ? decodeURIComponent(pathname.split('search=')[1].replace('.json', '')) : '';
            const metas = await getNative9kMoviesCatalog('movies', searchQuery);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_9kmovies_series')) {
            const searchQuery = pathname.includes('search=') ? decodeURIComponent(pathname.split('search=')[1].replace('.json', '')) : '';
            const metas = await getNative9kMoviesCatalog('series', searchQuery);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_rogmovies_movies') || pathname.includes('native_rogmovies_series')) {
            const searchQuery = pathname.includes('search=') ? decodeURIComponent(pathname.split('search=')[1].replace('.json', '')) : '';
            const rawMetas = await getNativeRogMoviesCatalog(searchQuery);
            const metas = pathname.includes('_series')
                ? rawMetas.filter(m => m.type === 'series')
                : rawMetas;
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_southfreak_movies')) {
            const searchQuery = pathname.includes('search=') ? decodeURIComponent(pathname.split('search=')[1].replace('.json', '')) : '';
            const metas = await getNativeSouthFreakCatalog(searchQuery);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_gujarati_movies') || pathname.includes('native_gujarati_vault')) {
            const baseMetas = getNativeGujaratiCatalog();
            let nineKMetas = [];
            try { nineKMetas = await getNative9kMoviesCatalog('gujarati'); } catch (e) {}
            const seenGuj = new Set();
            const rawMetas = [];
            for (const m of [...nineKMetas, ...baseMetas]) {
                if (m && m.id && !seenGuj.has(m.id)) {
                    seenGuj.add(m.id);
                    rawMetas.push(m);
                }
            }
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_live_tv')) {
            const rawMetas = await getNativeLiveTVCatalog(host);
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_live_sports_tv')) {
            const rawMetas = await getNativeSportsCatalog(host);
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_hdhub4u_movies')) {
            const searchQuery = pathname.includes('search=') ? decodeURIComponent(pathname.split('search=')[1].replace('.json', '')) : '';
            const metas = await getNativeHDHub4uCatalog(searchQuery);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('cnc_CastleTV_') || pathname.includes('native_castle_')) {
            const searchQuery = pathname.includes('search=') ? decodeURIComponent(pathname.split('search=')[1].replace('.json', '')) : '';
            // Strict Movies vs Series separation!
            const typeFilter = pathname.includes('_series')
                ? 'series'
                : ((pathname.includes('/catalog/movie/') || pathname.includes('native_castle_movies') || pathname.includes('cnc_CastleTV_other')) && !searchQuery ? 'movie' : null);
            const metas = await getNativeCastleCatalog(searchQuery, typeFilter);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (
            pathname.includes('native_netmirror_') ||
            pathname.includes('cnc_Netflix_other') ||
            pathname.includes('cnc_PrimeVideo_other') ||
            pathname.includes('cnc_Hotstar_other')
        ) {
            const searchQuery = pathname.includes('search=') ? decodeURIComponent(pathname.split('search=')[1].replace('.json', '')) : '';
            let ott = 'nf';
            if (pathname.includes('_prime') || pathname.includes('PrimeVideo')) ott = 'pv';
            else if (pathname.includes('_hotstar') || pathname.includes('Hotstar')) ott = 'hs';
            const metas = await getNativeNetMirrorCatalog(ott, searchQuery);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_moviebox_movies') || pathname.includes('native_moviebox_series')) {
            const searchQuery = pathname.includes('search=') ? decodeURIComponent(pathname.split('search=')[1].replace('.json', '')) : '';
            const typeFilter = pathname.includes('_series') ? 'series' : 'movie';
            const metas = await getNativeMovieBoxCatalog(typeFilter, searchQuery);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_desiserials_series')) {
            const rawMetas = await getNativeDesiSerialsCatalog();
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_radio_india')) {
            const rawMetas = await getNativeRadioIndiaCatalog();
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_goldenaudiobooks')) {
            const searchQuery = pathname.includes('search=') ? decodeURIComponent(pathname.split('search=')[1].replace('.json', '')) : '';
            const metas = await getNativeGoldenAudiobooksCatalog(searchQuery);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_audiobooks')) {
            const searchQuery = pathname.includes('search=') ? decodeURIComponent(pathname.split('search=')[1].replace('.json', '')) : '';
            const [golden, librivox] = await Promise.all([
                getNativeGoldenAudiobooksCatalog(searchQuery).catch(() => []),
                getNativeAudiobooksCatalog(searchQuery).catch(() => [])
            ]);
            const metas = [...golden, ...librivox];
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        // 🚀 Native CNC-Free Routing for Live Sports, Live TV, HDHub4u, VegaMovies, Toonix
        if (pathname.includes('native_sktech_live')) {
            const rawMetas = await getNativeSportsCatalog(host, 'sktech_live');
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_sktech_sports')) {
            const rawMetas = await getNativeSportsCatalog(host, 'sktech_sports');
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_sktech_all') || pathname.includes('cnc_SKTech')) {
            const rawMetas = await getNativeSportsCatalog(host, 'sktech');
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_cricify_live')) {
            const rawMetas = await getNativeSportsCatalog(host, 'cricify_live');
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_cricify_sports')) {
            const rawMetas = await getNativeSportsCatalog(host, 'cricify_sports');
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_cricify_all')) {
            const rawMetas = await getNativeSportsCatalog(host, 'cricify');
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('cnc_SportzX') || pathname.includes('cnc_PlayZTV') || pathname.includes('cnc_PlayFy') || pathname.includes('cnc_LivXow')) {
            const rawMetas = await getNativeSportsCatalog(host, 'all');
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('cnc_JIOTV') || pathname.includes('cnc_SUNNXT')) {
            const rawMetas = await getNativeLiveTVCatalog(host);
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('cnc_HDHub4U_series') || pathname.includes('cnc_Rogmovies_series')) {
            const rawMetas = await getNativeWebSeriesCatalog();
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('cnc_HDHub4U_other') || pathname.includes('cnc_4KHDHUB_other')) {
            const rawMetas = await getNativeHDHub4uCatalog();
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('cnc_VegaMovies_other') || pathname.includes('cnc_Rogmovies_other') || pathname.includes('cnc_Movies4u_other')) {
            const searchQuery = pathname.includes('search=') ? decodeURIComponent(pathname.split('search=')[1].replace('.json', '')) : '';
            const rawMetas = searchQuery
                ? await getNativeMoviesDriveCatalog(searchQuery)
                : await getNativeVegaMoviesCatalog();
            const metas = searchQuery ? rawMetas : filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('cnc_Toonix_other')) {
            const [cartoons, anime] = await Promise.all([
                getNativeCartoonsCatalog().catch(() => []),
                getNativeAniKotoCatalog().catch(() => [])
            ]);
            const metas = filterCatalogByQuery([...cartoons, ...anime], pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_moviesdrive_movies')) {
            const searchQuery = pathname.includes('search=') ? decodeURIComponent(pathname.split('search=')[1].replace('.json', '')) : '';
            const metas = await getNativeMoviesDriveCatalog(searchQuery);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_uhdmovies_movies')) {
            const searchQuery = pathname.includes('search=') ? decodeURIComponent(pathname.split('search=')[1].replace('.json', '')) : '';
            const metas = await getNativeUHDMoviesCatalog(searchQuery);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_toonstream_series')) {
            const searchQuery = pathname.includes('search=') ? decodeURIComponent(pathname.split('search=')[1].replace('.json', '')) : '';
            const metas = await getNativeToonstreamCatalog(searchQuery);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_vegamovies_movies')) {
            const rawMetas = await getNativeVegaMoviesCatalog();
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }
        if (pathname.includes('native_cartoons_series')) {
            const rawMetas = await getNativeCartoonsCatalog();
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }

        if (pathname.includes('native_animeworld_series') || pathname.includes('native_anikoto_series')) {
            const rawMetas = await getNativeAniKotoCatalog();
            const metas = filterCatalogByQuery(rawMetas, pathname);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
            return;
        }


        try {
            // If Stremio is requesting /catalog/movie/cnc_..._other.json, map to /catalog/other/cnc_..._other.json upstream
            let mappedPath = pathname;
            let isMovieMappedFromOther = false;
            if (pathname.startsWith('/catalog/movie/') && pathname.includes('_other')) {
                mappedPath = pathname.replace('/catalog/movie/', '/catalog/other/');
                isMovieMappedFromOther = true;
            }

            const data = await fetchJsonWithFailover(mappedPath);

            let metas = Array.isArray(data?.metas) ? data.metas : [];
            if (isMovieMappedFromOther) {
                metas = metas.map(m => ({
                    ...m,
                    type: 'movie'
                }));
            }

            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ metas }));
        } catch (err) {
            console.error(`Error fetching catalog ${pathname}:`, err.message);
            if (pathname.startsWith('/catalog/tv/')) {
                const metas = await getNativeLiveTVCatalog();
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ metas }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ metas: [] }));
        }
        return;
    }

    // Meta route: /meta/:type/:id.json
    if (pathname.startsWith('/meta/')) {
        if (pathname.includes('native:fc:')) {
            const matchId = pathname.split('native:fc:')[1].replace('.json', '');
            const catalog = await getNativeSportsCatalog();
            const item = catalog.find(m => m.id === `native:fc:${matchId}`);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: item || null }));
            return;
        }
        if (pathname.includes('native:iptv:')) {
            const iptvId = `native:iptv:${pathname.split('native:iptv:')[1].replace('.json', '')}`;
            let item = nativeIptvStreamMap.get(iptvId);
            if (!item) {
                await Promise.all([getNativeIptvIndiaChannels(), getNativeIptvSportsChannels()]);
                item = nativeIptvStreamMap.get(iptvId);
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: item || null }));
            return;
        }
        // 🏰 Native Castle Direct Meta Resolver (supports native:castle: and legacy cnc:Q2FzdGxlVFY IDs)
        if (pathname.includes('native:castle:') || pathname.includes('cnc:Q2FzdGxlVFY') || pathname.includes('cnc%3AQ2FzdGxlVFY')) {
            const afterPrefixC = pathname.slice('/meta/'.length);
            const firstSlashC = afterPrefixC.indexOf('/');
            const reqTypeC = firstSlashC !== -1 ? afterPrefixC.slice(0, firstSlashC) : 'movie';
            let idRawC = firstSlashC !== -1 ? afterPrefixC.slice(firstSlashC + 1) : '';
            if (idRawC.endsWith('.json')) idRawC = idRawC.slice(0, -5);
            const decodedIdC = decodeURIComponent(idRawC);
            const castleParsedMeta = parseCastleId(decodedIdC);
            if (castleParsedMeta) {
                const meta = await getNativeCastleMeta(castleParsedMeta.movieId, reqTypeC);
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ meta: meta || null }));
                return;
            }
        }
        const decodedMetaPath = decodeURIComponent(pathname);
        // 🎬 Native NetMirror Meta Resolver
        if (decodedMetaPath.includes('native:nm:')) {
            const restNm = decodedMetaPath.split('native:nm:')[1].replace(/\.json$/i, '');
            const [ottNm, idNm] = restNm.split(':');
            const meta = await getNativeNetMirrorMeta(ottNm || 'nf', idNm || '');
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: meta || null }));
            return;
        }
        // 🌐 Automatic OTT Failover Meta Resolver (TMDB multi-season/movie metadata)
        if (decodedMetaPath.includes('native:ott:')) {
            const restOtt = decodedMetaPath.split('native:ott:')[1].replace(/\.json$/i, '');
            const [ottCode, mediaType, tmdbId] = restOtt.split(':');
            const meta = await getNativeOttMeta(ottCode || 'nf', mediaType || 'movie', tmdbId || '');
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: meta || null }));
            return;
        }
        // 🍿 Native MovieBox Meta Resolver
        if (decodedMetaPath.includes('native:mb:')) {
            const afterMb = decodedMetaPath.slice('/meta/'.length);
            const slashMb = afterMb.indexOf('/');
            let idMb = slashMb !== -1 ? afterMb.slice(slashMb + 1) : '';
            if (idMb.endsWith('.json')) idMb = idMb.slice(0, -5);
            const meta = await getNativeMovieBoxMeta(idMb);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: meta || null }));
            return;
        }
        // 📺 Native Desi Serials Meta Resolver
        if (decodedMetaPath.includes('native:ds:')) {
            const restDs = decodedMetaPath.split('native:ds:')[1].replace('.json', '');
            const [chDs, slugDs] = restDs.split(':');
            const meta = await getNativeDesiSerialMeta(chDs, slugDs);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: meta || null }));
            return;
        }
        // 🎧 Native GoldenAudiobook Meta Resolver
        if (decodedMetaPath.includes('native:ga:')) {
            const postId = decodedMetaPath.split('native:ga:')[1].replace('.json', '');
            const meta = await getNativeGoldenAudiobookMeta(postId);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: meta || null }));
            return;
        }
        // 🎧 Native LibriVox Audiobook Meta Resolver
        if (decodedMetaPath.includes('native:ab:')) {
            const bookId = decodedMetaPath.split('native:ab:')[1].replace('.json', '');
            const meta = await getNativeAudiobookMeta(bookId);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: meta || null }));
            return;
        }
        // 📻 Native Radio India Meta Resolver
        if (decodedMetaPath.includes('native:radio:')) {
            const radioId = `native:radio:${decodedMetaPath.split('native:radio:')[1].replace('.json', '')}`;
            let item = nativeRadioStreamMap.get(radioId);
            if (!item) {
                await getNativeRadioIndiaCatalog();
                item = nativeRadioStreamMap.get(radioId);
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: item || null }));
            return;
        }
        // 🎬 Native 9kMovies Meta Resolver
        if (decodedMetaPath.includes('native:9k:')) {
            const encoded9k = decodedMetaPath.split('native:9k:')[1].replace(/\.json$/, '');
            const fullId9k = `native:9k:${encoded9k}`;
            let pool9k = [...(cached9kGujarati || []), ...(cached9kMovies || []), ...(cached9kSeries || [])];
            let item9k = pool9k.find(m => m.id === fullId9k);
            if (!item9k) {
                const [gujList, movList, serList] = await Promise.all([
                    getNative9kMoviesCatalog('gujarati').catch(() => []),
                    getNative9kMoviesCatalog('movies').catch(() => []),
                    getNative9kMoviesCatalog('series').catch(() => [])
                ]);
                item9k = [...gujList, ...movList, ...serList].find(m => m.id === fullId9k);
            }
            if (!item9k) {
                const decodedUrl = decodeB64Url(encoded9k) || '';
                const slugTitle = decodedUrl.replace(/\/+$/, '').split('/').pop()?.replace(/-/g, ' ').trim() || '9kMovies Title';
                const isSer = decodedMetaPath.startsWith('/meta/series/') || /\b(season|s0?\d+|series)\b/i.test(slugTitle);
                item9k = {
                    id: fullId9k,
                    name: slugTitle,
                    type: isSer ? 'series' : 'movie',
                    poster: BRAND_LOGO,
                    background: BRAND_LOGO,
                    description: `${slugTitle} • 9kMovies Direct HD (UploadFlix + HubCloud + GDFlix)`
                };
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: item9k }));
            return;
        }
        // 🚀 Native RogMovies Meta Resolver
        if (decodedMetaPath.includes('native:rog:')) {
            const slugRog = decodedMetaPath.split('native:rog:')[1].replace(/\.json$/, '');
            const fullIdRog = `native:rog:${slugRog}`;
            let itemRog = (cachedRogCatalog || []).find(m => m.id === fullIdRog);
            if (!itemRog) {
                const rogList = await getNativeRogMoviesCatalog().catch(() => []);
                itemRog = rogList.find(m => m.id === fullIdRog);
            }
            if (!itemRog) {
                const cleanName = slugRog.replace(/^download-/i, '').replace(/-/g, ' ').trim() || 'RogMovies Title';
                const isSer = decodedMetaPath.startsWith('/meta/series/') || /\b(season|s0?\d+|series)\b/i.test(cleanName);
                itemRog = {
                    id: fullIdRog,
                    name: cleanName,
                    type: isSer ? 'series' : 'movie',
                    poster: BRAND_LOGO,
                    background: BRAND_LOGO,
                    description: `${cleanName} • RogMovies Direct HD (HubCloud + Google Direct)`
                };
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: itemRog }));
            return;
        }
        // 🔥 Native SouthFreak Meta Resolver
        if (decodedMetaPath.includes('native:sf:')) {
            const encodedSf = decodedMetaPath.split('native:sf:')[1].replace(/\.json$/, '');
            const fullIdSf = `native:sf:${encodedSf}`;
            let itemSf = (cachedSouthFreak || []).find(m => m.id === fullIdSf);
            if (!itemSf) {
                const sfList = await getNativeSouthFreakCatalog().catch(() => []);
                itemSf = sfList.find(m => m.id === fullIdSf);
            }
            if (!itemSf) {
                const decodedUrl = decodeB64Url(encodedSf) || '';
                const slugTitle = decodedUrl.replace(/\/+$/, '').split('/').pop()?.replace(/-/g, ' ').trim() || 'SouthFreak Title';
                itemSf = {
                    id: fullIdSf,
                    name: slugTitle,
                    type: 'movie',
                    poster: BRAND_LOGO,
                    background: BRAND_LOGO,
                    description: `${slugTitle} • SouthFreak Direct HD (UploadFlix + HubCloud + GDFlix)`
                };
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: itemSf }));
            return;
        }
        if (pathname.includes('native:hdhub:')) {
            const slug = pathname.split('native:hdhub:')[1].replace('.json', '');
            const catalog = await getNativeHDHub4uCatalog();
            const item = catalog.find(m => m.id === `native:hdhub:${slug}`);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: item || null }));
            return;
        }
        if (pathname.includes('native:mdrive:')) {
            const slug = pathname.split('native:mdrive:')[1].replace('.json', '');
            const metas = await getNativeMoviesDriveCatalog(slug);
            const item = metas.find(m => m.id === `native:mdrive:${slug}`) || {
                id: `native:mdrive:${slug}`,
                name: slug.replace(/-/g, ' '),
                type: 'movie'
            };
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: item }));
            return;
        }
        if (pathname.includes('native:uhd:')) {
            const slug = pathname.split('native:uhd:')[1].replace('.json', '');
            const metas = await getNativeUHDMoviesCatalog(slug);
            const item = metas.find(m => m.id === `native:uhd:${slug}`) || {
                id: `native:uhd:${slug}`,
                name: slug.replace(/-/g, ' '),
                type: 'movie'
            };
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: item }));
            return;
        }
        if (decodedMetaPath.includes('native:toonstream:')) {
            const slug = decodedMetaPath.split('native:toonstream:')[1].replace('.json', '').split(':')[0];
            const metas = await getNativeToonstreamCatalog(slug);
            const baseItem = metas.find(m => m.id === `native:toonstream:${slug}`) || {
                id: `native:toonstream:${slug}`,
                name: slug.replace(/^series\//i, '').replace(/-/g, ' '),
                type: 'series'
            };
            const meta = await getNativeAnimeEpisodesMeta('native:toonstream', slug, baseItem);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta }));
            return;
        }
        if (pathname.includes('native:vega:')) {
            const slug = pathname.split('native:vega:')[1].replace('.json', '');
            const catalog = await getNativeVegaMoviesCatalog();
            const item = catalog.find(m => m.id === `native:vega:${slug}`);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta: item || null }));
            return;
        }
        if (decodedMetaPath.includes('native:cartoon:')) {
            const slug = decodedMetaPath.split('native:cartoon:')[1].replace('.json', '').split(':')[0];
            const catalog = await getNativeCartoonsCatalog();
            const baseItem = catalog.find(m => m.id === `native:cartoon:${slug}`) || {
                id: `native:cartoon:${slug}`,
                name: slug.replace(/-/g, ' '),
                type: 'series'
            };
            const meta = await getNativeAnimeEpisodesMeta('native:cartoon', slug, baseItem);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta }));
            return;
        }

        if (decodedMetaPath.includes('native:anime:') || decodedMetaPath.includes('native:anikoto:')) {
            const prefix = decodedMetaPath.includes('native:anime:') ? 'native:anime' : 'native:anikoto';
            const slug = (decodedMetaPath.includes('native:anime:')
                ? decodedMetaPath.split('native:anime:')[1]
                : decodedMetaPath.split('native:anikoto:')[1]).replace('.json', '').split(':')[0];
            const catalog = await getNativeAniKotoCatalog();
            const baseItem = catalog.find(m => m.id === `native:anikoto:${slug}` || m.id === `native:anime:${slug}`) || {
                id: `${prefix}:${slug}`,
                name: slug.replace(/-/g, ' '),
                type: 'series'
            };
            const meta = await getNativeAnimeEpisodesMeta(prefix, slug, baseItem);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ meta }));
            return;
        }
        const afterPrefix = pathname.slice('/meta/'.length);
        const firstSlash = afterPrefix.indexOf('/');
        if (firstSlash === -1) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ meta: null }));
            return;
        }

        const type = afterPrefix.slice(0, firstSlash);
        let idRaw = afterPrefix.slice(firstSlash + 1);
        if (idRaw.endsWith('.json')) {
            idRaw = idRaw.slice(0, -5);
        }
        const rawId = decodeURIComponent(idRaw);
        let cleanRawId = rawId;
        if (rawId.startsWith('cnc:Q2FzdGxlVFY') && rawId.includes(':')) {
            const parts = rawId.split(':');
            if (parts.length > 3 && !isNaN(parts[parts.length - 1])) {
                cleanRawId = parts.slice(0, -2).join(':');
            }
        }

        // For IMDb titles (tt...), let Cinemeta handle metadata
        if (rawId.startsWith('tt')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ meta: null }));
            return;
        }

        try {
            let targetType = type;
            let isMovieMappedFromOther = false;
            if (rawId.startsWith('cnc:') && (type === 'movie' || type === 'series')) {
                targetType = 'other';
                isMovieMappedFromOther = true;
            }

            const data = await fetchJsonWithFailover(`/meta/${encodeURIComponent(targetType)}/${encodeURIComponent(rawId)}.json`);

            if (data?.meta && (isMovieMappedFromOther || data.meta.type === 'other')) {
                data.meta.type = type;
            }

            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(data || { meta: null }));
        } catch (err) {
            console.error(`Error fetching meta ${pathname}:`, err.message);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ meta: null }));
        }
        return;
    }

    // Subtitles route: /subtitles/:type/:id.json
    if (pathname.startsWith('/subtitles/')) {
        const afterPrefix = pathname.slice('/subtitles/'.length);
        const firstSlash = afterPrefix.indexOf('/');
        if (firstSlash === -1) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ subtitles: [] }));
            return;
        }

        const type = afterPrefix.slice(0, firstSlash);
        let idRaw = afterPrefix.slice(firstSlash + 1);
        if (idRaw.endsWith('.json')) {
            idRaw = idRaw.slice(0, -5);
        }
        const rawId = decodeURIComponent(idRaw);
        let cleanRawId = rawId;
        if (rawId.startsWith('cnc:Q2FzdGxlVFY') && rawId.includes(':')) {
            const parts = rawId.split(':');
            if (parts.length > 3 && !isNaN(parts[parts.length - 1])) {
                cleanRawId = parts.slice(0, -2).join(':');
            }
        }

        try {
            let targetType = type;
            if (rawId.startsWith('cnc:') && (type === 'movie' || type === 'series')) {
                targetType = 'other';
            }

            const data = await fetchJsonWithFailover(`/subtitles/${encodeURIComponent(targetType)}/${encodeURIComponent(rawId)}.json`);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(data || { subtitles: [] }));
        } catch (err) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ subtitles: [] }));
        }
        return;
    }

    // Default 404
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`====================================================`);
    console.log(`🌟 Yogesh Streamer Multi-Device Bridge Online!`);
    console.log(`📡 Listening on http://localhost:${PORT}`);
    console.log(`📋 Manifest URL: http://localhost:${PORT}/manifest.json`);
    console.log(`🔌 Active Resolvers: ${UPSTREAM_RESOLVERS.join(', ')}`);
    console.log(`====================================================`);

    // 🏏 Gentle one-shot background warm-up for live sports catalogs (instant first load)
    setTimeout(() => {
        getSktechLiveEvents().catch(() => {});
        getSktechSportsChannels().catch(() => {});
        getCricifyLiveEvents().catch(() => {});
        getCricifySportsChannels().catch(() => {});
        getNativeIptvSportsChannels().catch(() => {});
    }, 1500).unref();

    // 💓 Auto Keep-Alive Heartbeat (prevents Render / cloud platform cold starts)
    if (process.env.KEEP_ALIVE !== 'false') {
        const HEARTBEAT_INTERVAL = 14 * 60 * 1000; // 14 minutes
        setInterval(() => {
            const pingTarget = process.env.PUBLIC_URL || `http://localhost:${PORT}/health`;
            try {
                const parsed = url.parse(pingTarget);
                const client = parsed.protocol === 'https:' ? https : http;
                client.get(pingTarget, (pingRes) => {
                    pingRes.resume();
                }).on('error', () => {});
            } catch (e) {}
        }, HEARTBEAT_INTERVAL);
    }
});