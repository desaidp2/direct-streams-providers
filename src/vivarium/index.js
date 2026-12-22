// Vivarium (vivarium.st) provider for Nuvio. Promise-based on purpose (no async/await), plain ES5, no WebAssembly / crypto / Buffer /
// TextEncoder: the site's x-sig signer (SHA-256 + HMAC) is ported to plain JS below.
//
// Returns ONE "Vivarium - Auto (Best)" stream, picked from everything the site offers.
//
// No cookie, no account, no settings: vivarium.st (DDoS-Guard, not Cloudflare) answers signed requests without a cookie.
var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36';

var SITE = 'https://vivarium.st';  // Yosu: vivarium.su now 301-redirects here; the same /api/* answers on both hosts
// Build constants of the current vivarium.su front end (x-cv header + the 64-hex value appended to every signed message).
// They change when the site ships a new build; `node tools/refresh-vivarium.js` re-extracts them from the live site.
var VIV_CV = 'bfbe0daa4503';
var VIV_CVKEY = '5f32c057441aee77f4247e28c25ff104517256dcda7c04dea51a8c9288dd5916';
// 64 ASCII bytes used as the HMAC-SHA256 key (recovered from the signer wasm by replaying its key generator).
var VIV_SIG_KEY = 'a6a4640a38c1337737b50f8dd589e3b96715cae7bab6a8d0d55e9dc1a41c5dd1';
// Constants of the signer wasm's `pow` export (proof of work for /api/e, see powSolve); re-extracted by the same script.
var VIV_POW_XOR = 4251152164;
var VIV_POW_ROT = 22;
var VIV_POW_MUL = 2476564355;
var VIV_POW_ORDER = '102';
// Constants of the site's computeProof bytecode VM (the second half of x-pow, see computeProof); re-extracted by the same script.
var VIV_PF_T = [3647586557, 965768845, 483155425, 2087001107];
var VIV_PF_Y = [4, 1, 4, 2, 1, 1398307273, 1, 2975153423, 4, 3, 4, 1];
var VIV_PF_N1 = [4, 2, 4, 2, 2, 26, 0, 266165801, 3, 2029803301, 2, 14, 4, 2, 4, 3];
var VIV_PF_N2 = [4, 0, 4, 0, 4, 3, 3, 2173379604, 3, 2542186590, 2, 5, 1, 2040897497, 4, 2];

var SHOW_ALL = true;         // list every source after the Auto pick
var WANT_SUBTITLES = true;   // fetch English subtitles (/api/os) and attach them to the stream as data: URIs
var MAX_SUBTITLES = 2;
var MAX_SUBTITLE_BYTES = 400000;
var REQUEST_TIMEOUT_MS = 12000;
var DEBUG = true;
var T0 = Date.now();
function log() { if (DEBUG) console.log.apply(console, ['[Vivarium +' + (Date.now() - T0) + 'ms]'].concat([].slice.call(arguments))); }

// Provider reliability / preference, measured by downloading master -> variant -> first segment (see README).
// Added on top of the server's own `rank` (about the video height). Big negatives = verified dead or unusably slow.
var PROVIDER_ADJUST = {
  Poseidon: 30, Zeus: 25, Hermes: 25, Aura: 10, Orion: 5, Theia: 3, Boreas: 0,
  Hyperion: -20, // good segments, but a 1.5 MB master and it answered 429 on the third request of one burst
  Kratos: -1000  // playlist request never answers on most titles (3 of 4 timed out in testing)
};
// Display order (and Auto pick): first provider that returned streams wins; unlisted providers (Orion, Theia, Hyperion) go last.
var PROVIDER_ORDER = ['Poseidon', 'Hermes', 'Boreas', 'Kratos', 'Zeus', 'Aura'];
function orderIdx(p) { var i = PROVIDER_ORDER.indexOf(p); return i < 0 ? PROVIDER_ORDER.length : i; }
var OPT_PENALTY = 1200;      // `opt` streams are the 4K "only for capable devices" ladder: do not pick by default
var HEVC_PENALTY = 150;
var HDR_PENALTY = 100;

// ---------------------------------------------------------------------------------------------------------------------------
// x-sig signer: HMAC-SHA256 in plain JS
// ---------------------------------------------------------------------------------------------------------------------------
var K256 = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];

function utf8Bytes(str) {
  var out = [];
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    if (c >= 0xd800 && c < 0xdc00 && i + 1 < str.length) {
      var d = str.charCodeAt(i + 1);
      if (d >= 0xdc00 && d < 0xe000) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

var SHA_IV = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

// One SHA-256 block: `w` holds the 16 message words in w[0..15] (the rest is scratch), `h` is the 8-word state, updated in place.
function compress(h, w) {
  var i;
  for (i = 16; i < 64; i++) {
    var x = w[i - 15], y = w[i - 2];
    var s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
    var s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
  }
  var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
  for (i = 0; i < 64; i++) {
    var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    var ch = (e & f) ^ (~e & g);
    var t1 = (hh + S1 + ch + K256[i] + w[i]) | 0;
    var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    var maj = (a & b) ^ (a & c) ^ (b & c);
    var t2 = (S0 + maj) | 0;
    hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
  h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
}

// SHA-256 padding (0x80, zeros, 64-bit bit length) appended in place to a byte array.
function padMessage(m) {
  var len = m.length, bitHi = Math.floor(len / 0x20000000), bitLo = (len << 3) >>> 0;
  m.push(0x80);
  while (m.length % 64 !== 56) m.push(0);
  m.push((bitHi >>> 24) & 255, (bitHi >>> 16) & 255, (bitHi >>> 8) & 255, bitHi & 255,
    (bitLo >>> 24) & 255, (bitLo >>> 16) & 255, (bitLo >>> 8) & 255, bitLo & 255);
  return m;
}

function sha256(bytes) {
  var h = SHA_IV.slice(), m = padMessage(bytes.slice()), w = new Array(64);
  for (var o = 0; o < m.length; o += 64) {
    for (var i = 0; i < 16; i++) w[i] = ((m[o + i * 4] << 24) | (m[o + i * 4 + 1] << 16) | (m[o + i * 4 + 2] << 8) | m[o + i * 4 + 3]) | 0;
    compress(h, w);
  }
  var out = [];
  for (var j = 0; j < 8; j++) out.push((h[j] >>> 24) & 255, (h[j] >>> 16) & 255, (h[j] >>> 8) & 255, h[j] & 255);
  return out;
}

function hmacSha256Hex(keyBytes, msgBytes) {
  if (keyBytes.length > 64) keyBytes = sha256(keyBytes);
  var ipad = [], opad = [], i;
  for (i = 0; i < 64; i++) {
    var kb = i < keyBytes.length ? keyBytes[i] : 0;
    ipad.push(kb ^ 0x36);
    opad.push(kb ^ 0x5c);
  }
  var mac = sha256(opad.concat(sha256(ipad.concat(msgBytes))));
  var hex = '';
  for (i = 0; i < 32; i++) hex += (mac[i] < 16 ? '0' : '') + mac[i].toString(16);
  return hex;
}

// x-sig = hex(HMAC-SHA256(VIV_SIG_KEY, METHOD \n pathname+search \n ts [\n nonce] \n VIV_CVKEY))
function sign(method, pathAndQuery, ts, nonce) {
  var msg = method.toUpperCase() + '\n' + pathAndQuery + '\n' + ts + (nonce ? '\n' + nonce : '') + '\n' + VIV_CVKEY;
  return hmacSha256Hex(utf8Bytes(VIV_SIG_KEY), utf8Bytes(msg));
}

// /api/e proof of work (x-pow header): the smallest counter n for which SHA-256(pieces in VIV_POW_ORDER) starts with `bits` zero bits
// (bits = the x-b header of /api/n, 12 at the time of writing). Pieces: 0 = first 8 bytes of VIV_CVKEY, 1 = the nonce string,
// 2 = the counter as 4 big-endian bytes of imul(rotl(n ^ VIV_POW_XOR, VIV_POW_ROT), VIV_POW_MUL).
var POW_MAX_BITS = 14;      // 2^bits hashes on average (about 80 us each in an interpreter): skip the fast path beyond this
var POW_MAX_TRIES = 1 << 22;
function powSolve(nonce, bits) {
  var i, tag = [], m = [], ctrAt = 0, nb = utf8Bytes(nonce);
  for (i = 0; i < 16; i += 2) tag.push(parseInt(VIV_CVKEY.substr(i, 2), 16));
  for (i = 0; i < VIV_POW_ORDER.length; i++) {
    var piece = VIV_POW_ORDER.charAt(i);
    if (piece === '0') m = m.concat(tag);
    else if (piece === '1') m = m.concat(nb);
    else { ctrAt = m.length; m.push(0, 0, 0, 0); }
  }
  padMessage(m);
  var words = [], blocks = m.length / 64, w = new Array(64), h = new Array(8), shift = 32 - bits;
  for (i = 0; i < m.length; i += 4) words.push(((m[i] << 24) | (m[i + 1] << 16) | (m[i + 2] << 8) | m[i + 3]) | 0);
  for (var n = 0; n < POW_MAX_TRIES; n++) {
    var t = n ^ VIV_POW_XOR, v = Math.imul((t << VIV_POW_ROT) | (t >>> (32 - VIV_POW_ROT)), VIV_POW_MUL), k, b;
    for (k = 0; k < 4; k++) {
      var p = ctrAt + k, s = 24 - 8 * (p & 3);
      words[p >> 2] = (words[p >> 2] & ~(255 << s)) | (((v >>> (24 - 8 * k)) & 255) << s);
    }
    for (k = 0; k < 8; k++) h[k] = SHA_IV[k];
    for (b = 0; b < blocks; b++) {
      for (k = 0; k < 16; k++) w[k] = words[b * 16 + k];
      compress(h, w);
    }
    if ((h[0] >>> shift) === 0) return n;
  }
  return -1;
}

// Second half of x-pow (`x,p`): the site runs a tiny bytecode VM over x and hashes String(mix) + nonce (first 4 bytes BE).
function pfMix(prog, x) {
  var acc = x >>> 0, i, op, val;
  for (i = 0; i < prog.length; i += 2) {
    op = prog[i]; val = prog[i + 1];
    if (op === 0) acc = (acc ^ val) >>> 0;
    else if (op === 1) acc = Math.imul(acc, val) >>> 0;
    else if (op === 2) acc = ((acc << val) | (acc >>> (32 - val))) >>> 0;
    else if (op === 3) acc = (acc + val) >>> 0;
    else acc = (acc ^ VIV_PF_T[val]) >>> 0;
  }
  return acc >>> 0;
}
function computeProof(x, nonce) {
  if (x < 0) return (pfMix(VIV_PF_N1, x) ^ pfMix(VIV_PF_N2, x)) >>> 0;
  var i = pfMix(VIV_PF_Y, x >>> 0);
  var h = sha256(utf8Bytes(String(i) + nonce));
  return ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
}
// x-pow header value: `x` or `x,p` (the site omits p when it is 0).
function powHeader(nonce, bits) {
  var x = powSolve(nonce, bits);
  if (x < 0) return '';
  var p = computeProof(x, nonce);
  return p ? String(x) + ',' + String(p) : String(x);
}

// ---------------------------------------------------------------------------------------------------------------------------
// transport
// ---------------------------------------------------------------------------------------------------------------------------
var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function base64(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length; i += 3) {
    var a = bytes[i], b = i + 1 < bytes.length ? bytes[i + 1] : 0, c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64.charAt(a >> 2) + B64.charAt(((a & 3) << 4) | (b >> 4)) +
      (i + 1 < bytes.length ? B64.charAt(((b & 15) << 2) | (c >> 6)) : '=') +
      (i + 2 < bytes.length ? B64.charAt(c & 63) : '=');
  }
  return out;
}

function baseHeaders() {
  return { 'User-Agent': USER_AGENT, 'Referer': SITE + '/', 'Accept': '*/*' };
}

function withTimeout(p, ms, what) {
  if (typeof setTimeout !== 'function') return p;
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () { reject(new Error('timeout ' + what)); }, ms);
    p.then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
  });
}

var clockOffsetMs = 0;
function noteServerDate(r) {
  try {
    var d = r && r.headers && r.headers.get && r.headers.get('date');
    if (d) { var t = Date.parse(d); if (!isNaN(t)) clockOffsetMs = t - Date.now(); }
  } catch (e) { }
}

function plainGet(path, what, ms) {
  return withTimeout(fetch(SITE + path, { headers: baseHeaders() }), ms || REQUEST_TIMEOUT_MS, what || path).then(function (r) {
    noteServerDate(r);
    log('HTTP', r.status, what || path);
    return r;
  });
}

// GET with x-ts / x-nonce / x-cv / x-sig headers. `nonce` is '' for endpoints that do not need one; `extra` adds more headers.
function signedGet(path, nonce, what, extra, signal) {
  var ts = String(Math.floor((Date.now() + clockOffsetMs) / 1000));
  var h = baseHeaders();
  h['x-ts'] = ts;
  h['x-cv'] = VIV_CV;
  if (nonce) h['x-nonce'] = nonce;
  h['x-sig'] = sign('GET', path, ts, nonce || '');
  for (var k in extra) if (extra.hasOwnProperty(k)) h[k] = extra[k];
  return withTimeout(fetch(SITE + path, signal ? { headers: h, signal: signal } : { headers: h }), REQUEST_TIMEOUT_MS, what || path).then(function (r) {
    log('HTTP', r.status, what || path);
    return r;
  });
}

var powBits = 12;  // proof-of-work difficulty announced by /api/n in its x-b header
var powOnEs = false;  // x-es: 1 when /api/es also needs x-nonce + x-pow
var NONCE_MS = 6000;
var NONCE_HEDGE_MS = 1500;
function getNoncesOnce() {
  return plainGet('/api/n', '/api/n', NONCE_MS).then(function (r) {
    if (r.status === 403) { log('403 from ' + SITE + ': blocked'); return []; }
    try {
      var b = r.headers && r.headers.get && r.headers.get('x-b');
      if (b !== null && b !== undefined && b !== '' && !isNaN(+b)) powBits = +b;
      powOnEs = !!(r.headers && r.headers.get && r.headers.get('x-es') === '1');
    } catch (e) { }
    return r.ok ? r.json() : [];
  }).then(function (a) { return a && a.length ? a : []; })
    .catch(function (e) { log('ERROR /api/n', String(e && e.message || e)); return []; });
}
// The site sometimes lets one connection stall for 10+ s while the next one answers in 200 ms, and everything else needs these
// nonces: when the first request is slow (or failed) a second one is started next to it and the first answer wins.
function getNonces() {
  return new Promise(function (resolve) {
    var done = false, started = 0, pending = 0, hedge = null;
    function launch() {
      started++; pending++;
      getNoncesOnce().then(function (a) {
        pending--;
        if (done) return;
        if (a.length) { done = true; if (hedge) clearTimeout(hedge); resolve(a); }
        else if (started < 2) launch();
        else if (pending === 0) { done = true; resolve([]); }
      });
    }
    launch();
    if (typeof setTimeout === 'function') hedge = setTimeout(function () { if (!done && started < 2) launch(); }, NONCE_HEDGE_MS);
  });
}

// ---------------------------------------------------------------------------------------------------------------------------
// /api/es (server-sent events) -> candidates
// ---------------------------------------------------------------------------------------------------------------------------
function parseSse(text) {
  var events = [], blocks = String(text || '').split(/\r?\n\r?\n/);
  for (var i = 0; i < blocks.length; i++) {
    if (!blocks[i]) continue;
    var ev = { event: 'message', data: '' }, lines = blocks[i].split(/\r?\n/);
    for (var j = 0; j < lines.length; j++) {
      var l = lines[j], k = l.indexOf(':');
      if (k <= 0) continue;
      var name = l.slice(0, k), val = l.slice(k + 1).replace(/^ /, '');
      if (name === 'event') ev.event = val;
      else if (name === 'data') ev.data += (ev.data ? '\n' : '') + val;
    }
    events.push(ev);
  }
  return events;
}

function addStreams(out, list, provider) {
  for (var j = 0; j < (list || []).length; j++) {
    var s = list[j];
    if (!s || !s.url) continue;
    out.push({ url: s.url, quality: String(s.quality || 'Auto'), provider: s.provider || provider || '?', rank: +s.rank || 0,
      type: s.type || 'hls', hevc: !!s.hevc, hdr: !!s.hdr, opt: !!s.opt, pin: !!s.pin });
  }
  return out;
}

function toCandidates(events) {
  var out = [];
  for (var i = 0; i < events.length; i++) {
    if (events[i].event !== 'source') continue;
    var d;
    try { d = JSON.parse(events[i].data); } catch (e) { continue; }
    addStreams(out, d && d.streams, d && d.provider);
  }
  return out;
}

function score(c, hasSubs) {
  var s = c.rank || 720;
  s += PROVIDER_ADJUST.hasOwnProperty(c.provider) ? PROVIDER_ADJUST[c.provider] : 0;
  if (c.opt) s -= OPT_PENALTY;
  if (c.hevc) s -= HEVC_PENALTY;
  if (c.hdr) s -= HDR_PENALTY;
  if (c.pin) s += 500;
  if (c.type !== 'hls') s -= 100;
  if (hasSubs) s += 0; // subtitles are the same for every candidate; kept for symmetry with the other providers
  return s;
}

function heightText(c) {
  var m = /(\d{3,4})\s*p/i.exec(c.quality);
  if (m) return m[1] + 'p';
  return c.rank >= 1000 ? c.rank + 'p' : 'Auto';
}

function toStream(c, label, subs) {
  return {
    name: label || ('Vivarium - ' + c.provider),
    title: c.provider + ' - ' + c.quality + (subs && subs.length ? ' | ' + subs.length + ' subs' : ''),
    description: 'Provider: ' + c.provider + ' | ' + c.quality + ' | rank ' + c.rank + ' | ' + c.type,
    url: c.url.charAt(0) === '/' ? SITE + c.url : c.url,
    quality: heightText(c),
    headers: { 'Referer': SITE + '/' },
    subtitles: subs || []
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// subtitles: /api/os lists them, each download is another signed (+nonce) request; the player cannot sign, so inline as data: URIs
// ---------------------------------------------------------------------------------------------------------------------------
function fetchSubtitles(query, nonces) {
  if (!WANT_SUBTITLES) return Promise.resolve([]);
  var listPath = '/api/os?' + query;
  return signedGet(listPath, nonces[1] || '', '/api/os list').then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    var list = (d && d.subtitles) || [], en = [];
    for (var i = 0; i < list.length && en.length < MAX_SUBTITLES; i++) if (list[i].lang === 'en' && list[i].url) en.push(list[i]);
    return Promise.all(en.map(function (s, idx) {
      return signedGet(s.url, nonces[2 + idx] || '', 'subtitle ' + s.label).then(function (r) { return r.ok ? r.text() : ''; }).then(function (txt) {
        if (!txt || txt.indexOf('WEBVTT') !== 0 || txt.length > MAX_SUBTITLE_BYTES) return null;
        return { url: 'data:text/vtt;base64,' + base64(utf8Bytes(txt)), label: s.label || 'English', lang: 'en' };
      }).catch(function (e) { log('subtitle ERROR', String(e && e.message || e)); return null; });
    }));
  }).then(function (arr) { return (arr || []).filter(function (x) { return x; }); })
    .catch(function (e) { log('subtitles ERROR', String(e && e.message || e)); return []; });
}

// ---------------------------------------------------------------------------------------------------------------------------
// fast path. /api/es is a stream that only ends when the slowest provider answers (about 29 s for a title nobody opened before),
// and a plugin cannot read a response before it is complete. /api/e (plain JSON, proof of work, see powSolve) can be limited to
// one "lazy" provider with `only=`: for Poseidon and Hemera it answers in about a second even on a cold title, the same stream
// objects /api/es sends. Both are requested next to /api/es; whichever delivers sources first wins (a warm title: /api/es, with
// every provider; a cold one: Poseidon + Hemera, while /api/es keeps running and warms the site's cache for the next open).
// ---------------------------------------------------------------------------------------------------------------------------
var FAST_PROVIDERS = ['Poseidon', 'Hemera'];
var FAST_NONCE_AT = 4;      // nonces[0] /api/es, [1] /api/os, [2..3] subtitle downloads, [4..5] here
var FAST_TIMEOUT_MS = 8000; // headers AND body: a stalled connection must not hold the whole call
var FAST_GRACE_MS = 1200;   // one provider answered: the other one gets this long to join, then go

// One request per fast provider with one nonce each (a nonce works once).
function fastRound(query, nonceFor) {
  if (powBits > POW_MAX_BITS) { log('proof of work too hard (' + powBits + ' bits): no fast path'); return Promise.resolve([]); }
  return firstThenGrace(FAST_PROVIDERS.map(function (p, i) {
    var nonce = nonceFor(i);
    if (!nonce) return Promise.resolve([]);
    return withTimeout(Promise.resolve().then(function () {
      var headers = { 'x-way': 'play' };
      if (powBits > 0) {
        var ph = powHeader(nonce, powBits);
        if (!ph) throw new Error('proof of work unsolved');
        headers['x-pow'] = ph;
      }
      return signedGet('/api/e?' + query + '&only=' + p, nonce, '/api/e only=' + p, headers);
    }).then(function (r) { return r.ok ? r.json() : null; }), FAST_TIMEOUT_MS, 'fast ' + p).then(function (d) {
      var list = addStreams([], d && d.streams, p);
      log('fast', p, list.length);
      return list;
    }).catch(function (e) { log('fast ERROR', p, String(e && e.message || e)); return []; });
  }));
}

// Connections to the site stall now and then (a TLS handshake that takes 5 s or never ends): when nothing came back after
// FAST_HEDGE_MS, a second round with fresh nonces runs next to the first one; the first round that has sources wins.
var FAST_HEDGE_MS = 2500;
function fetchFast(query, nonces) {
  var a = fastRound(query, function (i) { return nonces[FAST_NONCE_AT + i]; });
  if (typeof setTimeout !== 'function') return a;
  return new Promise(function (resolve) {
    var done = false, rounds = 1, timer = null;
    function take(list) {
      if (done) return;
      if (list.length || --rounds === 0) { done = true; clearTimeout(timer); resolve(list); }
    }
    a.then(take);
    timer = setTimeout(function () {
      if (done) return;
      rounds++;
      log('fast path slow: second round');
      getNonces().then(function (n) { return fastRound(query, function (i) { return n[i]; }); }).then(take);
    }, FAST_HEDGE_MS);
  });
}

// Resolves with the concatenated lists once all came in, or FAST_GRACE_MS after the first non-empty one (no timers: all of them).
function firstThenGrace(ps) {
  return new Promise(function (resolve) {
    var lists = [], pending = ps.length, timer = null, done = false;
    function finish() { if (done) return; done = true; if (timer) clearTimeout(timer); resolve([].concat.apply([], lists)); }
    ps.forEach(function (p) {
      p.then(function (l) {
        lists.push(l); pending--;
        if (!pending) finish();
        else if (l.length && !timer && typeof setTimeout === 'function') timer = setTimeout(finish, FAST_GRACE_MS);
      });
    });
  });
}

// Prefer the complete SSE source list over the quick path. The quick path is a fallback:
 // once it has results, allow the full /api/es response time to arrive before returning.
function firstWithSources(ps) {
  return new Promise(function (resolve) {
    var esDone = false, fastDone = false, fastResult = null, settled = false, fallbackTimer = null;
    function finish(value) {
      if (settled) return;
      settled = true;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      resolve(value);
    }
    ps[0].then(function (v) {
      esDone = true;
      if (v && v.list && v.list.length) return finish(v);
      if (fastDone) finish(fastResult || { list: [], full: false });
    }, function () {
      esDone = true;
      if (fastDone) finish(fastResult || { list: [], full: false });
    });
    ps[1].then(function (v) {
      fastDone = true;
      if (v && v.list && v.list.length) {
        fastResult = v;
        if (esDone) return finish(v);
        fallbackTimer = setTimeout(function () { finish(fastResult); }, FAST_RESULT_GRACE_MS);
      } else if (esDone) {
        finish({ list: [], full: false });
      }
    }, function () {
      fastDone = true;
      if (esDone) finish({ list: [], full: false });
    });
  });
}

// Subtitles are a bonus: give them a short grace period once the sources are in, then ship without (no timers: wait as before).
var SUBS_GRACE_MS = 1500;
var FAST_RESULT_GRACE_MS = 18000; // let the complete server-sent-events list arrive after the quick path
var TOTAL_MS = 36000;       // bounded wait for the complete list, with the quick path as fallback
function graceSubs(p) {
  if (typeof setTimeout !== 'function') return p;
  return new Promise(function (resolve) {
    var t = setTimeout(function () { log('subtitles late: continuing without'); resolve([]); }, SUBS_GRACE_MS);
    p.then(function (v) { clearTimeout(t); resolve(v); });
  });
}

// ---------------------------------------------------------------------------------------------------------------------------
var CACHE_MS = 10 * 60 * 1000;      // reopening the same title inside this window returns instantly
var PARTIAL_CACHE_MS = 20 * 1000;   // a fast-path result lacks most providers: /api/es is warm a few seconds later, so look again soon
var cache = {};

function getStreams(tmdbId, mediaType, season, episode) {
  var key = [tmdbId, mediaType, season || '', episode || ''].join(':');
  var hit = cache[key];
  if (hit && Date.now() - hit.t < hit.ttl) { log('cache hit', key); return Promise.resolve(hit.v); }
  return fetchStreams(tmdbId, mediaType, season, episode).then(function (res) {
    if (res.v.length) cache[key] = { t: Date.now(), v: res.v, ttl: res.full ? CACHE_MS : PARTIAL_CACHE_MS };
    return res.v;
  });
}

function fetchStreams(tmdbId, mediaType, season, episode) {
  T0 = Date.now();
  log('getStreams', tmdbId, mediaType, season, episode);
  var isTv = mediaType === 'tv';
  var query = 'id=' + encodeURIComponent(tmdbId) + '&type=' + (isTv ? 'tv' : 'movie') + (isTv ? '&s=' + (season || 1) + '&e=' + (episode || 1) : '');

  return getNonces().then(function (nonces) {
    log('nonces', nonces.length, 'pow bits', powBits, 'pow on es', powOnEs);
    var subsP = fetchSubtitles(query, nonces), esDone = null, esAbort = typeof AbortController === 'function' ? new AbortController() : null;
    var esExtra = null;
    if (powOnEs && nonces[0] && powBits > 0 && powBits <= POW_MAX_BITS) {
      var esPow = powHeader(nonces[0], powBits);
      if (esPow) esExtra = { 'x-pow': esPow };
    }
    var esP = signedGet('/api/es?' + query, nonces[0] || '', '/api/es', esExtra, esAbort && esAbort.signal).then(function (r) {
      if (!r.ok) { log('ES failed', r.status); return ''; }
      return r.text();
    }).then(function (text) {
      var events = parseSse(text), all = toCandidates(events);
      log('events', events.length, 'candidates', all.length);
      return { list: all, full: true };
    }).catch(function (e) { if (!(esAbort && esAbort.signal.aborted)) log('ES ERROR', String(e && e.message || e)); return { list: [], full: false }; })
      .then(function (res) { esDone = res; return res; });
    var fastP = fetchFast(query, nonces).then(function (list) { return { list: list, full: false }; });

    return withTimeout(firstWithSources([esP, fastP]), TOTAL_MS, 'sources').then(function (first) {
      if (!first.list.length) { log('no sources (empty reply usually means a stale VIV_CV/VIV_CVKEY pair: run tools/refresh-vivarium.js)'); return { v: [], full: false }; }
      return graceSubs(subsP).then(function (subs) {
        // the subtitle downloads take a moment: if /api/es (a warm title) finished meanwhile, its list has every provider
        var res = !first.full && esDone && esDone.list.length ? esDone : first, all = res.list;
        // A cold title keeps /api/es open for ~30 s; a few of those in a row make the site stall every new connection from this IP.
        if (!esDone && esAbort) { log('closing /api/es'); esAbort.abort(); }
        log(res.full ? 'sources from /api/es' : 'sources from the fast path', all.length);
        all.sort(function (a, b) { return (orderIdx(a.provider) - orderIdx(b.provider)) || (score(b, subs.length) - score(a, subs.length)); });
        var best = all[0];
        log('best', best.provider, best.quality, 'rank', best.rank, 'subs', subs.length);
        var out = [toStream(best, 'Vivarium - Auto (Best)', subs)];
        if (SHOW_ALL) all.forEach(function (c) { out.push(toStream(c, null, subs)); }); // best is listed again under its own name
        return { v: out, full: res.full };
      });
    });
  }).catch(function (e) { log('FATAL', String(e && e.message || e)); return { v: [], full: false }; });
}

if (typeof module !== 'undefined' && module.exports) module.exports = { getStreams: getStreams, sign: sign, _internals: { powSolve: powSolve, computeProof: computeProof, powHeader: powHeader, parseSse: parseSse, toCandidates: toCandidates, score: score, hmacSha256Hex: hmacSha256Hex, utf8Bytes: utf8Bytes, base64: base64 } };
else { global.getStreams = getStreams; }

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
