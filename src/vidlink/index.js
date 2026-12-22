/**
 * VidLink provider adapted from Doom-addon-v1/providers/vidlink.js.
 *
 * Calls VidLink directly (TMDB ID encryption -> VidLink API), rather than
 * routing through the 7Movies provider. Returns every direct quality and
 * expands HLS master playlists into individual quality variants.
 */
"use strict";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";
const API = "https://vidlink.pro/api/b";
const ENC_API = "https://enc-dec.app/api/enc-vidlink";
const HEADERS = {
  "User-Agent": UA,
  Accept: "application/json,*/*",
  "Accept-Language": "en-US,en;q=0.5",
  Referer: "https://vidlink.pro/",
  Origin: "https://vidlink.pro",
};

async function request(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { headers: HEADERS, signal: controller.signal });
    if (!response.ok) throw new Error("HTTP " + response.status);
    return response;
  } finally {
    clearTimeout(timer);
  }
}

function qualityFrom(value) {
  const s = String(value || "").toLowerCase();
  if (/2160|4k/.test(s)) return "4K";
  if (/1440|2k/.test(s)) return "1440p";
  if (/1080|fhd/.test(s)) return "1080p";
  if (/720|\bhd\b/.test(s)) return "720p";
  if (/480|\bsd\b/.test(s)) return "480p";
  if (/360/.test(s)) return "360p";
  if (/240/.test(s)) return "240p";
  return "Auto";
}

function absoluteUrl(value, base) {
  try { return new URL(value, base).toString(); } catch (_) { return value; }
}

function parsePlaylist(text, baseUrl) {
  const lines = String(text || "").split(/\r?\n/).map((x) => x.trim());
  const out = [];
  let pending = "";
  for (const line of lines) {
    if (line.startsWith("#EXT-X-STREAM-INF:")) pending = line;
    else if (pending && line && !line.startsWith("#")) {
      const match = pending.match(/RESOLUTION=(\d+x\d+)/i);
      const resolution = match ? match[1] : "";
      out.push({ quality: qualityFrom(resolution), url: absoluteUrl(line, baseUrl) });
      pending = "";
    }
  }
  return out;
}

function collectSubtitles(data) {
  const raw = data.subtitles || (data.stream && data.stream.subtitles) ||
    data.captions || (data.stream && data.stream.captions) || [];
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  return raw.filter((s) => s && s.url && !seen.has(s.url) && seen.add(s.url)).map((s) => ({
    url: s.url,
    language: s.language || s.lang || s.label || "Unknown",
    name: s.name || s.label || s.language || s.lang || "Unknown",
    headers: HEADERS,
  }));
}

function extractStreams(data, title) {
  const subtitles = collectSubtitles(data);
  const streams = [];
  const add = (url, quality, name) => {
    if (!url || typeof url !== "string") return;
    streams.push({
      name: "VidLink - " + (quality || "Auto") + (name ? " - " + name : ""),
      title,
      url,
      quality: quality || "Auto",
      size: "Unknown",
      headers: HEADERS,
      provider: "vidlink",
      subtitles,
    });
  };

  const stream = data && data.stream;
  if (stream && stream.qualities && typeof stream.qualities === "object") {
    for (const [key, value] of Object.entries(stream.qualities)) {
      if (value && value.url) add(value.url, qualityFrom(key));
    }
  }
  if (stream && stream.playlist) {
    streams.push({ _playlist: true, url: stream.playlist, title, subtitles });
  }
  if (!streams.length && data && data.url) add(data.url, qualityFrom(data.quality || data.resolution));
  if (!streams.length && Array.isArray(data && data.streams)) {
    data.streams.forEach((s, i) => s && add(s.url, qualityFrom(s.quality || s.resolution || s.name), "Stream " + (i + 1)));
  }
  if (!streams.length && Array.isArray(data && data.links)) {
    data.links.forEach((s, i) => s && add(s.url, qualityFrom(s.quality || s.resolution || s.name), "Link " + (i + 1)));
  }
  return streams;
}

async function getStreams(tmdbId, mediaType = "movie", season = null, episode = null) {
  const id = String(tmdbId || "").trim();
  if (!/^\d+$/.test(id)) return [];
  try {
    const encResponse = await request(ENC_API + "?text=" + encodeURIComponent(id));
    const encData = await encResponse.json();
    if (!encData || !encData.result) throw new Error("VidLink ID encryption failed");

    const isTv = mediaType === "tv" || mediaType === "series";
    const route = isTv && season && episode
      ? "/tv/" + encData.result + "/" + Number(season) + "/" + Number(episode)
      : "/movie/" + encData.result;
    const response = await request(API + route);
    const data = await response.json();

    let title = isTv
      ? "S" + String(season || 1).padStart(2, "0") + "E" + String(episode || 1).padStart(2, "0")
      : "VidLink";
    const streams = extractStreams(data, title);
    const direct = streams.filter((s) => !s._playlist);
    const playlists = streams.filter((s) => s._playlist);

    const expanded = await Promise.all(playlists.map(async (p) => {
      try {
        const playlistResponse = await request(p.url);
        const variants = parsePlaylist(await playlistResponse.text(), p.url);
        if (!variants.length) return [{
          name: "VidLink - Auto", title: p.title, url: p.url, quality: "Auto",
          size: "Unknown", headers: HEADERS, provider: "vidlink", subtitles: p.subtitles,
        }];
        return variants.map((v) => ({
          name: "VidLink - " + v.quality,
          title: p.title,
          url: v.url,
          quality: v.quality,
          size: "Unknown",
          headers: HEADERS,
          provider: "vidlink",
          subtitles: p.subtitles,
        }));
      } catch (_) {
        return [{
          name: "VidLink - Auto", title: p.title, url: p.url, quality: "Auto",
          size: "Unknown", headers: HEADERS, provider: "vidlink", subtitles: p.subtitles,
        }];
      }
    }));

    const all = direct.concat(...expanded);
    const rank = { "4K": 7, "1440p": 6, "1080p": 5, "720p": 4, "480p": 3, "360p": 2, "240p": 1, Auto: 0 };
    all.sort((a, b) => (rank[b.quality] || 0) - (rank[a.quality] || 0));
    return all;
  } catch (error) {
    console.error("[VidLink] Provider failed:", error && error.message ? error.message : error);
    return [];
  }
}

module.exports = { getStreams };
