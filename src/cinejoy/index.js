/**
 * Cinejoy Stremio provider.
 * The resolver runner is adapted from EasyProxy by nzo66 (MIT); see THIRD_PARTY_NOTICES.md.
 * Runs the upstream gateway flow and returns one HLS stream per working server.
 */
"use strict";

const path = require("node:path");
const { spawn } = require("node:child_process");

const RUNNER = path.join(__dirname, "cinejoy_runner.mjs");
const TIMEOUT_MS = Number(process.env.CINEJOY_TIMEOUT_MS || 65000);
const MAX_OUTPUT = 1024 * 1024;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

function runResolver(target) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUNNER, JSON.stringify(target)], {
      env: { ...process.env, CINEJOY_DEBUG: process.env.CINEJOY_DEBUG || "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error("Cinejoy resolver timed out"));
    }, TIMEOUT_MS);
    child.stdout.on("data", chunk => {
      stdout += chunk.toString("utf8");
      if (stdout.length > MAX_OUTPUT) {
        child.kill("SIGKILL");
        finish(new Error("Cinejoy resolver output exceeded limit"));
      }
    });
    child.stderr.on("data", chunk => {
      stderr = (stderr + chunk.toString("utf8")).slice(-8000);
    });
    child.on("error", err => finish(err));
    child.on("close", code => {
      if (settled) return;
      // Forward per-server diagnostics from the resolver to Render logs.
      if (stderr.trim()) {
        for (const line of stderr.trim().split(/\r?\n/)) console.info("[Cinejoy resolver]", line);
      }
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      let payload;
      try { payload = JSON.parse(lines[lines.length - 1] || "{}"); }
      catch { return finish(new Error("Cinejoy returned invalid JSON: " + stderr.slice(-500))); }
      if (code !== 0 || payload.error || !Array.isArray(payload.streams)) {
        return finish(new Error(String(payload.error || stderr || "No Cinejoy streams returned")));
      }
      finish(null, payload);
    });
  });
}

async function getStreams(tmdbId, type, season, episode) {
  const id = Number(tmdbId);
  if (!Number.isSafeInteger(id) || id <= 0) return [];
  const isTv = type === "tv" || type === "series";
  const target = {
    type: isTv ? "tv" : "movie",
    tmdbId: id,
    ...(isTv ? { season: Number(season || 1), episode: Number(episode || 1) } : {}),
  };

  try {
    const resolved = await runResolver(target);
    console.info(`[Cinejoy] Resolved ${target.type}:${id}: ${resolved.streams.length}/${resolved.serversAttempted || resolved.streams.length} server(s): ${resolved.streams.map((s) => s.server).join(", ")}`);
    const headers = {
      "User-Agent": UA,
      Referer: "https://cinejoy.to/",
      Origin: "https://cinejoy.to",
    };
    const resolutionLabels = { "2160p": "🏴‍☠️ 4K UHD", "1440p": "🧭 QHD", "1080p": "💀 1080p FHD", "720p": "🦑 720p HD", "576p": "⚓ 576p SD", "480p": "☠️ 480p SD", "360p": "🪵 360p LOW", "240p": "🦴 240p LOW", "144p": "🌊 144p LOW" };
    const captainLogs = { "2160p": "🏴‍☠️ BLACK PEARL • CAPTAINS LOG", "1440p": "🧭 JACK SPARROW • TREASURE HUNT", "1080p": "💀 FLYING DUTCHMAN • CURSED VOYAGE", "720p": "🦑 KRAKEN • DEEP SEA WARNING", "576p": "⚓ TORTUGA • PIRATE PORT", "480p": "☠️ DEAD MANS CHEST • LOST TREASURE", "360p": "🪵 CURSED DECK • LOW TIDE", "240p": "🦴 SKELETON CREW • SHIPWRECK", "144p": "🌊 DAVY JONES • OCEAN DEPTHS" };
    return resolved.streams.map((resolvedStream) => {
      const hls = resolvedStream.hls || {};
      const height = Number(hls.maxHeight) || 0;
      const resolution = height >= 2160 ? "2160p" : height >= 1440 ? "1440p" : height >= 1080 ? "1080p" : height >= 720 ? "720p" : height >= 576 ? "576p" : height >= 480 ? "480p" : height >= 360 ? "360p" : height >= 240 ? "240p" : height >= 144 ? "144p" : "unknown";
      const resolutionLabel = resolutionLabels[resolution] || "❓ LOST AT SEA";
      const captainLog = captainLogs[resolution] || "❓ LOST AT SEA • UNKNOWN SIGNAL";
      const subtitles = Array.isArray(resolvedStream.subtitles) ? resolvedStream.subtitles : [];
      const languages = [...new Set(subtitles.map((sub) => sub.language).filter(Boolean))];
      let filename = "Unknown HLS stream";
      try { filename = decodeURIComponent(new URL(resolvedStream.url).pathname.split("/").pop() || filename); } catch {}
      const episodeLabel = isTv ? "S" + String(target.season).padStart(2, "0") + "E" + String(target.episode).padStart(2, "0") : "Movie";
      const audioLabel = hls.audioTracks ? hls.audioTracks + " audio track(s)" : "Not reported";
      const title = [captainLog, "⚓ Ship: " + resolvedStream.server, "🗺️ Treasure: " + resolutionLabel + " | HLS", "🧭 Compass: " + resolutionLabel, "🍹 Rum Barrel: Unknown size", "📯 Pirate Tongues: " + (languages.length ? languages.join(" | ") : "Not reported"), "🔱 Cannon Audio: " + audioLabel, "📜 Ancient Scroll: " + filename, episodeLabel, hls.variants ? hls.variants + " quality variant(s)" : ""].filter(Boolean).join("\n");
      return ({
        name: "Cinejoy • " + resolutionLabel + " • " + resolvedStream.server,
        title,
        url: resolvedStream.url,
        quality: resolution === "unknown" ? "Auto" : resolution,
        headers,
        behaviorHints: { notWebReady: true, proxyHeaders: { request: headers } },
        subtitles: subtitles.map((sub) => ({ url: sub.url, language: sub.language || "und", name: sub.display || sub.language || "subtitle", headers })),
      });
    });
  } catch (err) {
    console.warn(`[Cinejoy] No stream for ${target.type}:${id}: ` + (err && err.message ? err.message : err));
    return [];
  }
}

module.exports = { getStreams };
