const assert = require("node:assert/strict");
const { toStremioStream, createVidRiftExternalStream } = require("./src/stremio/router");

// VidRift exposes an HTML iframe/player page, not a native media URL.
// Do not add it to the Stremio stream list as an externalUrl browser handoff.
assert.equal(createVidRiftExternalStream, undefined, "non-playable VidRift browser fallback must stay disabled");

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

console.log("7Movies Stremio direct-stream-only tests passed.");
