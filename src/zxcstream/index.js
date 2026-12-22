// ZXCStream adapter for the isolated DD-Sremio 4K Lab.
// Adapted from the public PlayTorrioMov ZxcStream scraper (GPL-3.0).
// Upstream implementation credits the original Vyla provider.
// Source: https://github.com/MediaHub-Org/PlayTorrioMov
"use strict";

const crypto = require("crypto");

const BASE = "https://player.zxcstream.xyz";
const PASSPHRASE = "7f4c9e2a81d63b05c4f7a9e8126d3b50e1a8c7f23d9465ab0c6e9f1d4a7b832c";
const SERVERS = ["berkas", "orion", "aquarius", "resshin"];
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const HEADERS = {
  "User-Agent": UA,
  Referer: BASE + "/",
  Origin: BASE,
  Accept: "application/json, text/plain, */*",
};

function decryptPayload(value) {
  try {
    const input = Buffer.from(value, "base64");
    if (input.subarray(0, 8).toString("utf8") === "Salted__" && input.length > 16) {
      const salt = input.subarray(8, 16);
      const ciphertext = input.subarray(16);
      let previous = Buffer.alloc(0);
      let material = Buffer.alloc(0);
      while (material.length < 48) {
        previous = crypto.createHash("md5").update(Buffer.concat([
          previous, Buffer.from(PASSPHRASE, "utf8"), salt,
        ])).digest();
        material = Buffer.concat([material, previous]);
      }
      const decipher = crypto.createDecipheriv("aes-256-cbc", material.subarray(0, 32), material.subarray(32, 48));
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    }
    // Compatibility with the unsalted legacy branch in the upstream scraper.
    const key = crypto.createHash("md5").update(PASSPHRASE).digest();
    const decipher = crypto.createDecipheriv("aes-128-cbc", key, Buffer.alloc(16));
    return Buffer.concat([decipher.update(input), decipher.final()]).toString("utf8");
  } catch (_) {
    return null;
  }
}

async function fetchJson(url, options = {}, timeoutMs = 8000) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.json();
}

async function getTitle(imdbId, type) {
  if (!/^tt\d+$/.test(String(imdbId || ""))) return null;
  const kind = type === "tv" ? "series" : "movie";
  const url = "https://v3-cinemeta.strem.io/meta/" + kind + "/" + imdbId + ".json";
  const data = await fetchJson(url, { headers: { "User-Agent": UA } }, 5000);
  const meta = data && data.meta;
  if (!meta || !meta.name) return null;
  return { title: meta.name, year: String(meta.year || new Date().getFullYear()) };
}

function unpackSources(data) {
  if (typeof data === "string") {
    let decoded;
    try { decoded = JSON.parse(data); } catch (_) { decoded = null; }
    if (decoded !== null) data = decoded;
    else {
      const plaintext = decryptPayload(data);
      if (!plaintext) return [];
      try { data = JSON.parse(plaintext); } catch (_) { return []; }
    }
  }
  const entries = [];
  if (Array.isArray(data)) entries.push(...data);
  else if (data && typeof data === "object") {
    if (data.url) entries.push(data);
    if (Array.isArray(data.sources)) entries.push(...data.sources);
  }
  return entries.filter((entry) => entry && typeof entry.url === "string" && /^https?:\/\//i.test(entry.url.trim()));
}

async function fetchServer(server, tmdbId, type, season, episode, meta) {
  const tokenData = await fetchJson(BASE + "/backend/you-are-gay", {
    method: "POST",
    headers: { ...HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify({
      id: Number(tmdbId),
      media_type: type,
      path: server,
      ...(type === "tv" ? { season, episode } : {}),
    }),
  });
  if (!tokenData || !tokenData.token) return [];
  const params = new URLSearchParams({
    id: String(tmdbId),
    b: type,
    ts: String(tokenData.ts || ""),
    token: String(tokenData.token),
    title: meta.title,
    year: meta.year,
    date: meta.year,
    ...(type === "tv" ? { season: String(season), episode: String(episode) } : {}),
  });
  const data = await fetchJson(BASE + "/backend_/sources/" + encodeURIComponent(server) + "?" + params.toString(), {
    headers: HEADERS,
  });
  return unpackSources(data).map((entry) => ({
    name: "ZXCStream · " + server,
    title: typeof entry.title === "string" && entry.title.trim() ? entry.title : "ZXCStream · " + server + " · Auto",
    url: entry.url.trim(),
    headers: HEADERS,
    behaviorHints: { notWebReady: true, proxyHeaders: { request: HEADERS } },
  }));
}

async function getStreams(tmdbId, mediaType, season, episode, imdbId) {
  const id = String(tmdbId || "");
  const type = mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
  if (!/^\d{1,9}$/.test(id)) return [];
  if (type === "tv" && (!Number.isInteger(Number(season)) || !Number.isInteger(Number(episode)))) return [];
  try {
    const meta = await getTitle(imdbId, type);
    if (!meta) return [];
    const results = await Promise.all(SERVERS.map((server) =>
      fetchServer(server, id, type, Math.max(1, Number(season) || 1), Math.max(1, Number(episode) || 1), meta)
        .catch((error) => {
          console.warn("[ZXCStream] " + server + ": " + (error && error.message ? error.message : error));
          return [];
        })
    ));
    const seen = new Set();
    const streams = [];
    for (const list of results) for (const stream of list) {
      if (seen.has(stream.url)) continue;
      seen.add(stream.url);
      streams.push(stream);
    }
    return streams;
  } catch (error) {
    console.warn("[ZXCStream] " + (error && error.message ? error.message : error));
    return [];
  }
}

module.exports = { getStreams };
