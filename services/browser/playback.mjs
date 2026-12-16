import { randomBytes } from "node:crypto";
import { validateHeaderValue } from "node:http";
import { pipeline } from "node:stream/promises";
import { requestPublicResource } from "./network.mjs";
import { planConversion } from "./transcode.mjs";

const sessions = new Map();
const idleMs = 15 * 60 * 1000;
const allowedHeaders = new Set([
  "accept",
  "accept-language",
  "authorization",
  "cookie",
  "origin",
  "referer",
  "user-agent",
  "x-requested-with"
]);

setInterval(() => {
  for (const [id, session] of sessions) {
    if (!session.readers && session.expires <= Date.now())
      closePlayback(id, session.userId).catch(() => {});
  }
}, 60000).unref();

export function parseByteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim());
  if (!match || !(size > 0)) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;
  const start = rawStart ? Number(rawStart) : Math.max(0, size - Number(rawEnd));
  const end = rawStart && rawEnd ? Math.min(Number(rawEnd), size - 1) : size - 1;
  if (start >= size || end < start) return null;
  return { start, end };
}

export async function closePlayback(id, userId) {
  const session = sessions.get(id);
  if (!session || session.userId !== userId) return;
  sessions.delete(id);
  await session.conversion?.close();
}

export async function shutdownPlayback() {
  await Promise.all([...sessions].map(([id, session]) => closePlayback(id, session.userId)));
}

export async function openPlayback(
  { url, headers = {}, capabilities },
  userId,
  { runtime, signal, port, torrentSource } = {}
) {
  const source = new URL(url);
  if (
    !["http:", "https:"].includes(source.protocol) ||
    source.username ||
    source.password ||
    (source.port && !torrentSource)
  ) {
    throw Object.assign(Error("invalid_source"), { statusCode: 400 });
  }
  const forwarded = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (!allowedHeaders.has(key)) continue;
    if (typeof value !== "string" || value.length > 8192)
      throw Object.assign(Error("invalid_header"), { statusCode: 400 });
    validateHeaderValue(key, value);
    forwarded[key] = value;
  }
  const id = randomBytes(24).toString("base64url");
  const owned = [...sessions].filter(([, session]) => session.userId === userId);
  if (owned.length >= 4) {
    const idle = owned.find(([, session]) => !session.readers);
    if (!idle) throw Object.assign(Error("busy"), { statusCode: 429 });
    await closePlayback(idle[0], userId);
  }
  if (sessions.size >= 64) throw Object.assign(Error("busy"), { statusCode: 503 });
  const session = {
    userId,
    origin: source.origin,
    headers: forwarded,
    source: source.href,
    urls: new Map(),
    indexes: new Map(),
    sequence: 0,
    readers: 0,
    expires: Date.now() + idleMs
  };
  sessions.set(id, session);
  const base = "/api/playback/" + id + "/";
  if (runtime && capabilities) {
    try {
      const input = torrentSource || "http://127.0.0.1:" + port + base + "0";
      session.conversion = await planConversion(input, capabilities, runtime, signal);
      if (session.conversion) {
        const { mode, duration } = session.conversion.plan;
        return { url: base + "0/index.m3u8", mode, duration };
      }
    } catch (error) {
      await closePlayback(id, userId);
      throw error;
    }
  }
  if (
    torrentSource ||
    (capabilities && !Object.keys(forwarded).length && source.protocol === "https:")
  ) {
    await closePlayback(id, userId);
    return { direct: true };
  }
  return { url: base + "0" };
}

export async function servePlayback(
  request,
  response,
  pathname,
  fetchMedia = requestPublicResource
) {
  const [, , , id, index, file] = pathname.split("/");
  const session = sessions.get(id);
  if (!session || (!session.readers && session.expires <= Date.now())) {
    response.writeHead(404).end();
    return;
  }
  if (file) {
    const conversion = session.conversion;
    const offset = Number(index);
    if (!conversion || (offset !== conversion.offset && file !== "index.m3u8")) {
      response.writeHead(404).end();
      return;
    }
    if (offset !== conversion.offset || (file === "index.m3u8" && conversion.closed)) {
      session.seek = response;
      const next = await conversion.seek(offset);
      if (session.seek !== response || response.destroyed || !sessions.has(id)) {
        response.writeHead(409).end();
        return;
      }
      session.seek = null;
      session.conversion = next;
    }
    session.expires = Date.now() + idleMs;
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    await session.conversion.serve(request, response, file);
    return;
  }
  const source = index === "0" ? session.source : session.urls.get(Number(index));
  if (!source) {
    response.writeHead(404).end();
    return;
  }
  if (session.readers >= 16) {
    response.writeHead(429).end();
    return;
  }
  if (index !== "0") {
    session.indexes.delete(source);
    session.indexes.set(source, Number(index));
  }
  session.readers++;
  const headers = { ...session.headers, "accept-encoding": "identity" };
  if (new URL(source).origin !== session.origin) {
    delete headers.cookie;
    delete headers.authorization;
  }
  if (request.headers.range) headers.range = request.headers.range;
  const disconnect = new AbortController();
  response.once("close", () => {
    session.readers--;
    session.expires = Date.now() + idleMs;
    disconnect.abort();
  });
  const upstream = await fetchMedia(source, {
    headers,
    method: request.method,
    signal: disconnect.signal
  });
  const type = upstream.headers["content-type"] || "";
  const playlist = /mpegurl/i.test(type) || /\.m3u8?$/i.test(new URL(upstream.url).pathname);
  response.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  if (upstream.statusCode === 200 && playlist && request.method === "GET") {
    const chunks = [];
    let size = 0;
    for await (const chunk of upstream) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw Error("playlist_too_large");
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (!text.startsWith("#EXTM3U")) throw Error("invalid_playlist");
    const mediaPath = (value) => {
      const url = new URL(value, upstream.url);
      if (!["http:", "https:"].includes(url.protocol)) return value;
      let child = session.indexes.get(url.href);
      if (child !== undefined) {
        session.indexes.delete(url.href);
      } else {
        if (url.href.length > 16384) throw Error("playlist_limit");
        if (session.indexes.size >= 16384) {
          const [expiredUrl, expiredId] = session.indexes.entries().next().value;
          session.indexes.delete(expiredUrl);
          session.urls.delete(expiredId);
        }
        child = ++session.sequence;
        session.urls.set(child, url.href);
      }
      session.indexes.set(url.href, child);
      return "/api/playback/" + id + "/" + child;
    };
    const manifest = text.split(/\r?\n/).map((line) => {
      if (line.startsWith("#"))
        return line.replace(/\bURI="([^"]+)"/g, (_, value) => 'URI="' + mediaPath(value) + '"');
      return line.trim() ? mediaPath(line.trim()) : line;
    });
    response.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
    response.end(manifest.join("\n") + "\n");
    return;
  }
  for (const name of ["content-range", "accept-ranges", "content-length", "content-encoding"]) {
    if (upstream.headers[name]) response.setHeader(name, upstream.headers[name]);
  }
  response.writeHead(upstream.statusCode, {
    "Content-Type": /^(video|audio)\//i.test(type) ? type : "application/octet-stream"
  });
  await pipeline(upstream, response);
}
