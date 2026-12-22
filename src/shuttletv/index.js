"use strict";

// ShuttleTV's player is powered by CineSrc. Keep every server returned by the
// player catalogue and preserve every direct URL/quality variant.
const { cinesrcExtract } = require("./cinesrc");

async function getStreams(tmdbId, mediaType = "movie", season = 1, episode = 1) {
  const id = Number(tmdbId);
  if (!Number.isSafeInteger(id) || id <= 0) return [];
  const type = mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
  if (type === "tv" && (!Number.isInteger(Number(season)) || !Number.isInteger(Number(episode)) || Number(season) < 1 || Number(episode) < 1)) return [];
  try {
    const sources = await cinesrcExtract(type, id, season, episode);
    const seen = new Set();
    return sources.flatMap((source) => {
      if (!source || typeof source.url !== "string" || !/^https:\/\//i.test(source.url) || seen.has(source.url)) return [];
      seen.add(source.url);
      const quality = source.quality || "Auto";
      const headers = { "Referer": "https://cinesrc.st/", "Origin": "https://cinesrc.st", ...(source.headers || {}) };
      return [{
        name: source.providerName || ("ShuttleTV - " + (source.provider || "Server")),
        title: quality + (source.type ? " • " + String(source.type).toUpperCase() : ""),
        url: source.url,
        quality,
        headers,
        behaviorHints: { notWebReady: true, proxyHeaders: { request: headers } },
        subtitles: [],
        provider: "shuttletv",
      }];
    });
  } catch (error) {
    console.warn("[ShuttleTV] Provider failed:", error && error.message || error);
    return [];
  }
}
module.exports = { getStreams };
