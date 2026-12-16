#!/usr/bin/env node
// Headless Cinejoy stream resolver.
// Uses Node's native WebAssembly and webcrypto to call Cinejoy's gateway (api.wing.st).

const webcrypto = globalThis.crypto;
const log = (...args) => console.log("[Cinejoy]", ...args);

// undici reports network failures as "fetch failed" and hides the real reason
// (DNS, connect, TLS, proxy) in error.cause. Surface the whole chain.
function describeError(error) {
  const parts = [];
  let current = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    const text = typeof current === "string" ? current : current.message || String(current);
    const code = typeof current === "object" ? current.code : undefined;
    const label = code && !text.includes(code) ? `${code}: ${text}` : text;
    if (label && !parts.includes(label)) parts.push(label);
    current = typeof current === "object" ? current.cause : undefined;
  }
  return parts.join(" <- ") || String(error);
}

const API_URL = "https://api.wing.st";
const WASM_URL = `${API_URL}/crush.wasm`;
const BASE_URL = "https://cinejoy.pk";

const { parseMasterPlaylist } = require("../shared/hls-master-playlist-parser");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const fetchImpl = globalThis.fetch;
function fetchOptions(options = {}) { return options; }

function parseTarget(arg) {
  const trimmed = arg.trim();
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed);
      return {
        type: obj.type || "movie",
        tmdbId: Number(obj.tmdbId || obj.id || obj.tmdb),
        season: obj.season ? Number(obj.season) : undefined,
        episode: obj.episode ? Number(obj.episode) : undefined,
      };
    } catch {}
  }

  if (/^\d+$/.test(trimmed)) {
    return { type: "movie", tmdbId: Number(trimmed) };
  }

  try {
    const url = new URL(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
    const pathname = url.pathname.replace(/\/+$/, "");
    const parts = pathname.split("/").filter(Boolean);

    if (parts.includes("movie")) {
      const idPart = parts[parts.indexOf("movie") + 1] || "";
      const tmdbId = Number(idPart.split("-")[0]);
      return { type: "movie", tmdbId };
    }

    if (parts.includes("tv") || parts.includes("series")) {
      const key = parts.includes("tv") ? "tv" : "series";
      const idx = parts.indexOf(key);
      const idPart = parts[idx + 1] || "";
      const tmdbId = Number(idPart.split("-")[0]);
      const rawS = parts[idx + 2] || url.searchParams.get("s") || url.searchParams.get("season") || "1";
      const rawE = parts[idx + 3] || url.searchParams.get("e") || url.searchParams.get("episode") || "1";
      const s = Number(String(rawS).replace(/\D+/g, "")) || 1;
      const e = Number(String(rawE).replace(/\D+/g, "")) || 1;
      return { type: "tv", tmdbId, season: s, episode: e };
    }

    const numMatch = pathname.match(/\d+/);
    if (numMatch) {
      return { type: "movie", tmdbId: Number(numMatch[0]) };
    }
  } catch (err) {
    log("URL parse error:", err.message);
  }

  throw new Error(`Cannot parse Cinejoy target from input: ${arg}`);
}

let wasmExports = null;
async function getWasm() {
  if (wasmExports) return wasmExports;
  const res = await fetchImpl(WASM_URL, fetchOptions({
    headers: { "User-Agent": UA, Referer: `${BASE_URL}/` }
  }));
  if (!res.ok) throw new Error(`WASM fetch failed HTTP ${res.status}`);
  const bytes = await res.arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  wasmExports = instance.exports;
  return wasmExports;
}

async function sealRequest(payload) {
  const wasm = await getWasm();
  const encoder = new TextEncoder();
  const inputBytes = encoder.encode(JSON.stringify(payload));
  const keyMaterial = new Uint8Array(44);
  webcrypto.getRandomValues(keyMaterial);
  const inputPtr = wasm.alloc(inputBytes.length);
  const keyPtr = wasm.alloc(keyMaterial.length);
  const outputCapacity = inputBytes.length + 512;
  const outputPtr = wasm.alloc(outputCapacity);
  try {
    new Uint8Array(wasm.memory.buffer).set(inputBytes, inputPtr);
    new Uint8Array(wasm.memory.buffer).set(keyMaterial, keyPtr);
    const sealedLength = wasm.seal_request(
      inputPtr,
      inputBytes.length,
      keyPtr,
      keyMaterial.length,
      outputPtr,
      outputCapacity
    );
    if (!Number.isInteger(sealedLength) || sealedLength < 98 || sealedLength > outputCapacity) {
      throw new Error("Cinejoy request sealing failed");
    }
    const sealed = new Uint8Array(wasm.memory.buffer).slice(outputPtr, outputPtr + sealedLength);
    return {
      responseKey: sealed.slice(0, 32),
      keyId: sealed[32],
      ephemeralPublic: sealed.slice(33, 98),
      body: sealed.slice(98),
    };
  } finally {
    wasm.dealloc(inputPtr, inputBytes.length);
    wasm.dealloc(keyPtr, keyMaterial.length);
    wasm.dealloc(outputPtr, outputCapacity);
  }
}

async function openResponse(responseBytes, request) {
  if (responseBytes.length < 28) throw new Error("Cinejoy response too short");
  const encoder = new TextEncoder();
  const additionalData = new Uint8Array([
    ...encoder.encode("lumen-gate-v2"),
    0,
    2,
    request.keyId,
    ...request.ephemeralPublic,
  ]);
  const cryptoKey = await webcrypto.subtle.importKey(
    "raw",
    request.responseKey,
    "AES-GCM",
    false,
    ["decrypt"]
  );
  const plaintext = await webcrypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: responseBytes.slice(0, 12),
      additionalData,
      tagLength: 128,
    },
    cryptoKey,
    responseBytes.slice(12)
  );
  const result = JSON.parse(new TextDecoder().decode(plaintext));
  if (!result || typeof result.status !== "number" || !("data" in result)) {
    throw new Error("Invalid Cinejoy response format");
  }
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`Cinejoy API error status HTTP ${result.status}`);
  }
  return result.data;
}

async function encryptedRequest(path, payload) {
  const request = await sealRequest({ path, payload });
  const res = await fetchImpl(`${API_URL}/g`, fetchOptions({
    method: "POST",
    headers: {
      "User-Agent": UA,
      Referer: `${BASE_URL}/`,
      Origin: BASE_URL,
      "Content-Type": "text/plain;charset=UTF-8",
    },
    body: request.body,
  }));
  const responseBytes = new Uint8Array(await res.arrayBuffer());
  if (!res.ok) throw new Error(`Cinejoy gateway HTTP ${res.status}`);
  return openResponse(responseBytes, request);
}

// Video-source subtitles come from the same gateway entry, separate from the
// HLS master: [{type:"vtt", id:"en", url, language}]. Keep the ones we can serve.
function sanitizeSubtitles(entry) {
  const captions = Array.isArray(entry?.captions) ? entry.captions : [];
  const entries = [];
  const seenUrls = new Set();
  const seenLanguages = new Set();
  for (const caption of captions) {
    if (!caption || typeof caption !== "object") continue;
    const url = typeof caption.url === "string" ? caption.url.trim() : "";
    if (!/^https?:\/\//i.test(url)) continue;
    const type = String(caption.type || "").trim().toLowerCase();
    let path = "";
    try {
      path = new URL(url).pathname.toLowerCase();
    } catch {
      continue;
    }
    if (type !== "vtt" && !path.endsWith(".vtt")) continue;
    const language = String(caption.language || caption.id || "").slice(0, 16);
    if (seenUrls.has(url) || (language && seenLanguages.has(language))) continue;
    seenUrls.add(url);
    if (language) seenLanguages.add(language);
    entries.push({
      display: String(caption.id || caption.language || "subtitle").slice(0, 80),
      language,
      url,
    });
    if (entries.length >= 80) break;
  }
  return entries;
}

async function getServers() {
  const res = await fetchImpl(`${API_URL}/servers`, fetchOptions({
    headers: { "User-Agent": UA, Referer: `${BASE_URL}/`, Origin: BASE_URL },
  }));
  if (!res.ok) throw new Error(`Cinejoy servers HTTP ${res.status}`);
  const payload = await res.json();
  const servers = Array.isArray(payload) ? payload : payload?.servers;
  if (!Array.isArray(servers)) throw new Error("Invalid Cinejoy servers response");
  return servers.filter((s) => s?.name && s.status === "ok");
}

async function resolveAll(input) {
  const target = parseTarget(input);
  log("Target:", target);

  const servers = await getServers();
  const with4k = servers.filter((s) => s["4k"] === true);
  const nebula = servers.filter((s) => s.name === "Nebula");
  const others = servers.filter((s) => !s["4k"] && s.name !== "Nebula");
  const candidateServers = [...with4k, ...nebula, ...others];
  if (candidateServers.length === 0) throw new Error("No active Cinejoy server found");

  const isMovie = target.type === "movie";
  const requestPath = isMovie ? "movie" : "series";
  const requestPayload = isMovie
    ? { tmdb: target.tmdbId }
    : { tmdb: target.tmdbId, season: String(target.season || 1), episode: String(target.episode || 1) };

  const resolveServer = async (server) => {
    try {
      log("Trying server:", server.name);
      const data = await encryptedRequest("/" + server.name + "/" + requestPath, requestPayload);
      const entries = Array.isArray(data?.stream) ? data.stream : [];
      const primaryEntry = entries.find((entry) => entry?.playlist) || entries[0];
      const playlistUrl = String(primaryEntry?.playlist || "").trim();
      if (!/^https?:\/\/[^\s]+\.m3u8(?:[?#].*)?$/i.test(playlistUrl)) {
        log("Server " + server.name + " returned no HLS playlist, skipping...");
        return null;
      }

      const strictHost = playlistUrl.includes("cheaptruckrepairs.cc");
      const check = await fetchImpl(playlistUrl, fetchOptions({
        headers: { "User-Agent": UA, Referer: BASE_URL + "/", Origin: BASE_URL },
        signal: AbortSignal.timeout(3000),
      })).catch(() => null);
      if (check ? [404, 410].includes(check.status) || (strictHost && !check.ok) : strictHost) {
        log("Server " + server.name + " playlist unreachable (" + (check?.status || "timeout") + "), skipping...");
        return null;
      }

      const playlistText = check && check.ok ? await check.text() : "";
      const variants = playlistText
        ? parseMasterPlaylist(playlistText, playlistUrl).filter((variant) => variant.url && variant.height)
        : [];

      if (strictHost && check) {
        const allSubs = [...playlistText.matchAll(/https?:\/\/[^\s"']+/g)].map((match) => match[0]);
        const videoSub = allSubs.find((url) => url.includes("/video/")) || allSubs[0];
        if (videoSub) {
          const subRes = await fetchImpl(videoSub, fetchOptions({
            headers: { "User-Agent": UA, Referer: BASE_URL + "/", Origin: BASE_URL },
            signal: AbortSignal.timeout(3000),
          })).catch(() => null);
          if (!subRes || !subRes.ok) {
            log("Server " + server.name + " sub-manifest unreachable (" + (subRes?.status || "timeout") + "), skipping...");
            return null;
          }
          const subText = await subRes.text();
          const segments = [...subText.matchAll(/https?:\/\/[^\s"']+\.html/g)]
            .map((match) => match[0])
            .filter((url) => !url.includes("init"));
          if (segments.length) {
            const indices = [0, Math.min(5, segments.length - 1), Math.floor(segments.length / 2)]
              .filter((index, pos, all) => all.indexOf(index) === pos && index < segments.length);
            const checks = await Promise.all(indices.map((index) =>
              fetchImpl(segments[index], fetchOptions({
                method: "HEAD",
                headers: { "User-Agent": UA, Referer: BASE_URL + "/", Origin: BASE_URL },
                signal: AbortSignal.timeout(2000),
              })).catch(() => null)
            ));
            if (checks.some((response) => !response || !response.ok)) {
              log("Server " + server.name + " segment probe failed, skipping...");
              return null;
            }
          }
        }
      }

      log("Usable server:", server.name);
      return {
        url: playlistUrl,
        headers: { "User-Agent": UA, Referer: BASE_URL + "/", Origin: BASE_URL },
        server: server.name,
        target,
        variants,
        subtitles: sanitizeSubtitles(primaryEntry),
      };
    } catch (err) {
      log("Server " + server.name + " error:", err.message);
      return null;
    }
  };

  // Query every active server, but in small batches so the encrypted gateway and media
  // hosts are not flooded. Unlike the old first-success return, retain all usable servers.
  const resolved = [];
  const seen = new Set();
  const concurrency = 3;
  for (let offset = 0; offset < candidateServers.length; offset += concurrency) {
    const batch = candidateServers.slice(offset, offset + concurrency);
    const results = await Promise.all(batch.map(resolveServer));
    for (const result of results) {
      if (result && !seen.has(result.url)) {
        seen.add(result.url);
        resolved.push(result);
      }
    }
  }
  if (!resolved.length) throw new Error("All Cinejoy servers failed to return a valid stream");
  return resolved;
}

function qualityLabel(height) {
  const value = Number(height);
  if (!Number.isFinite(value) || value <= 0) return "Unknown";
  if (value >= 2160) return "4K";
  return Math.round(value) + "p";
}

async function getStreams(tmdbId, mediaType, season, episode) {
  try {
    if (!tmdbId) return [];
    const target = JSON.stringify({
      type: mediaType === "tv" ? "tv" : "movie",
      tmdbId: Number(tmdbId),
      season: season || 1,
      episode: episode || 1,
    });
    const results = await resolveAll(target);
    const episodeLabel = mediaType === "tv"
      ? "S" + String(season || 1).padStart(2, "0") + "E" + String(episode || 1).padStart(2, "0")
      : "Movie";
    return results.flatMap((result) => {
      const headers = result.headers || {};
      const subtitles = (result.subtitles || []).map((sub) => ({
        url: sub.url,
        language: sub.language || "und",
        name: sub.display || sub.language || "Subtitle",
        headers,
      }));
      const serverName = "Cinejoy " + (result.server || "Direct");
      const base = {
        headers,
        behaviorHints: { notWebReady: true, proxyHeaders: { request: headers } },
        subtitles,
      };
      const variants = Array.isArray(result.variants) ? result.variants : [];
      if (!variants.length) {
        return [{
          ...base,
          name: serverName + " - Auto",
          title: episodeLabel + " - Auto HLS",
          url: result.url,
          quality: "Auto",
        }];
      }

      const sorted = variants.slice().sort((a, b) => b.height - a.height);
      const topQuality = qualityLabel(sorted[0].height);
      return [
        {
          ...base,
          name: serverName + " - Auto (up to " + topQuality + ")",
          title: episodeLabel + " - Auto (up to " + topQuality + ") HLS",
          url: result.url,
          quality: "Auto",
        },
        ...sorted.map((variant) => {
          const quality = qualityLabel(variant.height);
          return {
            ...base,
            name: serverName + " - " + quality,
            title: episodeLabel + " - " + quality + " HLS",
            url: variant.url,
            quality,
          };
        }),
      ];
    });
  } catch (err) {
    console.error("[Cinejoy] " + (err && err.message ? err.message : err));
    return [];
  }
}

module.exports = { getStreams, qualityLabel };
