// Dexter provider adapter for the isolated 4K Lab.
// Uses Dexter's TMDB-keyed master-playlist endpoint. Quality is read from
// the actual HLS variant playlist; no 4K label is inferred from the provider name.
"use strict";

const BASE = "https://dexter.pw";
const UA = "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const HEADERS = { "User-Agent": UA, "Referer": BASE + "/", "Origin": BASE };

function absoluteUrl(path, base) {
  if (/^https?:\/\//i.test(path)) return path;
  const origin = String(base || BASE).split("/").slice(0, 3).join("/");
  return origin + (path.startsWith("/") ? path : "/" + path);
}

function parseMaster(text, base) {
  const lines = String(text || "").split(/\r?\n/);
  const streams = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("#EXT-X-STREAM-INF")) continue;
    const next = (lines[i + 1] || "").trim();
    if (!next || next.startsWith("#")) continue;
    const match = line.match(/RESOLUTION=(\d+)x(\d+)/i);
    if (!match) continue;
    const width = Number(match[1]), height = Number(match[2]);
    const quality = width >= 3840 || height >= 2160 ? "2160p"
      : width >= 1920 || height >= 1080 ? "1080p" : "";
    if (!quality) continue;
    streams.push({ url: absoluteUrl(next, base), quality, rank: quality === "2160p" ? 2 : 1 });
  }
  return streams;
}

async function fetchServer(server, id, type, season, episode) {
  let url = BASE + "/api/s/" + server + "/" + type + "/" + encodeURIComponent(id);
  if (type === "tv") url += "/" + season + "/" + episode;
  url += "?v=3";
  try {
    const response = await fetch(url, { headers: HEADERS });
    if (!response.ok) return [];
    const text = await response.text();
    if (!text.includes("#EXTM3U")) return [];
    return parseMaster(text, response.url || url);
  } catch (_) {
    return [];
  }
}

async function getStreams(tmdbId, mediaType, season, episode) {
  const id = String(tmdbId || "").trim();
  const type = mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
  if (!/^\d{1,9}$/.test(id)) return [];
  if (type === "tv" && (!season || !episode)) return [];
  const servers = [21, 1, 2, 3, 4, 5];
  const results = await Promise.all(servers.map((server) =>
    fetchServer(server, id, type, Math.max(1, Number(season) || 1), Math.max(1, Number(episode) || 1))
  ));
  // Preserve all distinct quality variants from the first server that supplies
  // a valid master playlist, sorted by the resolution read from that playlist.
  const found = results.find((list) => list.length) || [];
  const seen = new Set();
  return found.sort((a, b) => b.rank - a.rank).filter((item) => {
    if (seen.has(item.url)) return false;
    seen.add(item.url);
    return true;
  }).map((item) => ({
    name: "Dexter",
    title: "Dexter • " + item.quality,
    quality: item.quality,
    url: item.url,
    headers: HEADERS,
    behaviorHints: { notWebReady: true, proxyHeaders: { request: HEADERS } }
  }));
}

module.exports = { getStreams };
