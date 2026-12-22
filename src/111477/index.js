// 111477 Stremio addon adapter for the isolated DD-Sremio 4K Lab.
// Uses the public configurable Stremio stream endpoint and default public config.
// Stream labels are passed through; advertised quality is not treated as playback proof.
"use strict";

const ORIGIN = "https://st.111477.xyz";
const DEFAULT_CONFIG = "aHR0cHM6Ly9hLjExMTQ3Ny54eXovOjpsaW1pdD01MA==";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function getStreams(tmdbId, mediaType, season, episode, imdbId) {
  const numericId = String(tmdbId || "");
  if (!/^\d{1,9}$/.test(numericId)) return [];
  const isMovie = !(mediaType === "tv" || mediaType === "series");
  if (!isMovie && (!Number.isInteger(Number(season)) || !Number.isInteger(Number(episode)))) return [];
  const id = /^tt\d+$/.test(String(imdbId || "")) ? String(imdbId) : "tmdb:" + numericId;
  const target = isMovie ? id : id + ":" + Math.max(1, Number(season) || 1) + ":" + Math.max(1, Number(episode) || 1);
  const route = isMovie ? "movie" : "series";
  const url = ORIGIN + "/config/" + DEFAULT_CONFIG + "/stream/" + route + "/" + encodeURIComponent(target) + ".json";
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: AbortSignal.timeout(9000),
    });
    if (!response.ok) {
      console.warn("[111477] HTTP " + response.status);
      return [];
    }
    const data = await response.json();
    if (!Array.isArray(data && data.streams)) return [];
    const seen = new Set();
    const streams = [];
    for (const entry of data.streams) {
      const link = typeof entry.url === "string" ? entry.url.trim() : "";
      if (!/^https?:\/\//i.test(link) || seen.has(link)) continue;
      seen.add(link);
      const title = typeof entry.title === "string" && entry.title.trim()
        ? entry.title
        : typeof entry.name === "string" && entry.name.trim() ? entry.name : "Source";
      streams.push({
        name: "111477",
        title: "111477 · " + title,
        url: link,
        ...(entry.behaviorHints ? { behaviorHints: entry.behaviorHints } : {}),
      });
    }
    return streams;
  } catch (error) {
    console.warn("[111477] " + (error && error.message ? error.message : error));
    return [];
  }
}

module.exports = { getStreams };
