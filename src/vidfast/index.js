/**
 * VidFast fallback for Movy.
 *
 * VidFast shares Movy's catalogue/API. We only run its heavier player-bundle
 * resolver when Movy has no usable streams, then expose every HLS rendition
 * advertised by the returned master playlist.
 */
"use strict";

const path = require("node:path");
const { spawn } = require("node:child_process");
const { fetchWithTimeout } = require("../shared/provider-utils");
const { parseMasterPlaylist } = require("../shared/hls-master-playlist-parser");

const RUNNER = path.join(__dirname, "../../scripts/vidfast_runner.mjs");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
const TIMEOUT_MS = Math.max(5000, Number(process.env.VIDFAST_RUNNER_TIMEOUT_MS || 35000));

function buildPageUrl(tmdbId, type, season, episode) {
  const id = String(tmdbId || "").trim();
  if (!/^\d+$/.test(id)) return null;
  if (type === "tv" || type === "series") {
    const s = Math.max(1, Number(season) || 1);
    const e = Math.max(1, Number(episode) || 1);
    return `https://vidfast.vc/tv/${id}/${s}/${e}/`;
  }
  return `https://vidfast.vc/movie/${id}/`;
}

function runRunner(url) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUNNER, url], {
      cwd: path.join(__dirname, "../.."),
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (err) => finish(err));
    child.on("close", (code) => {
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop() || "";
      let payload;
      try { payload = JSON.parse(line); }
      catch (_) { return finish(new Error("VidFast runner returned invalid JSON: " + (stderr || stdout).slice(-500))); }
      if (code !== 0 || payload.error) {
        return finish(new Error("VidFast resolver: " + (payload.error || stderr || "runner exited " + code).slice(0, 500)));
      }
      finish(null, payload);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error("VidFast resolver timed out after " + TIMEOUT_MS + "ms"));
    }, TIMEOUT_MS);
  });
}

function makeStream(url, quality, title, headers, subtitles) {
  return {
    name: "VidFast - " + quality,
    title: title + " - " + quality + " HLS",
    url,
    quality,
    headers,
    behaviorHints: { notWebReady: true, proxyHeaders: { request: headers } },
    subtitles,
  };
}

async function getStreams(tmdbId, type, season, episode) {
  const pageUrl = buildPageUrl(tmdbId, type, season, episode);
  if (!pageUrl) return [];
  try {
    const payload = await runRunner(pageUrl);
    const streamUrl = String(payload.url || "").trim();
    if (!/^https?:\/\//i.test(streamUrl)) throw new Error("no playable URL returned");
    const headers = {
      "User-Agent": payload.headers && payload.headers["User-Agent"] || UA,
      Referer: payload.headers && payload.headers.Referer || pageUrl,
      Origin: payload.headers && payload.headers.Origin || "https://vidfast.vc",
    };
    const subtitles = (Array.isArray(payload.subtitles) ? payload.subtitles : [])
      .filter((sub) => sub && /^https?:\/\//i.test(String(sub.url || "")))
      .map((sub) => ({
        url: sub.url,
        language: sub.language || "und",
        name: sub.display || sub.language || "Subtitle",
        headers,
      }));
    const episodeTitle = type === "tv" || type === "series"
      ? "S" + String(Math.max(1, Number(season) || 1)).padStart(2, "0") +
        "E" + String(Math.max(1, Number(episode) || 1)).padStart(2, "0")
      : "Movie";
    let variants = [];
    try {
      const response = await fetchWithTimeout(streamUrl, { headers }, 5000, "VidFast playlist");
      if (response.ok) variants = parseMasterPlaylist(await response.text(), streamUrl);
    } catch (_) {}
    const seen = new Set();
    const streams = [];
    for (const variant of variants) {
      if (!variant || !variant.url || seen.has(variant.url)) continue;
      seen.add(variant.url);
      const h = Number(variant.height) || 0;
      const quality = h >= 2160 ? "4K" : h ? h + "p" : "Auto";
      streams.push(makeStream(variant.url, quality, episodeTitle, headers, subtitles));
    }
    if (!streams.length) streams.push(makeStream(streamUrl, "Auto", episodeTitle, headers, subtitles));
    console.log("[VidFast] resolved " + streams.length + " HLS rendition(s) via player fallback");
    return streams;
  } catch (err) {
    console.warn("[VidFast] fallback unavailable: " + (err && err.message || err));
    return [];
  }
}

module.exports = { getStreams, buildPageUrl };
