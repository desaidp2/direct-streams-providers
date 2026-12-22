/**
 * VidLink provider for DD-Stremio.
 *
 * Reuses the project's tested VidLink resolver (the same VidLink API path
 * used by 7Movies), but exposes it as its own provider in the Stremio list.
 */
"use strict";

const { getStreams: get7MoviesStreams } = require("../7movies/index");

async function getStreams(tmdbId, mediaType = "movie", season = null, episode = null) {
  const streams = await get7MoviesStreams(tmdbId, mediaType, season, episode);
  return streams.map((stream) => ({
    ...stream,
    name: String(stream.name || "VidLink").replace(/^7Movies/i, "VidLink"),
    provider: "vidlink",
  }));
}

module.exports = { getStreams };
