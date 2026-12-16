import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { spawnSync } from "node:child_process";
import test from "node:test";
import WebTorrent from "webtorrent";
import { createTorrentBridge } from "./torrent.mjs";

const HASH = "a".repeat(40);
const options = {
  dht: false,
  tracker: false,
  lsd: false,
  utPex: false,
  natUpnp: false,
  natPmp: false,
  utp: false,
  blocklist: []
};

async function startBridge(t, configuration = {}) {
  const workDir = await mkdtemp(path.join(tmpdir(), "nuvio-tv-smart-torrent-test-"));
  const bridge = createTorrentBridge({
    workDir,
    verifySession: async (token) =>
      token === "owner" ? "user-1" : token === "other" ? "user-2" : null,
    ...configuration
  });
  const server = createServer((request, response) => {
    bridge.handleRequest(request, response).catch((error) => response.destroy(error));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await bridge.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    assert.deepEqual(await readdir(workDir), []);
    await rm(workDir, { recursive: true, force: true });
  });
  return {
    bridge,
    base,
    workDir,
    request: async (body, { token = "owner", origin = base, signal } = {}) =>
      fetch(`${base}/api/torrent/resolve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify(body),
        signal
      }),
    release: async (leaseId, token = "owner") =>
      fetch(`${base}/api/torrent/${leaseId}`, {
        method: "DELETE",
        headers: { Origin: base, Authorization: `Bearer ${token}` }
      })
  };
}

function fakeClientFactory({
  ready = true,
  length = 4096,
  pieceLength = 1024,
  files = null,
  streamFactory = null
} = {}) {
  const state = { clients: [], added: [], destroyed: [], streams: [], torrents: [] };
  state.factory = (options) => {
    const client = new EventEmitter();
    client.options = options;
    state.clients.push(client);
    client.destroy = (callback) => {
      client.destroyed = true;
      callback();
    };
    client.add = (hash, settings) => {
      state.added.push({ hash, settings });
      const torrent = new EventEmitter();
      state.torrents.push(torrent);
      torrent.length = length;
      torrent.pieceLength = pieceLength;
      torrent.numPeers = 1;
      torrent.downloadSpeed = 10;
      torrent.files = (files || [{ name: "film.mp4", path: "film.mp4", length, offset: 0 }]).map(
        (file) => ({
          ...file,
          downloaded: 0,
          createReadStream(range) {
            state.streams.push(range);
            if (streamFactory) return streamFactory(range);
            return Readable.from([Buffer.alloc(range.end - range.start + 1, 7)]);
          }
        })
      );
      torrent.destroy = (_options, callback) => {
        torrent.destroyed = true;
        state.destroyed.push(hash);
        callback();
      };
      queueMicrotask(() => {
        if (ready && !torrent.destroyed) {
          torrent.ready = true;
          torrent.emit("ready");
        }
      });
      return torrent;
    };
    return client;
  };
  return state;
}

test("resolve requires a verified owner and same origin before starting native work", async (t) => {
  const fake = fakeClientFactory();
  const app = await startBridge(t, { clientFactory: fake.factory });
  assert.deepEqual(await (await fetch(`${app.base}/api/torrent/health`)).json(), {
    ok: true,
    enabled: true,
    ready: true,
    uploadEnabled: false
  });
  for (const configuration of [{ token: "missing" }, { origin: "https://other.example" }]) {
    const response = await app.request({ infoHash: HASH, fileIdx: 0 }, configuration);
    assert.equal(response.status, configuration.origin ? 403 : 401);
  }
  assert.equal(fake.clients.length, 0);
});

test("hashes, exact indices, private trackers, and magnet injection fail before native work", async (t) => {
  const fake = fakeClientFactory();
  const app = await startBridge(t, {
    clientFactory: fake.factory,
    lookupImpl: async () => [{ address: "10.0.0.2", family: 4 }]
  });
  for (const body of [
    { infoHash: "magnet:?xt=urn:btih:" + HASH },
    { infoHash: HASH, fileIdx: -1 },
    { infoHash: HASH, fileIdx: "0" },
    { infoHash: HASH, season: "1", episode: 2 },
    { infoHash: HASH, season: 0, episode: 1 },
    { infoHash: HASH, season: 1, episode: -1 },
    { infoHash: HASH, season: 1, episode: 1.5 },
    { infoHash: HASH, sources: ["tracker:udp://127.0.0.1:6969/announce"] },
    { infoHash: HASH, sources: ["tracker:udp://[::ffff:127.0.0.1]:6969/announce"] },
    { infoHash: HASH, sources: ["tracker:udp://tracker.example:6969/announce"] },
    { infoHash: HASH, sources: ["file:///private/file"] },
    { infoHash: HASH, sources: ["dht:" + "b".repeat(40)] },
    { infoHash: HASH, xs: "http://127.0.0.1/private" },
    { infoHash: HASH, ws: "https://seed.example/file" }
  ])
    assert.equal((await app.request(body)).status, 400, JSON.stringify(body));
  assert.equal(fake.clients.length, 0);
});

test(
  "oversized requests fail before discovery and release their pending slot",
  { timeout: 5000 },
  async (t) => {
    const fake = fakeClientFactory();
    const app = await startBridge(t, { clientFactory: fake.factory, maxLeasesPerUser: 1 });
    const oversized = await app.request({ infoHash: HASH, filename: "a".repeat(17000) });
    assert.equal(oversized.status, 413);
    assert.equal(fake.clients.length, 0);
    assert.equal((await app.request({ infoHash: HASH })).status, 200);
  }
);

test("UDP tracker DNS is pinned; HTTP and WebSocket sources cannot start those transports", async (t) => {
  const fake = fakeClientFactory();
  const app = await startBridge(t, {
    clientFactory: fake.factory,
    lookupImpl: async () => [{ address: "8.8.8.8", family: 4 }]
  });
  const response = await app.request({
    infoHash: HASH,
    fileIdx: 0,
    enableUpload: true,
    sources: [
      "dht:" + HASH,
      "tracker:udp://tracker.example:6969/announce?key=test",
      "tracker:https://tracker.example/announce",
      "wss://tracker.example"
    ]
  });
  assert.equal(response.status, 200);
  const lease = await response.json();
  assert.equal(lease.uploadEnabled, false);
  assert.equal(fake.clients[0].options.webSeeds, false);
  assert.equal(fake.clients[0].options.lsd, false);
  assert.deepEqual(fake.added[0].settings.announce, ["udp://8.8.8.8:6969/announce?key=test"]);
  assert.equal(fake.added[0].settings.deselect, true);
  assert.equal(fake.added[0].settings.uploads, false);
  assert.equal(fake.streams.length, 0);
});

test("a dead public tracker does not prevent healthy UDP trackers and DHT, while mixed-private DNS still fails", async (t) => {
  const fake = fakeClientFactory();
  const app = await startBridge(t, {
    clientFactory: fake.factory,
    async lookupImpl(hostname) {
      if (hostname === "dead.tracker.example")
        throw Object.assign(new Error("DNS lookup failed"), { code: "ENOTFOUND" });
      if (hostname === "mixed.tracker.example")
        return [
          { address: "8.8.8.8", family: 4 },
          { address: "10.0.0.1", family: 4 }
        ];
      return [{ address: "8.8.8.8", family: 4 }];
    }
  });
  const response = await app.request({
    infoHash: HASH,
    fileIdx: 0,
    sources: [
      "dht:" + HASH,
      "tracker:udp://dead.tracker.example:6969/announce",
      "tracker:udp://healthy.tracker.example:1337/announce"
    ]
  });
  assert.equal(response.status, 200);
  assert.deepEqual(fake.added[0].settings.announce, ["udp://8.8.8.8:1337/announce"]);
  const mixed = await app.request({
    infoHash: HASH,
    fileIdx: 0,
    sources: ["tracker:udp://mixed.tracker.example:6969/announce"]
  });
  assert.equal(mixed.status, 400);
  assert.equal((await mixed.json()).error, "invalid_tracker");
  assert.equal(fake.added.length, 1);
});

test("file selection preserves original indices and absent indices use filename then largest video", async (t) => {
  const fake = fakeClientFactory({
    length: 12000,
    files: [
      { name: "notes.txt", path: "notes.txt", length: 1000, offset: 0 },
      { name: "first.mp4", path: "first.mp4", length: 4000, offset: 1000 },
      { name: "second.mp4", path: "second.mp4", length: 7000, offset: 5000 }
    ]
  });
  const app = await startBridge(t, { clientFactory: fake.factory });
  const exact = await (
    await app.request({ infoHash: HASH, fileIdx: 1, filename: "second.mp4" })
  ).json();
  assert.equal(exact.filename, "first.mp4");
  assert.equal(exact.fileIdx, 1);
  const named = await (
    await app.request({ infoHash: HASH, fileIdx: null, filename: "folder/first.mp4" })
  ).json();
  assert.equal(named.fileIdx, 1);
  const largest = await (await app.request({ infoHash: HASH })).json();
  assert.equal(largest.fileIdx, 2);
  assert.equal(fake.added.length, 1);
  assert.equal((await app.request({ infoHash: HASH, fileIdx: 0 })).status, 422);
});

test("season packs prefer an explicit index, then a filename, then a unique episode", async (t) => {
  const fake = fakeClientFactory({
    length: 10000,
    files: [
      { name: "Show.S01E02.srt", path: "Pack/Show.S01E02.srt", length: 100, offset: 0 },
      { name: "Show.S01E01.mkv", path: "Pack/Show.S01E01.mkv", length: 6000, offset: 100 },
      { name: "Show.S01E02.mkv", path: "Pack/Show.S01E02.mkv", length: 2000, offset: 6100 },
      { name: "Show.1x03.mp4", path: "Pack/Show.1x03.mp4", length: 1900, offset: 8100 }
    ]
  });
  const app = await startBridge(t, { clientFactory: fake.factory });
  const pack = { infoHash: HASH, season: 1, episode: 2 };
  for (const [hints, expectedIndex] of [
    [{ fileIdx: 3, filename: "Show.S01E01.mkv" }, 3],
    [{ filename: "Show.S01E01.mkv" }, 1],
    [{ filename: "Pack" }, 2],
    [{ episode: 3 }, 3]
  ]) {
    const response = await app.request({ ...pack, ...hints });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).fileIdx, expectedIndex);
  }
});

test("an absent or ambiguous episode never falls through to the largest file", async (t) => {
  const fake = fakeClientFactory({
    length: 9000,
    files: [
      { name: "Show.S01E01.mkv", path: "Pack/Show.S01E01.mkv", length: 5000, offset: 0 },
      { name: "Show.S01E02.mkv", path: "Pack/Show.S01E02.mkv", length: 3000, offset: 5000 },
      { name: "Show.1x02.mp4", path: "Pack/Show.1x02.mp4", length: 1000, offset: 8000 }
    ]
  });
  const app = await startBridge(t, { clientFactory: fake.factory });
  for (const episode of [2, 3]) {
    const response = await app.request({ infoHash: HASH, season: 1, episode });
    assert.equal(response.status, 422);
    assert.equal((await response.json()).error, "video_file_not_found");
  }
});

test("leases protect metadata operations, internal URL rewriting, and byte range contracts", async (t) => {
  const fake = fakeClientFactory();
  const app = await startBridge(t, { clientFactory: fake.factory });
  const lease = await (await app.request({ infoHash: HASH, fileIdx: 0 })).json();
  const request = {
    headers: { host: new URL(app.base).host },
    socket: { localPort: Number(new URL(app.base).port) }
  };
  assert.equal(app.bridge.resolveSourceUrl(app.base + lease.url, request), app.base + lease.url);
  assert.equal(
    app.bridge.resolveSourceUrl("https://cdn.example/film.mp4", request),
    "https://cdn.example/film.mp4"
  );
  for (const source of [
    "https://other.example" + lease.url,
    lease.url + "?other=1",
    lease.url.replace("film.mp4", "other.mp4"),
    `/api/torrent/${"0".repeat(48)}/file/film.mp4`
  ])
    assert.throws(() => app.bridge.resolveSourceUrl(source, request), /lease_not_found/);
  assert.equal((await app.release(lease.leaseId, "other")).status, 404);
  assert.equal(
    (await fetch(app.base + lease.url, { method: "HEAD" })).headers.get("content-length"),
    "4096"
  );
  assert.equal(fake.streams.length, 0);
  const firstByte = await fetch(app.base + lease.url, { headers: { Range: "bytes=0-0" } });
  assert.equal(firstByte.status, 206);
  assert.equal(firstByte.headers.get("content-range"), "bytes 0-0/4096");
  assert.equal((await firstByte.arrayBuffer()).byteLength, 1);
  const suffix = await fetch(app.base + lease.url, { headers: { Range: "bytes=-8" } });
  assert.equal((await suffix.arrayBuffer()).byteLength, 8);
  assert.equal(suffix.headers.get("content-range"), "bytes 4088-4095/4096");
  const invalid = await fetch(app.base + lease.url, { headers: { Range: "bytes=4096-" } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get("content-range"), "bytes */4096");
  assert.equal((await app.release(lease.leaseId)).status, 200);
  assert.equal((await fetch(app.base + lease.url)).status, 404);
  assert.equal(fake.destroyed.length, 1);
});

test("selected file reservations, file limits, active torrent limits, and idle cleanup bound work", async (t) => {
  let clock = 1000;
  const fake = fakeClientFactory();
  const app = await startBridge(t, {
    clientFactory: fake.factory,
    maxActiveTorrents: 1,
    maxCacheBytes: 4096,
    maxFileBytes: 4096,
    idleMs: 100,
    now: () => clock
  });
  const lease = await (await app.request({ infoHash: HASH, fileIdx: 0 })).json();
  assert.equal((await app.request({ infoHash: "b".repeat(40), fileIdx: 0 })).status, 429);
  clock += 101;
  assert.equal((await fetch(app.base + lease.url)).status, 404);
  assert.equal(fake.destroyed.length, 1);
  const oversized = await startBridge(t, {
    clientFactory: fakeClientFactory({ length: 5000 }).factory,
    maxFileBytes: 4096
  });
  assert.equal((await oversized.request({ infoHash: HASH, fileIdx: 0 })).status, 413);
  const noSpace = await startBridge(t, {
    clientFactory: fakeClientFactory().factory,
    maxCacheBytes: 2000
  });
  assert.equal((await noSpace.request({ infoHash: HASH, fileIdx: 0 })).status, 507);
});

test("an expired lease frees the owner's slot immediately, even between cleanup runs", async (t) => {
  let clock = 0;
  const app = await startBridge(t, {
    clientFactory: fakeClientFactory().factory,
    idleMs: 60000,
    maxLeasesPerUser: 1,
    now: () => clock
  });
  const first = await (await app.request({ infoHash: HASH })).json();
  assert.equal((await app.request({ infoHash: HASH })).status, 429);
  clock += 60000;
  assert.equal((await app.request({ infoHash: HASH })).status, 200);
  assert.equal((await fetch(app.base + first.url, { method: "HEAD" })).status, 404);
});

test("only an authenticated owner can extend one lease for external handoff", async (t) => {
  let clock = 1000;
  const fake = fakeClientFactory();
  const app = await startBridge(t, {
    clientFactory: fake.factory,
    idleMs: 100,
    handoffIdleMs: 1000,
    now: () => clock
  });
  const normal = await (await app.request({ infoHash: HASH, fileIdx: 0 })).json();
  const handed = await (await app.request({ infoHash: HASH, fileIdx: 0 })).json();
  const endpoint = `${app.base}/api/torrent/${handed.leaseId}/handoff`;
  assert.equal(
    (await fetch(endpoint, { method: "POST", headers: { Origin: app.base } })).status,
    401
  );
  assert.equal(
    (
      await fetch(endpoint, {
        method: "POST",
        headers: { Origin: app.base, Authorization: "Bearer other" }
      })
    ).status,
    404
  );
  assert.equal(
    (
      await fetch(endpoint, {
        method: "POST",
        headers: { Origin: "https://other.example", Authorization: "Bearer owner" }
      })
    ).status,
    403
  );
  const extended = await fetch(endpoint, {
    method: "POST",
    headers: { Origin: app.base, Authorization: "Bearer owner" }
  });
  assert.equal(extended.status, 200);
  assert.deepEqual(await extended.json(), { ok: true, expiresAt: 2000 });
  clock = 1101;
  assert.equal((await fetch(app.base + normal.url, { method: "HEAD" })).status, 404);
  const request = {
    headers: { host: new URL(app.base).host },
    socket: { localPort: Number(new URL(app.base).port) }
  };
  assert.equal(app.bridge.resolveSourceUrl(app.base + handed.url, request), app.base + handed.url);
  assert.equal((await fetch(app.base + handed.url, { method: "HEAD" })).status, 200);
  assert.equal(fake.destroyed.length, 0);
  clock = 2102;
  assert.throws(
    () => app.bridge.resolveSourceUrl(app.base + handed.url, request),
    /lease_not_found/
  );
  assert.equal((await fetch(app.base + handed.url, { method: "HEAD" })).status, 404);
  assert.equal(fake.destroyed.length, 1);
});

test("a lease deleted while handoff authentication is pending cannot be extended", async (t) => {
  const fake = fakeClientFactory();
  let entered;
  let finishVerification;
  const verifying = new Promise((resolve) => {
    entered = resolve;
  });
  const verified = new Promise((resolve) => {
    finishVerification = resolve;
  });
  const app = await startBridge(t, {
    clientFactory: fake.factory,
    async verifySession(token) {
      if (token === "handoff-owner") {
        entered();
        await verified;
        return "user-1";
      }
      return token === "owner" ? "user-1" : null;
    }
  });
  const lease = await (await app.request({ infoHash: HASH, fileIdx: 0 })).json();
  const handoff = fetch(`${app.base}/api/torrent/${lease.leaseId}/handoff`, {
    method: "POST",
    headers: { Origin: app.base, Authorization: "Bearer handoff-owner" }
  });
  await verifying;
  assert.equal((await app.release(lease.leaseId)).status, 200);
  finishVerification();
  const response = await handoff;
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error, "lease_not_found");
  assert.equal((await fetch(app.base + lease.url, { method: "HEAD" })).status, 404);
  assert.equal(fake.destroyed.length, 1);
});

test("metadata timeouts and aborted metadata requests destroy unused engines", async (t) => {
  const fake = fakeClientFactory({ ready: false });
  const app = await startBridge(t, { clientFactory: fake.factory, metadataTimeoutMs: 30 });
  const timeout = await app.request({ infoHash: HASH, fileIdx: 0 });
  assert.equal(timeout.status, 504);
  assert.equal((await timeout.json()).error, "metadata_timeout");
  assert.equal(fake.destroyed.length, 1);
  const canceled = fakeClientFactory({ ready: false });
  const another = await startBridge(t, {
    clientFactory: canceled.factory,
    metadataTimeoutMs: 10000
  });
  const controller = new AbortController();
  const pending = another.request({ infoHash: HASH, fileIdx: 0 }, { signal: controller.signal });
  while (!canceled.added.length) await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  for (let attempt = 0; attempt < 100 && !canceled.destroyed.length; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(canceled.destroyed.length, 1);
});

test("canceling one metadata waiter preserves another owner sharing the torrent", async (t) => {
  const fake = fakeClientFactory({ ready: false });
  const app = await startBridge(t, { clientFactory: fake.factory, metadataTimeoutMs: 10000 });
  const controller = new AbortController();
  const first = app.request({ infoHash: HASH, fileIdx: 0 }, { signal: controller.signal });
  const second = app.request({ infoHash: HASH, fileIdx: 0 }, { token: "other" });
  while (!fake.added.length) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(fake.destroyed.length, 0);
  fake.torrents[0].ready = true;
  fake.torrents[0].emit("ready");
  const response = await second;
  assert.equal(response.status, 200);
  assert.equal(fake.added.length, 1);
});

test("canceling a stalled file request releases its reader and lets idle expiry remove the cache", async (t) => {
  let clock = 1000;
  let sourceClosed = false;
  const fake = fakeClientFactory({
    streamFactory() {
      const source = new Readable({
        read() {
          if (!this.sent) {
            this.sent = true;
            this.push(Buffer.alloc(128, 7));
          }
        }
      });
      source.on("close", () => {
        sourceClosed = true;
      });
      return source;
    }
  });
  const app = await startBridge(t, { clientFactory: fake.factory, idleMs: 100, now: () => clock });
  const lease = await (await app.request({ infoHash: HASH, fileIdx: 0 })).json();
  const response = await fetch(app.base + lease.url);
  const reader = response.body.getReader();
  assert.equal((await reader.read()).value.byteLength, 128);
  clock += 1000;
  assert.equal((await fetch(app.base + lease.url, { method: "HEAD" })).status, 200);
  await reader.cancel();
  for (let attempt = 0; attempt < 100 && !sourceClosed; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(sourceClosed, true);
  clock += 101;
  assert.equal((await fetch(app.base + lease.url, { method: "HEAD" })).status, 404);
  assert.equal(fake.destroyed.length, 1);
});

test("shared files reserve cache space once and additional selections respect the total budget", async (t) => {
  const fake = fakeClientFactory({
    length: 8192,
    files: [
      { name: "first.mp4", path: "first.mp4", length: 4096, offset: 0 },
      { name: "second.mp4", path: "second.mp4", length: 4096, offset: 4096 }
    ]
  });
  const app = await startBridge(t, { clientFactory: fake.factory, maxCacheBytes: 4096 });
  const first = await (await app.request({ infoHash: HASH, fileIdx: 0 })).json();
  const same = await (await app.request({ infoHash: HASH, fileIdx: 0 })).json();
  assert.equal((await app.request({ infoHash: HASH, fileIdx: 1 })).status, 507);
  await app.release(first.leaseId);
  assert.equal(fake.destroyed.length, 0);
  assert.equal((await fetch(app.base + same.url, { method: "HEAD" })).status, 200);
  await app.release(same.leaseId);
  assert.equal(fake.destroyed.length, 1);
});

test("startup reclaims caches from exited processes and previous uses of its PID while preserving live owners", async (t) => {
  const fake = fakeClientFactory();
  const app = await startBridge(t, { clientFactory: fake.factory });
  const child = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    `import {mkdirSync,writeFileSync} from 'node:fs';import path from 'node:path';const directory=path.join(process.argv[1], 'bridge-'+process.pid+'-'+Date.now()+'-crashed');mkdirSync(directory);writeFileSync(path.join(directory,'partial.mp4'),Buffer.alloc(1024));`,
    app.workDir
  ]);
  assert.equal(child.status, 0, child.stderr.toString());
  const reusedPid = path.join(app.workDir, `bridge-${process.pid}-1-reused`);
  const live = path.join(app.workDir, `bridge-${process.pid}-${Date.now()}-live`);
  await mkdir(reusedPid);
  await mkdir(live);
  await writeFile(path.join(reusedPid, "partial.mp4"), Buffer.alloc(1024));
  const response = await app.request({ infoHash: HASH, fileIdx: 0 });
  assert.equal(response.status, 200);
  const directories = await readdir(app.workDir);
  assert.equal(
    directories.some((name) => /crashed|reused/.test(name)),
    false
  );
  assert.equal(directories.includes(path.basename(live)), true);
  await rm(live, { recursive: true, force: true });
});

test("the native blocklist refuses private peers suggested after discovery", async (t) => {
  const results = [];
  let ready;
  const tested = new Promise((resolve) => {
    ready = resolve;
  });
  const app = await startBridge(t, {
    clientFactory(settings) {
      const client = new WebTorrent({ ...settings, ...options, blocklist: settings.blocklist });
      client.on("add", (torrent) =>
        torrent.once("infoHash", () => {
          for (const peer of [
            "127.0.0.1:9999",
            "10.0.0.1:9999",
            "192.168.1.1:9999",
            "[::ffff:127.0.0.1]:9999",
            "[::1]:9999"
          ])
            results.push(torrent.addPeer(peer));
          ready();
        })
      );
      return client;
    }
  });
  const controller = new AbortController();
  const request = app.request({ infoHash: HASH, fileIdx: 0 }, { signal: controller.signal });
  await tested;
  assert.deepEqual(results, [false, false, false, false, false]);
  controller.abort();
  await assert.rejects(request, { name: "AbortError" });
});

test(
  "real TCP peers stream generated files by original index without downloading a season pack",
  { timeout: 30000 },
  async (t) => {
    const fixture = await mkdtemp(path.join(tmpdir(), "nuvio-tv-smart-generated-seed-"));
    const directory = path.join(fixture, "legal-generated-fixture");
    await mkdir(directory);
    const selectedBytes = Buffer.alloc(512 * 1024);
    for (let index = 0; index < selectedBytes.length; index++) selectedBytes[index] = index % 251;
    await Promise.all([
      writeFile(path.join(directory, "00-notes.txt"), Buffer.alloc(32 * 1024, 2)),
      writeFile(path.join(directory, "01-first.mp4"), Buffer.alloc(512 * 1024, 3)),
      writeFile(path.join(directory, "02-selected.mp4"), selectedBytes)
    ]);
    const seeder = new WebTorrent(options);
    await once(seeder, "listening");
    const seed = await new Promise((resolve, reject) => {
      seeder.once("error", reject);
      seeder.seed(directory, { announce: [], private: true, pieceLength: 16384 }, resolve);
    });
    let downloader;
    let downloadingTorrent;
    let leecher;
    const app = await startBridge(t, {
      clientFactory(settings) {
        downloader = new WebTorrent({ ...settings, ...options });
        downloader.on("add", (torrent) => {
          downloadingTorrent = torrent;
          torrent.once("infoHash", () => torrent.addPeer(`127.0.0.1:${seeder.address().port}`));
        });
        return downloader;
      }
    });
    t.after(async () => {
      if (leecher && !leecher.destroyed) await new Promise((resolve) => leecher.destroy(resolve));
      await new Promise((resolve) => seeder.destroy(resolve));
      await rm(fixture, { recursive: true, force: true });
    });
    const fileIdx = seed.files.findIndex((file) => file.name === "02-selected.mp4");
    assert.equal(fileIdx, 2);
    const result = await app.request({
      infoHash: seed.infoHash,
      fileIdx,
      filename: "01-first.mp4",
      sources: []
    });
    assert.equal(result.status, 200, JSON.stringify(await result.clone().json()));
    const lease = await result.json();
    assert.equal(lease.filename, "02-selected.mp4");
    assert.equal(downloadingTorrent.downloaded, 0);
    assert.equal(
      (await fetch(app.base + lease.url, { method: "HEAD" })).headers.get("content-length"),
      String(selectedBytes.length)
    );
    assert.equal(downloadingTorrent.downloaded, 0);
    for (const [range, start, end] of [
      ["bytes=0-0", 0, 0],
      ["bytes=100-999", 100, 999],
      ["bytes=-32", selectedBytes.length - 32, selectedBytes.length - 1]
    ]) {
      const response = await fetch(app.base + lease.url, { headers: { Range: range } });
      assert.equal(response.status, 206);
      assert.deepEqual(
        Buffer.from(await response.arrayBuffer()),
        selectedBytes.subarray(start, end + 1)
      );
    }
    assert.equal(downloadingTorrent.files[1].downloaded, 0);
    assert.ok(downloadingTorrent.wires.every((wire) => wire.uploaded === 0));
    assert.ok(downloadingTorrent.downloaded < seed.length / 2);
    leecher = new WebTorrent(options);
    const leecherTorrent = leecher.add(seed.infoHash, {
      path: path.join(fixture, "leecher"),
      deselect: true
    });
    const piece = Math.floor(seed.files[fileIdx].offset / seed.pieceLength);
    const refused = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("upload request was not refused")), 2000);
      leecherTorrent.on("wire", (wire) =>
        wire.once("unchoke", () =>
          wire.request(piece, 0, seed.pieceLength, (error, buffer) => {
            clearTimeout(timeout);
            resolve({ error, buffer });
          })
        )
      );
    });
    leecherTorrent.once("infoHash", () =>
      leecherTorrent.addPeer(`127.0.0.1:${downloader.address().port}`)
    );
    await once(leecherTorrent, "ready");
    leecherTorrent.wires[0].interested();
    const attempt = await refused;
    assert.ok(attempt.error);
    assert.ok(!attempt.buffer?.length);
    assert.equal(leecherTorrent.downloaded, 0);
    assert.ok(downloadingTorrent.wires.every((wire) => wire.uploaded === 0));
    await new Promise((resolve) => leecher.destroy(resolve));
    assert.equal((await app.release(lease.leaseId)).status, 200);
    assert.equal(downloader.torrents.length, 0);
    const bridgeDirectories = await readdir(app.workDir);
    assert.equal(bridgeDirectories.length, 1);
    assert.deepEqual(await readdir(path.join(app.workDir, bridgeDirectories[0])), []);
  }
);
