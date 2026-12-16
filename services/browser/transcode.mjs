import { execFile, spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
const ffprobe = process.env.FFPROBE_PATH || "ffprobe";
const cache = path.join(tmpdir(), "nuvio-tv-smart-media");
const maxJobs = Math.max(1, Number(process.env.TRANSCODE_MAX_CONCURRENT) || 1);
const maxBytes = Number(process.env.TRANSCODE_MAX_DISK_BYTES) || 4 * 1024 ** 3;
const maxSourceBytes = Number(process.env.TRANSCODE_MAX_SOURCE_BYTES) || 4 * 1024 ** 3;
const inputOptions = [
  "-protocol_whitelist",
  "http,tcp",
  "-format_whitelist",
  "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,mpegts,mpeg,flv,ogg",
  "-rw_timeout",
  "30000000"
];
const jobs = new Set();
let probes = 0;

export async function inspectMediaRuntime() {
  const options = { windowsHide: true, timeout: 5000 };
  try {
    const [encoders, formats] = await Promise.all([
      run(ffmpeg, ["-hide_banner", "-encoders"], options),
      run(ffmpeg, ["-hide_banner", "-muxers"], options),
      run(ffprobe, ["-version"], options)
    ]);
    if (!/\sE\s+hls\s/.test(formats.stdout) || !/\sE\s+mp4\s/.test(formats.stdout)) return null;
    await mkdir(cache, { recursive: true });
    for (const item of await readdir(cache, { withFileTypes: true })) {
      const owner = /^job-(\d+)-[a-zA-Z0-9]+$/.exec(item.name);
      if (!owner || !item.isDirectory()) continue;
      try {
        process.kill(Number(owner[1]), 0);
      } catch (error) {
        if (error.code === "ESRCH")
          await rm(path.join(cache, item.name), { recursive: true, force: true, maxRetries: 3 });
      }
    }
    return {
      remux: true,
      audio: /^\s*A[A-Z.]{5}\s+aac\s/m.test(encoders.stdout),
      video: /^\s*V[A-Z.]{5}\s+libx264\s/m.test(encoders.stdout)
    };
  } catch {
    return null;
  }
}

export async function planConversion(source, capabilities, runtime, signal) {
  if (probes >= 4) throw Object.assign(Error("probe_busy"), { statusCode: 429 });
  probes++;
  let probe;
  try {
    const { stdout } = await run(
      ffprobe,
      [
        "-v",
        "error",
        ...inputOptions,
        "-analyzeduration",
        "3000000",
        "-probesize",
        "4194304",
        "-show_entries",
        "format=format_name,size,duration,bit_rate:stream=index,codec_type,codec_name,profile,pix_fmt,channels:stream_tags=language,title:stream_disposition=default,attached_pic",
        "-of",
        "json",
        source
      ],
      { signal, timeout: 20000, windowsHide: true, maxBuffer: 512 * 1024 }
    );
    probe = JSON.parse(stdout);
  } catch {
    signal.throwIfAborted();
    return null;
  } finally {
    probes--;
  }
  const video = probe.streams?.find(
    (track) => track.codec_type === "video" && !track.disposition?.attached_pic
  );
  if (!video) return null;
  const tracks = probe.streams.filter((track) => track.codec_type === "audio").slice(0, 8);
  const text = probe.streams
    .filter(
      (track) =>
        track.codec_type === "subtitle" &&
        ["subrip", "ass", "ssa", "mov_text", "webvtt", "text"].includes(track.codec_name)
    )
    .slice(0, 8);
  const container = probe.format.format_name.split(",")[0];
  if (
    container === "matroska" &&
    capabilities.webmVp9 &&
    ["vp8", "vp9"].includes(video.codec_name) &&
    video.pix_fmt === "yuv420p" &&
    tracks.every((track) => ["opus", "vorbis"].includes(track.codec_name)) &&
    tracks.length <= 1 &&
    !text.length
  )
    return null;
  const copyVideo =
    (video.codec_name === "h264" && ["yuv420p", "yuvj420p"].includes(video.pix_fmt)) ||
    (video.codec_name === "hevc" &&
      ((video.pix_fmt === "yuv420p" && capabilities.mp4Hevc === true) ||
        (video.pix_fmt === "yuv420p10le" && capabilities.mp4HevcMain10 === true)));
  const renditions = [...tracks, ...text].map((track, index) => ({
    stream: track.index,
    copy:
      track.codec_name === "aac" &&
      track.channels <= 2 &&
      ["LC", "HE-AAC", "HE-AACv2"].includes(track.profile),
    language: /^[a-z]{2,3}$/i.test(track.tags?.language) ? track.tags.language : "und",
    title:
      String(
        track.tags?.title ||
          track.tags?.language ||
          (track.codec_type === "audio" ? "Audio" : "Subtitles")
      )
        .replace(/["\\\x00-\x1f]/g, "")
        .slice(0, 80) +
      " " +
      (index < tracks.length ? index + 1 : index - tracks.length + 1),
    preferred: Boolean(track.disposition?.default)
  }));
  const audio = renditions.slice(0, tracks.length);
  const subtitles = renditions.slice(tracks.length);
  const encodeAudio = audio.some((track) => !track.copy);
  if (container === "mov" && copyVideo && !encodeAudio && audio.length <= 1 && !subtitles.length)
    return null;
  if ((!copyVideo && !runtime.video) || (encodeAudio && !runtime.audio))
    throw Object.assign(Error("codec_unavailable"), { statusCode: 503 });
  if (Number(probe.format.size) > maxSourceBytes)
    throw Object.assign(Error("source_too_large"), { statusCode: 413 });
  return new MediaConversion(source, {
    video: video.index,
    copyVideo,
    hevc: copyVideo && video.codec_name === "hevc",
    audio,
    subtitles,
    duration: Number(probe.format.duration) || 0,
    mode: !copyVideo ? "video" : encodeAudio ? "audio" : "remux",
    bandwidth: Math.max(64000, Math.ceil(Number(probe.format.bit_rate) * 1.25) || 8000000)
  });
}

class MediaConversion {
  constructor(source, plan, offset = 0) {
    this.source = source;
    this.plan = plan;
    this.offset = offset;
    this.directory = null;
    this.child = null;
    this.finished = false;
    this.failed = false;
    this.closed = false;
    this.bytes = 0;
    this.used = Date.now();
  }

  async start() {
    if ([...jobs].filter((job) => !job.finished).length >= maxJobs)
      throw Object.assign(Error("transcoder_busy"), { statusCode: 429 });
    jobs.add(this);
    try {
      this.directory = await mkdtemp(path.join(cache, "job-" + process.pid + "-"));
      if (this.closed) return;
      const { video, copyVideo, hevc, audio } = this.plan;
      const args = ["-nostdin", "-v", "error", "-threads", "2", ...inputOptions];
      if (this.offset) args.push("-ss", String(this.offset / 1000));
      args.push("-i", this.source, "-map", "0:" + video);
      for (const track of audio) args.push("-map", "0:" + track.stream);
      if (copyVideo) {
        args.push("-c:v", "copy");
        if (hevc) args.push("-tag:v", "hvc1");
      } else {
        args.push(
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-threads",
          "4",
          "-pix_fmt",
          "yuv420p",
          "-vf",
          "scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
          "-flags",
          "+cgop",
          "-force_key_frames",
          "expr:gte(t,n_forced*4)"
        );
      }
      audio.forEach((track, i) => {
        if (track.copy) args.push("-c:a:" + i, "copy");
        else args.push("-c:a:" + i, "aac", "-b:a:" + i, "192k", "-ac:a:" + i, "2");
      });
      args.push(
        "-f",
        "hls",
        "-hls_time",
        "4",
        "-hls_playlist_type",
        "event",
        "-hls_segment_type",
        "fmp4",
        "-hls_fmp4_init_filename",
        "init%v.mp4",
        "-hls_flags",
        "independent_segments+temp_file",
        "-var_stream_map",
        ["v:0", ...audio.map((_, i) => "a:" + i)].join(" "),
        "-hls_segment_filename",
        "seg%v_%05d.m4s",
        "v%v.m3u8"
      );
      this.plan.subtitles.forEach((track, i) => {
        args.push(
          "-map",
          "0:" + track.stream,
          "-c:s",
          "webvtt",
          "-flush_packets",
          "1",
          "s" + i + ".vtt"
        );
      });
      this.child = spawn(ffmpeg, args, { cwd: this.directory, windowsHide: true, stdio: "ignore" });
      this.exit = new Promise((resolve) => {
        this.child.on("error", () => {
          this.failed = true;
        });
        this.child.once("close", (code) => {
          this.finished = true;
          this.failed = code !== 0;
          resolve();
        });
      });
      this.monitor = setInterval(async () => {
        if (this.checking || this.closed) return;
        this.checking = true;
        try {
          if (!this.measured) {
            const finished = this.finished;
            this.sizes ??= new Map();
            for (const name of await readdir(this.directory)) {
              if (
                !/\.(m4s|mp4|vtt)$/.test(name) ||
                (this.sizes.has(name) && !name.endsWith(".vtt"))
              )
                continue;
              const { size } = await stat(path.join(this.directory, name));
              this.bytes += size - (this.sizes.get(name) || 0);
              this.sizes.set(name, size);
            }
            this.measured = finished;
            if (finished) this.sizes.clear();
          }
          if (
            Date.now() - this.used > (this.finished ? 15 * 60_000 : 120_000) ||
            [...jobs].reduce((sum, job) => sum + job.bytes, 0) > maxBytes
          )
            await this.close();
        } catch {
          if (!this.closed) this.child.kill();
        } finally {
          this.checking = false;
        }
      }, 5000);
      this.monitor.unref();
    } catch (error) {
      jobs.delete(this);
      throw error;
    }
  }

  async seek(offset) {
    if (!(offset >= 0 && offset < this.plan.duration * 1000)) {
      throw Object.assign(Error("invalid_seek"), { statusCode: 416 });
    }
    await this.close();
    return new MediaConversion(this.source, this.plan, offset);
  }

  async serve(request, response, name) {
    const text = /^s(\d)(?:\.m3u8|_(\d+)_(\d+)\.vtt)$/.exec(name);
    if (
      this.closed ||
      (text
        ? !this.plan.subtitles[text[1]]
        : !/^(?:index\.m3u8|v\d\.m3u8|init\d\.mp4|seg\d_\d{5,}\.m4s)$/.test(name))
    ) {
      response.writeHead(404).end();
      return;
    }
    this.used = Date.now();
    this.ready ??= this.start().catch((error) => {
      this.ready = null;
      throw error;
    });
    await this.ready;
    if (this.closed) throw Error("playback_closed");
    if (name === "index.m3u8") {
      const { audio, bandwidth, subtitles } = this.plan;
      const preferred = Math.max(
        0,
        audio.findIndex((track) => track.preferred)
      );
      const master = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-START:TIME-OFFSET=0,PRECISE=YES"];
      audio.forEach((track, i) => {
        master.push(
          `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="${track.language}",NAME="${track.title}",DEFAULT=${i === preferred ? "YES" : "NO"},AUTOSELECT=YES,URI="v${i + 1}.m3u8"`
        );
      });
      subtitles.forEach((track, i) => {
        master.push(
          `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="${track.language}",NAME="${track.title}",DEFAULT=NO,AUTOSELECT=YES,URI="s${i}.m3u8"`
        );
      });
      master.push(
        "#EXT-X-STREAM-INF:BANDWIDTH=" +
          bandwidth +
          (audio.length ? ',AUDIO="audio"' : "") +
          (subtitles.length ? ',SUBTITLES="subs"' : ""),
        "v0.m3u8"
      );
      response.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      response.end(master.join("\n") + "\n");
      return;
    }
    if (text && text[2]) {
      const file = path.join(this.directory, "s" + text[1] + ".vtt");
      const info = await stat(file);
      if (info.size > 8 * 1024 ** 2) throw Error("subtitle_too_large");
      const start = Number(text[2]);
      const end = Number(text[3]);
      const cues = (await readFile(file, "utf8")).split(/\r?\n\r?\n/).filter((cue) => {
        const timing = /^(?:(\d+):)?(\d+):(\d+\.\d+) --> (?:(\d+):)?(\d+):(\d+\.\d+)/m.exec(cue);
        if (!timing) return false;
        const from =
          ((Number(timing[1] || 0) * 60 + Number(timing[2])) * 60 + Number(timing[3])) * 1000;
        const to =
          ((Number(timing[4] || 0) * 60 + Number(timing[5])) * 60 + Number(timing[6])) * 1000;
        return from < end && to > start;
      });
      response.writeHead(200, { "Content-Type": "text/vtt; charset=utf-8" });
      response.end(
        "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n\n" + cues.join("\n\n") + "\n"
      );
      return;
    }
    const file = path.join(this.directory, text ? "v0.m3u8" : name);
    if (name.endsWith(".m3u8")) {
      const deadline = Date.now() + 25000;
      while (!this.closed && !response.destroyed) {
        if (this.failed) throw Error("conversion_failed");
        try {
          let data = await readFile(file, "utf8");
          if (text) {
            let seconds = 0;
            data = data
              .replace(/^#EXT-X-MAP:.*\r?\n/m, "")
              .replace(/(#EXTINF:([\d.]+),.*\r?\n)seg0_\d+\.m4s/g, (_, duration, value) => {
                const start = Math.round(seconds * 1000);
                seconds += Number(value);
                return (
                  duration + "s" + text[1] + "_" + start + "_" + Math.round(seconds * 1000) + ".vtt"
                );
              });
          }
          response.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
          response.end(data);
          return;
        } catch (error) {
          if (error.code !== "ENOENT" || this.finished || Date.now() >= deadline)
            throw Error("conversion_failed");
          await delay(100);
        }
      }
      if (!response.destroyed) response.writeHead(410).end();
      return;
    }
    const info = await stat(file);
    response.writeHead(200, {
      "Content-Type": name.endsWith(".m4s") ? "video/iso.segment" : "video/mp4",
      "Content-Length": info.size
    });
    if (request.method === "HEAD") response.end();
    else await pipeline(createReadStream(file), response);
  }

  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = (async () => {
      await this.ready?.catch(() => {});
      clearInterval(this.monitor);
      if (this.child && !this.finished) this.child.kill();
      await this.exit;
      jobs.delete(this);
      if (this.directory) await rm(this.directory, { recursive: true, force: true, maxRetries: 3 });
    })();
    return this.closing;
  }
}
