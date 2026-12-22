"use strict";
const BASE = (process.env.ARROWTV_BASE_URL || "https://arrowtv.net").replace(/\/+$/, "");
const { resolveVidlove, resolveCinezo, fetchText, fetchJson } = require("../sweetfox/index");
const norm = value => String(value || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const strip = value => String(value || "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();


async function resolveVidbolt(playerUrl, tmdbId, type, season, episode, title, year, out) {
  try {
    const page = await fetchText(playerUrl, { Referer: BASE + "/" });
    const inline = [...page.text.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]).find(s => s.includes("window.__VB__="));
    const configMatch = inline && inline.match(/window\.__VB__=(\{[^\n]+?\});var q="([^"]+)"/);
    const endpointPath = inline && inline.match(/window\.__vbStream=fetch\('([^']+)'\+q\)/)?.[1];
    if (!configMatch || !endpointPath || !endpointPath.endsWith("?")) return;
    let config;
    try { config = JSON.parse(configMatch[1]); } catch { return; }
    const kind = type === "movie" ? "movie" : "tv";
    if (config.title?.type !== kind || String(config.title.id) !== String(tmdbId) || norm(config.name) !== norm(title)) return;
    if (type === "movie" && year && config.sub && String(config.sub) !== String(year)) return;
    if (type === "tv" && (String(config.title.season) !== String(season) || String(config.title.episode) !== String(episode))) return;
    const endpoint = new URL(endpointPath + configMatch[2], page.url);
    if (endpoint.searchParams.get("type") !== kind || endpoint.searchParams.get("id") !== String(tmdbId)) return;
    if (type === "tv" && (endpoint.searchParams.get("season") !== String(season) || endpoint.searchParams.get("episode") !== String(episode))) return;
    const servers = [...new Set((config.servers || []).map(s => s && s.id).filter(Boolean))];
    const results = await Promise.allSettled(servers.map(async server => {
      const selected = new URL(endpoint);
      selected.searchParams.set("only", server);
      const payload = await fetchJson(selected.toString(), { Referer: page.url });
      if (!payload.stream || payload.stream.server !== server || !Array.isArray(payload.stream.sources)) return [];
      const subtitles = parseSubtitles(payload.subtitles, page.url);
      return payload.stream.sources.flatMap(source => {
        if (!source.url || !["hls", "mp4"].includes(source.kind)) return [];
        const qtext = String(source.quality || "");
        const q = /2160|4k/i.test(qtext) ? "4K" : /1440/i.test(qtext) ? "1440p" : /1080/i.test(qtext) ? "1080p" : /720/i.test(qtext) ? "720p" : "Auto";
        const headers = { "User-Agent": UA, Referer: new URL("/", page.url).toString() };
        return [{ name: "ArrowTV - VidBolt - " + server + " - " + q, title: server + " • " + (qtext || q) + " • " + source.kind.toUpperCase(), url: source.url, quality: q, headers, behaviorHints: { notWebReady: true, proxyHeaders: { request: headers } }, subtitles, provider: "arrowtv" }];
      });
    }));
    for (const result of results) if (result.status === "fulfilled") out.push(...result.value);
  } catch (error) { console.warn("[ArrowTV] VidBolt failed:", error.message || error); }
}

async function getStreams(tmdbId, mediaType = "movie", season = 1, episode = 1, opts = {}) {
  const id = Number(tmdbId), type = mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
  const imdbId = opts && opts.imdbId;
  if (!Number.isSafeInteger(id) || id <= 0 || !/^tt\d{1,10}$/.test(imdbId || "")) return [];
  try {
    const meta = await fetchJson("https://v3-cinemeta.strem.io/meta/" + (type === "movie" ? "movie" : "series") + "/" + imdbId + ".json", {}, 7000);
    const title = String(meta.meta?.name || meta.meta?.title || "").trim();
    const year = Number(String(meta.meta?.releaseInfo || meta.meta?.year || "").slice(0, 4)) || 0;
    if (!title) return [];
    const searchUrl = new URL("/search", BASE);
    searchUrl.searchParams.set("q", title);
    const search = await fetchText(searchUrl.toString(), { Referer: BASE + "/" });
    const found = [...search.text.matchAll(/<a\b([^>]*href=["']\/(movie|tv)\/(\d+)[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi)].some(m => {
      const ps = [...m[4].matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map(p => strip(p[1]));
      const cardTitle = ps[0] || strip(m[4]);
      const cardYear = Number((ps.join(" ").match(/\b(?:19|20)\d{2}\b/) || [])[0]) || 0;
      return Number(m[3]) === id && m[2] === type && norm(cardTitle) === norm(title) && (!year || !cardYear || cardYear === year);
    });
    if (!found) return [];
    const watchUrl = new URL(type === "movie" ? "/watch/movie/" + id : "/watch/tv/" + id, BASE);
    if (type === "tv") { watchUrl.searchParams.set("season", String(season)); watchUrl.searchParams.set("episode", String(episode)); }
    const watch = await fetchText(watchUrl.toString(), { Referer: BASE + "/" });
    const expectedPath = type === "movie" ? "/embed/movie/" + id : "/embed/tv/" + id + "/" + season + "/" + episode;
    const players = new Map();
    for (const m of watch.text.matchAll(/<iframe\b[^>]*src=["']([^"']+)["'][^>]*>/gi)) {
      try { const u = new URL(m[1], watch.url); if (u.pathname === expectedPath) players.set(u.href, u); } catch {}
    }
    const assets = [...watch.text.matchAll(/<script\b[^>]*src=["']([^"']+)["'][^>]*>/gi)].map(m => m[1]).reverse();
    for (const asset of assets) {
      try {
        const js = (await fetchText(new URL(asset, watch.url).toString(), { Referer: watch.url })).text;
        const direct = /\{key:"(vidlove|cinezo|vidbolt)",label:"[^"]+",url:[^=]+=>\x60(https:\/\/[^\x60]+\/(?:embed\/)?(?:movie|tv)\/)\$\{/g;
        for (const m of js.matchAll(direct)) {
          const u = new URL(id + (type === "tv" ? "/" + season + "/" + episode : ""), m[2]);
          if (u.pathname === expectedPath) players.set(u.href, u);
        }
        const ternary = /"(vidlove|cinezo|vidbolt)"===[\w$]+\?[\w$]+\?"(https:\/\/[^"]+\/tv\/)"\.concat\([^:]*:"(https:\/\/[^"]+\/movie\/)"/g;
        for (const m of js.matchAll(ternary)) {
          const prefix = type === "movie" ? m[3] : m[2];
          const u = new URL(id + (type === "tv" ? "/" + season + "/" + episode : ""), prefix);
          if (u.pathname === expectedPath) players.set(u.href, u);
        }
      } catch (e) { console.warn("[ArrowTV] Asset failed:", e.message || e); }
    }
    const streams = [];
    for (const player of players.values()) {
      if (/vidlove/i.test(player.hostname)) await resolveVidlove(player.href, id, type, season, episode, streams, watch.url);
      else if (/cinezo/i.test(player.hostname)) await resolveCinezo(player.href, id, type, season, episode, streams, watch.url);
      else if (/vidbolt/i.test(player.hostname)) await resolveVidbolt(player.href, id, type, season, episode, title, year, streams);
    }
    const seen = new Set();
    return streams.filter(s => { const k = s.url + "|" + s.quality; if (seen.has(k)) return false; seen.add(k); return true; });
  } catch (error) {
    console.warn("[ArrowTV] Provider failed:", error && error.message || error);
    return [];
  }
}
module.exports = { getStreams };
