const assert = require("assert");
const { buildPageUrl } = require("./src/vidfast/index");
const { extractPlayerData } = require("./src/vixsrc/index");

assert.strictEqual(buildPageUrl("969681", "movie"), "https://vidfast.vc/movie/969681/");
assert.strictEqual(buildPageUrl("1396", "tv", 2, 3), "https://vidfast.vc/tv/1396/2/3/");
assert.strictEqual(buildPageUrl("not-an-id", "movie"), null);

const player = extractPlayerData(
  '<script>window.player = {"token":"abc123","expires":123456789,"url":"https://vixcloud.co/stream"};</script>'
);
assert.deepStrictEqual(player, {
  token: "abc123",
  expires: "123456789",
  serverUrl: "https://vixcloud.co/stream",
});
assert.strictEqual(extractPlayerData("<html>no player</html>"), null);

console.log("✓ VidFast URL builder and VixSrc player parser offline tests passed");
