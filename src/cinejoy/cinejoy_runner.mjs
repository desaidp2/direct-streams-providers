#!/usr/bin/env node
// Headless Cinejoy stream resolver.
// Uses Node's native WebAssembly and webcrypto to call Cinejoy's gateway (api.wing.st).

import { webcrypto } from "node:crypto";

const input = process.argv[2];
const debug = process.env.CINEJOY_DEBUG === "1";
const log = (...args) => {
  if (debug) console.error("[cinejoy]", ...args);
};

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

if (!input) {
  console.log(JSON.stringify({ error: "usage: cinejoy_runner.mjs <url_or_json>" }));
  process.exit(2);
}

const API_URL = "https://api.shegu.st";
const GATEWAY_URL = "https://api.wing.st";
const ENCRYPTION_HELPER = "https://enc-dec.app/api";
const CINEJOY_SERVERS = ["light", "lisbon", "nebula", "sirius", "polaris"];
const WASM_URL = `${API_URL}/crush.wasm`;
const BASE_URL = (() => {
  try {
    const u = new URL(input.startsWith("http") ? input : `https://${input}`);
    return /(^|\.)cinejoy\.[a-z]{2,}$/i.test(u.hostname) ? u.origin : "https://cinejoy.pk";
  } catch {
    return "https://cinejoy.pk";
  }
})();
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

let proxyDispatcher = null;
let fetchImpl = globalThis.fetch;

if (process.env.CINEJOY_PROXY && /^https?:\/\//i.test(process.env.CINEJOY_PROXY)) {
  try {
    const undici = await import("undici");
    proxyDispatcher = new undici.ProxyAgent(process.env.CINEJOY_PROXY);
    fetchImpl = undici.fetch.bind(undici);
  } catch (err) {
    console.error("[cinejoy] HTTP proxy unavailable, continuing direct:", describeError(err));
  }
}

function fetchOptions(options = {}) {
  return proxyDispatcher ? { ...options, dispatcher: proxyDispatcher } : options;
}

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
    headers: { "User-Agent": UA, Referer: `${BASE_URL}/` },
    signal: AbortSignal.timeout(10000),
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

async function legacyEncryptedRequest(server, target) {
  const params = {
    title: "Media",
    type: target.type === "movie" ? "movie" : "series",
    year: "",
    imdb: "",
    tmdb: String(target.tmdbId),
    server,
    ...(target.type !== "movie" ? { season: String(target.season || 1), episode: String(target.episode || 1) } : {}),
  };
  const query = new URLSearchParams(params).toString();
  const sourceUrl = `${GATEWAY_URL}/?${query}`;
  const encUrl = `${ENCRYPTION_HELPER}/enc-cinejoy?url=${encodeURIComponent(sourceUrl)}`;
  const encRes = await fetchImpl(encUrl, fetchOptions({
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(6000),
  }));
  if (!encRes.ok) throw new Error(`Cinejoy encryption helper HTTP ${encRes.status}`);
  const enc = await encRes.json();
  const data = enc?.result?.data;
  const state = enc?.result?.state;
  if (typeof data !== "string" || !data || !state) throw new Error("Cinejoy encryption helper returned no request data");
  const body = Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  const gatewayRes = await fetchImpl(`${GATEWAY_URL}/g`, fetchOptions({
    method: "POST",
    headers: { "User-Agent": UA, Referer: `${BASE_URL}/`, Origin: BASE_URL, Accept: "*/*" },
    body,
    signal: AbortSignal.timeout(10000),
  }));
  const sealed = new Uint8Array(await gatewayRes.arrayBuffer());
  if (!gatewayRes.ok || !sealed.length) throw new Error(`Cinejoy legacy gateway HTTP ${gatewayRes.status}`);
  const decRes = await fetchImpl(`${ENCRYPTION_HELPER}/dec-cinejoy`, fetchOptions({
    method: "POST",
    headers: { "User-Agent": UA, "Content-Type": "application/json" },
    body: JSON.stringify({ text: Buffer.from(sealed).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_"), state }),
    signal: AbortSignal.timeout(6000),
  }));
  if (!decRes.ok) throw new Error(`Cinejoy decryption helper HTTP ${decRes.status}`);
  const dec = await decRes.json();
  const result = dec?.result?.data;
  if (!result || typeof result !== "object") throw new Error("Cinejoy legacy response could not be decrypted");
  return result;
}

async function encryptedRequest(path, payload) {
  // Retry transient upstream 5xx responses once; a single busy server should
  // not disappear from an otherwise healthy multi-server lookup.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const request = await sealRequest({ path, payload });
    try {
      const res = await fetchImpl(`${API_URL}/g`, fetchOptions({
        method: "POST",
        headers: {
          "User-Agent": UA,
          Referer: `${BASE_URL}/`,
          Origin: BASE_URL,
          "Content-Type": "text/plain;charset=UTF-8",
        },
        body: request.body,
        signal: AbortSignal.timeout(12000),
      }));
      const responseBytes = new Uint8Array(await res.arrayBuffer());
      if (!res.ok) throw new Error(`Cinejoy gateway HTTP ${res.status}`);
      return await openResponse(responseBytes, request);
    } catch (error) {
      if (attempt === 1 || !/HTTP 5\d\d/.test(error.message || "")) throw error;
      log(`Retrying transient gateway error for ${path}:`, error.message);
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
  }
}

// Inspect the master while retaining its original URL, which preserves AUDIO group links.
function parseHlsMetadata(text) {
  if (typeof text !== "string" || !/^\s*#EXTM3U(?:\s|$)/.test(text)) return { valid: false, variants: 0, maxHeight: 0, audioTracks: 0 };
  let variants = 0, maxHeight = 0, audioTracks = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      variants += 1;
      const resolution = line.match(/(?:^|,)RESOLUTION=(\d+)x(\d+)/i);
      if (resolution) maxHeight = Math.max(maxHeight, Number(resolution[2]) || 0);
    } else if (line.startsWith("#EXT-X-MEDIA:") && /TYPE=AUDIO(?:,|$)/i.test(line)) audioTracks += 1;
  }
  return { valid: true, variants, maxHeight, audioTracks };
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
  let res;
  try { res = await fetchImpl(`${GATEWAY_URL}/servers`, fetchOptions({
    headers: { "User-Agent": UA, Referer: `${BASE_URL}/`, Origin: BASE_URL },
    signal: AbortSignal.timeout(5000),
  })); } catch (err) { log("Primary server inventory failed:", err.message); }
  if (!res || !res.ok) {
    res = await fetchImpl(`${API_URL}/servers`, fetchOptions({ headers: { "User-Agent": UA, Referer: `${BASE_URL}/`, Origin: BASE_URL }, signal: AbortSignal.timeout(5000) }));
  }
  if (!res.ok) throw new Error(`Cinejoy servers HTTP ${res.status}`);
  const payload = await res.json();
  const listed = Array.isArray(payload) ? payload : payload?.servers;
  if (!Array.isArray(listed)) throw new Error("Invalid Cinejoy servers response");
  const listedServers = listed.filter((s) => CINEJOY_SERVERS.includes(String(s?.name || "").toLowerCase()));
  const byName = new Map(listedServers.map((s) => [String(s.name).toLowerCase(), s]));
  // Always probe all five known backends. Inventory is advisory and may omit a
  // temporarily unlisted server; per-server resolution determines availability.
  const servers = CINEJOY_SERVERS.map((name) => byName.get(name) || {
    name,
    "4k": name === "light" || name === "lisbon",
    status: "unknown",
  });
  console.info("[Cinejoy] Server inventory:", JSON.stringify(servers.map((s) => ({
    name: s?.name || null,
    status: s?.status || null,
    is4k: s?.["4k"] === true,
  }))));
  return servers;
}

async function resolve() {
  const target = parseTarget(input);
  log("Target:", target);

  const servers = await getServers();
  const normalizedName = (server) => String(server?.name || "").toLowerCase();
  const uniqueServers = [...new Map(servers.map((server) => [normalizedName(server), server])).values()];
  // Try every server marked 4K-capable first. Light is first among them because
  // it has previously returned a verified 2160p master. Keep the remaining
  // backends as fallbacks, without mislabelling them as 4K.
  const candidateServers = uniqueServers.sort((a, b) => {
    const a4k = a?.["4k"] === true ? 1 : 0;
    const b4k = b?.["4k"] === true ? 1 : 0;
    if (a4k !== b4k) return b4k - a4k;
    if (normalizedName(a) === "light") return -1;
    if (normalizedName(b) === "light") return 1;
    return CINEJOY_SERVERS.indexOf(normalizedName(a)) - CINEJOY_SERVERS.indexOf(normalizedName(b));
  });

  if (candidateServers.length === 0) {
    throw new Error("No active Cinejoy server found");
  }

  const isMovie = target.type === "movie";
  const requestPath = isMovie ? "movie" : "series";
  const requestPayload = isMovie
    ? { tmdb: target.tmdbId }
    : { tmdb: target.tmdbId, season: String(target.season || 1), episode: String(target.episode || 1) };

  let lastError = null;
  // Avoid flooding Cinejoy's legacy encryption helper. Concurrent requests to
  // all five servers caused Light's helper call to time out; cap fan-out at 2.
  async function mapWithConcurrency(items, concurrency, mapper) {
    const output = new Array(items.length);
    let next = 0;
    async function worker() {
      while (true) {
        const index = next++;
        if (index >= items.length) return;
        output[index] = await mapper(items[index]);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
    return output;
  }
  const results = await mapWithConcurrency(candidateServers, 2, async (server) => {
    try {
      log("Trying server:", server.name);
      let data = null;
      try {
        data = await encryptedRequest(`/${String(server.name).toLowerCase()}/${requestPath}`, requestPayload);
      } catch (primaryError) {
        log(`Primary gateway failed for ${server.name}:`, primaryError.message);
      }
      // A successful HTTP response can still contain an empty stream list; try
      // the currently documented api.wing.st + enc-dec.app flow in that case too.
      if (!Array.isArray(data?.stream) || data.stream.length === 0) {
        try {
          log(`Trying the documented Cinejoy gateway flow for ${server.name}`);
          data = await legacyEncryptedRequest(String(server.name).toLowerCase(), target);
        } catch (legacyError) {
          log(`Legacy gateway failed for ${server.name}:`, legacyError.message);
          throw legacyError;
        }
      }
      const entries = Array.isArray(data?.stream) ? data.stream : [];
      const primaryEntry = entries.find((e) => e?.playlist) || entries[0];
      const playlistUrl = primaryEntry?.playlist;
      // Same rule as the addon: some servers (e.g. Comet) hand out a raw .mkv
      // that is not HLS and is refused by the CDN, so only an m3u8 counts.
      if (!/^https?:\/\/[^\s]+\.m3u8(?:[?#].*)?$/i.test(String(playlistUrl || "").trim())) {
        log(`Server ${server.name} returned no HLS playlist, skipping...`);
        return null;
      }

      const strictHost = playlistUrl.includes("cheaptruckrepairs.cc");
      const check = await fetchImpl(playlistUrl, fetchOptions({
        headers: { "User-Agent": UA, Referer: `${BASE_URL}/`, Origin: BASE_URL },
        signal: AbortSignal.timeout(3000),
      })).catch(() => null);
      // Keep timeouts non-fatal for ordinary CDNs; 404/410 are definitive misses.
      if (check ? [404, 410].includes(check.status) || (strictHost && !check.ok) : strictHost) {
        log(`Server ${server.name} playlist unreachable (${check?.status}), skipping...`);
        lastError = new Error(`Cinejoy: ${server.name} playlist HTTP ${check?.status || "timeout"}`);
        return null;
      }
      let playlistText = "";
      let hlsMetadata = { valid: true, variants: 0, maxHeight: 0, audioTracks: 0 };
      if (check?.ok) {
        playlistText = await check.text();
        hlsMetadata = parseHlsMetadata(playlistText);
        if (!hlsMetadata.valid) {
          log(`Server ${server.name} returned a non-HLS response, skipping...`);
          lastError = new Error(`Cinejoy: ${server.name} returned a non-HLS response`);
          return null;
        }
        // Polaris can return a single-quality media playlist instead of a master.
        // Accept a valid media playlist and infer its quality from the playlist filename.
        if (hlsMetadata.variants === 0) {
          const namedQuality = new URL(playlistUrl).pathname.match(/(\d{3,4})p\.m3u8$/i);
          if (namedQuality) hlsMetadata.maxHeight = Number(namedQuality[1]);
          log(`Server ${server.name} returned a single-playlist HLS stream (${hlsMetadata.maxHeight || "unknown"}p)`);
        }
      }
      log(`Server ${server.name} HLS: ${hlsMetadata.variants} variant(s), max ${hlsMetadata.maxHeight || "unknown"}p, ${hlsMetadata.audioTracks} audio rendition(s)`);
      if (strictHost) {
        const text = playlistText;
        const allSubs = [...text.matchAll(/https?:\/\/[^\s"']+/g)].map(m => m[0]);
        const videoSub = allSubs.find(u => u.includes("/video/")) || allSubs[0];
        if (videoSub) {
          const subRes = await fetchImpl(videoSub, fetchOptions({
            headers: { "User-Agent": UA, Referer: `${BASE_URL}/`, Origin: BASE_URL },
            signal: AbortSignal.timeout(3000),
          })).catch(() => null);
          if (!subRes || !subRes.ok) {
            log(`Server ${server.name} sub-manifest unreachable (${subRes?.status}), skipping...`);
            return null;
          }
          const subText = await subRes.text();
          const segMatches = [...subText.matchAll(/https?:\/\/[^\s"']+\.html/g)]
            .map(m => m[0])
            .filter(u => !u.includes("init"));
          if (segMatches.length > 0) {
            const testIndices = [
              0,
              Math.min(5, segMatches.length - 1),
              Math.floor(segMatches.length / 2),
            ].filter((idx, pos, arr) => arr.indexOf(idx) === pos && idx < segMatches.length);
            const segChecks = await Promise.all(
              testIndices.map(i =>
                fetchImpl(segMatches[i], fetchOptions({
                  method: "HEAD",
                  headers: { "User-Agent": UA, Referer: `${BASE_URL}/`, Origin: BASE_URL },
                  signal: AbortSignal.timeout(2000),
                })).catch(() => null)
              )
            );
            if (segChecks.some(r => !r || !r.ok)) {
              log(`Server ${server.name} segment probe failed, skipping...`);
              return null;
            }
          }
        }
      }

      log("Selected working server:", server.name);
      log("Found working server:", server.name);
      return ({
        url: playlistUrl,
        headers: {
          "User-Agent": UA,
          Referer: `${BASE_URL}/`,
          Origin: BASE_URL,
        },
        server: server.name,
        target,
        hls: hlsMetadata,
        subtitles: sanitizeSubtitles(primaryEntry),
      });
    } catch (err) {
      log(`Server ${server.name} error:`, err.message);
      lastError = err;
    }
  });
  const streams = results.filter(Boolean);

  if (streams.length === 0) throw lastError || new Error("All Cinejoy servers failed to return a valid stream");
  log(`Resolved ${streams.length} of ${candidateServers.length} active Cinejoy servers`);
  return { streams, serversAttempted: candidateServers.length };
}

try {
  const result = await resolve();
  console.log(JSON.stringify(result));
} catch (err) {
  if (debug && err?.stack) console.error(err.stack);
  console.log(JSON.stringify({ error: describeError(err) }));
  process.exitCode = 1;
} finally {
  if (proxyDispatcher) {
    try { await proxyDispatcher.close(); } catch {}
  }
}
process.exit(process.exitCode || 0);
