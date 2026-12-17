import { randomBytes } from "node:crypto";
import { validateHeaderValue } from "node:http";
import { pipeline } from "node:stream/promises";
import { requestPublicResource } from "./network.mjs";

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
    if (!session.readers && session.expires <= Date.now()) sessions.delete(id);
  }
}, 60000).unref();

export function openPlayback({ url, headers = {} }, userId) {
  const source = new URL(url);
  if (
    !["http:", "https:"].includes(source.protocol) ||
    source.username ||
    source.password ||
    source.port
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
    sessions.delete(idle[0]);
  }
  if (sessions.size >= 64) throw Object.assign(Error("busy"), { statusCode: 503 });
  sessions.set(id, {
    userId,
    origin: source.origin,
    headers: forwarded,
    source: source.href,
    urls: new Map(),
    indexes: new Map(),
    sequence: 0,
    readers: 0,
    expires: Date.now() + idleMs
  });
  return { url: "/api/playback/" + id + "/0" };
}

export async function servePlayback(
  request,
  response,
  pathname,
  fetchMedia = requestPublicResource
) {
  const [, , , id, index] = pathname.split("/");
  const session = sessions.get(id);
  const source = index === "0" ? session?.source : session?.urls.get(Number(index));
  if (!source || (!session.readers && session.expires <= Date.now())) {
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
