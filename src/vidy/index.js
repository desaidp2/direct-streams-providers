/**
 * Vidy provider for Stremio / Nuvio.
 *
 * Uses Vidy's wecollege API and its mvm1 seed-based payload codec. The codec is
 * shared with Movy because both services use the same encrypted payload format.
 */
const { decryptSources } = require("../movy/mvm1-byte-codecs");

const SITE = "https://vidy.st";
const API = "https://api.wecollege.net";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const API_HEADERS = {
  Accept: "*/*",
  "User-Agent": USER_AGENT,
  Origin: SITE,
  Referer: SITE + "/",
};
const STREAM_HEADERS = API_HEADERS;
const SERVERS = [
  "vegas", "reno", "oakland", "seattle", "phoenix", "atlanta",
  "portland", "austin", "dallas", "tampa", "orlando", "munich",
  "berlin", "paris", "delhi", "cancun",
];
const SERVER_CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 5000;
const MAX_SUBTITLES = 40;

function timeoutSignal(ms) {
  return typeof AbortSignal !== "undefined" && AbortSignal.timeout
    ? AbortSignal.timeout(ms)
    : undefined;
}

async function fetchText(url, timeoutMs = REQUEST_TIMEOUT_MS) {
  const options = { headers: API_HEADERS };
  const signal = timeoutSignal(timeoutMs);
  if (signal) options.signal = signal;
  const response = await fetch(url, options);
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.text();
}

// Match the site's two-stage form encoding: quote the title, then encode it as a query value.
function formEncode(value) {
  return encodeURIComponent(String(value == null ? "" : value))
    .replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, "+");
}

function subtitleRows(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const url = String(item.url || item.file || "").trim();
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    out.push({
      url,
      language: String(item.language || item.lang || "und").slice(0, 24),
      name: String(item.display || item.label || item.language || item.lang || "Subtitle").slice(0, 80),
      headers: STREAM_HEADERS,
    });
    if (out.length >= MAX_SUBTITLES) break;
  }
  return out;
}

function isDrm(item) {
  return item.drm === true ||
    /drm/i.test(String(item.type || "")) ||
    Object.prototype.hasOwnProperty.call(item, "keySystem");
}

function qualityLabel(value) {
  const raw = String(value || "").trim();
  return /^(2160|1080|720|480|360)p$/.test(raw) ? raw : "Auto";
}

function streamType(url) {
  if (/\.m3u8(?:$|[?#])/i.test(url)) return "m3u8";
  if (/\.(?:mp4|mkv)(?:$|[?#])/i.test(url)) return "video";
  return "unknown";
}

async function getSeed(tmdbId) {
  const text = await fetchText(API + "/seed?mediaId=" + encodeURIComponent(tmdbId));
  const data = JSON.parse(text);
  if (!data || typeof data.seed !== "string" || !data.seed) {
    throw new Error("Vidy seed response did not contain a seed");
  }
  return data.seed;
}

function buildSourcesUrl(server, target, seed) {
  const params = [
    "title=" + formEncode(encodeURIComponent(target.title)),
    "mediaType=" + target.mediaType,
    "year=" + (target.year == null ? "" : encodeURIComponent(String(target.year))),
    "tmdbId=" + encodeURIComponent(target.tmdbId),
    "imdbId=" + formEncode(target.imdbId || ""),
  ];
  if (target.mediaType === "tv") {
    params.push("seasonId=" + target.season);
    params.push("episodeId=" + target.episode);
  }
  params.push("enc=2", "seed=" + formEncode(seed));
  if (server === "munich") params.push("language=german");
  return API + "/" + server + "/sources?" + params.join("&");
}

async function resolveServer(server, target, seed) {
  try {
    const payload = await fetchText(buildSourcesUrl(server, target, seed));
    const decoded = JSON.parse(decryptSources(payload, seed, target.tmdbId));
    const sources = Array.isArray(decoded.sources) ? decoded.sources : [];
    const streams = [];
    for (const item of sources) {
      if (!item || typeof item !== "object" || isDrm(item)) continue;
      const url = String(item.url || "").trim();
      if (!/^https?:\/\//i.test(url)) continue;
      const claim = String(item.quality || "");
      if (server === "austin" && claim !== "English") continue;
      if (server === "delhi" && claim !== "Hindi") continue;
      const quality = qualityLabel(claim);
      streams.push({
        name: "Vidy[" + server[0].toUpperCase() + server.slice(1) + "]",
        title: (target.mediaType === "tv"
          ? "S" + String(target.season).padStart(2, "0") + "E" + String(target.episode).padStart(2, "0")
          : "Movie") + " - " + quality,
        url,
        quality,
        headers: STREAM_HEADERS,
        behaviorHints: { notWebReady: true, proxyHeaders: { request: STREAM_HEADERS } },
        _type: streamType(url),
      });
    }
    return { streams, subtitles: subtitleRows(decoded.subtitles) };
  } catch (error) {
    console.warn("[Vidy] " + server + " backend failed: " + (error.message || error));
    return { streams: [], subtitles: [] };
  }
}

async function getStreams(tmdbId, mediaType = "movie", season = 1, episode = 1, meta) {
  try {
    const id = String(tmdbId == null ? "" : tmdbId).trim();
    if (!/^\d+$/.test(id)) return [];
    const type = mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
    const title = meta && typeof meta.title === "string" ? meta.title.trim() : "";
    const imdbId = meta && typeof meta.imdbId === "string" ? meta.imdbId : "";
    const year = meta && meta.year != null ? Number(meta.year) : "";
    // The Stremio router normally supplies only a TMDB id. Vidy requires title/year/IMDb
    // fields too, so obtain them from the public TMDB page when no caller metadata is provided.
    let details = { title, imdbId, year };
    if (!details.title) details = await fetchTitleDetails(id, type);
    if (!details.title) return [];

    const target = {
      tmdbId: id,
      mediaType: type,
      title: details.title,
      imdbId: details.imdbId || "",
      year: details.year || "",
      season: Math.max(1, parseInt(season, 10) || 1),
      episode: Math.max(1, parseInt(episode, 10) || 1),
    };
    const seed = await getSeed(id);
    const allStreams = [];
    const allSubs = [];
    // Bounded fan-out avoids overwhelming the API while still checking all 16 backends.
    for (let i = 0; i < SERVERS.length; i += SERVER_CONCURRENCY) {
      const batch = await Promise.all(
        SERVERS.slice(i, i + SERVER_CONCURRENCY).map((server) => resolveServer(server, target, seed))
      );
      for (const result of batch) {
        allStreams.push(...result.streams);
        allSubs.push(...result.subtitles);
      }
    }
    const subtitles = [];
    const seenSubs = new Set();
    for (const sub of allSubs) {
      if (seenSubs.has(sub.url)) continue;
      seenSubs.add(sub.url);
      subtitles.push(sub);
      if (subtitles.length >= MAX_SUBTITLES) break;
    }
    return allStreams.map((stream) => {
      delete stream._type;
      stream.subtitles = subtitles;
      return stream;
    });
  } catch (error) {
    console.error("[Vidy] " + (error && error.message ? error.message : error));
    return [];
  }
}

async function fetchTitleDetails(tmdbId, mediaType) {
  // The add-on resolves IMDb IDs to TMDB IDs. Vidy's API still expects title/year/IMDb;
  // fetch the public TMDB title page and parse its embedded JSON metadata.
  try {
    const url = "https://www.themoviedb.org/" + (mediaType === "tv" ? "tv/" : "movie/") + encodeURIComponent(tmdbId);
    const response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      signal: timeoutSignal(4000),
    });
    if (!response.ok) return {};
    const html = await response.text();
    const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i);
    const title = ogTitle ? ogTitle[1].replace(/\s*\(\d{4}\)\s*$/, "").trim() : "";
    const yearMatch = html.match(/\b(19|20)\d{2}\b/);
    const imdbMatch = html.match(/\btt\d{7,10}\b/);
    return {
      title,
      year: yearMatch ? Number(yearMatch[0]) : "",
      imdbId: imdbMatch ? imdbMatch[0] : "",
    };
  } catch (_) {
    return {};
  }
}

module.exports = { getStreams };
