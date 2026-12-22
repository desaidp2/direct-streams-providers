// Independent FrameXTV adapter for the 4K Lab.
// Endpoint shape and request headers are based on publicly documented community integrations;
// this file is independently written and does not copy their implementation.
"use strict";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
const BASES = [
  { api: "https://api.framextv.app", site: "https://framextv.app" },
  { api: "https://edge1.framextv.fun", site: "https://framextv.fun" }
];

async function requestJson(url, site, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 10000);
  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent": UA,
        "Accept": "application/json",
        "Origin": site,
        "Referer": site + "/"
      },
      signal: controller.signal
    });
    if (!response.ok) return null;
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function getProviderIds(base) {
  const data = await requestJson(base.api + "/api/providers", base.site, 7000);
  if (data && Array.isArray(data.providers)) {
    const ids = data.providers
      .filter((p) => p && (!p.status || p.status === "available") && p.id)
      .map((p) => String(p.id));
    if (ids.length) return ids;
  }
  return [];
}

async function getStreams(tmdbId, mediaType, season, episode) {
  const id = String(tmdbId || "").trim();
  if (!/^\d{1,9}$/.test(id)) return [];
  const type = mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
  const s = Math.max(1, Number(season) || 1);
  const e = Math.max(1, Number(episode) || 1);

  for (const base of BASES) {
    try {
      const providers = await getProviderIds(base);
      if (!providers.length) continue;
      const results = await Promise.all(providers.map(async (provider) => {
        try {
          const query = new URLSearchParams({ type, id, provider });
          if (type === "tv") {
            query.set("season", String(s));
            query.set("episode", String(e));
          }
          const data = await requestJson(base.api + "/api/stream?" + query.toString(), base.site, 12000);
          if (!data || data.success !== true || !Array.isArray(data.sources)) return [];
          const subtitles = Array.isArray(data.subtitles) ? data.subtitles
            .filter((sub) => sub && /^https?:\/\//i.test(String(sub.url || "")))
            .map((sub) => ({
              url: String(sub.url),
              language: String(sub.language || sub.lang || "Unknown"),
              name: String(sub.label || sub.language || sub.lang || "Subtitle")
            })) : [];
          return data.sources.map((source) => {
            const url = String(source && source.url || "").trim();
            if (!/^https?:\/\//i.test(url) || /bumper\.m3u8/i.test(url)) return null;
            const quality = String(source.quality || "Auto");
            const server = String(source.server || data.provider || provider);
            const format = String(source.type || (/\.m3u8(?:\?|$)/i.test(url) ? "HLS" : "MP4")).toUpperCase();
            const headers = { "User-Agent": UA, "Referer": base.site + "/", "Origin": base.site };
            return {
              name: "FrameXTV - " + server,
              title: server + " • " + quality + " • " + format,
              url,
              quality,
              headers,
              subtitles,
              behaviorHints: { notWebReady: true, proxyHeaders: { request: headers } }
            };
          }).filter(Boolean);
        } catch (_) {
          return [];
        }
      }));
      const seen = new Set();
      const streams = results.flat().filter((stream) => {
        if (seen.has(stream.url)) return false;
        seen.add(stream.url);
        return true;
      });
      if (streams.length) return streams;
    } catch (error) {
      console.warn("[FrameXTV] " + (error && error.message ? error.message : error));
    }
  }
  return [];
}

module.exports = { getStreams };
