import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

const storage = new Map();
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key)
  }
});
globalThis.location = new URL("https://watch.example.test");

const { BrowserTorrentResolver } = await import("./browserTorrentResolver.js");
const { Platform } = await import("../../platform/index.js");
const { SessionStore } = await import("../storage/sessionStore.js");
const { ServerConfigurationStore } = await import("../../data/local/serverConfigurationStore.js");
const { TorrentSettingsStore } = await import("../../data/local/torrentSettingsStore.js");
const { PlayerSettingsStore } = await import("../../data/local/playerSettingsStore.js");
const { addonRepository } = await import("../../data/repository/addonRepository.js");
const { LastPlaybackStore } = await import("../../data/local/lastPlaybackStore.js");
const { isReusableHttpUrl } = await import("../../data/local/streamLinkCacheStore.js");
const { isShareableStreamUrl } = await import("../party/partyModels.js");
const { PlayerController } = await import("../player/playerController.js");
const { DirectDebridResolver } = await import("../debrid/directDebridResolver.js");
const { sourceFallbackKey } = await import("../player/sourceFallback.js");
const { cleanPlaybackDiagnosticValue } =
  await import("../../ui/screens/player/playerScreenHelpers-08-track-list-to-array.js");
const { createStreamScreenMethods10 } =
  await import("../../ui/screens/stream/streamScreenMethods-10-play-stream.js");
const { createPlayerScreenMethods35 } =
  await import("../../ui/screens/player/playerScreenMethods-35-play-stream-candidate.js");
const { createPlayerScreenMethods11 } =
  await import("../../ui/screens/player/playerScreenMethods-11-release-current-engine-fs-stream-best-effort.js");
const { renderPlaybackP2pBody } =
  await import("../../ui/screens/settings/settingsScreenPlaybackMarkup-05-p2p.js");
const { registerPlaybackActionsPart02 } =
  await import("../../ui/screens/settings/settingsScreenPlaybackActions-02.js");
const { stopProfileSettingsCloudSync } = await import("../../data/local/profileScopedStore.js");

const infoHash = "ab".repeat(20);
const leaseId = "cd".repeat(24);
const path = `/api/torrent/${leaseId}`;
const lease = {
  leaseId,
  filename: "Sample film.mkv",
  url: `${path}/file/Sample%20film.mkv`,
  mimeType: "video/x-matroska",
  size: 500000,
  fileIdx: 0
};
const playbackUrl = location.origin + lease.url;

beforeEach((t) => {
  storage.clear();
  ServerConfigurationStore.clearCache();
  Platform.current = { name: "browser" };
  globalThis.__NUVIO_ENV__ = { BROWSER_SERVER: true, TORRENT_ENDPOINT: "/api/torrent" };
  SessionStore.accessToken = "test-session";
  t.after(() => {
    PlayerController.pendingBrowserTorrent?.abort();
    PlayerController.currentBrowserTorrent?.abort();
    PlayerController.currentBrowserTorrent = null;
    PlayerController.pendingBrowserTorrent = null;
    return stopProfileSettingsCloudSync();
  });
});

test("only a signed-in browser with the same-origin torrent service can opt in", (t) => {
  const stream = { infoHash };
  const screen = createStreamScreenMethods10();
  assert.equal(TorrentSettingsStore.get().p2pEnabled, false);
  assert.equal(screen.shouldAskP2pConsent(stream), true);
  assert.equal(BrowserTorrentResolver.canResolveStream(stream), false);
  t.mock.method(DirectDebridResolver, "canResolveStream", () => true);
  assert.equal(screen.shouldAskP2pConsent(stream), false);
  TorrentSettingsStore.setP2pEnabled(true, { silentSync: true });
  assert.equal(BrowserTorrentResolver.canResolveStream({ url: `torrent:${infoHash}` }), true);
  assert.equal(
    BrowserTorrentResolver.canResolveStream({ infoHash, clientResolve: { type: "debrid" } }),
    false
  );
  Platform.current = { name: "webos" };
  assert.equal(BrowserTorrentResolver.supportsP2p(), false);
  Platform.current = { name: "browser" };
  globalThis.__NUVIO_ENV__.TORRENT_ENDPOINT = "https://other.example.test/api/torrent";
  assert.equal(BrowserTorrentResolver.supportsP2p(), false);
  globalThis.__NUVIO_ENV__.TORRENT_ENDPOINT = "/api/torrent";
  SessionStore.isAnonymousSession = true;
  assert.equal(BrowserTorrentResolver.supportsP2p(), false);
  SessionStore.isAnonymousSession = false;
  t.mock.method(ServerConfigurationStore, "getActive", () => ({ isCustom: true }));
  assert.equal(BrowserTorrentResolver.supportsP2p(), false);
});

test("browser settings offer just the P2P toggle and require confirmation before enabling it", () => {
  const screen = {
    actionMap: new Map(),
    renderToggleRow: (row) => row,
    openOptionDialog(options) {
      this.dialog = options;
    }
  };
  registerPlaybackActionsPart02.call(screen, { player: {} });
  const row = renderPlaybackP2pBody.call(screen, {});
  assert.equal(row.checked, false);
  assert.equal(row.disabled, false);
  const toggle = screen.actionMap.get(row.focusKey);
  toggle();
  screen.dialog.onSelect({ id: "cancel" });
  assert.equal(TorrentSettingsStore.get().p2pEnabled, false);
  toggle();
  screen.dialog.onSelect({ id: "enable" });
  assert.equal(renderPlaybackP2pBody.call(screen, {}, { essential: true }).checked, true);
  toggle();
  assert.equal(TorrentSettingsStore.get().p2pEnabled, false);
  SessionStore.isAnonymousSession = true;
  assert.equal(renderPlaybackP2pBody.call(screen, {}), "");
});

test("a selected torrent starts with the actual media extension and releases its lease once on stop", async (t) => {
  TorrentSettingsStore.setP2pEnabled(true, { silentSync: true });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, init });
    return Response.json(lease);
  });
  const stream = {
    id: "selected",
    url: `magnet:?xt=urn%3Abtih%3A${infoHash.toUpperCase()}&tr=https%3A%2F%2Ftracker.example.test`,
    sources: ["tracker:https://tracker.example.test"],
    fileIdx: 0,
    behaviorHints: { filename: "sample.mkv" }
  };
  const screen = {
    ...createPlayerScreenMethods35(),
    ...createPlayerScreenMethods11(),
    params: { season: "2", episode: 5 },
    isActiveMountToken: () => true,
    streamCandidates: [stream],
    autoSelectedSourceKey: sourceFallbackKey(stream),
    rememberSelectedStreamPreference() {},
    playStreamByUrl(url, options) {
      this.startedUrl = url;
      PlayerController.currentBrowserTorrent = options.browserTorrent;
    }
  };
  await screen.playStreamCandidate(stream);
  assert.equal(calls[0].url, "/api/torrent/resolve");
  assert.equal(calls[0].init.headers.Authorization, "Bearer test-session");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    infoHash,
    fileIdx: 0,
    sources: ["https://tracker.example.test"],
    filename: "sample.mkv",
    season: 2,
    episode: 5,
    enableUpload: false
  });
  assert.equal(screen.startedUrl, playbackUrl);
  assert.equal(screen.streamCandidates[0].behaviorHints.filename, lease.filename);
  assert.equal(screen.autoSelectedSourceKey, sourceFallbackKey(stream));
  assert.ok(!JSON.stringify(screen.streamCandidates).includes(leaseId));
  PlayerController.stop();
  screen.releaseCurrentEngineFsStreamBestEffort();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, path);
  assert.equal(calls[1].init.method, "DELETE");
  assert.equal(calls[1].init.headers.Authorization, "Bearer test-session");
  assert.equal(calls[1].init.keepalive, true);
});

test("a stale player mount and a mismatched file URL both release the new lease without playing it", async (t) => {
  TorrentSettingsStore.setP2pEnabled(true, { silentSync: true });
  let active = true;
  const released = [];
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (init.method === "DELETE") released.push(url);
    if (init.method === "POST") requests.push(JSON.parse(init.body));
    const response = active ? lease : { ...lease, url: "https://other.example.test/file.mkv" };
    active = false;
    return Response.json(response);
  });
  const screen = {
    ...createPlayerScreenMethods35(),
    isActiveMountToken: () => active,
    playStreamByUrl: () => assert.fail("a stale selection reached playback")
  };
  await screen.playStreamCandidate({ infoHash });
  assert.deepEqual(released, [path]);
  const result = await BrowserTorrentResolver.resolve(
    { infoHash },
    { signal: new AbortController().signal, season: 0, episode: 2.5 }
  );
  for (const request of requests) {
    assert.ok(!("season" in request));
    assert.ok(!("episode" in request));
  }
  assert.equal(result.status, "torrent_invalid_response");
  assert.deepEqual(released, [path, path]);
});

test("a failed automatic selection can fall back to a torrent without a direct URL", async (t) => {
  TorrentSettingsStore.setP2pEnabled(true, { silentSync: true });
  t.mock.method(PlayerSettingsStore, "get", () => ({
    streamAutoPlayMode: "FIRST_STREAM",
    streamAutoPlayFallbackOnFailure: true,
    streamAutoPlayFallbackMaxSources: 2
  }));
  t.mock.method(addonRepository, "getInstalledAddons", async () => []);
  t.mock.method(globalThis, "fetch", async () => Response.json(lease));
  const first = { id: "failed", url: "https://media.example.test/failed.mp4" };
  const second = { id: "second", name: "Sample film", infoHash };
  const started = Promise.withResolvers();
  const screen = {
    ...createPlayerScreenMethods35(),
    isActiveMountToken: () => true,
    currentStreamIndex: 0,
    streamCandidates: [first, second],
    sourceFallbackAttempts: 0,
    autoSelectedSourceKey: sourceFallbackKey(first),
    getCurrentStreamCandidate() {
      return this.streamCandidates[this.currentStreamIndex];
    },
    rememberSelectedStreamPreference() {},
    showStartupError: (message) => started.reject(new Error(message)),
    playStreamByUrl(url, options) {
      PlayerController.currentBrowserTorrent = options.browserTorrent;
      started.resolve(url);
    }
  };
  assert.equal(screen.tryFallbackToNextSourceAfterError(), true);
  assert.equal(await started.promise, playbackUrl);
  assert.equal(screen.getCurrentStreamCandidate().id, "second");
  assert.equal(screen.sourceFallbackAttempts, 1);
  assert.equal(screen.autoSelectedSourceKey, sourceFallbackKey(screen.getCurrentStreamCandidate()));
  PlayerController.stop();
});

test("private torrent and media URLs are excluded from saved links, watch parties and playback diagnostics", () => {
  for (const url of [playbackUrl, `${location.origin}/api/playback/${"q".repeat(32)}/index.m3u8`]) {
    assert.equal(isReusableHttpUrl(url), false);
    assert.equal(isShareableStreamUrl(url), false);
    assert.equal(LastPlaybackStore.remember({ url }), null);
    assert.equal(cleanPlaybackDiagnosticValue(`Could not play ${url}`), "");
    assert.equal(cleanPlaybackDiagnosticValue(`Could not play ${new URL(url).pathname}`), "");
  }
  assert.equal(LastPlaybackStore.get(), null);
  const url = "https://media.example.test/video.mp4";
  assert.equal(isReusableHttpUrl(url), true);
  assert.equal(isShareableStreamUrl(url), true);
  assert.equal(LastPlaybackStore.remember({ url }).url, url);
});
