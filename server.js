#!/usr/bin/env node

/**
 * Direct Streams Providers - Stremio & WuPlay Add-on Server
 *
 * Runs a standalone HTTP server implementing the Stremio Addon Protocol.
 * Works out of the box with zero runtime dependencies.
 *
 * Usage:
 *   node server.js
 *   PORT=7000 node server.js
 */

const fs = require("fs");
const path = require("path");
const http = require("http");

// Load .env file if present (zero external dependencies)
function loadEnv() {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;
  try {
    const content = fs.readFileSync(envPath, "utf8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch (_) {}
}
loadEnv();

// Keep Patchright browser binaries inside node_modules so Render includes them in the runtime image.
if (!process.env.PLAYWRIGHT_BROWSERS_PATH) process.env.PLAYWRIGHT_BROWSERS_PATH = "0";

const { route, CORS_HEADERS } = require("./src/stremio/router");
const { effectiveClientAddress } = require("./src/stremio/client-address-private-network-check");

function hasBrowserEngine() {
  try {
    require("patchright");
    return true;
  } catch (_) {
    try {
      require("playwright-core");
      return true;
    } catch (_) {
      return false;
    }
  }
}

// Real-browser host (auto-enabled if patchright or playwright-core is available,
// or via CHALLENGE_BROWSER=patchright/chromium/1; disable with CHALLENGE_BROWSER=0).
const enableBrowser =
  process.env.CHALLENGE_BROWSER === "chromium" ||
  process.env.CHALLENGE_BROWSER === "patchright" ||
  process.env.CHALLENGE_BROWSER === "1" ||
  process.env.CHALLENGE_BROWSER === "true" ||
  (process.env.CHALLENGE_BROWSER !== "0" && hasBrowserEngine());

if (enableBrowser) {
  try {
    const browserHost = require("./src/host/chromium-challenge-browser");
    global.challengeBrowser = browserHost;
    // Warm the site (passes its bot check), then open the kept tab the API calls run in, so the
    // first request after a restart does not pay for that page load inside its 7 s budget.
    const { BROWSER_ORIGIN_PAGE } = require("./src/flystream/flystream-api-streams");
    browserHost
      .warmUp("https://flystream.net/")
      .then(() => browserHost.execute(BROWSER_ORIGIN_PAGE, { reuse: true, evaluateJs: "document.title", timeoutMs: 30000 }))
      .then(() => console.log("[ChallengeBrowser] API tab ready"))
      .catch((err) => console.warn("[ChallengeBrowser] API tab warm-up failed:", err.message || err));
    const shutdown = () => browserHost.close().finally(() => process.exit(0));
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    console.log("[ChallengeBrowser] enabled (patchright / chromium host)");
  } catch (err) {
    console.warn("[ChallengeBrowser] failed to initialize:", err.message || err);
  }
}

const PORT = parseInt(process.env.PORT || "7070", 10);
const HOST = process.env.HOST || "0.0.0.0";

const server = http.createServer(async (req, res) => {
  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  // Only GET or HEAD
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, CORS_HEADERS);
    res.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  const host = req.headers.host || `127.0.0.1:${PORT}`;
  // WHATWG URL instead of the deprecated url.parse (DEP0169)
  const parsedUrl = new URL(req.url, "http://127.0.0.1");
  const pathname = parsedUrl.pathname || "/";
  const query = Object.fromEntries(parsedUrl.searchParams.entries());
  const proto = req.headers["x-forwarded-proto"] || "http";
  const baseUrl = `${proto}://${host}`;

  console.log(`[HTTP] ${req.method} ${pathname}`);

  // Temporary, fixed-target upstream diagnostics for the isolated 4K Lab.
  // Remove this route after the one-off investigation is complete.
  if (pathname === "/__diagnostics/upstream-check-4klab") {
    const probes = [
      { name: "FrameXTV official community API", url: "https://api.framextv.tech/api/stream?id=27205&type=movie", headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36", "Accept": "application/json", "Origin": "https://framextv.xyz", "Referer": "https://framextv.xyz/" } },
      { name: "FrameXTV current configured API", url: "https://api.framextv.app/api/providers", headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36", "Accept": "application/json", "Origin": "https://framextv.app", "Referer": "https://framextv.app/" } },
      { name: "FrameXTV current fallback API", url: "https://edge1.framextv.fun/api/providers", headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36", "Accept": "application/json", "Origin": "https://framextv.fun", "Referer": "https://framextv.fun/" } },
      { name: "ShuttleTV CineSrc homepage", url: "https://cinesrc.st/", headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", "Accept": "text/html,application/xhtml+xml" } },
      { name: "ShuttleTV CineSrc embed", url: "https://cinesrc.st/embed/movie/27205", headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", "Accept": "text/html,application/xhtml+xml", "Referer": "https://cinesrc.st/" } },
      { name: "7Movies Cinrift homepage", url: "https://7movies.ac/", headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", "Accept": "text/html,application/xhtml+xml" } },
      { name: "7Movies Cinrift search", url: "https://7movies.ac/api/search?v=3&q=Inception", headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", "Accept": "application/json", "Referer": "https://7movies.ac/" } },
      { name: "7Movies Cinrift watch page", url: "https://7movies.ac/movie/27205/watch", headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", "Accept": "text/html,application/xhtml+xml", "Referer": "https://7movies.ac/" } },
      { name: "Vidrift player host", url: "https://embed.vidrift.net/", headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", "Accept": "text/html,application/xhtml+xml" } }
    ];
    const results = await Promise.all(probes.map(async (probe) => {
      const controller = new AbortController();
      const started = Date.now();
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        const response = await fetch(probe.url, { method: "GET", headers: probe.headers, redirect: "follow", signal: controller.signal });
        const body = await response.text();
        const sample = body.slice(0, 240).replace(/[\\r\\n\\t]+/g, " ").replace(/\\s{2,}/g, " ").trim();
        const lower = body.slice(0, 20000).toLowerCase();
        return {
          name: probe.name,
          status: response.status,
          ok: response.ok,
          finalUrl: response.url,
          contentType: response.headers.get("content-type") || "",
          bytes: Buffer.byteLength(body),
          elapsedMs: Date.now() - started,
          challengeLikely: /just a moment|cf-chl-|cloudflare|verify you are human|checking your browser|attention required/.test(lower),
          sample
        };
      } catch (error) {
        return { name: probe.name, error: error && error.name === "AbortError" ? "timeout" : String(error && error.message || error), elapsedMs: Date.now() - started };
      } finally {
        clearTimeout(timer);
      }
    }));
    res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ diagnostic: "4K Lab fixed upstream probes", generatedAt: new Date().toISOString(), results }));
    return;
  }

  if (pathname === "/health") {
    res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ status: "ok", service: "direct-streams-stremio", version: "1.1.0" }));
    return;
  }

  try {
    const clientAddress = effectiveClientAddress(req.socket.remoteAddress, req.headers["x-forwarded-for"]);
    const response = await route(pathname, query, baseUrl, { clientAddress });
    res.writeHead(response.status, response.headers);
    if (req.method === "HEAD") {
      res.end();
    } else {
      res.end(response.body);
    }
  } catch (err) {
    console.error("[Server Error]", err);
    res.writeHead(500, CORS_HEADERS);
    res.end(JSON.stringify({ error: "Internal server error" }));
  }
});

server.listen(PORT, HOST, () => {
  const localUrl = `http://127.0.0.1:${PORT}/manifest.json`;
  const stremioUrl = `stremio://127.0.0.1:${PORT}/manifest.json`;
  console.log(`
🚀 Direct Streams Providers (Stremio & WuPlay Add-on)
────────────────────────────────────────────────────
📡 Local URL:   ${localUrl}
📺 Stremio URL: ${stremioUrl}
⚡ Status:      Listening on ${HOST}:${PORT}
────────────────────────────────────────────────────
Install in Stremio / WuPlay by pasting:
  ${localUrl}
`);
});
