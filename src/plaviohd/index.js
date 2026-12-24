"use strict";

// PlavioHD bridge for the requested Movies4u, MoviesDrive and MoviesHunt sources.
// PlavioHD's own Stremio addon performs source extraction; this adapter forwards
// its direct stream rows and preserves release metadata, URLs and request headers.
const BASE = "https://hd.plavio.site";
const SOURCES = ["Movies4u", "MoviesDrive", "MoviesHunt"];
const QUALITIES = [2160, 1080, 720, 480, 360];
const TOKEN_JSON = JSON.stringify({ providers: SOURCES, qset: QUALITIES });
const TOKEN = Buffer.from(TOKEN_JSON, "utf8").toString("base64url");
const ADDON_BASE = BASE + "/c/" + TOKEN;
const TIMEOUT_MS = 48000;

function getQuality(row) {
  const text = [row && row.name, row && row.title, row && row.description,
    row && row.behaviorHints && row.behaviorHints.filename].filter(Boolean).join(" ");
  const match = text.match(/\b(2160p|4k|1440p|1080p|720p|480p|360p)\b/i);
  if (!match) return "Auto";
  return /^4k$/i.test(match[1]) ? "2160p" : match[1].toLowerCase();
}

async function getStreams(tmdbId, mediaType, season, episode, imdbId) {
  const type = mediaType === "tv" || mediaType === "series" ? "series" : "movie";
  const baseId = /^tt\d{1,10}$/.test(String(imdbId || "")) ? String(imdbId) : "tmdb:" + String(tmdbId || "");
  if (!tmdbId || (type === "series" && (!Number.isFinite(Number(season)) || !Number.isFinite(Number(episode))))) return [];
  const id = type === "series" ? baseId + ":" + Math.max(1, Number(season)) + ":" + Math.max(1, Number(episode)) : baseId;
  const url = ADDON_BASE + "/stream/" + type + "/" + encodeURIComponent(id) + ".json";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0", "Accept": "application/json" },
      signal: controller.signal
    });
    if (!response.ok) {
      console.warn("[PlavioHD] Stream endpoint returned HTTP " + response.status);
      return [];
    }
    const payload = await response.json();
    const rows = Array.isArray(payload) ? payload : Array.isArray(payload && payload.streams) ? payload.streams : [];
    const output = [];
    const seen = new Set();
    for (const row of rows) {
      if (!row || typeof row.url !== "string" || !/^https?:\/\//i.test(row.url) || seen.has(row.url)) continue;
      seen.add(row.url);
      const hints = row.behaviorHints || {};
      const headers = hints.proxyHeaders && hints.proxyHeaders.request || {};
      const raw = [row.name, row.title, row.description, hints.filename].filter(Boolean).join(" ");
      const source = SOURCES.find((name) => new RegExp("(^|[^A-Za-z0-9])" + name + "([^A-Za-z0-9]|$)", "i").test(raw)) || "PlavioHD";
      const quality = getQuality(row);
      output.push({
        name: "PlavioHD • " + source,
        title: String(row.title || row.description || row.name || (source + " • " + quality)),
        url: row.url,
        quality,
        headers,
        ...(row.subtitles ? { subtitles: row.subtitles } : {}),
        behaviorHints: {
          ...hints,
          notWebReady: hints.notWebReady !== false,
          proxyHeaders: { ...(hints.proxyHeaders || {}), request: headers }
        }
      });
    }
    console.log("[PlavioHD] Returned " + output.length + " stream(s) from selected sources.");
    return output;
  } catch (error) {
    console.warn("[PlavioHD] Request failed: " + (error && error.name === "AbortError" ? "request timed out" : String(error && error.message || error)));
    return [];
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { getStreams };
