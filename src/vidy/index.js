/**
 * Vidy provider for Stremio.
 *
 * Vidy uses the wecollege encrypted source API with TMDB IDs. The response is
 * base64url-encoded mvm1 data, decrypted with the per-title seed and TMDB ID.
 */

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const SITE = "https://vidy.st";
const API = "https://api.wecollege.net";
const SERVERS = [
  "vegas", "reno", "oakland", "seattle", "phoenix", "atlanta",
  "portland", "austin", "dallas", "tampa", "orlando", "munich",
  "berlin", "paris", "delhi", "cancun",
];
const API_HEADERS = {
  Accept: "*/*",
  "User-Agent": BROWSER_UA,
  Origin: SITE,
  Referer: SITE + "/",
};
const STREAM_HEADERS = API_HEADERS;
const { decryptSources } = require("../movy/mvm1-byte-codecs");
const { withTimeout } = require("../shared/provider-utils");

const REQUEST_TIMEOUT_MS = 5000;
const DETAIL_CACHE_MS = 5 * 60 * 1000;
const detailCache = new Map();
const seedCache = new Map();

function timed(promise, label) {
  return withTimeout(promise, REQUEST_TIMEOUT_MS, "Vidy " + label + " timeout");
}

function buildQuery(params) {
  return Object.keys(params)
    .filter((key) => params[key] !== undefined && params[key] !== null && params[key] !== "")
    .map((key) => encodeURIComponent(key) + "=" + encodeURIComponent(String(params[key])))
    .join("&");
}

async function fetchDetails(tmdbId, mediaType) {
  const key = mediaType + ":" + tmdbId;
  const cached = detailCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;
  try {
    const res = await timed(fetch(SITE + "/" + mediaType + "/" + tmdbId, {
      headers: { "User-Agent": BROWSER_UA },
    }), "details");
    if (!res.ok) return {};
    const html = await res.text();
    const match = html.match(/__NEXT_DATA__[^>]*>(.*?)<\/script>/s);
    if (!match) return {};
    const page = JSON.parse(match[1]);
    const details = page && page.props && page.props.pageProps && page.props.pageProps.details || {};
    const value = {
      title: details.title ? encodeURIComponent(details.title).replace(/\+/g, "%20") : "",
      year: details.year || "",
      imdbId: details.imdbId || "",
    };
    detailCache.set(key, { value, expires: Date.now() + DETAIL_CACHE_MS });
    return value;
  } catch (_) {
    return {};
  }
}

async function fetchSeed(tmdbId) {
  const cached = seedCache.get(String(tmdbId));
  if (cached && cached.expires > Date.now()) return cached.seed;
  const res = await timed(fetch(API + "/seed?mediaId=" + encodeURIComponent(tmdbId), {
    headers: API_HEADERS,
  }), "seed");
  if (!res.ok) throw new Error("seed HTTP " + res.status);
  const data = await res.json();
  if (!data || !data.seed) throw new Error("Vidy returned no seed");
  seedCache.set(String(tmdbId), {
    seed: data.seed,
    expires: Date.now() + Math.max(1000, (Number(data.ttlMs) || 30000) - 5000),
  });
  return data.seed;
}

function normalizeSubtitles(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item.url !== "string" || !/^https?:\/\//i.test(item.url)) continue;
    const language = String(item.language || item.lang || "und");
    if (seen.has(language)) continue;
    seen.add(language);
    out.push({
      url: item.url,
      language,
      name: String(item.display || item.name || language),
      headers: STREAM_HEADERS,
    });
    if (out.length >= 80) break;
  }
  return out;
}

function qualityLabel(value) {
  const quality = String(value || "");
  if (/^2160p$/i.test(quality) || /^4k$/i.test(quality)) return "4K";
  if (/^(1080|720|480|360)p$/i.test(quality)) return quality;
  return "Auto";
}

async function fetchBackend(server, query, seed, tmdbId, mediaType, season, episode) {
  const params = Object.assign({}, query, {
    mediaType,
    tmdbId: Number(tmdbId),
    enc: 2,
    seed,
  });
  if (mediaType === "tv") {
    params.seasonId = season;
    params.episodeId = episode;
  }
  if (server === "munich") params.language = "german";
  const url = API + "/" + server + "/sources?" + buildQuery(params);
  const response = await timed(fetch(url, { headers: API_HEADERS }), server);
  if (!response.ok) throw new Error(server + " HTTP " + response.status);
  const decoded = JSON.parse(decryptSources(await response.text(), seed, String(tmdbId)));
  const sources = Array.isArray(decoded.sources) ? decoded.sources : [];
  const streams = [];
  for (const item of sources) {
    if (!item || typeof item.url !== "string" || !/^https?:\/\//i.test(item.url)) continue;
    if (item.drm === true || /drm/i.test(String(item.type || "")) || item.keySystem) continue;
    const claim = String(item.quality || "");
    if (server === "austin" && claim !== "English") continue;
    if (server === "delhi" && claim !== "Hindi") continue;
    const quality = qualityLabel(claim);
    streams.push({
      name: "Vidy [" + server.charAt(0).toUpperCase() + server.slice(1) + "]",
      title: quality + (item.type ? " · " + item.type : ""),
      url: item.url,
      quality,
      headers: STREAM_HEADERS,
      behaviorHints: { notWebReady: true, proxyHeaders: { request: STREAM_HEADERS } },
      subtitles: [],
    });
  }
  return { streams, subtitles: normalizeSubtitles(decoded.subtitles) };
}

async function getStreams(tmdbId, mediaType, season, episode) {
  try {
    if (!tmdbId || !/^\d+$/.test(String(tmdbId))) return [];
    const id = String(tmdbId);
    const type = mediaType === "tv" ? "tv" : "movie";
    const s = Math.max(1, parseInt(season, 10) || 1);
    const ep = Math.max(1, parseInt(episode, 10) || 1);
    const details = await fetchDetails(id, type);
    if (!details.title) return [];
    const seed = await fetchSeed(id);
    const params = {
      // Vidy encodes the title once before serializing the query; buildQuery applies
      // the second URL-encoding layer used by the site's player.
      title: details.title,
      year: details.year,
      imdbId: details.imdbId,
    };

    const results = await Promise.all(SERVERS.map(async (server) => {
      try {
        return await fetchBackend(server, params, seed, id, type, s, ep);
      } catch (error) {
        console.warn("[Vidy] " + server + " backend failed: " + (error && error.message || error));
        return { streams: [], subtitles: [] };
      }
    }));

    const subtitles = [];
    const seenSubs = new Set();
    for (const result of results) {
      for (const sub of result.subtitles) {
        if (seenSubs.has(sub.language)) continue;
        seenSubs.add(sub.language);
        subtitles.push(sub);
      }
    }
    if (subtitles.length) {
      for (const result of results) {
        for (const stream of result.streams) stream.subtitles = subtitles;
      }
    }
    return results.reduce((all, result) => all.concat(result.streams), []);
  } catch (error) {
    console.error("[Vidy] " + (error && error.message || error));
    return [];
  }
}

module.exports = { getStreams };
