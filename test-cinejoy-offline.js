const assert = require("assert");
const { parseMasterPlaylist } = require("./src/shared/hls-master-playlist-parser");
const { qualityLabel } = require("./src/cinejoy/index");

const masterUrl = "https://media.example/master.m3u8?token=abc";
const playlist = [
  "#EXTM3U",
  "#EXT-X-STREAM-INF:BANDWIDTH=850000,RESOLUTION=854x480",
  "480/index.m3u8",
  "#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080",
  "https://media.example/1080/index.m3u8?token=abc",
  "#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=3840x2160",
  "../2160/index.m3u8",
].join("\n");

const variants = parseMasterPlaylist(playlist, masterUrl);
assert.deepStrictEqual(
  variants.map((variant) => [qualityLabel(variant.height), variant.url]),
  [
    ["480p", "https://media.example/480/index.m3u8"],
    ["1080p", "https://media.example/1080/index.m3u8?token=abc"],
    ["4K", "https://media.example/2160/index.m3u8"],
  ]
);
assert.strictEqual(qualityLabel(1440), "1440p");
assert.strictEqual(qualityLabel(720), "720p");
assert.strictEqual(qualityLabel(null), "Unknown");

console.log("Cinejoy quality parsing tests passed");
