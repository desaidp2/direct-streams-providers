"use strict";

/**
 * Optional EasyProxy adapter for provider-owned/authorized embed pages.
 *
 * A provider opts in by returning { extractorUrl: "https://..." }.
 * The source page host must be explicitly listed in EASYPROXY_ALLOWED_HOSTS.
 * Existing direct provider URLs are never sent to EasyProxy.
 */
function getConfig() {
  const base = (process.env.EASYPROXY_BASE_URL || "").trim().replace(/\/+$/, "");
  const hosts = (process.env.EASYPROXY_ALLOWED_HOSTS || "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  const password = (process.env.EASYPROXY_API_PASSWORD || "").trim();
  return { base, hosts, password };
}

function isAllowedSource(url, hosts) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
  const hostname = parsed.hostname.toLowerCase();
  return hosts.includes(hostname);
}

function normalizeResult(payload) {
  if (!payload || typeof payload !== "object") return null;
  const candidates = [
    payload,
    payload.data,
    payload.result,
    ...(Array.isArray(payload.sources) ? payload.sources : []),
    ...(Array.isArray(payload.streams) ? payload.streams : []),
  ].filter(Boolean);

  for (const item of candidates) {
    if (!item || typeof item !== "object") continue;
    const url = item.stream_url || item.destination_url || item.url || item.file;
    if (typeof url !== "string") continue;
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_) {
      continue;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
    const headers = item.request_headers || item.headers || item.proxyHeaders || {};
    return { url: parsed.toString(), headers: headers && typeof headers === "object" ? headers : {} };
  }
  return null;
}

async function resolveWithEasyProxy(sourceUrl) {
  const config = getConfig();
  if (!config.base || !config.hosts.length || !isAllowedSource(sourceUrl, config.hosts)) return null;

  let endpoint;
  try {
    endpoint = new URL(config.base);
  } catch (_) {
    return null;
  }
  if (endpoint.protocol !== "https:" && endpoint.hostname !== "localhost" && endpoint.hostname !== "127.0.0.1") {
    return null;
  }

  const requestUrl = new URL("/extractor/video", config.base);
  requestUrl.searchParams.set("d", sourceUrl);
  requestUrl.searchParams.set("redirect_stream", "false");
  if (config.password) requestUrl.searchParams.set("api_password", config.password);

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), 10000) : null;
  try {
    const response = await fetch(requestUrl.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller ? controller.signal : undefined,
    });
    if (!response.ok) throw new Error("EasyProxy HTTP " + response.status);
    const payload = await response.json();
    return normalizeResult(payload);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

module.exports = { getConfig, isAllowedSource, normalizeResult, resolveWithEasyProxy };
