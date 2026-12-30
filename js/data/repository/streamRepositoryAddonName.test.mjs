import assert from "node:assert/strict";
import test from "node:test";

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
  key: (index) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  }
};
globalThis.HTMLElement = class HTMLElement {};
globalThis.HTMLImageElement = class HTMLImageElement {};
globalThis.document = {
  documentElement: {
    dir: "ltr",
    lang: "en",
    dataset: {},
    style: { setProperty() {} },
    classList: { add() {}, remove() {}, contains: () => false, toggle: () => false }
  },
  body: {
    classList: { add() {}, remove() {}, contains: () => false, toggle: () => false }
  },
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
  removeEventListener() {}
};
globalThis.window = {
  addEventListener() {},
  removeEventListener() {},
  navigator: { language: "en-US", languages: ["en-US"] }
};

const [
  { addonRepository },
  { streamRepository },
  { flattenStreams },
  { createStreamScreenMethods05 }
] = await Promise.all([
  import("./addonRepository.js"),
  import("./streamRepository.js"),
  import("../../ui/screens/stream/streamScreenHelpers-02-flatten-streams.js"),
  import("../../ui/screens/stream/streamScreenMethods-05-maybe-auto-resume-stream.js")
]);

test("source chips filter streams when the add-on name has surrounding whitespace", async (t) => {
  const displayName = "Torrentio ";
  const originalGetInstalledAddons = addonRepository.getInstalledAddons;
  const originalFetch = globalThis.fetch;
  t.after(() => {
    addonRepository.getInstalledAddons = originalGetInstalledAddons;
    globalThis.fetch = originalFetch;
  });

  addonRepository.getInstalledAddons = async () => [
    {
      id: "torrentio",
      name: displayName,
      displayName,
      baseUrl: "https://torrentio.example.test/addon",
      logo: null,
      orderIndex: 0,
      types: ["movie"],
      catalogs: [],
      resources: [{ name: "stream", types: ["movie"] }]
    }
  ];
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith("/manifest.json")) {
      return new Response(
        JSON.stringify({
          id: "torrentio",
          name: displayName,
          version: "1.0.0",
          types: ["movie"],
          catalogs: [],
          resources: [{ name: "stream", types: ["movie"] }]
        })
      );
    }
    return new Response(
      JSON.stringify({
        streams: [{ name: "1080p", title: "Movie.1080p.mkv", url: "https://media.test/a.mkv" }]
      })
    );
  };

  const result = await streamRepository.getStreamsFromAllAddons("movie", "tt0111161", {
    forceRefresh: true
  });
  const groups = result?.data || [];
  assert.equal(groups.length, 1);
  assert.equal(groups[0].addonName, "Torrentio");
  assert.equal(groups[0].streamOrigin.addonName, "Torrentio");
  assert.equal(groups[0].streams[0].addonName, "Torrentio");

  const streams = flattenStreams({ status: "success", data: groups });
  assert.equal(streams.length, 1);
  assert.equal(streams[0].addonName, "Torrentio");

  const screen = {
    ...createStreamScreenMethods05(),
    streams,
    sourceChips: [{ name: "Torrentio", status: "success", orderIndex: 0 }],
    addonFilter: "all",
    getPartySharedEntry: () => null
  };
  assert.equal(screen.getFilteredStreams("all").length, 1);
  assert.equal(screen.getFilteredStreams("Torrentio").length, 1);
});

test("a TMDB movie with no direct or inline streams uses the matching IMDb ID", async (t) => {
  const { TmdbService } = await import("../../core/tmdb/tmdbService.js");
  const addon = {
    id: "films",
    displayName: "Films",
    baseUrl: "https://films.test",
    resources: [{ name: "stream", types: ["movie"], idPrefixes: ["tmdb:", "tt"] }]
  };
  const calls = [];
  t.mock.method(TmdbService, "tmdbToImdb", async (id, type) => {
    calls.push([type, id]);
    return "tt1254207";
  });
  t.mock.method(globalThis, "fetch", async (url) => {
    const { pathname } = new URL(url);
    calls.push(decodeURIComponent(pathname));
    return Response.json({
      streams: pathname.includes("tt1254207") ? [{ url: "https://media.test/short.m3u8" }] : []
    });
  });
  const result = await streamRepository.fetchStreamsFromAllSources("movie", "tmdb:10378", {}, [
    addon
  ]);
  assert.equal(result.data[0].streams[0].url, "https://media.test/short.m3u8");
  assert.deepEqual(calls, [
    "/stream/movie/tmdb:10378.json",
    "/meta/movie/tmdb:10378.json",
    ["movie", "10378"],
    "/stream/movie/tt1254207.json"
  ]);
});

test("a series keeps episode numbers and only sends IDs supported by each add-on", async (t) => {
  const { TmdbService } = await import("../../core/tmdb/tmdbService.js");
  const addons = ["tt", "tmdb:", "kitsu:"].map((id, index) => ({
    id,
    displayName: id,
    baseUrl: `https://series-${index}.test`,
    resources: [{ name: "stream", types: ["series"], idPrefixes: [id] }]
  }));
  const mapped = t.mock.method(TmdbService, "tmdbToImdb", async () => "tt1234567");
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(decodeURIComponent(new URL(url).pathname));
    return Response.json({ streams: [{ url: "https://media.test/show.mp4" }] });
  });
  const result = await streamRepository.fetchStreamsFromAllSources(
    "series",
    "tmdb:42:2:3",
    {},
    addons
  );
  assert.equal(result.data.length, 2);
  assert.equal(mapped.mock.callCount(), 1);
  assert.deepEqual(calls.sort(), [
    "/stream/series/tmdb:42:2:3.json",
    "/stream/series/tt1234567:2:3.json"
  ]);
});

test("a browser retries a blocked add-on using the signed-in service without passing the session to the add-on", async (t) => {
  globalThis.__NUVIO_ENV__ = { BROWSER_SERVER: true };
  storage.set("access_token", "fixture");
  t.after(() => {
    delete globalThis.__NUVIO_ENV__;
    storage.clear();
  });
  const url = "https://blocked.test/stream/movie/tt1254207.json";
  const stream = { url: "https://cdn.test/movie.mp4" };
  const { AddonApi } = await import("../remote/api/addonApi.js");
  t.mock.method(globalThis, "fetch", async (target, options) => {
    if (target === url) {
      assert.equal(options.headers.Authorization, undefined);
      throw new TypeError("Failed to fetch");
    }
    assert.equal(target, "/api/plugin/fetch");
    assert.equal(options.headers.Authorization, "Bearer fixture");
    const payload = JSON.parse(options.body);
    assert.equal(payload.url, url);
    assert.equal(payload.headers, undefined);
    return Response.json({ ok: true, body: JSON.stringify({ streams: [stream] }) });
  });
  assert.deepEqual((await AddonApi.getStreams(url)).streams, [stream]);
});
