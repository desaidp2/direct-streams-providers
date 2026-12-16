/**
 * VixSrc Stremio provider.
 *
 * Adapted from the GPL-3.0-licensed StreamViX extractor:
 * https://github.com/emaschi5/StreamViX
 * Uses the live domain config because VixSrc changes its public host.
 */
"use strict";

const { parseMasterPlaylist } = require("../shared/hls-master-playlist-parser");
const DEFAULT_ORIGIN = process.env.VIXSRC_ORIGIN || "https://vixsrc.to";
const DOMAIN_CONFIG_URL = "https://raw.githubusercontent.com/realbestia1/domains/refs/heads/main/domains.json";
let cachedOrigin = process.env.VIXSRC_ORIGIN || "";
let cachedAt = 0;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const TIMEOUT_MS = Number(process.env.VIXSRC_TIMEOUT_MS || 14000);

function validId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function getOrigin() {
  if (process.env.VIXSRC_ORIGIN) return process.env.VIXSRC_ORIGIN.replace(/\/$/, "");
  if (cachedOrigin && Date.now() - cachedAt < 60000) return cachedOrigin;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(DOMAIN_CONFIG_URL, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (response.ok) {
      const config = await response.json();
      const domain = String(config && config.vixsrc || "")
        .trim()
        .replace(/^https?:\/\//i, "")
        .replace(/\/$/, "");
      if (domain && /^[a-z0-9.-]+$/i.test(domain)) cachedOrigin = "https://" + domain;
    }
  } catch (_) {
    // Keep the last known domain (or the default) if config discovery is unavailable.
  } finally {
    clearTimeout(timer);
  }
  cachedAt = Date.now();
  return cachedOrigin || DEFAULT_ORIGIN;
}

async function requestPage(url, referer) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const origin = new URL(url).origin;
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": UA,
        "Accept": "text/html,application/json;q=0.9,*/*;q=0.8",
        "Referer": referer || origin + "/",
        "Origin": origin,
      },
    });
    const body = await response.text();
    return { ok: response.ok, status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function extractPlayerData(html) {
  const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
  for (const tag of scripts) {
    if (!/token/.test(tag) || !/expires/.test(tag)) continue;
    const token = tag.match(/['"]token['"]\s*:\s*['"]([^'"]+)['"]/i);
    const expires = tag.match(/['"]expires['"]\s*:\s*['"]?(\d+)['"]?/i);
    const server = tag.match(/\burl\s*:\s*['"]([^'"]+)['"]/i);
    if (token && expires && server) {
      return { token: token[1], expires: expires[1], serverUrl: server[1] };
    }
  }
  return null;
}

async function getStreams(tmdbId, type, season, episode) {
  const id = validId(tmdbId);
  if (!id) return [];
  const isTv = type === "tv" || type === "series";
  const s = Math.max(1, Number(season) || 1);
  const e = Math.max(1, Number(episode) || 1);

  try {
    const origin = await getOrigin();
    const targetUrl = isTv
      ? origin + "/tv/" + id + "/" + s + "/" + e + "/"
      : origin + "/movie/" + id + "/";
    const page = await requestPage(targetUrl, origin + "/");
    if (!page.ok) throw new Error("VixSrc page HTTP " + page.status);
    const player = extractPlayerData(page.body);
    if (!player) throw new Error("VixSrc player token was not found");

    let serverUrl = new URL(player.serverUrl, origin).toString();
    const configuredDomain = origin.replace(/^https?:\/\//i, "");
    serverUrl = serverUrl.replace(
      /https?:\/\/(?:[^/]+\.)?(?:vixcloud\.co|vixsrc\.to)/gi,
      "https://" + configuredDomain
    );
    const separator = serverUrl.includes("?") ? "&" : "?";
    // VixSrc currently exposes one player endpoint; h=1 commonly caps it at 1080p.
    const streamUrl = serverUrl + separator + "token=" + encodeURIComponent(player.token) +
      "&expires=" + encodeURIComponent(player.expires) + "&h=1";
    if (!/^https?:\/\//i.test(streamUrl)) throw new Error("VixSrc returned an invalid stream URL");

    const headers = {
      "User-Agent": UA,
      "Referer": targetUrl,
      "Origin": origin,
    };
    const title = isTv ? "S" + String(s).padStart(2, "0") + "E" + String(e).padStart(2, "0") : "Movie";
    let variants = [];
    const playlistController = new AbortController();
    const playlistTimer = setTimeout(() => playlistController.abort(), Math.min(TIMEOUT_MS, 6000));
    try {
      const playlist = await fetch(streamUrl, {
        signal: playlistController.signal,
        headers: Object.assign({}, headers, { Accept: "application/vnd.apple.mpegurl,*/*" }),
      });
      if (playlist.ok) variants = parseMasterPlaylist(await playlist.text(), streamUrl);
    } catch (_) {
      // Keep the master URL as Auto if the CDN will not let the server inspect it.
    } finally {
      clearTimeout(playlistTimer);
    }

    const rows = [];
    const seen = new Set();
    for (const variant of variants) {
      if (!variant || !variant.url || seen.has(variant.url)) continue;
      seen.add(variant.url);
      const height = Number(variant.height) || 0;
      const quality = height >= 2160 ? "4K" : height ? height + "p" : "Auto";
      rows.push({
        name: "VixSrc - " + quality,
        title: title + " - " + quality,
        url: variant.url,
        quality: quality,
        headers: headers,
        behaviorHints: { notWebReady: true, proxyHeaders: { request: headers } },
        subtitles: [],
      });
    }
    if (!rows.length) rows.push({
      name: "VixSrc - HLS",
      title: title + " - Auto",
      url: streamUrl,
      quality: "Auto",
      headers: headers,
      behaviorHints: { notWebReady: true, proxyHeaders: { request: headers } },
      subtitles: [],
    });
    console.log("[VixSrc] resolved " + rows.length + " HLS rendition(s) from its player endpoint");
    return rows;
  } catch (err) {
    console.warn("[VixSrc] No stream for " + (isTv ? "tv" : "movie") + ":" + id + ": " + (err && err.message || err));
    return [];
  }
}

module.exports = { getStreams, getOrigin, extractPlayerData };
