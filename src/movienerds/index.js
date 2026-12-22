"use strict";

// MovieNerds FMHY source-family port. It reads the current app-declared stream API,
// checks the returned media identity, and keeps every direct HLS source.
const BASE = (process.env.MOVIENERDS_BASE_URL || "https://movienerds.site").replace(/\/+$/, "");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const HEADERS = { "User-Agent": UA, Accept: "text/html,application/json,*/*", Referer: BASE + "/" };
const cache = new Map();

async function request(url, headers = {}, timeout = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { headers: { ...HEADERS, ...headers }, signal: controller.signal, redirect: "follow" });
    if (!response.ok) throw new Error("HTTP " + response.status + " for " + url);
    return { text: await response.text(), url: response.url };
  } finally { clearTimeout(timer); }
}
function norm(value) { return String(value || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim(); }
function quality(value) {
  const s = String(value || "").toLowerCase();
  if (/2160|4k|uhd/.test(s)) return "4K";
  if (/1440|2k/.test(s)) return "1440p";
  if (/1080|fhd|full.?hd/.test(s)) return "1080p";
  if (/720|\bhd\b/.test(s)) return "720p";
  return "Auto";
}
async function metadata(imdbId, type) {
  if (!/^tt\d{1,10}$/.test(imdbId || "")) return null;
  const kind = type === "tv" ? "series" : "movie";
  const key = kind + ":" + imdbId;
  if (cache.has(key)) return cache.get(key);
  const data = await request("https://cinemeta-live.strem.io/meta/" + kind + "/" + imdbId + ".json", {}, 8000);
  const parsed = JSON.parse(data.text).meta;
  if (!parsed || !parsed.name) return null;
  const year = Number(String(parsed.year || "").slice(0,4)) || undefined;
  const result = { title: parsed.name, year };
  cache.set(key, result);
  return result;
}
async function getStreams(tmdbId, type = "movie", season = 1, episode = 1, opts = {}) {
  const mediaType = type === "tv" || type === "series" ? "tv" : "movie";
  const imdbId = opts && opts.imdbId;
  if (!tmdbId || !/^tt\d{1,10}$/.test(imdbId || "")) return [];
  try {
    const meta = await metadata(imdbId, mediaType);
    if (!meta) return [];
    const home = await request(BASE + "/");
    const assetMatch = home.text.match(/<script[^>]+type=["']module["'][^>]+src=["']([^"']+)["']/i)
      || home.text.match(/<script[^>]+src=["']([^"']+\.js)["'][^>]*>/i);
    if (!assetMatch) throw new Error("MovieNerds app asset not found");
    const asset = await request(new URL(assetMatch[1], home.url).toString(), { Referer: home.url }, 10000);
    const config = asset.text.match(/[\w$]+=`(https:\/\/[^\x60]+)`,[\w$]+={Accept:`application\/json`,"x-client-app":`([^\x60]+)`,"x-app-key":`([^\x60]+)`}/);
    if (!config || !asset.text.includes("/api/stream?")) throw new Error("MovieNerds stream API config not found");
    const apiBase = new URL(config[1]);
    const endpoint = new URL("/api/stream", apiBase);
    endpoint.searchParams.set("tmdbId", String(tmdbId));
    endpoint.searchParams.set("type", mediaType);
    endpoint.searchParams.set("lang", "en");
    endpoint.searchParams.set("title", meta.title);
    if (meta.year) endpoint.searchParams.set("year", String(meta.year));
    endpoint.searchParams.set("imdbId", imdbId);
    if (mediaType === "tv") {
      endpoint.searchParams.set("season", String(season || 1));
      endpoint.searchParams.set("episode", String(episode || 1));
    }
    const raw = await request(endpoint.toString(), { Accept: "application/json", "x-client-app": config[2], "x-app-key": config[3], Referer: home.url }, 18000);
    const payload = JSON.parse(raw.text);
    if (payload.success !== true || !Array.isArray(payload.sources)) return [];
    if (Number(payload.tmdbId) !== Number(tmdbId) || payload.type !== mediaType || norm(payload.title) !== norm(meta.title)) return [];
    if (mediaType === "movie" ? (meta.year && Number(payload.year) !== meta.year) : Number(payload.season) !== Number(season || 1) || Number(payload.episode) !== Number(episode || 1)) return [];
    const subtitles = (payload.subtitles || []).filter(s => s && s.url).map(s => ({
      url: new URL(s.url, apiBase).toString(), language: s.language || s.label || "und", name: s.label || s.language || "Subtitle",
    }));
    const seen = new Set();
    return payload.sources.flatMap(source => {
      if (!source || source.type !== "hls" || source.isDirect === false || !source.url || !/^https?:\/\//i.test(source.url)) return [];
      if (/unavailable|dummy|trailer|promo/i.test(source.url) || seen.has(source.url)) return [];
      seen.add(source.url);
      const q = quality(source.quality);
      const height = Number(String(source.quality || "").match(/(\d{3,4})p?/i)?.[1]) || undefined;
      const headers = { Referer: home.url };
      return [{
        name: "MovieNerds",
        title: q + (source.quality ? " • " + source.quality : "") + (source.language ? " • " + source.language : ""),
        url: source.url,
        quality: q,
        headers,
        behaviorHints: { notWebReady: true, proxyHeaders: { request: headers } },
        subtitles,
        provider: "movienerds",
        ...(height ? { resolution: height } : {}),
      }];
    });
  } catch (error) {
    console.warn("[MovieNerds] Provider failed:", error && error.message || error);
    return [];
  }
}
module.exports = { getStreams };
