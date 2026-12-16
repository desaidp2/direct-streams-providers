const assert = require("assert");
const { buildPageUrl } = require("./src/vidfast/index");
process.env.VIXSRC_ORIGIN = "https://vixsrc.test/";
const { extractPlayerData, getOrigin } = require("./src/vixsrc/index");

assert.strictEqual(buildPageUrl("969681", "movie"), "https://vidfast.vc/movie/969681/");
assert.strictEqual(buildPageUrl("1396", "tv", 2, 3), "https://vidfast.vc/tv/1396/2/3/");
assert.strictEqual(buildPageUrl("not-an-id", "movie"), null);

const player = extractPlayerData(
  '<script>window.player = {"token":"abc123","expires":123456789,"url:"https://vixcloud.co/stream"};</script>'
);
assert.deepStrictEqual(player, {
  token: "abc123",
  expires: "123456789",
  serverUrl: "https://vixcloud.co/stream",
});
assert.strictEqual(extractPlayerData("<html>no player</html>"), null);
getOrigin().then((origin) => assert.strictEqual(origin, "https://vixsrc.test"));

const path = require("path");
let movyCalls = 0;
let vidfastCalls = 0;
function stub(rel, exportsObj) {
  const file = require.resolve(path.join(__dirname, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports: exportsObj };
}
stub("src/movy/index.js", {
  getStreams: async () => { movyCalls++; return []; },
  fetchSubtitles: async () => [],
});
stub("src/vidfast/index.js", {
  getStreams: async () => { vidfastCalls++; return [{ name: "VidFast fallback" }]; },
});
const { getMovyWithVidFastFallback } = require("./src/stremio/router");
(async () => {
  const fallback = await getMovyWithVidFastFallback("969681", "movie", null, null);
  assert.strictEqual(movyCalls, 1);
  assert.strictEqual(vidfastCalls, 1);
  assert.strictEqual(fallback[0].name, "VidFast fallback");
  console.log("✓ VidFast URL builder, VixSrc parser and Movy fallback offline tests passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
