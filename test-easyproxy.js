"use strict";

const assert = require("assert");
const {
  getExtractorHost,
  isAllowedSource,
  normalizeResult,
  resolveWithEasyProxy,
} = require("./src/shared/easyproxy-extractor");

async function main() {
  const extractorCases = [
    ["https://vidfast.vc/movie/123", "vidfast"],
    ["https://vidlink.pro/movie/123", "vidlink"],
    ["https://vidmoly.to/embed-abc.html", "vidmoly"],
    ["https://vidoza.net/embed-abc.html", "vidoza"],
    ["https://vidsonic.net/e/abc", "vidsonic"],
    ["https://v.vidxgo.co/123", "vidxgo"],
  ];
  for (const [url, expected] of extractorCases) {
    assert.strictEqual(getExtractorHost(url), expected, url);
  }
  assert.strictEqual(getExtractorHost("https://unrelated.example/video"), "");

  assert.strictEqual(
    isAllowedSource("https://media.example.com/embed/1", ["media.example.com"]),
    true
  );
  assert.strictEqual(
    isAllowedSource("https://not-media.example.com/embed/1", ["media.example.com"]),
    false
  );
  assert.strictEqual(
    isAllowedSource("http://media.example.com/embed/1", ["media.example.com"]),
    false
  );
  assert.strictEqual(
    isAllowedSource("https://user:pass@media.example.com/embed/1", ["media.example.com"]),
    false
  );

  assert.deepStrictEqual(
    normalizeResult({
      stream_url: "https://cdn.example.com/master.m3u8",
      request_headers: { Referer: "https://media.example.com/" },
    }),
    {
      url: "https://cdn.example.com/master.m3u8",
      headers: { Referer: "https://media.example.com/" },
    }
  );
  assert.strictEqual(normalizeResult({ stream_url: "javascript:alert(1)" }), null);
  assert.strictEqual(normalizeResult({}), null);

  const saved = {
    base: process.env.EASYPROXY_BASE_URL,
    hosts: process.env.EASYPROXY_ALLOWED_HOSTS,
    password: process.env.EASYPROXY_API_PASSWORD,
    fetch: global.fetch,
  };
  try {
    process.env.EASYPROXY_BASE_URL = "https://proxy.example.com";
    process.env.EASYPROXY_ALLOWED_HOSTS = "media.example.com,vidfast.vc";
    process.env.EASYPROXY_API_PASSWORD = "test-secret";
    let requested;
    global.fetch = async (url, options) => {
      requested = { url: String(url), options };
      return {
        ok: true,
        json: async () => ({
          destination_url: "https://cdn.example.com/video.mp4",
          request_headers: { "User-Agent": "TestPlayer" },
        }),
      };
    };
    const result = await resolveWithEasyProxy("https://vidfast.vc/movie/123");
    assert.strictEqual(result.url, "https://cdn.example.com/video.mp4");
    assert.strictEqual(result.headers["User-Agent"], "TestPlayer");
    const parsed = new URL(requested.url);
    assert.strictEqual(parsed.pathname, "/extractor/video");
    assert.strictEqual(parsed.searchParams.get("d"), "https://vidfast.vc/movie/123");
    assert.strictEqual(parsed.searchParams.get("host"), "vidfast");
    assert.strictEqual(parsed.searchParams.get("redirect_stream"), "false");
    assert.strictEqual(parsed.searchParams.get("api_password"), "test-secret");

    assert.strictEqual(
      await resolveWithEasyProxy("https://unlisted.example.com/embed/123"),
      null
    );
    console.log("✓ EasyProxy adapter tests passed");
  } finally {
    if (saved.base === undefined) delete process.env.EASYPROXY_BASE_URL;
    else process.env.EASYPROXY_BASE_URL = saved.base;
    if (saved.hosts === undefined) delete process.env.EASYPROXY_ALLOWED_HOSTS;
    else process.env.EASYPROXY_ALLOWED_HOSTS = saved.hosts;
    if (saved.password === undefined) delete process.env.EASYPROXY_API_PASSWORD;
    else process.env.EASYPROXY_API_PASSWORD = saved.password;
    global.fetch = saved.fetch;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
