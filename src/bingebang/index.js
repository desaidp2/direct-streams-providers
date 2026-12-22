"use strict";

// BingeBang integration ported from the FMHY WebStreamr BingeBang family
// and player architecture (RisPNG/fmhywebstremio).

const BASE_URL = (process.env.BINGEBANG_BASE_URL || "https://bingebang.sx").replace(/\/+$/, "");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const SEED = "9e2b7c41a0f6d85b3c1e7a94f25d0b86";
const QUALITY_HEIGHTS = { "4K ULTRA HD": 2160, "FULL HD": 1080, "HD": 720, "SD": 480 };

async function request(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: options.method || "GET",
      headers: {
        "User-Agent": UA,
        Accept: options.accept || "text/html,application/json,*/*",
        ...(options.referer ? { Referer: options.referer } : {}),
        ...(options.headers || {}),
      },
      body: options.body,
      redirect: "follow",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("HTTP " + response.status + " for " + url);
    return response;
  } finally { clearTimeout(timer); }
}
function decryptEnvelope(envelope, ticket) {
  const crypto = require("node:crypto");
  const key = crypto.createHash("sha256").update(SEED + ticket).digest();
  const payload = Buffer.from(String(envelope || ""), "base64url");
  if (payload.length <= 16) throw new Error("BingeBang encrypted payload is shorter than its nonce");
  const nonce = payload.subarray(0, 16);
  const encrypted = payload.subarray(16);
  const output = Buffer.alloc(encrypted.length);
  const counterBlock = Buffer.concat([key, nonce, Buffer.alloc(4)]);
  for (let offset = 0, counter = 0; offset < encrypted.length; offset += 32, counter++) {
    counterBlock.writeUInt32BE(counter, key.length + nonce.length);
    const block = crypto.createHash("sha256").update(counterBlock).digest();
    for (let i = 0; i < block.length && offset + i < encrypted.length; i++) output[offset + i] = encrypted[offset + i] ^ block[i];
  }
  return output.toString("utf8");
}
function readConfiguration(html) {
  const block = String(html || "").match(/var k=\[([\d,\s]+)\],d=\[([\d,\s]+)\]/);
  if (!block) return "";
  const key = block[1].split(",").map(Number);
  const data = block[2].split(",").map(Number);
  if (!key.length) return "";
  return Buffer.from(data.map((value, index) => value ^ key[index % key.length])).toString("utf8");
}
function normTitle(value) {
  return String(value || "").toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
function quality(value) {
  const s = String(value || "").toUpperCase();
  if (/4K|2160|ULTRA HD/.test(s)) return "4K";
  if (/1080|FULL HD/.test(s)) return "1080p";
  if (/720|\bHD\b/.test(s)) return "720p";
  if (/480|\bSD\b/.test(s)) return "480p";
  return "Auto";
}
function subtitleList(raw, base) {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(s => {
    const value = s && (s.url || s.file);
    if (!value) return [];
    return [{ url: new URL(value, base).toString(), language: s.language || s.label || "und", name: s.label || s.language || "Subtitle" }];
  });
}

async function resolvePlayer(playerUrl, type, season, episode, tmdbId, title) {
  const episodeUrl = type === "tv"
    ? new URL(playerUrl.pathname.replace(/\/$/, "") + "/" + season + "/" + episode, playerUrl)
    : playerUrl;
  const pageResponse = await request(episodeUrl.toString(), { referer: BASE_URL + "/" });
  const html = await pageResponse.text();
  const config = readConfiguration(html);
  const ticket = config.match(/ticket:\s*"([^"]+)"/)?.[1];
  if (!ticket) throw new Error("BingeBang player page did not expose a ticket");
  const declaredType = config.match(/mediaType:\s*"([a-z]+)"/)?.[1];
  if (declaredType !== (type === "movie" ? "movie" : "episode")) return [];
  const declaredEpisode = config.match(/season:\s*(\d+),\s*episode:\s*(\d+)/);
  if (type === "tv" && (Number(declaredEpisode?.[1]) !== Number(season) || Number(declaredEpisode?.[2]) !== Number(episode))) return [];

  const apiHeaders = { "X-BB-Player": "1", "X-BB-Ticket": ticket, Referer: episodeUrl.toString() };
  const listResponse = await request(new URL("/api/player/sources", playerUrl).toString(), { referer: episodeUrl.toString(), headers: apiHeaders, accept: "application/json" });
  const list = await listResponse.json();
  if (typeof list.enc !== "string") throw new Error("BingeBang sources response did not contain encrypted payload");
  const servers = JSON.parse(decryptEnvelope(list.enc, ticket)).servers;
  if (!Array.isArray(servers)) throw new Error("BingeBang source list did not contain servers");
  const streams = [];
  for (const server of servers.slice(0, 4)) {
    if (!server || !server.source_url) continue;
    try {
      const resolveUrl = new URL("/api/player/resolve", playerUrl);
      resolveUrl.searchParams.set("src", server.source_url);
      const response = await request(resolveUrl.toString(), { referer: episodeUrl.toString(), headers: apiHeaders, accept: "application/json" });
      const payload = await response.json();
      const resolved = JSON.parse(decryptEnvelope(payload.enc || "", ticket));
      if (!resolved.ok || !resolved.url) continue;
      const q = quality(server.quality);
      const height = QUALITY_HEIGHTS[String(server.quality || "").toUpperCase()] || (q === "4K" ? 2160 : q === "1080p" ? 1080 : q === "720p" ? 720 : 0);
      const headers = { "User-Agent": UA, Referer: playerUrl.origin + "/" };
      streams.push({
        name: "BingeBang - " + q + (server.label ? " - " + server.label : ""),
        title: (title || (type === "tv" ? "S" + season + "E" + episode : "BingeBang")) + " • " + q,
        url: resolved.url,
        quality: q,
        headers,
        behaviorHints: { notWebReady: true, proxyHeaders: { request: headers } },
        provider: "bingebang",
        ...(height ? { resolution: height + "p" } : {}),
        protocol: resolved.type === "hls" ? "hls" : "http",
      });
    } catch (error) { console.warn("[BingeBang] Server resolve failed:", error.message || error); }
  }
  return streams;
}

async function getStreams(tmdbId, mediaType = "movie", season = 1, episode = 1, meta = {}) {
  const type = mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
  if (type === "tv" && (!Number(season) || !Number(episode))) return [];
  let title = String(meta.title || "").trim();
  let year = meta.year;
  if (!title && meta.imdbId && /^tt\\d+$/.test(meta.imdbId)) {
    try {
      const metaResponse = await request("https://v3-cinemeta.strem.io/meta/" + (type === "movie" ? "movie" : "series") + "/" + meta.imdbId + ".json", { accept: "application/json" }, 5000);
      const metaPayload = await metaResponse.json();
      title = String(metaPayload.meta?.name || metaPayload.meta?.title || "").trim();
      year = year || Number(String(metaPayload.meta?.releaseInfo || "").slice(0, 4)) || undefined;
    } catch (e) { console.warn("[BingeBang] Cinemeta title lookup failed:", e.message || e); }
  }
  if (!title) {
    console.warn("[BingeBang] No title metadata available for BingeBang search");
    return [];
  }
  try {
    const search = new URL("/api/search/" + (type === "movie" ? "movie" : "tv"), BASE_URL);
    search.searchParams.set("query", title);
    search.searchParams.set("page", "1");
    const response = await request(search.toString(), { referer: BASE_URL + "/", accept: "application/json" });
    const payload = await response.json();
    if (!Array.isArray(payload.results)) throw new Error("BingeBang search response did not contain results");
    const expected = normTitle(title);
    const match = payload.results.find(item => normTitle(item.title || item.name) === expected
      && item.media_type === (type === "movie" ? "movie" : "tv")
      && item.play_url
      && (type === "movie" ? !year || Number(item.year) === Number(year)
        : Number(item.number_of_seasons) >= Number(season)));
    if (!match) return [];
    return await resolvePlayer(new URL(match.play_url, search), type, season, episode, tmdbId, title);
  } catch (error) {
    console.warn("[BingeBang] Provider failed:", error.message || error);
    return [];
  }
}
module.exports = { getStreams, decryptEnvelope, readConfiguration };
