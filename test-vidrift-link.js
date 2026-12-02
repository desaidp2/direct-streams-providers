const assert = require("node:assert/strict");
const { createVidRiftExternalStream, toStremioStream } = require("./src/stremio/router");

const movie = createVidRiftExternalStream("movie", 438631);
assert.equal(movie.externalUrl, "https://embed.vidrift.net/embed/movie/438631?download=1");
assert.match(movie.title, /Atlas, Titan, Lyra, Vela, Evion/);
assert.match(movie.title, /4K files may be listed under Downloads/);

const episode = createVidRiftExternalStream("tv", 1399, 2, 3);
assert.equal(episode.externalUrl, "https://embed.vidrift.net/embed/tv/1399/2/3?download=1");

assert.equal(createVidRiftExternalStream("movie", "not-a-tmdb-id"), null);
assert.equal(createVidRiftExternalStream("tv", "", 1, 1), null);

const mapped = toStremioStream(movie, "7Movies", "https://addon.example", new Map());
assert.equal(mapped.externalUrl, movie.externalUrl);
assert.equal("url" in mapped, false, "external browser stream must not masquerade as a direct video URL");

const direct = toStremioStream({
  name: "7Movies - 1080p",
  title: "Movie - 1080p",
  url: "https://cdn.example/video.mp4",
  subtitles: [],
  headers: { "User-Agent": "okhttp/4.12.0" },
}, "7Movies", "https://addon.example", new Map());
assert.equal(direct.url, "https://cdn.example/video.mp4");
assert.equal(direct.behaviorHints.proxyHeaders.request["User-Agent"], "okhttp/4.12.0");

console.log("VidRift external fallback tests passed.");
