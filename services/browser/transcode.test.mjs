import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { promisify } from "node:util";
import {
  closePlayback,
  openPlayback,
  parseByteRange,
  servePlayback,
  shutdownPlayback
} from "./playback.mjs";
import { inspectMediaRuntime } from "./transcode.mjs";

const run = promisify(execFile);
const runtime = await inspectMediaRuntime();

for (const [mode, video, audio, extension] of [
  ["direct", "libx264", "aac", "mp4"],
  ["remux", "libx264", "aac", "mkv"],
  ["audio", "libx264", "ac3", "mkv"],
  ["video", "mpeg4", "ac3", "mkv"]
]) {
  test(
    "browser file playback selects " +
      mode +
      " for " +
      video +
      " and " +
      audio +
      " in " +
      extension,
    { timeout: 45000 },
    async (t) => {
      assert.ok(
        runtime?.audio && runtime?.video,
        "FFmpeg with libx264, AAC and HLS, and FFprobe are required"
      );
      const directory = await mkdtemp(path.join(tmpdir(), "nuvio-conversion-test-"));
      const file = path.join(directory, "movie." + extension);
      t.after(() => rm(directory, { recursive: true, force: true }));
      const subtitle = path.join(directory, "captions.srt");
      await writeFile(
        subtitle,
        "1\n00:00:01,000 --> 00:00:02,000\nOpening line\n\n2\n00:00:09,000 --> 00:00:10,000\nFinal line\n"
      );
      await run(
        process.env.FFMPEG_PATH || "ffmpeg",
        [
          "-nostdin",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc=size=160x90:rate=12",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=48000",
          ...(mode === "audio" ? ["-i", subtitle] : []),
          "-t",
          "12",
          "-map",
          "0:v",
          "-map",
          "1:a",
          "-metadata:s:a:0",
          "language=eng",
          ...(mode === "audio"
            ? [
                "-map",
                "1:a",
                "-metadata:s:a:1",
                "language=spa",
                "-map",
                "2:s",
                "-metadata:s:s:0",
                "language=eng"
              ]
            : []),
          "-threads",
          "1",
          "-c:v",
          video,
          "-pix_fmt",
          "yuv420p",
          "-g",
          "24",
          "-c:a",
          audio,
          file
        ],
        { windowsHide: true, timeout: 15000 }
      );
      const bytes = await readFile(file);
      const url = "https://provider.test/movie." + extension;
      const requests = [];
      const server = createServer((request, response) => {
        servePlayback(request, response, request.url, async (source, { headers }) => {
          requests.push({ source, headers });
          const range = parseByteRange(headers.range, bytes.length);
          const body = range ? bytes.subarray(range.start, range.end + 1) : bytes;
          return Object.assign(Readable.from([body]), {
            statusCode: range ? 206 : 200,
            headers: {
              "content-length": String(body.length),
              "accept-ranges": "bytes",
              ...(range
                ? { "content-range": "bytes " + range.start + "-" + range.end + "/" + bytes.length }
                : {})
            },
            url: source
          });
        }).catch(() => response.writeHead(502).end());
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(async () => {
        await shutdownPlayback();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      });
      const port = server.address().port;
      const result = await openPlayback(
        {
          url,
          headers: mode === "direct" ? {} : { Referer: "https://provider.test/" },
          capabilities: {}
        },
        "viewer",
        { port, runtime, signal: AbortSignal.timeout(30000) }
      );
      assert.ok(requests.length);
      assert.ok(requests.every((request) => request.source === url));
      if (mode === "direct") {
        assert.equal(result.direct, true);
        return;
      }
      assert.ok(requests.every((request) => request.headers.referer === "https://provider.test/"));
      assert.equal(result.mode, mode);
      assert.ok(Math.abs(result.duration - 12) < 0.1);
      const master = new URL(result.url, "http://127.0.0.1:" + port);
      const id = result.url.split("/")[3];
      await closePlayback(id, "another viewer");
      const playlist = await (await fetch(master)).text();
      assert.match(playlist, /LANGUAGE="eng"/);
      if (mode === "audio") {
        assert.match(playlist, /LANGUAGE="spa"/);
        assert.match(playlist, /TYPE=SUBTITLES/);
        const subtitles = await (await fetch(new URL("s0.m3u8", master))).text();
        const first = subtitles.split("\n").find((line) => line.endsWith(".vtt"));
        const cues = await (await fetch(new URL(first, master))).text();
        assert.match(cues, /Opening line/);
        assert.doesNotMatch(cues, /Final line/);
      }
      assert.doesNotMatch(playlist, /provider.test|127.0.0.1/);
      for (const [i, codec] of (mode === "audio"
        ? ["h264", "aac", "aac"]
        : ["h264", "aac"]
      ).entries()) {
        const rendition = await (await fetch(new URL("v" + i + ".m3u8", master))).text();
        assert.match(rendition, /#EXTINF:/);
        const init = rendition.match(/URI="([^"]+)"/)[1];
        const segment = rendition.split("\n").find((line) => line.endsWith(".m4s"));
        const fragments = await Promise.all(
          [init, segment].map(async (name) =>
            Buffer.from(await (await fetch(new URL(name, master))).arrayBuffer())
          )
        );
        const child = run(
          process.env.FFPROBE_PATH || "ffprobe",
          ["-v", "error", "-show_entries", "stream=codec_name", "-of", "json", "pipe:0"],
          { windowsHide: true, timeout: 5000 }
        );
        child.child.stdin.end(Buffer.concat(fragments));
        assert.equal(JSON.parse((await child).stdout).streams[0].codec_name, codec);
      }
      const seek = new URL("../8000/index.m3u8", master);
      assert.equal((await fetch(seek)).status, 200);
      const tail = await (await fetch(new URL("v0.m3u8", seek))).text();
      assert.match(tail, /#EXTINF:/);
      assert.equal((await fetch(new URL("v0.m3u8", master))).status, 404);
      await closePlayback(id, "viewer");
      assert.equal((await fetch(master)).status, 404);
    }
  );
}
