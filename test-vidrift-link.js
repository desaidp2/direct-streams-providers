const assert = require("node:assert/strict");
const { toStremioStream, createVidRiftExternalStream } = require("./src/stremio/router");

const movie = createVidRiftExternalStream("movie", 12345);
assert.equal(movie.externalUrl, "https://embed.vidrift.net/embed/movie/12345?download=1");
assert.match(movie.title, /Open in browser/);

const episode = createVidRiftExternalStream("tv", 12345, 2, 3);
assert.equal(episode.externalUrl, "https://embed.vidrift.net/embed/tv/12345/2/3?download=1");
assert.equal(createVidRiftExternalStream("movie", "not-a-tmdb-id"), null);

const direct = toStremioStream({
  name: "7Movies - 1080p",
  title: "Movie - 1080p",
  url: "https://cdn.example/video.mp4",
  subtitles: [],
  headers: { "User-Agent": "okhttp/4.12.0" },
}, "7Movies", "https://addon.example", new Map());

assert.equal(direct.url, "https://cdn.example/video.mp4");
assert.equal("externalUrl" in direct, false);
assert.equal(direct.behaviorHints.proxyHeaders.request["User-Agent"], "okhttp/4.12.0");

const external = toStremioStream(movie, "7Movies", "https://addon.example", new Map());
assert.equal(external.externalUrl, movie.externalUrl);
assert.equal("url" in external, false);

console.log("7Movies direct streams and VidRift browser fallback tests passed.");
