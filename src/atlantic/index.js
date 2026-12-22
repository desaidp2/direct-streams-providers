"use strict";

// Atlantic provider adapter based on the FMHY Atlantic-family resolver contract.
// It checks the TMDB catalog identity first, then queries every configured resolver.
const BASE = (process.env.ATLANTIC_BASE_URL || "https://atlantic.st").replace(/\/+$/, "");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const CATALOG = "https://db.hls.lol/3";
const RESOLVERS = [
  { name: "Vidbox", url: (_m, q) => "https://stream.hls.lol/vidbox?" + q, pick: p => p.sources?.Vidbox?.type === "hls" ? p.sources.Vidbox.url : "" },
  { name: "Play4U", url: (_m, q) => "https://stream.hls.lol/play4u?" + q, pick: p => p.url || "" },
  { name: "Q62", url: (_m, q) => "https://stream.hls.lol/q62?" + q, pick: p => p.releases?.[0]?.master || "" },
  { name: "Shegu", url: m => "https://shegu.hls.lol/resolve/" + (m.type === "movie" ? "movie/" + m.tmdbId : "tv/" + m.season + "/" + m.episode + "/" + m.tmdbId), pick: p => p.found ? p.url : "" },
  { name: "Vixsrc", url: (_m, q) => "https://it.hls.lol/resolve?" + q, pick: p => p.sources?.Vixsrc?.type === "hls" ? p.sources.Vixsrc.url : "" },
  { name: "Dizipal", url: (m, q) => "https://pal.hls.lol/resolve?" + q + "&" + new URLSearchParams({ title: m.title || "", ...(m.year ? { year: String(m.year) } : {}) }), pick: p => p.sources?.Dizipal?.type === "hls" ? p.sources.Dizipal.url : "" },
];
const norm = value => String(value || "").toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

async function getJson(url, headers, timeout = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json,*/*", Origin: BASE, Referer: BASE + "/", ...(headers || {}) }, signal: controller.signal, redirect: "follow" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    return await response.json();
  } finally { clearTimeout(timer); }
}

async function getStreams(tmdbId, type = "movie", season = 1, episode = 1, opts = {}) {
  if (!tmdbId) return [];
  const media = { tmdbId: Number(tmdbId), type: type === "tv" || type === "series" ? "tv" : "movie", season: Number(season || 1), episode: Number(episode || 1) };
  if (!Number.isSafeInteger(media.tmdbId) || media.tmdbId <= 0) return [];
  const headers = { Origin: BASE, Referer: BASE + "/" };
  try {
    const imdbId = opts && opts.imdbId;
    let expectedTitle = "";
    let expectedYear = 0;
    if (/^tt\d{1,10}$/.test(imdbId || "")) {
      const meta = await getJson("https://cinemeta-live.strem.io/meta/" + (media.type === "tv" ? "series" : "movie") + "/" + imdbId + ".json", {}, 7000);
      expectedTitle = meta && meta.meta && (meta.meta.name || meta.meta.title) || "";
      expectedYear = Number(String(meta && meta.meta && meta.meta.year || "").slice(0, 4)) || 0;
    }
    const catalogPath = media.type === "movie" ? "/movie/" + media.tmdbId : "/tv/" + media.tmdbId;
    const entry = await getJson(CATALOG + catalogPath + "?language=en", headers, 9000);
    const actualTitle = entry.title || entry.name;
    if (!actualTitle || (expectedTitle && norm(actualTitle) !== norm(expectedTitle))) return [];
    if (media.type === "movie" && expectedYear && entry.release_date && entry.release_date.slice(0, 4) !== String(expectedYear)) return [];
    if (media.type === "tv") {
      const seasonData = await getJson(CATALOG + "/tv/" + media.tmdbId + "/season/" + media.season + "?language=en", headers, 9000);
      if (!Array.isArray(seasonData.episodes) || !seasonData.episodes.some(ep => Number(ep.episode_number) === media.episode)) return [];
    }
    const query = new URLSearchParams({ tmdbId: String(media.tmdbId), type: media.type, ...(media.type === "tv" ? { seasonId: String(media.season), episodeId: String(media.episode) } : {}) });
    const results = await Promise.allSettled(RESOLVERS.map(async resolver => {
      const payload = await getJson(resolver.url(media, query), headers, 15000);
      const streamUrl = resolver.pick(payload || {});
      if (!streamUrl) return null;
      let parsed;
      try { parsed = new URL(streamUrl); } catch { return null; }
      if (parsed.protocol !== "https:") return null;
      return { resolver: resolver.name, url: parsed.toString() };
    }));
    const seen = new Set();
    return results.flatMap(result => {
      if (result.status !== "fulfilled" || !result.value || seen.has(result.value.url)) return [];
      seen.add(result.value.url);
      const headersForStream = { ...headers };
      return [{
        name: "Atlantic - " + result.value.resolver,
        title: result.value.resolver + " • HLS",
        url: result.value.url,
        quality: "Auto",
        headers: headersForStream,
        behaviorHints: { notWebReady: true, proxyHeaders: { request: headersForStream } },
        subtitles: [],
        provider: "atlantic",
      }];
    });
  } catch (error) {
    console.warn("[Atlantic] Provider failed:", error && error.message || error);
    return [];
  }
}

module.exports = { getStreams };
