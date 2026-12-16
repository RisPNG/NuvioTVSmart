import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import test from "node:test";
import { openPlayback, servePlayback } from "./playback.mjs";

test("a nested playlist relays relative tracks, keys and byte ranges without leaking source credentials", async (t) => {
  const requests = [];
  const upstream = async (url, { headers }) => {
    requests.push({ url, headers });
    let body;
    if (url.endsWith("master.m3u8")) {
      body = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nmedia/playlist.m3u8";
    } else if (url.endsWith("playlist.m3u8")) {
      body =
        '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="../key"\n#EXTINF:4,\nhttps://cdn.test/video.ts?signature=private';
    }
    return Object.assign(Readable.from([Buffer.from(body || "data")]), {
      url,
      headers: body
        ? { "content-type": "application/vnd.apple.mpegurl" }
        : { "content-type": "video/mp2t", "content-range": "bytes 4-7/20" },
      statusCode: body ? 200 : 206
    });
  };
  const server = createServer((req, res) => servePlayback(req, res, req.url, upstream));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const source = {
    url: "https://source.test/master.m3u8",
    headers: {
      Referer: "https://source.test/",
      Cookie: "private",
      Host: "fake.test",
      Authorization: "Bearer private"
    }
  };
  const { url } = await openPlayback(source, "viewer");
  assert.ok(!url.includes("source.test"));
  const master = await (await fetch(base + url)).text();
  const playlist = await (await fetch(base + master.trim().split("\n").at(-1))).text();
  assert.doesNotMatch(playlist, /private|cdn.test/);
  const key = playlist.match(/URI="([^"]+)"/)[1];
  await (await fetch(base + key)).text();
  const segment = playlist.trim().split("\n").at(-1);
  const res = await fetch(base + segment, { headers: { Range: "bytes=4-7" } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), "bytes 4-7/20");
  assert.equal(await res.text(), "data");
  assert.equal(requests[1].url, "https://source.test/media/playlist.m3u8");
  assert.equal(requests[2].url, "https://source.test/key");
  assert.equal(requests[2].headers.cookie, "private");
  assert.equal(requests[3].headers.cookie, undefined);
  assert.equal(requests[3].headers.authorization, undefined);
  assert.equal(requests[3].headers.host, undefined);
  assert.equal(requests[3].headers.referer, source.headers.Referer);
  assert.equal(requests[3].headers.range, "bytes=4-7");
  assert.equal((await fetch(base + url + "9999")).status, 404);
  for (let i = 0; i < 4; i++) await openPlayback(source, "viewer");
  assert.equal((await fetch(base + url)).status, 404);
  assert.equal(requests.length, 4);
});

test("a seek can start while a long transfer is still open and idle expiry starts on disconnect", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { PassThrough } = await import("node:stream");
  const source = await openPlayback({ url: "https://source.test/movie.mp4" }, "reader");
  const video = new PassThrough();
  const ended = once(video, "close");
  const server = createServer((req, res) =>
    servePlayback(req, res, req.url, async (url, { headers }) => {
      if (headers.range)
        return Object.assign(Readable.from(["seek"]), { url, statusCode: 206, headers: {} });
      return Object.assign(video, { url, statusCode: 200, headers: {} });
    })
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port + source.url;
  video.write("start");
  const stream = await fetch(url);
  t.mock.timers.tick(16 * 60 * 1000);
  const seek = await fetch(url, { headers: { Range: "bytes=8000-" } });
  assert.equal(seek.status, 206);
  assert.equal(await seek.text(), "seek");
  video.end();
  await stream.text();
  await ended;
  t.mock.timers.tick(16 * 60 * 1000);
  assert.equal((await fetch(url)).status, 404);
});

test("refreshing a nested live playlist retires older segments without losing the active playlist", async (t) => {
  const { url } = await openPlayback({ url: "https://live.test/master.m3u8" }, "live");
  let seq = 0;
  const server = createServer((req, res) =>
    servePlayback(req, res, req.url, async (url) => {
      let body = new URL(url).pathname;
      if (url.endsWith("master.m3u8")) {
        body = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nchannel.m3u8";
      } else if (url.endsWith("channel.m3u8")) {
        body =
          "#EXTM3U\n" +
          Array.from({ length: 4096 }, () => "#EXTINF:4,\n" + ++seq + ".ts").join("\n");
      }
      return Object.assign(Readable.from([Buffer.from(body)]), {
        url,
        headers: {},
        statusCode: 200
      });
    })
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const master = await (await fetch(base + url)).text();
  const playlist = master.trim().split("\n").at(-1);
  const segments = [];
  for (let i = 0; i < 5; i++) {
    const response = await fetch(base + playlist);
    assert.equal(response.status, 200);
    const text = await response.text();
    segments.push(text.trim().split("\n").at(-1));
  }
  assert.equal((await fetch(base + segments[0])).status, 404);
  assert.equal(await (await fetch(base + segments.at(-1))).text(), "/20480.ts");
});
