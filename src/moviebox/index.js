// MovieBox via the PenguPlay Stremio addon API (isolated 4K Lab).
// Requires PENGUPLAY_AUTH_TOKEN in the Render service environment.
// Never hard-code or log the user's token.
"use strict";

const BASE = "https://pengu.uk";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const TIMEOUT_MS = 25000;

function qualityOf(stream) {
  const text = [stream.name, stream.title, stream.description, stream.behaviorHints && stream.behaviorHints.filename]
    .filter(Boolean).join(" ");
  const match = text.match(/\b(2160p|4k|1080p|720p|480p|360p)\b/i);
  if (!match) return "Auto";
  return /^4k$/i.test(match[1]) ? "2160p" : match[1].toLowerCase();
}

function formatOf(url, description) {
  const text = String(url || "") + " " + String(description || "");
  if (/\.mpd(?:\?|$)|\bDASH\b/i.test(text)) return "DASH";
  if (/\.m3u8(?:\?|$)|\bHLS\b/i.test(text)) return "HLS";
  if (/\.mkv(?:\?|$)/i.test(text)) return "MKV";
  return "MP4";
}

function subtitleRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.filter((row) => row && /^https?:\/\//i.test(String(row.url || ""))).map((row) => ({
    url: String(row.url),
    language: String(row.language || row.lang || row.label || "Unknown"),
    name: String(row.label || row.language || row.lang || "Subtitle")
  }));
}

async function getStreams(tmdbId, mediaType, season, episode) {
  const token = String(process.env.PENGUPLAY_AUTH_TOKEN || "").trim();
  if (!token) {
    if (!global.__movieboxTokenWarning) {
      global.__movieboxTokenWarning = true;
      console.warn("[MovieBox] PENGUPLAY_AUTH_TOKEN is not configured; provider is idle.");
    }
    return [];
  }

  const id = String(tmdbId || "").trim();
  if (!/^\d{1,9}$/.test(id)) return [];
  const type = mediaType === "tv" || mediaType === "series" ? "series" : "movie";
  const mediaId = type === "series"
    ? "tmdb:" + id + ":" + Math.max(1, Number(season) || 1) + ":" + Math.max(1, Number(episode) || 1)
    : "tmdb:" + id;
  const config = encodeURIComponent(JSON.stringify({ auth_token: token }));
  const url = BASE + "/" + config + "/stream/" + type + "/" + encodeURIComponent(mediaId) + ".json";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent": UA,
        "Accept": "application/json",
        "Referer": BASE + "/"
      },
      signal: controller.signal
    });
    if (!response.ok) {
      console.warn("[MovieBox] PenguPlay returned HTTP " + response.status);
      return [];
    }
    const data = await response.json();
    const rows = Array.isArray(data) ? data : Array.isArray(data && data.streams) ? data.streams : [];
    const streams = [];

    for (const row of rows) {
      if (!row || typeof row.url !== "string" || !/^https?:\/\//i.test(row.url)) continue;
      const description = String(row.description || "");
      const quality = qualityOf(row);
      const sourceMatch = description.match(/🛰️\s*Source:\s*([^\n]+)/i);
      const source = (sourceMatch && sourceMatch[1] || row.behaviorHints && row.behaviorHints.bingingroup || "MovieBox").trim();
      const format = formatOf(row.url, description);
      const audioMatch = description.match(/🎧\s*Audio:\s*([^\n]+)/i);
      const audio = audioMatch ? audioMatch[1].trim() : "";
      const headers = row.behaviorHints && row.behaviorHints.proxyHeaders && row.behaviorHints.proxyHeaders.request || {};
      const subtitles = subtitleRows(row.subtitles);
      const size = row.behaviorHints && Number(row.behaviorHints.videoSize);
      streams.push({
        name: "MovieBox - " + source,
        title: source + " • " + quality + " • " + format + (audio ? " • " + audio : ""),
        url: row.url,
        quality,
        headers,
        subtitles,
        behaviorHints: {
          notWebReady: true,
          proxyHeaders: { request: headers },
          ...(Number.isFinite(size) && size > 0 ? { videoSize: size } : {}),
          ...(row.behaviorHints && row.behaviorHints.filename ? { filename: row.behaviorHints.filename } : {})
        }
      });
    }
    return streams;
  } catch (error) {
    console.warn("[MovieBox] " + (error && error.name === "AbortError" ? "request timed out" : String(error && error.message || error)));
    return [];
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { getStreams };
