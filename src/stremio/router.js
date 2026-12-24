/**
 * Stremio / WuPlay Add-on Router.
 *
 * Implements the official Stremio Addon Protocol specification:
 *   - GET /manifest.json
 *   - GET /stream/:type/:id.json
 *   - GET /subtitles/:type/:id.json
 *   - GET /subtitles/file.srt?url=... (ExoPlayer MIME & extension bridge)
 *
 * Compatible with Stremio and WuPlay (Android TV, Desktop, Web).
 */

const fs = require("fs");
const pathModule = require("path");
const { resolveTmdbId } = require("./id-resolver");
const { toIso6392 } = require("./languages");
const { getStreams: getMovyStreams, fetchSubtitles: fetchMovySubtitles } = require("../movy/index");
const { getStreams: getTorboxStreams } = require("../torbox/index");
const { getStreams: getVidlinkStreams } = require("../vidlink/index");
const { getStreams: get7MoviesStreams } = require("../7movies/index");
const { getStreams: getCinejoyStreams } = require("../cinejoy/index");
const { getStreams: getSweetFoxStreams } = require("../sweetfox/index");
const { getStreams: getMovieNerdsStreams } = require("../movienerds/index");
const { cinefork: getCineforkStreams, cinemaos: getCinemaOSStreams, pressplay: getPressPlayStreams } = require("../fmhyforks/index");
const { getStreams: getAtlanticStreams } = require("../atlantic/index");
const { getStreams: getShuttleTvStreams } = require("../shuttletv/index");
const { getStreams: getArrowTvStreams } = require("../arrowtv/index");
const { getStreams: getVidyStreams } = require("../vidy/index");
const { getStreams: getCineLiteStreams } = require("../cinelite/index");
const { getStreams: getPopcornMoviesStreams } = require("../popcornmovies/index");
const { getStreams: getVivariumStreams } = require("../vivarium/index");
const { getStreams: getFprimeStreams } = require("../fprime/index");
const { getStreams: getMappleStreams } = require("../mapple/index");
const { getStreams: getRiveStreamStreams } = require("../rivestream/index");
const { getStreams: getFrameXTVStreams } = require("../framextv/index");
const { getStreams: getVidFastStreams } = require("../vidfast/index");
const { getStreams: getVidRockStreams } = require("../vidrock/index");
const { getStreams: get4KHDHubStreams } = require("../4khdhub/index");
const { getStreams: getHDPlay4uStreams } = require("../hdplay4u/index");
const { getStreams: getDahmerMoviesStreams } = require("../dahmermovies/index");
const { getStreams: getDahmerMoviesTVStreams } = require("../dahmermovies-tv/index");
const { getStreams: getPlavioHDStreams } = require("../plaviohd/index");
const { getStreams: get111477Streams } = require("../111477/index");
const { getStreams: getZxcStreamStreams } = require("../zxcstream/index");
const { getStreams: getDexterStreams } = require("../dexter/index");
const { getStreams: getCineVoodStreams } = require("../cinevood/index");
const { getStreams: getFlyStreamStreams } = require("../flystream/index");
const { CORS_HEADERS } = require("./http-constants");
const { handleSubtitleProxy } = require("./subtitle-proxy");
const { companionAllowed } = require("./client-address-private-network-check");
const { VARIANT_PATH, resolveVariantUrl, renderVariantPlaylist } = require("../shared/hls-variant-playlist");
const { resolveWithEasyProxy } = require("../shared/easyproxy-extractor");

// Companion responses carry live session cookies: no CORS headers (Nuvio's native fetch does not
// need them, and `Access-Control-Allow-Origin: *` would let any web page a LAN browser opens read
// them), and never cached by intermediaries.
const COMPANION_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
// Title metadata the client already resolved (the provider sends title / imdb / year in the
// companion query). Validated strictly; anything off is dropped and the server looks it up itself.
function companionMeta(query) {
  const title = typeof query.title === "string" ? query.title.trim() : "";
  if (!title || title.length > 200) return undefined;
  const imdbId = /^tt\d{1,10}$/.test(query.imdb || "") ? query.imdb : undefined;
  const year = /^\d{4}$/.test(query.year || "") ? parseInt(query.year, 10) : undefined;
  return { title, imdbId, year };
}

const COMPANION_PATHS = new Set(["/companion/flystream", "/api/flystream/streams", "/companion/flystream/cookies"]);

// Read-through file cache keyed by path, invalidated by mtime: one stat() per request instead of
// a full read + parse (+ regex rewrite for providers). A rebuild (new mtime) is picked up live.
// Bounded by the number of distinct files under providers/ plus the manifest.
const fileCache = new Map();
function readCached(filepath, transform) {
  try {
    const mtime = fs.statSync(filepath).mtimeMs;
    const hit = fileCache.get(filepath);
    if (hit && hit.mtime === mtime) return hit.value;
    const value = transform(fs.readFileSync(filepath, "utf8"));
    fileCache.set(filepath, { mtime, value });
    return value;
  } catch (err) {
    // Missing file / no fs on edge runtimes is a plain 404; anything else is worth a log line.
    if (err && err.code !== "ENOENT") console.warn(`[StremioRouter] ${filepath}: ${err.message || err}`);
    return null;
  }
}

const ROOT_MANIFEST_PATH = pathModule.join(__dirname, "../../manifest.json");
// The combined manifest body is built once per manifest.json mtime, not per request.
function getManifestBody() {
  const body = readCached(ROOT_MANIFEST_PATH, (text) => {
    const combined = Object.assign({}, MANIFEST);
    const root = JSON.parse(text);
    if (root && Array.isArray(root.scrapers)) combined.scrapers = root.scrapers;
    return JSON.stringify(combined, null, 2);
  });
  return body || JSON.stringify(MANIFEST, null, 2);
}

// Serve-time companion URL injection; tracked provider files never carry LAN addresses.
// Throws if the build output no longer has the marker, so a bundler change cannot silently
// ship a provider without its companion URL.
const COMPANION_MARKER = /var BUILD_COMPANION_URL\s*=[^;]+;/;
function injectCompanionUrl(code, url) {
  if (!COMPANION_MARKER.test(code)) throw new Error("BUILD_COMPANION_URL marker missing in providers/flystream.js");
  return code.replace(COMPANION_MARKER, () => `var BUILD_COMPANION_URL = ${JSON.stringify(url)};`);
}

const MANIFEST = {
  id: "community.directstreamsproviders",
  version: "1.1.0",
  name: "DD-Sremio 4K Lab",
  description: "🟢 4K Lab provider test: PlavioHD (Movies4u, MoviesDrive, MoviesHunt), VidRock, 4KHDHub, HDPlay4u, DahmerMovies, DahmerMovies-TV, RiveStream, FrameXTV, VidFast, MovieBox, MovieNerds, Cinefork, CinemaOS, and PressPlay.",
  resources: ["stream", "subtitles"],
  types: ["movie", "series"],
  idPrefixes: ["tt", "tmdb:"],
  catalogs: [],
  behaviorHints: {
    configurable: false,
    configurationRequired: false,
  },
};

// Providers are queried in parallel and their results are returned in this display order.
const PROVIDERS = [
  { tag: "RiveStream", getStreams: getRiveStreamStreams },
  { tag: "FrameXTV", getStreams: getFrameXTVStreams },
  { tag: "VidFast", getStreams: getVidFastStreams },
  { tag: "VidRock", getStreams: getVidRockStreams },
  { tag: "4KHDHub", getStreams: get4KHDHubStreams },
  { tag: "HDPlay4u", getStreams: getHDPlay4uStreams },
  { tag: "DahmerMovies", getStreams: getDahmerMoviesStreams },
  { tag: "DahmerMovies-TV", getStreams: getDahmerMoviesTVStreams },
  { tag: "PlavioHD", getStreams: getPlavioHDStreams },
  { tag: "MovieBox", getStreams: require("../moviebox/index").getStreams },
  { tag: "MovieNerds", getStreams: getMovieNerdsStreams },
  { tag: "Cinefork", getStreams: getCineforkStreams },
  { tag: "CinemaOS", getStreams: getCinemaOSStreams },
  { tag: "PressPlay", getStreams: getPressPlayStreams },
]; // Isolated FMHY fork provider trial.

// Each provider gets this long; a late provider is dropped from the response instead of
// holding it open. Response time is bounded by max(deadline), not by the slowest upstream.
const envDeadline =
  typeof process !== "undefined" && process.env ? parseInt(process.env.PROVIDER_DEADLINE_MS || "", 10) : NaN;
// Keep the normal provider budget, but give Cinejoy time to check all active servers.
const PROVIDER_DEADLINE_MS = envDeadline > 0 ? envDeadline : 22000;
const envCinejoyDeadline = typeof process !== "undefined" && process.env ? parseInt(process.env.CINEJOY_PROVIDER_DEADLINE_MS || "", 10) : NaN;
const CINEJOY_PROVIDER_DEADLINE_MS = envCinejoyDeadline > 0 ? envCinejoyDeadline : Math.max(PROVIDER_DEADLINE_MS, 70000);
const MOVY_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.MOVY_PROVIDER_DEADLINE_MS || 30000));
const TORBOX_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.TORBOX_PROVIDER_DEADLINE_MS || 22000));
const VIDLINK_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.VIDLINK_PROVIDER_DEADLINE_MS || 18000));
const MOVIENERDS_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.MOVIENERDS_PROVIDER_DEADLINE_MS || 22000));
const CINEMAOS_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.CINEMAOS_PROVIDER_DEADLINE_MS || 65000));
const SWEETFOX_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.SWEETFOX_PROVIDER_DEADLINE_MS || 30000));
const ARROWTV_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.ARROWTV_PROVIDER_DEADLINE_MS || 30000));
const VIDY_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.VIDY_PROVIDER_DEADLINE_MS || 10000));
const CINELITE_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.CINELITE_PROVIDER_DEADLINE_MS || 18000));
const POPCORN_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.POPCORN_PROVIDER_DEADLINE_MS || 30000));
const VIVARIUM_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.VIVARIUM_PROVIDER_DEADLINE_MS || 45000));
const FPRIME_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.FPRIME_PROVIDER_DEADLINE_MS || 35000));
const MAPPLE_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.MAPPLE_PROVIDER_DEADLINE_MS || 40000));
const RIVESTREAM_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.RIVESTREAM_PROVIDER_DEADLINE_MS || 30000));
const FRAMEXTV_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.FRAMEX_PROVIDER_DEADLINE_MS || 45000));
const VIDFAST_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.VIDFAST_PROVIDER_DEADLINE_MS || 60000));
const VIDROCK_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.VIDROCK_PROVIDER_DEADLINE_MS || 55000));
const FOURKHDHUB_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.FOURKHDHUB_PROVIDER_DEADLINE_MS || 55000));
const HDPLAY4U_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.HDPLAY4U_PROVIDER_DEADLINE_MS || 35000));
const DAHMER_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.DAHMER_PROVIDER_DEADLINE_MS || 25000));
const DEXTER_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.DEXTER_PROVIDER_DEADLINE_MS || 18000));
const CINEVOOD_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.CINEVOOD_PROVIDER_DEADLINE_MS || 30000));
const SEVEN_MOVIES_PROVIDER_DEADLINE_MS = Math.max(PROVIDER_DEADLINE_MS, Number(process.env.SEVEN_MOVIES_PROVIDER_DEADLINE_MS || 18000));
// ShuttleTV currently has slow/unreachable CineSrc workers on hosted egress. Keep it
// from holding the entire Stremio response open; other providers must return promptly.
const SHUTTLETV_PROVIDER_DEADLINE_MS = Math.max(10000, Number(process.env.SHUTTLETV_PROVIDER_DEADLINE_MS || 18000));

// Identical concurrent stream requests (players often fire the same one 2-3 times while the
// sheet opens) share one resolution: k duplicates cost 1 x P provider calls, not k x P.
const inflightStreams = new Map();

function withDeadline(promise, ms, tag) {
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[StremioRouter] ${tag} missed the ${ms}ms deadline, skipped`);
      resolve([]);
    }, ms);
  });
  return Promise.race([Promise.resolve(promise).catch(() => []), deadline]).then((value) => {
    clearTimeout(timer);
    return value;
  });
}

/**
 * Parses raw Stremio id (e.g. "tt0468569", "tt0903747:1:1", "tmdb:1396:2:3")
 */
function parseIdParams(rawId) {
  const parts = String(rawId || "").split(":");
  let season = null;
  let episode = null;

  if (rawId.startsWith("tmdb:")) {
    // tmdb:1396 or tmdb:1396:1:1
    if (parts.length >= 4) {
      season = parseInt(parts[2], 10);
      episode = parseInt(parts[3], 10);
    }
  } else if (parts.length >= 3) {
    // tt0903747:1:1
    season = parseInt(parts[1], 10);
    episode = parseInt(parts[2], 10);
  }

  return { season, episode };
}

/**
 * Wraps subtitle URL into an ExoPlayer-compatible .srt route if needed
 */
function formatSubtitleUrl(url, baseUrl) {
  if (!url) return "";
  if (!baseUrl) return url;
  if (url.includes(".srt") || url.includes(".vtt")) return url;
  return `${baseUrl}/subtitles/file.srt?url=${encodeURIComponent(url)}`;
}

// Maps provider subtitle tracks to Stremio subtitle objects (ISO 639-2 + .srt bridge)
function mapSubtitles(rawSubs, baseUrl) {
  return rawSubs.map((sub, idx) => {
    const langCode = toIso6392(sub.language || sub.lang || sub.name);
    return {
      id: `${langCode}_${idx}`,
      url: formatSubtitleUrl(sub.url, baseUrl),
      lang: langCode,
      name: sub.name || sub.display || langCode,
    };
  });
}

/**
 * VidRift is a browser-only fallback, not a native media stream. Keep it available
 * as an explicit externalUrl so users can still open the multi-server player.
 */
function createVidRiftExternalStream(type, tmdbId, season, episode) {
  const id = String(tmdbId || "").trim();
  if (!/^\d+$/.test(id)) return null;
  let route;
  if (type === "tv" || type === "series") {
    const s = Math.max(1, parseInt(season, 10) || 1);
    const ep = Math.max(1, parseInt(episode, 10) || 1);
    route = "/embed/tv/" + id + "/" + s + "/" + ep;
  } else {
    route = "/embed/movie/" + id;
  }
  return {
    name: "7Movies - VidRift (multi-server)",
    title: "Open in browser: multi-server player (not in-app playback)",
    externalUrl: "https://embed.vidrift.net" + route + "?download=1",
  };
}

function torboxQualityRank(stream) {
  const quality = [stream.quality, stream.resolution, stream.title, stream.name]
    .filter(Boolean).join(" ").toLowerCase();
  if (/\b4k\b|2160/.test(quality)) return 0;
  if (/\b1080\b|fhd|full[ -]?hd/.test(quality)) return 1;
  if (/\b(720|576|480|360)\b|\bhd\b/.test(quality)) return 2;
  return 3;
}

function torboxSizeBytes(stream) {
  const hints = stream.behaviorHints || {};
  for (const value of [hints.videoSize, stream.videoSize, stream.size, stream.fileSize, stream.filesize]) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
    if (typeof value === "string") {
      const match = value.match(/([\d.]+)\s*(bytes?|b|kb|kib|mb|mib|gb|gib|tb|tib)\b/i);
      if (match) {
        const amount = Number(match[1]);
        const unit = match[2].toLowerCase();
        const power = /^(kb|mb|gb|tb)$/.test(unit) ? 1000 : 1024;
        const exponent = ({ b: 0, byte: 0, bytes: 0, kb: 1, kib: 1, mb: 2, mib: 2, gb: 3, gib: 3, tb: 4, tib: 4 })[unit];
        if (Number.isFinite(amount) && exponent !== undefined) return amount * Math.pow(power, exponent);
      }
    }
  }
  const text = [stream.title, stream.name].filter(Boolean).join(" ");
  const match = text.match(/([\d.]+)\s*(KB|KiB|MB|MiB|GB|GiB|TB|TiB)\b/i);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const power = /^(kb|mb|gb|tb)$/.test(unit) ? 1000 : 1024;
  const exponent = ({ kb: 1, kib: 1, mb: 2, mib: 2, gb: 3, gib: 3, tb: 4, tib: 4 })[unit];
  return Number.isFinite(amount) ? amount * Math.pow(power, exponent) : null;
}

function formatTorboxSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return value.toFixed(unit >= 2 ? 2 : 0) + " " + units[unit];
}

/**
 * Transforms internal provider streams to Stremio Stream objects.
 * Providers attach one shared subtitle array to all their streams; `subMemo` (one per
 * response) maps each distinct array once, so S streams x T subtitles cost O(S + T)
 * instead of O(S x T) mapping work and allocations.
 */
function toStremioStream(s, providerTag, baseUrl, subMemo) {
  let subtitles = [];
  if (Array.isArray(s.subtitles)) {
    subtitles = subMemo ? subMemo.get(s.subtitles) : undefined;
    if (!subtitles) {
      subtitles = mapSubtitles(s.subtitles, baseUrl);
      if (subMemo) subMemo.set(s.subtitles, subtitles);
    }
  }

  const subCount = subtitles.length ? ` | 💬 ${subtitles.length} subs` : "";
  const directTag = "⚡ Direct CDN (No Debrid)";
  // Matrix-style presentation is deliberately limited to Cinejoy. This changes only
  // Stremio labels; server discovery, extraction, URLs and playback headers stay untouched.
  const isCinejoy = providerTag === "Cinejoy";
  const isShuttleTV = providerTag === "ShuttleTV";
  const isMovy = providerTag === "Movy";
  const isTorbox = providerTag === "Torbox";
  const isVidLink = providerTag === "VidLink";
  const isMovieNerds = providerTag === "MovieNerds";
  const isAtlantic = providerTag === "Atlantic";
  const isArrowTV = providerTag === "ArrowTV";
  const isLabServerProvider = providerTag === "RiveStream" || providerTag === "FrameXTV" || providerTag === "VidFast" || providerTag === "MovieBox";
  const isNewLabProvider = ["VidRock", "4KHDHub", "HDPlay4u", "DahmerMovies", "DahmerMovies-TV", "PlavioHD"].includes(providerTag);

  const cinejoyServer = isCinejoy
    ? String(s.name || "")
        .replace(/^Cinejoy\s*[-·]?\s*/i, "")
        .replace(/\s*[-·]\s*HLS$/i, "")
        .trim()
        .toUpperCase()
    : "";
  const mediaIcon = /^S\d+E\d+/i.test(s.title || "") ? "📺" : "🎬";
  const cinejoyTitle = String(s.title || s.quality || "STREAM");
  const serverName = cinejoyTitle.split(/\s*[•·]\s*/)[0].trim();
  const serverIcon = ({ light: "🔥", nebula: "🌌", polaris: "⚡", lisbon: "🌅", sirius: "🌠" })[serverName.toLowerCase()] || "🎬";
  const qualityIcon = /4K|2160|1440/i.test(String(s.quality || s.resolution || "")) ? "💎" : /1080|FHD/i.test(String(s.quality || s.resolution || "")) ? "⭐" : "🎥";
  const metadataPills = [
    s.encode ? `🟢 ${String(s.encode).toUpperCase()}` : "",
    Array.isArray(s.visualTags) && s.visualTags.length ? `🌈 ${s.visualTags.join(" ✨ ")}` : "",
    Array.isArray(s.audioTags) && s.audioTags.length ? `🎧 ${s.audioTags.join(" 🔊 ")}` : "",
    Array.isArray(s.languages) && s.languages.length ? `🌍 ${s.languages.join(", ")}` : "",
    subtitles.length ? `💬 ${subtitles.length} SUBS` : "",
  ].filter(Boolean);
  const resolutionLabel = s.resolution ? String(s.resolution).toUpperCase() : "";
  const torboxQualityText = [s.quality, s.resolution, s.title, s.name]
    .filter(Boolean).join(" ").toUpperCase();
  const torboxDetectedQuality = /\\b4K\\b|2160P?/.test(torboxQualityText) ? "4K"
    : /\\b1080P?\\b|FHD|FULL[ -]?HD/.test(torboxQualityText) ? "FHD 1080P"
    : /\\b720P?\\b|\\bHD\\b/.test(torboxQualityText) ? "HD 720P"
    : /\\b(576|480|360)P?\\b/.test(torboxQualityText) ? (torboxQualityText.match(/\\b(576|480|360)P?\\b/) || [])[0]
    : "";
  const allQualityText = [s.quality, s.resolution, s.title, s.name].filter(Boolean).join(" ").toUpperCase();
  const detectedQualityLabel = /\\b(?:4K|2160P?)\\b/.test(allQualityText) ? "4K"
    : /\\b(?:1080P?|FHD)\\b|FULL[ -]?HD/.test(allQualityText) ? "FHD 1080P"
    : /\\b(?:720P?|HD)\\b/.test(allQualityText) ? "HD 720P"
    : /\\b(?:576|480|360)P?\\b/.test(allQualityText) ? (allQualityText.match(/\\b(?:576|480|360)P?\\b/) || [])[0]
    : "";
  const qualityLabel = s.quality ? String(s.quality).toUpperCase() : (resolutionLabel || detectedQualityLabel || "AUTO");
  const movyServerName = String(s.name || "").replace(/^Movy\s*/i, "").replace(/\s*-\s*(?:4K|\d{3,4}p|Auto|Unknown).*$/i, "").trim();
  const movyIcon = ({ miami: "🌴", boise: "🏔️", delhi: "🇮🇳" })[movyServerName.toLowerCase().split(/\s+/)[0]] || "🎬";
  const movyQualityIcon = /4K/i.test(qualityLabel) || Number.parseInt(qualityLabel, 10) >= 2160 ? "💎" : Number.parseInt(qualityLabel, 10) >= 1080 ? "⭐" : "🎥";
  const cinejoyDetails = `${serverIcon} ${serverName}  •  ${qualityIcon} ${qualityLabel}  •  🎞️ HLS`;
  const labFormat = String(s.title || "").split(/[•·]/)[2]?.trim().toUpperCase() || "HLS";
  const labServerDetails = `${serverIcon} ${serverName}  •  ${qualityIcon} ${qualityLabel}  •  🎞️ ${labFormat}`;
  // Provider-specific presentation changes only Stremio labels; stream URLs, headers,
  // subtitles and playback behavior remain untouched.
  const torboxSourceName = String(s.name || "").replace(/^Torbox\\s*[-·|]?\\s*/i, "").trim();
  const torboxQualityIcon = /\\b4K\\b|2160/i.test(torboxQualityText) ? "💎"
    : /1080|FHD|FULL[ -]?HD/i.test(torboxQualityText) ? "⭐"
    : /720|\\bHD\\b|576|480|360/i.test(torboxQualityText) ? "🎥" : "📺";
  const torboxSizeLabel = formatTorboxSize(torboxSizeBytes(s));
  const torboxDetails = `${torboxSourceName ? torboxSourceName.toUpperCase() + "  •  " : ""}TORBOX  •  ${torboxQualityIcon} ${qualityLabel}${torboxSizeLabel ? "  •  📦 " + torboxSizeLabel : ""}`;
  const displayName = isCinejoy ? "🎬 Cinejoy" : providerTag === "PlavioHD" ? "🎬 MovieHunt" : (isLabServerProvider || isNewLabProvider) ? `🎬 ${providerTag}` : isShuttleTV ? "📺 ShuttleTV" : isVidLink ? "🎬 VidLink" : isMovy ? "🎬 Movy" : isMovieNerds ? "🎬 MovieNerds" : isAtlantic ? "🌊 Atlantic" : isArrowTV ? "🏹 ArrowTV" : isTorbox ? "🎬 Torbox" : "[DirectStreams] · " + (s.name || providerTag);
  const movyDetails = `${movyIcon} ${movyServerName.toUpperCase()}  •  ${movyQualityIcon} ${qualityLabel}  •  🎞️ HLS`;
  const vidlinkQualityIcon = /4K|2160|1440/i.test(qualityLabel) ? "💎"
    : /1080|FHD/i.test(qualityLabel) ? "⭐" : "🎥";
  const movieNerdsQualityIcon = /4K|2160|1440/i.test(qualityLabel) ? "💎"
    : /1080|FHD/i.test(qualityLabel) ? "⭐" : "🎥";
  const movieNerdsSource = String(s.name || "").replace(/^MovieNerds\s*[-·|]?\s*/i, "").trim();
  const movieNerdsDetails = `🧠 ${movieNerdsSource ? movieNerdsSource.toUpperCase() + "  •  " : ""}MOVIENERDS  •  ${movieNerdsQualityIcon} ${qualityLabel}  •  🎞️ HLS`;
  const atlanticServer = String(s.name || "").replace(/^Atlantic\\s*[-·|]?\\s*/i, "").trim();
  const atlanticDetails = `🌊 ${atlanticServer ? atlanticServer.toUpperCase() + "  •  " : ""}ATLANTIC  •  🎞️ HLS`;
  const arrowServer = String(s.name || "").replace(/^ArrowTV\\s*[-·|]?\\s*/i, "").trim();
  const arrowDetails = `🏹 ${arrowServer ? arrowServer.toUpperCase() + "  •  " : ""}ARROTV  •  ${movieNerdsQualityIcon} ${qualityLabel}  •  🎞️ HLS`;
  const newLabProviderIcon = ({ VidRock: "🪨", "4KHDHub": "💎", HDPlay4u: "▶️", DahmerMovies: "🎞️", "DahmerMovies-TV": "📺", PlavioHD: "🔎" })[providerTag] || "🎬";
  const newLabQualityIcon = /\\b(?:4K|2160P?)\\b/.test(allQualityText) ? "💎"
    : /\\b(?:1080P?|FHD)\\b|FULL[ -]?HD/.test(allQualityText) ? "⭐"
    : /\\b(?:720P?|HD)\\b/.test(allQualityText) ? "🎥"
    : /\\b(?:576|480|360)P?\\b/.test(allQualityText) ? "📼" : "📺";
  const newLabSizeLabel = formatTorboxSize(torboxSizeBytes(s));
  const newLabDetails = `${newLabProviderIcon} ${providerTag.toUpperCase()}  •  ${newLabQualityIcon} ${qualityLabel}${newLabSizeLabel ? "  •  📦 " + newLabSizeLabel : ""}  •  ${String(s.title || s.name || "STREAM").trim()}`;
  const plavioSource = String(s.name || "").match(/MoviesHunt/i) ? "MOVIESHUNT" : String(s.name || "").replace(/^PlavioHD\s*[•·-]?\s*/i, "").trim().toUpperCase() || "PLAVIOHD";
  const plavioDetails = `🔎 ${plavioSource}  •  ${newLabQualityIcon} ${qualityLabel}${newLabSizeLabel ? "  •  📦 " + newLabSizeLabel : ""}  •  ${String(s.title || "STREAM").trim()}`;
  // 4KHDHub supplies a structured release card in title/description. Present its
  // useful release metadata compactly rather than repeating the full card text.
  const hubRawTitle = String(s.title || s.name || "STREAM");
  const hubPrimaryLine = (hubRawTitle.split(/\s+📄\s+/)[0] || hubRawTitle).trim();
  const hubQuality = /4K|2160|UHD/i.test(String(s.quality || hubRawTitle)) ? "💎 4K UHD"
    : /1080|FHD/i.test(String(s.quality || hubRawTitle)) ? "⭐ 1080p FHD"
    : /720/i.test(String(s.quality || hubRawTitle)) ? "🎥 720p HD"
    : String(s.quality || "AUTO").toUpperCase();
  const hubTags = [
    /\bREMUX\b/i.test(hubRawTitle) ? "REMUX" : /\bBluRay\b/i.test(hubRawTitle) ? "BluRay" : /\bWEB-?DL\b/i.test(hubRawTitle) ? "WEB-DL" : /\bHDTV\b/i.test(hubRawTitle) ? "HDTV" : "",
    /\b(?:HEVC|x265|H\.?265)\b/i.test(hubRawTitle) ? "HEVC" : /\b(?:x264|H\.?264|AVC)\b/i.test(hubRawTitle) ? "x264" : "",
    /\bDolby Vision\b/i.test(hubRawTitle) ? "Dolby Vision" : /\bHDR10\+?\b/i.test(hubRawTitle) ? "HDR" : "",
    /\bAtmos\b/i.test(hubRawTitle) ? "Atmos" : /\bTrueHD\b/i.test(hubRawTitle) ? "TrueHD" : /\bDTS-?HD\b/i.test(hubRawTitle) ? "DTS-HD" : /\b(?:DDP|DD\+|EAC3)\b/i.test(hubRawTitle) ? "DDP" : "",
  ].filter(Boolean);
  const hubSize = String(s.size || "").trim() || (hubRawTitle.match(/\b[\d.]+\s*[GM]B\b/i) || [])[0] || "";
  const hubServer = /PixelServer/i.test(hubRawTitle) ? "PixelServer" : /Direct R2/i.test(hubRawTitle) ? "Direct R2" : /ZipDisk/i.test(hubRawTitle) ? "ZipDisk" : /\bFSL\b/i.test(hubRawTitle) ? "FSL" : "";
  const hubDetails = "💎 4KHDHUB  •  " + hubQuality + (hubTags.length ? "  •  " + hubTags.join(" • ") : "") + (hubSize ? "  •  📦 " + hubSize : "") + (hubServer ? "  •  🔗 " + hubServer : "");
  const hubFormattedTitle = hubPrimaryLine + "\n" + hubDetails;
  const displayTitle = providerTag === "4KHDHub" && !s.externalUrl
    ? hubFormattedTitle + subCount
    : providerTag === "PlavioHD" && !s.externalUrl
      ? plavioDetails + subCount
    : isNewLabProvider && !s.externalUrl
      ? newLabDetails + subCount
    : (isCinejoy || isShuttleTV) && !s.externalUrl
    ? cinejoyDetails + subCount
    : isLabServerProvider && !s.externalUrl
      ? labServerDetails + subCount
    : isVidLink && !s.externalUrl
      ? `🔗 VIDLINK  •  ${vidlinkQualityIcon} ${qualityLabel}` + subCount
      : isMovieNerds && !s.externalUrl
        ? movieNerdsDetails + subCount
      : isAtlantic && !s.externalUrl
        ? atlanticDetails + subCount
      : isArrowTV && !s.externalUrl
        ? arrowDetails + subCount
        : isMovy && !s.externalUrl
          ? movyDetails + (String(s.title || "").match(/Hindi/i) ? "  •  🇮🇳 HINDI" : "") + subCount
        : isTorbox && !s.externalUrl
          ? torboxDetails + subCount
          : s.externalUrl ? (s.title || s.name || "Open external player") : (s.title || s.quality || "Stream") + " · " + directTag + subCount;

  const stream = {
    name: displayName,
    title: displayTitle,
    subtitles,
  };
  if (typeof s.externalUrl === "string" && /^https:\/\//i.test(s.externalUrl)) {
    stream.externalUrl = s.externalUrl;
    return stream;
  }
  stream.url = resolveVariantUrl(s.url, baseUrl);
  stream.behaviorHints = s.behaviorHints || {
    notWebReady: true,
    proxyHeaders: { request: s.headers || {} },
  };
  return stream;
}

/**
 * Handles stream requests for /stream/:type/:id.json
 */
function handleStreams(type, rawId, baseUrl) {
  const key = `${type}|${rawId}|${baseUrl}`;
  const pending = inflightStreams.get(key);
  if (pending) return pending;
  const work = resolveStreams(type, rawId, baseUrl).finally(() => inflightStreams.delete(key));
  inflightStreams.set(key, work);
  return work;
}

async function resolveStreams(type, rawId, baseUrl) {
  try {
    const normType = type === "series" || type === "tv" ? "tv" : "movie";
    const { season, episode } = parseIdParams(rawId);
    const imdbId = /^tt\d{1,10}(?::|$)/.test(rawId) ? rawId.split(":")[0] : "";
    const tmdbId = await resolveTmdbId(rawId, normType);

    if (!tmdbId) {
      return { streams: [] };
    }

    // Query all providers in parallel, each bounded by its deadline
    const results = await Promise.all(
      PROVIDERS.map((p) =>
        withDeadline(
          (p.tag === "Torbox" || p.tag === "111477" || p.tag === "ZXCStream")
            ? p.getStreams(tmdbId, normType, season, episode, imdbId)
            : p.tag === "MovieBox" || p.tag === "PlavioHD"
              ? p.getStreams(tmdbId, normType, season, episode, imdbId)
              : p.tag === "MovieNerds" || p.tag === "Cinefork" || p.tag === "CinemaOS" || p.tag === "PressPlay" || p.tag === "SweetFox" || p.tag === "Atlantic" || p.tag === "ArrowTV"
              ? p.getStreams(tmdbId, normType, season, episode, { imdbId })
              : p.getStreams(tmdbId, normType, season, episode),
          p.tag === "Cinejoy" ? CINEJOY_PROVIDER_DEADLINE_MS : p.tag === "VidLink" ? VIDLINK_PROVIDER_DEADLINE_MS : p.tag === "Movy" ? MOVY_PROVIDER_DEADLINE_MS : p.tag === "SweetFox" ? SWEETFOX_PROVIDER_DEADLINE_MS : p.tag === "MovieNerds" ? MOVIENERDS_PROVIDER_DEADLINE_MS : p.tag === "CinemaOS" ? CINEMAOS_PROVIDER_DEADLINE_MS : p.tag === "ArrowTV" ? ARROWTV_PROVIDER_DEADLINE_MS : p.tag === "Vidy" ? VIDY_PROVIDER_DEADLINE_MS : p.tag === "CineLite" ? CINELITE_PROVIDER_DEADLINE_MS : p.tag === "PopcornMovies" ? POPCORN_PROVIDER_DEADLINE_MS : p.tag === "Vivarium" ? VIVARIUM_PROVIDER_DEADLINE_MS : p.tag === "fprime" ? FPRIME_PROVIDER_DEADLINE_MS : p.tag === "Mapple" ? MAPPLE_PROVIDER_DEADLINE_MS : p.tag === "RiveStream" ? RIVESTREAM_PROVIDER_DEADLINE_MS : p.tag === "FrameXTV" ? FRAMEXTV_PROVIDER_DEADLINE_MS : p.tag === "VidFast" ? VIDFAST_PROVIDER_DEADLINE_MS : p.tag === "VidRock" ? VIDROCK_PROVIDER_DEADLINE_MS : p.tag === "4KHDHub" ? FOURKHDHUB_PROVIDER_DEADLINE_MS : p.tag === "HDPlay4u" ? HDPLAY4U_PROVIDER_DEADLINE_MS : (p.tag === "DahmerMovies" || p.tag === "DahmerMovies-TV") ? DAHMER_PROVIDER_DEADLINE_MS : p.tag === "PlavioHD" ? 50000 : p.tag === "Dexter" ? DEXTER_PROVIDER_DEADLINE_MS : p.tag === "CineVood" ? CINEVOOD_PROVIDER_DEADLINE_MS : p.tag === "Torbox" ? TORBOX_PROVIDER_DEADLINE_MS : p.tag === "7Movies" ? SEVEN_MOVIES_PROVIDER_DEADLINE_MS : p.tag === "ShuttleTV" ? Math.max(10000, Number(process.env.SHUTTLETV_PROVIDER_DEADLINE_MS || 18000)) : PROVIDER_DEADLINE_MS,
          p.tag
        )
      )
    );

    const streams = [];
    const subMemo = new Map();
    for (let i = 0; i < PROVIDERS.length; i++) {
      const list = results[i];
      if (!Array.isArray(list)) continue;
      const resolvedList = await Promise.all(list.map(async (original) => {
        let s = original;
        // Providers opt in explicitly with extractorUrl. Existing direct media URLs
        // are left untouched; EasyProxy only sees source-page hosts on its allowlist.
        if (s && s.extractorUrl) {
          try {
            const extracted = await resolveWithEasyProxy(s.extractorUrl);
            if (extracted && extracted.url) {
              const headers = Object.assign({}, s.headers || {}, extracted.headers || {});
              s = Object.assign({}, s, {
                url: extracted.url,
                headers,
                extractorUrl: undefined,
                behaviorHints: {
                  ...(s.behaviorHints || {}),
                  notWebReady: true,
                  proxyHeaders: { request: headers },
                },
              });
            }
          } catch (error) {
            console.warn("[EasyProxy] Optional extraction failed:", error && error.message ? error.message : error);
          }
        }
        return s;
      }));
      for (const s of resolvedList) {
        streams.push(toStremioStream(s, PROVIDERS[i].tag, baseUrl, subMemo));
      }
    }

    // Smart Play ordering: put the best advertised resolution first, then FHD.
    // Keep every candidate so Stremio can still offer alternatives if a source fails.
    // This ranks streams; Stremio itself controls whether playback starts automatically.
    const displayRank = (stream) => {
      const value = [stream && stream.title, stream && stream.name].filter(Boolean).join(" ").toUpperCase();
      if (/\b(?:4K|2160P?)\b|\bUHD\b/.test(value)) return 0;
      if (/\b1440P?\b|\bQHD\b/.test(value)) return 1;
      if (/\b(?:1080P?|FHD)\b|FULL[ -]?HD/.test(value)) return 2;
      if (/\b720P?\b|\bHD\b/.test(value)) return 3;
      if (/\b(?:576|480|360)P?\b|\bSD\b/.test(value)) return 4;
      return 5;
    };
    streams.sort((a, b) => displayRank(a) - displayRank(b));
    return { streams };
  } catch (err) {
    console.error("[StremioRouter] Error resolving streams:", err);
    return { streams: [] };
  }
}

/**
 * Handles subtitle requests for /subtitles/:type/:id.json and /subtitles/:type/:id/:extra.json
 */
async function handleSubtitles(type, rawId, baseUrl) {
  try {
    const normType = type === "series" || type === "tv" ? "tv" : "movie";
    const { season, episode } = parseIdParams(rawId);
    const tmdbId = await resolveTmdbId(rawId, normType);

    if (!tmdbId) {
      return { subtitles: [] };
    }

    let rawSubs = [];
    try {
      rawSubs = await fetchMovySubtitles(tmdbId, normType, season, episode);
    } catch (e) {
      rawSubs = [];
    }

    const subtitles = mapSubtitles(Array.isArray(rawSubs) ? rawSubs : [], baseUrl);

    return { subtitles };
  } catch (err) {
    console.error("[StremioRouter] Error resolving subtitles:", err);
    return { subtitles: [] };
  }
}

/**
 * Central request router
 * @param {string} path - Request URL pathname
 * @param {object} [query={}] - Parsed query parameters
 * @param {string} [baseUrl=""] - Base URL of the current server (for generating absolute URLs)
 * @returns {Promise<{ status: number, headers: object, body: string }>}
 */
async function route(path, query = {}, baseUrl = "", requestInfo = {}) {
  // Strip trailing slashes and decode (a malformed %-escape is a client error, not a 500)
  let cleanPath;
  try {
    cleanPath = decodeURIComponent(path.replace(/\/+$/, "") || "/");
  } catch (e) {
    return { status: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: "Malformed path" }) };
  }

  // Route 1: Root or manifest (dual compatibility for Stremio and Nuvio plugin manifest)
  if (cleanPath === "" || cleanPath === "/" || cleanPath === "/manifest.json") {
    return { status: 200, headers: CORS_HEADERS, body: getManifestBody() };
  }

  // Route 2: Subtitle proxy endpoint /subtitles/file.srt?url=...
  if (cleanPath === "/subtitles/file.srt" || cleanPath === "/subtitles/file.vtt") {
    return handleSubtitleProxy(query.url);
  }

  // Route 3: Subtitles endpoint /subtitles/:type/:id.json and /subtitles/:type/:id/:extra.json
  const subMatch = cleanPath.match(/^\/subtitles\/([^/]+)\/([^/]+?)(?:\/.*)?\.json$/);
  if (subMatch) {
    const type = subMatch[1];
    const id = subMatch[2];
    const result = await handleSubtitles(type, id, baseUrl);
    return {
      status: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify(result),
    };
  }

  // Route 4: Stream endpoint /stream/:type/:id.json
  const streamMatch = cleanPath.match(/^\/stream\/([^/]+)\/([^/]+)\.json$/);
  if (streamMatch) {
    const type = streamMatch[1];
    const id = streamMatch[2];
    const result = await handleStreams(type, id, baseUrl);
    return {
      status: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify(result),
    };
  }

  // Companion routes: private-network clients only (see client-address-private-network-check.js).
  if (COMPANION_PATHS.has(cleanPath) && !companionAllowed(requestInfo.clientAddress)) {
    return { status: 403, headers: COMPANION_HEADERS, body: JSON.stringify({ error: "Companion is LAN-only" }) };
  }

  // Route 5: Companion endpoint for FlyStream (used by client-side QuickJS / Nuvio)
  if (cleanPath === "/companion/flystream" || cleanPath === "/api/flystream/streams") {
    const tmdbId = query.tmdbId || query.id;
    const mediaType = query.type || query.mediaType || "movie";
    const season = query.season ? parseInt(query.season, 10) : 1;
    const episode = query.episode ? parseInt(query.episode, 10) : 1;
    const streams = tmdbId
      ? await getFlyStreamStreams(tmdbId, mediaType, season, episode, {
          skipCompanion: true,
          splitVariants: true,
          meta: companionMeta(query),
        })
      : [];
    // Fresh objects with resolved variant URLs; the cached originals keep the placeholder.
    const out = streams.map((s) => {
      const url = resolveVariantUrl(s.url, baseUrl);
      return url === s.url ? s : Object.assign({}, s, { url });
    });
    return {
      status: 200,
      headers: COMPANION_HEADERS,
      body: JSON.stringify({ ok: out.length > 0, streams: out }),
    };
  }

  // Route 5b: single-variant HLS master for FlyStream's ".ts"-named variant playlists. Echoes an
  // allowlisted URL only; no upstream request (see shared/hls-variant-playlist.js).
  if (cleanPath === VARIANT_PATH) {
    const r = renderVariantPlaylist(query);
    return {
      status: r.status,
      headers: { ...CORS_HEADERS, "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store" },
      body: r.body,
    };
  }

  // Route 6: Companion session cookies endpoint
  if (cleanPath === "/companion/flystream/cookies") {
    const cb = typeof challengeBrowser !== "undefined" ? challengeBrowser : null;
    const cookies = cb && typeof cb.getCookies === "function" ? await cb.getCookies() : "";
    const userAgent = cb && typeof cb.getUserAgent === "function" ? await cb.getUserAgent() : "";
    return {
      status: 200,
      headers: COMPANION_HEADERS,
      body: JSON.stringify({ ok: !!cookies, cookies: cookies, userAgent: userAgent }),
    };
  }

  // Route 7: Static provider files for Nuvio plugin installations (/providers/:file.js)
  const providerMatch = cleanPath.match(/^\/providers\/([a-zA-Z0-9_.-]+\.js)$/);
  if (providerMatch) {
    const filename = providerMatch[1];
    const filepath = pathModule.join(__dirname, "../../providers", filename);
    // The env is fixed for the process lifetime, so caching the injected text per mtime is safe.
    const envCompanionUrl = typeof process !== "undefined" && process.env ? process.env.FLYSTREAM_COMPANION_URL : "";
    const code = readCached(filepath, (text) =>
      filename === "flystream.js" && envCompanionUrl ? injectCompanionUrl(text, envCompanionUrl) : text
    );
    if (code !== null) {
      return {
        status: 200,
        headers: { ...CORS_HEADERS, "Content-Type": "application/javascript; charset=utf-8" },
        body: code,
      };
    }
  }

  // 404 Not Found
  return {
    status: 404,
    headers: CORS_HEADERS,
    body: JSON.stringify({ error: "Not found" }),
  };
}

module.exports = {
  injectCompanionUrl,
  createVidRiftExternalStream,
  toStremioStream,
  MANIFEST,
  CORS_HEADERS,
  route,
  handleStreams,
  handleSubtitles,
};
