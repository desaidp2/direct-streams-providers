// CineVood adapter for the isolated 4K Lab.
// Conservative implementation: exact TMDB title/year match, then direct file
// URLs exposed by supported HubCloud generation pages. Unsupported hosters are
// skipped rather than returning their landing pages as playable streams.
"use strict";

const SITE = "https://cinevood.net";
const TMDB_KEY = "439c478a771f35c05022f9feabcca01c";
const UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36";
const HEADERS = { "User-Agent": UA, "Accept": "text/html,application/xhtml+xml,application/json,*/*", "Accept-Language": "en-US,en;q=0.9" };

async function getText(url, referer) {
  const response = await fetch(url, { headers: { ...HEADERS, ...(referer ? { Referer: referer } : {}) } });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.text();
}
async function getJson(url, referer) {
  const response = await fetch(url, { headers: { ...HEADERS, Accept: "application/json,*/*", ...(referer ? { Referer: referer } : {}) } });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.json();
}
function clean(value) {
  return String(value || "").replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&#8211;|&#8212;|&ndash;|&mdash;/g, "-").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/\s+/g, " ").trim();
}
function norm(value) {
  return clean(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
async function getMeta(id, type) {
  const path = type === "tv" ? "tv/" : "movie/";
  const data = await getJson("https://api.themoviedb.org/3/" + path + encodeURIComponent(id) + "?api_key=" + TMDB_KEY);
  const title = type === "tv" ? data.name : data.title;
  const date = type === "tv" ? data.first_air_date : data.release_date;
  return { title: title || "", year: String(date || "").slice(0, 4) };
}
async function search(title) {
  const url = SITE + "/search.php?q=" + encodeURIComponent(title) + "&page=1";
  const data = await getJson(url, SITE + "/search.html?q=" + encodeURIComponent(title));
  return Array.isArray(data && data.hits) ? data.hits.map((hit) => hit && hit.document).filter(Boolean) : [];
}
function extractButtons(html) {
  const buttons = [];
  const re = /<h6[^>]*>([\s\S]{0,300}?)<\/h6>|<a[^>]+href=["']([^"']+)["'][^>]*>/gi;
  let currentLabel = "", match;
  while ((match = re.exec(html))) {
    if (match[1] !== undefined) { currentLabel = clean(match[1]); continue; }
    const href = match[2];
    if (!href || !/^https?:\/\//i.test(href) || /\.zip(?:[?#]|$)/i.test(href)) continue;
    if (/hubcloud/i.test(href)) buttons.push({ label: currentLabel, url: href });
  }
  return buttons;
}
async function resolveHubCloud(button) {
  const driveMatch = button.url.match(/\/drive\/([A-Za-z0-9_-]+)/);
  if (!driveMatch) return [];
  const driveUrl = new URL("/drive/" + driveMatch[1], button.url).toString();
  const page = await getText(driveUrl, SITE + "/");
  const genMatch = page.match(/var\s+url\s*=\s*['"]([^'"]+)['"]/);
  if (!genMatch) return [];
  const generationUrl = genMatch[1];
  const generationPage = await getText(generationUrl, driveUrl);
  const found = [];
  const re = /href=["'](https?:\/\/[^"']+)["']/gi;
  let match;
  while ((match = re.exec(generationPage))) {
    const url = match[1].replace(/&amp;/g, "&");
    if (/cloudflarestorage|\.m3u8(?:\?|$)|\.mp4(?:\?|$)/i.test(url)) found.push(url);
  }
  return found.map((url) => ({ url, label: button.label, referer: generationUrl }));
}
async function getStreams(tmdbId, mediaType, season, episode) {
  try {
    const type = mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
    if (!/^\d{1,9}$/.test(String(tmdbId || ""))) return [];
    const meta = await getMeta(tmdbId, type);
    if (!meta.title) return [];
    const hits = await search(meta.title);
    const target = norm(meta.title);
    const chosen = hits.find((hit) => {
      if (hit.post_type !== "post" || !hit.permalink) return false;
      const title = String(hit.post_title || "");
      if (norm(title) !== target) return false;
      const year = (title.match(/\b(19|20)\d{2}\b/) || [])[0] || "";
      return !meta.year || !year || year === meta.year;
    });
    if (!chosen) return [];
    const detailUrl = /^https?:\/\//i.test(chosen.permalink) ? chosen.permalink : new URL(chosen.permalink, SITE).toString();
    const html = await getText(detailUrl, SITE + "/");
    let buttons = extractButtons(html);
    if (type === "tv") {
      const s = Math.max(1, Number(season) || 1), e = Math.max(1, Number(episode) || 1);
      const pattern = new RegExp("S" + s + "\\s*E" + e + "\\b|season\\s*" + s + ".{0,20}episode\\s*" + e + "\\b", "i");
      buttons = buttons.filter((button) => pattern.test(button.label) || pattern.test(chosen.post_title || ""));
      if (!buttons.length) return [];
    }
    const resolved = await Promise.all(buttons.map((button) => resolveHubCloud(button).catch(() => [])));
    const seen = new Set(), streams = [];
    for (const list of resolved) for (const item of list) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      streams.push({
        name: "CineVood",
        title: "CineVood • " + (item.label || "Auto"),
        quality: (item.label.match(/2160|4k|1080|720/i) || ["Auto"])[0],
        url: item.url,
        headers: { "User-Agent": UA, Referer: item.referer || detailUrl },
        behaviorHints: { notWebReady: true, proxyHeaders: { request: { "User-Agent": UA, Referer: item.referer || detailUrl } } }
      });
    }
    return streams;
  } catch (error) {
    console.warn("[CineVood] " + (error && error.message ? error.message : error));
    return [];
  }
}

module.exports = { getStreams };
