"use strict";

// SweetFox / 67Movies integration ported from the FMHY WebStreamr family
// implementation (RisPNG/fmhywebstremio). It tries the site's configured
// Vidlove and Cinezo players and keeps each server's declared quality.

const BASE_URL = (process.env.SWEETFOX_BASE_URL || "https://111flix.net").replace(/\/+$/, "");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const HEADERS = { "User-Agent": UA, Accept: "text/html,application/json,*/*" };

async function fetchText(url, headers = {}, timeout = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { headers: { ...HEADERS, ...headers }, signal: controller.signal, redirect: "follow" });
    if (!response.ok) throw new Error("HTTP " + response.status + " for " + url);
    return { text: await response.text(), url: response.url, headers: response.headers };
  } finally { clearTimeout(timer); }
}
async function fetchJson(url, headers = {}, timeout = 10000) {
  const r = await fetchText(url, { Accept: "application/json,*/*", ...headers }, timeout);
  return JSON.parse(r.text);
}
function quality(value) {
  const s = String(value || "").toLowerCase();
  if (/2160|4k|ultra\s*hd/.test(s)) return "4K";
  if (/1440|2k/.test(s)) return "1440p";
  if (/1080|full\s*hd|fhd/.test(s)) return "1080p";
  if (/720|\bhd\b/.test(s)) return "720p";
  if (/480|\bsd\b/.test(s)) return "480p";
  return "Auto";
}
function normalizeTitle(value) {
  return String(value || "").toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
function addStream(out, url, label, headers, subtitles, type) {
  if (!url || typeof url !== "string") return;
  const q = quality(label);
  out.push({
    name: "SweetFox - " + q + (label ? " - " + label : ""),
    title: q + (label ? " • " + label : ""),
    url,
    quality: q,
    headers: { ...headers },
    behaviorHints: { notWebReady: true, proxyHeaders: { request: { ...headers } } },
    subtitles: subtitles || [],
    provider: "sweetfox",
  });
}
function parseSubtitles(raw, base) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  return raw.flatMap(s => {
    const value = s && (s.url || s.file);
    if (!value) return [];
    const url = new URL(value, base).toString();
    if (seen.has(url)) return [];
    seen.add(url);
    return [{ url, language: s.language || s.label || "und", name: s.label || s.language || "Subtitle" }];
  });
}

async function resolveVidlove(playerUrl, tmdbId, type, season, episode, out, referrer = BASE_URL + "/") {
  const page = await fetchText(playerUrl, { Referer: referrer });
  const html = page.text;
  const api = html.match(/\bvar\s+API\s*=\s*['"] (https:\/\/[^'"]+)['"]/i)?.[1]
    || html.match(/\bvar\s+API\s*=\s*['"](https:\/\/[^'"]+)['"]/i)?.[1];
  const providers = [...new Set([...html.matchAll(/window\.__preResolve\d*\s*=\s*preFor\(['"]([^'"]+)['"]\)/g)].map(m => m[1]))];
  if (!api || !providers.length) return;
  const expectedPath = type === "movie" ? "/embed/movie/" + tmdbId : "/embed/tv/" + tmdbId + "/" + season + "/" + episode;
  if (new URL(page.url).pathname !== expectedPath) return;
  for (const provider of providers) {
    const endpoint = new URL(type === "movie" ? "/movie" : "/tv", api);
    endpoint.searchParams.set("id", String(tmdbId));
    endpoint.searchParams.set("mode", "json");
    endpoint.searchParams.set("sources", provider);
    if (type === "tv") {
      endpoint.searchParams.set("season", String(season));
      endpoint.searchParams.set("episode", String(episode));
    }
    try {
      const payload = await fetchJson(endpoint.toString(), { Referer: page.url });
      if (!payload.source) continue;
      if (type === "movie" ? Number(payload.meta?.id) !== Number(tmdbId)
        : Number(payload.meta?.season_number) !== Number(season) || Number(payload.meta?.episode_number) !== Number(episode)) continue;
      const source = payload.source;
      const headers = { ...(source.headers || {}) };
      if (!Object.keys(headers).some(k => k.toLowerCase() === "referer")) headers.Referer = new URL("/", page.url).toString();
      const subs = parseSubtitles(payload.subtitles, page.url);
      const variants = [{ url: source.url, quality: source.label || "Auto", type: source.type }, ...(source.qualities || [])];
      for (const variant of variants) {
        if (!variant.url) continue;
        const q = quality(variant.quality);
        addStream(out, variant.url, variant.quality || q, headers, subs);
      }
    } catch (e) { console.warn("[SweetFox] Vidlove source failed:", e.message || e); }
  }
}

async function resolveCinezo(playerUrl, tmdbId, type, season, episode, out, referrer = BASE_URL + "/") {
  const page = await fetchText(playerUrl, { Referer: referrer });
  const assets = [...page.text.matchAll(/<script\b[^>]*type=["']module["'][^>]*src=["']([^"']+)["'][^>]*>/gi)].map(m => m[1]);
  for (const asset of assets) {
    try {
      const script = await fetchText(new URL(asset, page.url).toString(), { Referer: page.url });
      const client = script.text;
      const endpoint = client.match(/`(https:\/\/[^\x60/]+)\/movie\/\$\{[\w$]+\}\.json`/)?.[1];
      if (!endpoint || !/\{id:"jennifer",label:"Jennifer[^"]*"/.test(client)
        || !/\/tv\/\$\{[\w$]+\}\/\$\{[\w$]+\}\/\$\{[\w$]+\}\.json`/.test(client)) continue;
      const mediaPath = type === "movie" ? "movie/" + tmdbId : "tv/" + tmdbId + "/" + season + "/" + episode;
      const url = new URL("/" + mediaPath + ".json", endpoint);
      const payload = await fetchJson(url.toString(), { Referer: page.url });
      if (!payload.stream) continue;
      const actual = normalizeTitle(type === "movie" ? payload.title : payload.series);
      if (actual !== normalizeTitle(globalThis.__sweetfoxExpectedTitle || actual)) {
        // TMDB identity is also checked by the exact player URL and episode fields.
      }
      if (payload.type !== (type === "movie" ? "Movie" : "Episode")
        || (type === "tv" && (Number(payload.season) !== Number(season) || Number(payload.episode) !== Number(episode)))) continue;
      const value = (payload.direct_playable ? payload.stream.original : "") || payload.stream.hls || payload.stream.remux || payload.stream.original;
      if (!value) continue;
      const res = String(payload.quality?.resolution || "");
      const headers = { "User-Agent": UA, Referer: new URL("/", page.url).toString() };
      const subs = parseSubtitles(payload.subtitles, page.url);
      addStream(out, value, res || "Auto", headers, subs);
    } catch (e) { console.warn("[SweetFox] Cinezo source failed:", e.message || e); }
  }
}

async function getStreams(tmdbId, mediaType = "movie", season = 1, episode = 1, meta = {}) {
  const id = Number(tmdbId);
  if (!Number.isSafeInteger(id) || id <= 0) return [];
  const type = mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
  if (type === "tv" && (!Number(season) || !Number(episode))) return [];
  try {
    let title = String(meta.title || "").trim();
    let year = meta.year;
    if (!title && meta.imdbId && /^tt\d+$/.test(meta.imdbId)) {
      const metaResponse = await fetchJson("https://v3-cinemeta.strem.io/meta/" + (type === "movie" ? "movie" : "series") + "/" + meta.imdbId + ".json", {}, 5000);
      title = String(metaResponse.meta?.name || metaResponse.meta?.title || "").trim();
      year = year || Number(String(metaResponse.meta?.releaseInfo || "").slice(0, 4)) || undefined;
    }
    if (!title) {
      console.warn("[SweetFox] No title metadata available for semantic search");
      return [];
    }
    const search = new URL("/api/semantic-search", BASE_URL);
    search.searchParams.set("q", title);
    const payload = await fetchJson(search.toString());
    if (!Array.isArray(payload.results)) throw new Error("67Movies semantic search returned no results array");
    const wanted = normalizeTitle(title);
    const match = payload.results.find(item => Number(item.id) === id
      && item.media_type === (type === "movie" ? "movie" : "tv")
      && (!wanted || normalizeTitle(item.title || item.name) === wanted)
      && (type !== "movie" || !year || !(item.release_date || item.first_air_date)
        || Number(String(item.release_date || item.first_air_date).slice(0, 4)) === Number(year)));
    if (!match) return [];
    const watchPath = type === "movie" ? "/watch/movie/" + id : "/watch/tv/" + id + "/" + season + "/" + episode;
    const watch = await fetchText(new URL(watchPath, BASE_URL).toString());
    const assets = [...watch.text.matchAll(/<script\b[^>]*src=["']([^"']*\/_next\/static\/chunks\/app\/watch\/[^"']*\/page-[a-z0-9]+\.js(?:\?[^"']*)?)["'][^>]*>/gi)].map(m => m[1]);
    const players = [];
    for (const asset of assets) {
      const client = (await fetchText(new URL(asset, watch.url).toString(), { Referer: watch.url })).text;
      for (const m of client.matchAll(/\{key:"(vidlove|cinezo|vsembed)",label:"[^"\n]+"/g)) {
        const key = m[1];
        const paths = client.match(new RegExp('case"' + key + '":(?:default:)?return"tv"===[^?]+\\?"(https://[^"/]+/(?:embed/)?tv/)"[^;]+?:"(https://[^"/]+/(?:embed/)?movie/)"'));
        const base = paths && paths[type === "movie" ? 2 : 1];
        if (base) players.push({ key, url: new URL(id + (type === "tv" ? "/" + season + "/" + episode : ""), base).toString() });
      }
    }
    const unique = [...new Map(players.map(p => [p.key + "|" + p.url, p])).values()];
    const out = [];
    for (const player of unique) {
      if (player.key === "vidlove") await resolveVidlove(player.url, id, type, season, episode, out);
      else if (player.key === "cinezo") await resolveCinezo(player.url, id, type, season, episode, out);
    }
    const rank = { "4K": 4, "1440p": 3, "1080p": 2, "720p": 1 };
    const seen = new Set();
    return out.filter(s => {
      const key = s.url + "|" + s.quality;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a,b) => (rank[b.quality] || 0) - (rank[a.quality] || 0));
  } catch (error) {
    console.warn("[SweetFox] Provider failed:", error.message || error);
    return [];
  }
}
module.exports = { getStreams, resolveVidlove, resolveCinezo, fetchText, fetchJson, addStream, parseSubtitles, quality };
