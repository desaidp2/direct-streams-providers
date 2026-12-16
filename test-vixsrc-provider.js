const assert = require("node:assert/strict");
const { getStreams } = require("./src/vixsrc");

(async () => {
  assert.deepEqual(await getStreams("", "movie"), []);
  assert.deepEqual(await getStreams("not-a-tmdb-id", "movie"), []);
  assert.deepEqual(await getStreams("0", "movie"), []);
  assert.deepEqual(await getStreams("-1", "movie"), []);

  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return {
      ok: true,
      status: 200,
      text: async () => '<html><script>const player = {"token":"test-token","expires":"1893456000","url":"https://cdn.example/master.m3u8"};</script></html>',
    };
  };

  try {
    const movie = await getStreams("12345", "movie");
    assert.equal(calls[0].url, "https://vixsrc.to/movie/12345/");
    assert.equal(movie.length, 1);
    assert.match(movie[0].url, /token=test-token/);
    assert.match(movie[0].url, /expires=1893456000/);
    assert.match(movie[0].url, /h=1/);
    assert.equal(movie[0].name, "VixSrc - HLS");
    assert.equal(movie[0].headers.Referer, "https://vixsrc.to/movie/12345/");

    const episode = await getStreams("67890", "tv", 2, 7);
    assert.equal(calls[1].url, "https://vixsrc.to/tv/67890/2/7/");
    assert.equal(episode.length, 1);
    assert.equal(episode[0].title, "S02E07 - Auto");

    global.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () => "<html>no player here</html>",
    });
    assert.deepEqual(await getStreams("12345", "movie"), []);
  } finally {
    global.fetch = originalFetch;
  }

  console.log("VixSrc provider validation, movie/episode URL building, token extraction and failure handling passed.");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
