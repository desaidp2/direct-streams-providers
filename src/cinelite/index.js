// CineLite (cinelite.st) provider for Nuvio. Runs in QuickJS: only fetch, URL, atob/btoa, AbortController.
//
// cinelite.st's player is embed.cinelite.st/{tmdbId}[/{s}/{e}], which talks to api.mycinebackendfuckoff.site. Every endpoint there is
// behind a Cloudflare Turnstile gate: the page solves the widget once and gets a "clearance" (stored in localStorage as
// cinelite_cf_clearance). The API wants it in the `x-cinelite-clearance` header together with the exact User-Agent of the browser
// that earned it. A plugin cannot solve Turnstile, so the user pastes both values in the plugin settings (see README).
//
//   GET /servers?v=5                                   -> providers and server ids
//   GET /provider/{server}?id={tmdb}[&type=tv&season=&episode=]&v=5 -> { sources: [{ url, format, quality, headers, scramble, ... }] }
//   GET /subtitles?id={tmdb}[&type=tv&season=&episode=]  -> { subtitles: [{ lang, label, vttUrl, url }] }

var API = 'https://api.mycinebackendfuckoff.site';
var TAG = '[CineLite]';
var CACHE_MS = 5 * 60 * 1000;
var SERVER_TIMEOUT = 12000;
var cache = {};

// The API allows 120 requests per window per clearance, so only the servers that returned playable streams in testing are asked
// (6 calls + 1 subtitles call per title). Dropped: febbox (needs the user's own FebBox token), chill (~1 MB master playlist that
// times out), cinemaos (playlists 502/429), bkfy (scrambled segments), hingetv/tungtube/watchout/kisskh (never returned a source).
// Order = preference when two servers offer the same quality.
var SERVERS = ['vault', 'neb', 'cinemate', 'vm', 'castle', 'thugtv'];
var PREFER = SERVERS;

function log() {
  try { console.log.apply(console, [TAG].concat([].slice.call(arguments))); } catch (e) {}
}

function settings() {
  var s = (typeof SCRAPER_SETTINGS !== 'undefined' && SCRAPER_SETTINGS) || { clearance: process.env.CINELITE_CLEARANCE, user_agent: process.env.CINELITE_USER_AGENT, token_url: process.env.CINELITE_TOKEN_URL };
  return {
    clearance: String(s.clearance || '').replace(/^\s+|\s+$/g, ''),
    ua: String(s.user_agent || '').replace(/^\s+|\s+$/g, ''),
    tokenUrl: String(s.token_url || '').replace(/\s+/g, '')
  };
}

// Races a fetch promise against a timer (when the runtime has one) and aborts it on timeout.
function timed(ctl, req, ms) {
  if (typeof setTimeout !== 'function') return req; // no timers in this runtime: rely on the host's 45 s limit
  var timer;
  var guard = new Promise(function (_, reject) {
    timer = setTimeout(function () { if (ctl) ctl.abort(); reject(new Error('timeout')); }, ms);
  });
  return Promise.race([req, guard]).then(function (v) { clearTimeout(timer); return v; }, function (e) { clearTimeout(timer); throw e; });
}

function getJson(url, st, ms) {
  var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  var headers = { 'x-cinelite-clearance': st.clearance, 'User-Agent': st.ua, Accept: 'application/json' };
  var req = fetch(url, { headers: headers, signal: ctl ? ctl.signal : undefined }).then(function (r) {
    if (r.status === 403) {
      return r.text().then(function (t) {
        var e = new Error('403 clearance rejected (' + (/TURNSTILE_[A-Z]+/.exec(t) || ['?'])[0] + ')');
        e.gate = true;
        throw e;
      });
    }
    if (r.status === 429) { var e2 = new Error('rate limited (429)'); e2.limited = true; throw e2; }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  });
  return timed(ctl, req, ms);
}

// Token server (a yosu-box /cinelite/clearance endpoint): { clearance, ua, exp } with exp in unix seconds. A fetched token is reused
// until 10 minutes before it expires. Resolves null when the server cannot be used.
var tokCache = null;
function getServerToken(url, force) {
  if (force) tokCache = null;
  if (tokCache && tokCache.url === url && tokCache.exp * 1000 - Date.now() > 10 * 60 * 1000) return Promise.resolve(tokCache);
  var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  var req = fetch(url, { headers: { Accept: 'application/json' }, signal: ctl ? ctl.signal : undefined }).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  });
  return timed(ctl, req, 35000).then(function (j) {
    if (!j || typeof j.clearance !== 'string' || typeof j.ua !== 'string' || typeof j.exp !== 'number') throw new Error('bad reply');
    tokCache = { url: url, clearance: j.clearance, ua: j.ua, exp: j.exp };
    return tokCache;
  }).then(null, function (e) { log('token server failed:', String(e && e.message || e)); return null; });
}

// Pasted settings win; else the token server; else null.
function getAuth(st, force) {
  if (st.clearance && st.ua) return Promise.resolve({ clearance: st.clearance, ua: st.ua, fromServer: false });
  if (!st.tokenUrl) return Promise.resolve(null);
  return getServerToken(st.tokenUrl, force).then(function (t) { return t ? { clearance: t.clearance, ua: t.ua, fromServer: true } : null; });
}

function qNum(q) {
  var s = String(q || '').toLowerCase();
  if (/4k|uhd/.test(s)) return 2160;
  var m = /(\d{3,4})/.exec(s);
  return m ? parseInt(m[1], 10) : 0;
}

function qLabel(q) {
  var n = qNum(q);
  return n ? n + 'p' : 'Auto';
}

function idQuery(tmdbId, mediaType, season, episode) {
  var q = 'id=' + encodeURIComponent(tmdbId);
  if (mediaType === 'tv') q += '&type=tv&season=' + (parseInt(season, 10) || 1) + '&episode=' + (parseInt(episode, 10) || 1);
  return q;
}

function serverLabel(id) {
  return { vault: 'Oscar Vault', vm: 'VM', neb: 'Neb', thugtv: 'ThugTV', cinemate: 'Cinemate', castle: 'Castle' }[id] || id;
}

function fetchSubs(q, st) {
  return getJson(API + '/subtitles?' + q, st, 10000).then(function (j) {
    var out = [], list = (j && j.subtitles) || [];
    for (var i = 0; i < list.length && out.length < 2; i++) {
      var s = list[i];
      if (String(s.lang || '').toLowerCase().indexOf('en') !== 0) continue;
      var u = s.vttUrl ? (/^http/.test(s.vttUrl) ? s.vttUrl : API + s.vttUrl) : s.url;
      if (u) out.push({ url: u, lang: 'en', label: 'English' + (out.length ? ' ' + (out.length + 1) : '') });
    }
    return out;
  }).catch(function (e) { log('subtitles failed:', e.message); return []; });
}

function fetchServer(id, q, st) {
  return getJson(API + '/provider/' + encodeURIComponent(id) + '?' + q + '&v=5', st, SERVER_TIMEOUT).then(function (j) {
    var out = [], src = (j && j.sources) || [];
    for (var i = 0; i < src.length; i++) {
      var s = src[i];
      if (!s || !s.url || s.scramble) continue; // scrambled segments need the site's own hls.js loader
      out.push({ server: id, url: s.url, format: s.format || 'hls', quality: s.quality, headers: s.headers || {} });
    }
    log(id, out.length ? out.length + ' source(s)' : 'no sources');
    return out;
  }).catch(function (e) {
    if (e.gate || e.limited) throw e;
    log(id, 'failed:', e.message);
    return [];
  });
}

function build(items, subs) {
  items.sort(function (a, b) {
    var d = qNum(b.quality) - qNum(a.quality);
    if (d) return d;
    var pa = PREFER.indexOf(a.server), pb = PREFER.indexOf(b.server);
    return (pa < 0 ? 99 : pa) - (pb < 0 ? 99 : pb);
  });
  var streams = [], seen = {};
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    var dk = it.server + '|' + qLabel(it.quality) + '|' + it.format;
    if (seen[dk]) continue;
    seen[dk] = 1;
    var h = {};
    for (var k in it.headers) h[k] = it.headers[k];
    streams.push({
      name: 'CineLite ' + serverLabel(it.server),
      title: serverLabel(it.server) + ' ' + qLabel(it.quality) + (it.format === 'mp4' ? ' (MP4)' : ''),
      url: it.url,
      quality: qLabel(it.quality),
      size: undefined,
      headers: h,
      subtitles: subs
    });
  }
  if (streams.length) {
    var best = {};
    for (var p in streams[0]) best[p] = streams[0][p];
    best.name = 'CineLite Auto (Best)';
    best.title = 'Auto (Best): ' + streams[0].title;
    streams.unshift(best);
  }
  return streams;
}

function getStreams(tmdbId, mediaType, season, episode) {
  try {
    tmdbId = String(tmdbId == null ? '' : tmdbId);
    if (!/^\d+$/.test(tmdbId) || (mediaType !== 'movie' && mediaType !== 'tv')) return Promise.resolve([]);
    var st = settings();
    if (!(st.clearance && st.ua) && !st.tokenUrl) {
      log('no clearance / User-Agent and no token server in the plugin settings; open the gear (see README)');
      return Promise.resolve([]);
    }
    var q = idQuery(tmdbId, mediaType, season, episode);
    var tvKey = mediaType === 'tv' ? season + 'x' + episode : '';

    var attempt = function (force) {
      return getAuth(st, force).then(function (auth) {
        if (!auth) { log('no usable clearance'); return []; }
        var key = tmdbId + '|' + mediaType + '|' + tvKey + '|' + auth.clearance.slice(-12);
        var hit = cache[key];
        if (hit && Date.now() - hit.at < CACHE_MS) return hit.streams;
        var a = { clearance: auth.clearance, ua: auth.ua };
        var subsP = fetchSubs(q, a);
        return Promise.all(SERVERS.map(function (id) { return fetchServer(id, q, a); })).then(function (lists) {
          var items = [];
          for (var i = 0; i < lists.length; i++) items = items.concat(lists[i]);
          return subsP.then(function (subs) {
            var streams = build(items, subs);
            if (streams.length) cache[key] = { at: Date.now(), streams: streams };
            log(tmdbId, mediaType, '->', streams.length, 'stream(s)');
            return streams;
          });
        }).then(null, function (e) {
          if (e && e.gate && auth.fromServer && !force) { log('clearance rejected; asking the token server for a new one'); return attempt(true); }
          throw e;
        });
      });
    };
    return attempt(false).then(null, function (e) {
      log('error:', e && e.message ? e.message : e, e && e.gate ? '(clearance expired or User-Agent mismatch: paste a fresh one)' : e && e.limited ? '(API allows 120 requests per window; wait a minute)' : '');
      return [];
    });
  } catch (e) {
    log('error:', e && e.message ? e.message : e);
    return Promise.resolve([]);
  }
}

function onSettings() {
  return [
    { type: 'info', label: 'CineLite is behind a Cloudflare Turnstile check that only a browser can pass. Easiest: run a yosu-box on a computer with Chrome and put its /cinelite/clearance address in the first field; it mints and renews the token by itself. Manual: open https://embed.cinelite.st/550 in a browser on the same network as this device, run copy(localStorage.cinelite_cf_clearance) in the console and paste it into the Clearance field, then run copy(navigator.userAgent) and paste it into the User-Agent field (the token lasts 24 hours).' },
    { type: 'text', key: 'token_url', label: 'Token server (yosu-box)', placeholder: 'http://192.168.1.10:7861/cinelite/clearance', description: 'Address of the yosu-box /cinelite/clearance endpoint. The clearance and its User-Agent are fetched automatically and renewed before they expire. Leave the two fields below empty when you use it; if both are filled they win.' },
    { type: 'text', key: 'clearance', label: 'Clearance token', placeholder: 'paste cinelite_cf_clearance', description: 'localStorage value cinelite_cf_clearance of embed.cinelite.st. Expires after 24 hours.' },
    { type: 'text', key: 'user_agent', label: 'User-Agent', placeholder: 'Mozilla/5.0 ...', description: 'Exact User-Agent of the browser that earned the token, unchanged.' }
  ];
}

if (typeof module !== 'undefined' && module.exports) module.exports = { getStreams: getStreams, onSettings: onSettings };
else { global.getStreams = getStreams; global.onSettings = onSettings; }

// ---- Yosu user settings (appended to every provider by build.js; edit tail.js, not providers/) ----
// Settings gear of the plugin row: resolution toggles, size limits, blocked words, hide subtitles, sort.
// Values arrive in SCRAPER_SETTINGS (per provider). Streams whose resolution or size cannot be read are kept.
(function () {
  var RES = [
    { key: 'res_4k', id: '4k', label: '4K / 2160p' },
    { key: 'res_1080p', id: '1080p', label: '1080p' },
    { key: 'res_720p', id: '720p', label: '720p' },
    { key: 'res_480p', id: '480p', label: '480p' },
    { key: 'res_360p', id: '360p', label: '360p' }
  ];
  var RANK = { '4k': 0, '1080p': 1, '720p': 2, '480p': 3, '360p': 4, unknown: 5 };

  function settings() { return (typeof SCRAPER_SETTINGS !== 'undefined' && SCRAPER_SETTINGS) || {}; }
  function on(v, dflt) { return v === undefined || v === null || v === '' ? dflt : (v === true || v === 'true'); }
  function numOrNull(v) { var n = parseFloat(v); return isFinite(n) && n >= 0 ? n : null; }
  function textOf(s) { return [s.name, s.title, s.quality, s.size].filter(Boolean).join(' '); }
  function parseRes(t) {
    if (/2160p|\b4k\b|\buhd\b/i.test(t)) return '4k';
    var r = ['1080p', '720p', '480p', '360p'];
    for (var i = 0; i < r.length; i++) if (t.toLowerCase().indexOf(r[i]) >= 0) return r[i];
    var h = /\b(\d{3,4})p\b/i.exec(t);   // odd heights (1079p, 800p) go to the nearest bucket
    if (h) { var n = +h[1]; return n >= 1800 ? '4k' : n >= 900 ? '1080p' : n >= 600 ? '720p' : n >= 420 ? '480p' : n >= 300 ? '360p' : 'unknown'; }
    return 'unknown';
  }
  function parseGB(t) {
    var m = /(\d+(?:\.\d+)?)\s*(GB|MB)/i.exec(t);
    if (!m) return null;
    var n = parseFloat(m[1]);
    return m[2].toUpperCase() === 'MB' ? n / 1024 : n;
  }

  // Bare heights ("1080", 2160, "4K") become "1080p" / "2160p" so Nuvio's resolution filters and parseRes recognise them.
  function fixQuality(s) {
    var q = s.quality;
    if (q === undefined || q === null || q === '') return s;
    var f = String(q).trim(), m = /^(\d{3,4})$/.exec(f);
    f = m ? m[1] + 'p' : /^(4k|uhd)$/i.test(f) ? '2160p' : f;
    if (f === q) return s;
    var o = {}; for (var k in s) o[k] = s[k];
    o.quality = f;
    return o;
  }

  // "Auto" streams are never listed. An adaptive playlist labelled Auto gets the real height of its best variant when its master
  // playlist can be read (RESOLUTION=WxH); anything still unlabelled afterwards is dropped.
  function isAuto(s) { return /\bauto\b/i.test(String(s.quality || '')) || /\bauto\b/i.test((s.name || '') + ' ' + (s.title || '')); }
  function bucket(w, h) {
    var e = Math.max(h, Math.round(w * 9 / 16));
    return e >= 1800 ? '2160p' : e >= 1000 ? '1080p' : e >= 700 ? '720p' : e >= 450 ? '480p' : '360p';
  }
  function probe(s) {
    if (!/^https?:/i.test(s.url || '') || typeof fetch !== 'function') return Promise.resolve(null);
    var req = fetch(s.url, { headers: s.headers || {} }).then(function (r) {
      return r.status === 200 ? r.text() : '';
    }).then(function (t) {
      var re = /RESOLUTION=(\d+)x(\d+)/gi, m, best = null;
      while ((m = re.exec(t))) { var h = +m[2], w = +m[1]; if (!best || h > best.h) best = { w: w, h: h }; }
      return best ? bucket(best.w, best.h) : null;
    }).then(null, function () { return null; });
    if (typeof setTimeout !== 'function') return req;
    return Promise.race([req, new Promise(function (res) { setTimeout(function () { res(null); }, 4000); })]);
  }
  function relabel(s, q) {
    var o = {}; for (var k in s) o[k] = s[k];
    o.quality = q;
    o.name = String(s.name || '').replace(/\s*\(?\bauto\b\)?(\s*\(best\))?\s*/ig, ' ').replace(/\s+/g, ' ').trim() + ' ' + q;
    if (s.title) o.title = String(s.title).replace(/auto( \(up to \d+p\))?( hls)?/ig, q);
    return o;
  }
  function resolveAuto(streams) {
    if (!Array.isArray(streams)) return streams;
    var keep = streams.filter(function (s) { return s && !/\bauto\s*\(best\)/i.test(s.name || ''); });
    return Promise.all(keep.map(function (s) {
      if (!isAuto(s)) return s;
      return probe(s).then(function (q) { return q ? relabel(s, q) : null; });
    })).then(function (rows) { return rows.filter(function (s) { return s; }); });
  }

  function apply(streams) {
    if (!Array.isArray(streams)) return streams;
    var st = settings();
    var allowed = {};
    RES.forEach(function (r) { allowed[r.id] = on(st[r.key], true); });
    var minGB = numOrNull(st.min_gb), maxGB = numOrNull(st.max_gb);
    var block = String(st.block || '').toLowerCase().split(',').map(function (b) { return b.trim(); }).filter(Boolean);
    var hideSubs = on(st.hide_subs, false);
    var sort = st.sort === 'quality' || st.sort === 'size' ? st.sort : 'provider';

    var rows = [];
    streams.forEach(function (s, n) {
      if (!s) return;
      s = fixQuality(s);
      var t = textOf(s), res = parseRes(t), gb = parseGB(t), low = t.toLowerCase();
      if (res !== 'unknown' && !allowed[res]) return;
      if (gb !== null && ((minGB !== null && gb < minGB) || (maxGB !== null && gb > maxGB))) return;
      if (block.some(function (b) { return low.indexOf(b) >= 0; })) return;
      var out = s;
      if (hideSubs && s.subtitles) { out = {}; for (var k in s) if (k !== 'subtitles') out[k] = s[k]; }
      rows.push({ s: out, r: RANK[res], gb: gb, n: n, a: /\bauto\b/i.test(s.name || s.title || '') ? 0 : 1 });
    });
    // "Auto (Best)" entries stay on top whichever sort is chosen
    if (sort === 'quality') rows.sort(function (a, b) { return a.a - b.a || a.r - b.r || a.n - b.n; });
    else if (sort === 'size') rows.sort(function (a, b) { return a.a - b.a || (a.gb === null) - (b.gb === null) || (b.gb || 0) - (a.gb || 0) || a.n - b.n; });
    return rows.map(function (x) { return x.s; });
  }

  // The provider's own settings (cookie, User-Agent, server toggles) come first and are kept as they are.
  function onSettings() {
    var own = typeof ownSettings === 'function' ? ownSettings() : [];
    var ownKeys = own.map(function (o) { return o.key; });
    var out = own.slice();
    out.push({ type: 'header', label: 'Resolutions to show' });
    RES.forEach(function (r) { out.push({ type: 'toggle', key: r.key, label: r.label, defaultValue: true }); });
    out.push({ type: 'info', label: 'Streams with no detectable resolution or size are always kept.' });
    out.push({ type: 'header', label: 'Size' });
    out.push({ type: 'text', key: 'min_gb', label: 'Minimum size (GB)', placeholder: 'no minimum' });
    out.push({ type: 'text', key: 'max_gb', label: 'Maximum size (GB)', placeholder: 'no maximum' });
    out.push({ type: 'header', label: 'Filtering' });
    out.push({ type: 'text', key: 'block', label: 'Blocked words', placeholder: 'cam, hdcam, hindi', description: 'Comma separated. A stream is hidden if its name or title contains any of them.' });
    if (ownKeys.indexOf('subtitles') < 0) out.push({ type: 'toggle', key: 'hide_subs', label: 'Hide subtitles', description: 'Drop the subtitles a stream comes with.', defaultValue: false });
    out.push({
      type: 'select', key: 'sort', label: 'Sort', defaultValue: 'provider',
      options: [
        { label: "Provider's order", value: 'provider' },
        { label: 'Best quality first', value: 'quality' },
        { label: 'Largest first', value: 'size' }
      ]
    });
    return out;
  }

  var hasModule = typeof module !== 'undefined' && module.exports;
  var host = hasModule ? module.exports : global;
  var inner = host.getStreams;
  var ownSettings = host.onSettings;
  function getStreams() { return Promise.resolve(inner.apply(null, arguments)).then(resolveAuto).then(apply); }
  if (hasModule) module.exports = { getStreams: getStreams, onSettings: onSettings };
  else { global.getStreams = getStreams; global.onSettings = onSettings; }
})();
