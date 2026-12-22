// RiveStream provider for the isolated 4K Lab.
// API flow documented by public community clients; this adapter is an independent implementation.
// Upstream API: https://scrapper.rivestream.app/api/providers and /api/provider
"use strict";

const API = "https://scrapper.rivestream.app";
const SITE = "https://www.rivestream.app";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const HEADERS = {
  "User-Agent": UA,
  "Referer": SITE + "/",
  "Origin": SITE,
  "Accept": "application/json, text/plain, */*"
};
const FALLBACK_PROVIDERS = [
  "apex", "pulse", "solstice", "quasar", "primevids", "flowcast",
  "citadel", "guru", "asiacloud", "horizon", "hindicast"
];

async function jsonRequest(url, timeoutMs) {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs || 6000) : null;
  try {
    const response = await fetch(url, { headers: HEADERS, signal: controller ? controller.signal : undefined });
    if (!response.ok) return null;
    return await response.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function getStreams(tmdbId, mediaType, season, episode) {
  const id = String(tmdbId || "").trim();
  const type = mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
  if (!/^\d{1,9}$/.test(id)) return [];
  try {
    let providers = FALLBACK_PROVIDERS;
    const discovered = await jsonRequest(API + "/api/providers", 3000).catch(() => null);
    if (discovered) {
      const rows = Array.isArray(discovered) ? discovered : discovered.data;
      if (Array.isArray(rows) && rows.length) providers = rows.map((v) => typeof v === "string" ? v : String(v.id || v.name || "")).filter(Boolean);
    }
    const s = Math.max(1, Number(season) || 1);
    const e = Math.max(1, Number(episode) || 1);
    const cb = String(Math.floor(Date.now() / 3000000));
    const results = await Promise.all(providers.map(async (provider) => {
      try {
        const query = new URLSearchParams({ provider, id });
        if (type === "tv") { query.set("season", String(s)); query.set("episode", String(e)); }
        if (provider === "primevids" || provider === "citadel") query.set("cb", cb);
        const data = await jsonRequest(API + "/api/provider?" + query.toString(), 6000);
        const sources = data && data.data && Array.isArray(data.data.sources) ? data.data.sources : [];
        return sources.map((src) => {
          const url = String(src && src.url || "").trim();
          if (!/^https?:\/\//i.test(url)) return null;
          const quality = String(src.quality || "Auto");
          const source = String(src.source || provider);
          const format = String(src.format || "HLS").toUpperCase();
          const size = src.size ? " • " + String(src.size) : "";
          return {
            name: "RiveStream - " + source,
            title: source + " • " + quality + " • " + format + size,
            url,
            quality,
            headers: HEADERS,
            behaviorHints: { notWebReady: true, proxyHeaders: { request: HEADERS } }
          };
        }).filter(Boolean);
      } catch (_) { return []; }
    }));
    const seen = new Set();
    return results.flat().filter((stream) => {
      if (seen.has(stream.url)) return false;
      seen.add(stream.url);
      return true;
    });
  } catch (error) {
    console.warn("[RiveStream] " + (error && error.message ? error.message : error));
    return [];
  }
}

module.exports = { getStreams };
