import http from "node:http";
import path from "node:path";
import { createReadStream } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { buildRuntimeEnvScript, readEnvProperties } from "./envProperties.mjs";
import { createNuvioSessionVerifier } from "../services/browser/accountAuth.mjs";
import { fetchPluginResource, pluginHealth } from "../services/browser/pluginFetch.mjs";
import {
  closePlayback,
  openPlayback,
  servePlayback,
  shutdownPlayback
} from "../services/browser/playback.mjs";
import { createTorrentBridge } from "../services/browser/torrent.mjs";
import { inspectMediaRuntime } from "../services/browser/transcode.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const distDir = path.join(rootDir, "dist");
const assetBase = "/tv/";
const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 12360);
const { env } = await readEnvProperties({ rootDir });
const verifySession = createNuvioSessionVerifier({
  supabaseUrl: env.NUVIO_SUPABASE_URL,
  anonKey: env.NUVIO_SUPABASE_ANON_KEY
});
const media = await inspectMediaRuntime();
const torrentsEnabled =
  Boolean(verifySession) && !/^(false|0)$/i.test(process.env.TORRENT_ENABLED || "");
const torrent = createTorrentBridge({
  verifySession,
  enabled: torrentsEnabled,
  maxActiveTorrents: Number(process.env.TORRENT_MAX_ACTIVE) || 2,
  maxCacheBytes: Number(process.env.TORRENT_CACHE_BYTES) || 8 * 1024 ** 3,
  maxFileBytes: Number(process.env.TORRENT_MAX_FILE_BYTES) || 4 * 1024 ** 3,
  metadataTimeoutMs: Number(process.env.TORRENT_METADATA_TIMEOUT_MS) || 30000
});
const runtime =
  buildRuntimeEnvScript({ ...env, TRAKT_CLIENT_SECRET: "" }) +
  "window.__NUVIO_ENV__.BROWSER_SERVER = true;\n" +
  "window.__NUVIO_ENV__.TORRENT_ENDPOINT = " +
  JSON.stringify(torrentsEnabled ? "/api/torrent" : "") +
  ";\n" +
  "window.__NUVIO_ENV__.MEDIA = " +
  JSON.stringify(media) +
  ";\n" +
  "window.__NUVIO_ALLOW_BROWSER_PLUGIN_RUNTIME__ = " +
  Boolean(verifySession) +
  ";\n";

const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xml": "application/xml; charset=utf-8"
};

async function handleServiceRequest(request, response, pathname) {
  const origin = request.headers.origin;
  if (
    !origin ||
    !URL.canParse(origin) ||
    new URL(origin).host !== request.headers.host ||
    !request.headers["content-type"]?.startsWith("application/json")
  ) {
    response.writeHead(403).end();
    return;
  }
  const token = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
  const userId = token && verifySession && (await verifySession(token));
  if (!userId) {
    response.writeHead(403).end();
    return;
  }
  const disconnect = new AbortController();
  response.once("close", () => disconnect.abort());
  const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(60000)]);
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) {
      response.writeHead(413).end();
      return;
    }
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    response.writeHead(400).end();
    return;
  }
  let result;
  if (pathname === "/api/playback/close") {
    await closePlayback(data.id, userId);
    response.writeHead(204).end();
    return;
  }
  if (pathname === "/api/playback") {
    const source = new URL(data.url);
    const torrentSource =
      source.pathname.startsWith("/api/torrent/") && source.host === request.headers.host
        ? torrent.resolveSourceUrl(source.href, request)
        : null;
    result = await openPlayback(data, userId, {
      runtime: media,
      port: request.socket.localPort,
      signal,
      torrentSource
    });
  } else {
    result =
      pathname === "/api/plugin/health" ? pluginHealth : await fetchPluginResource(data, signal);
  }
  response.writeHead(200, { "Content-Type": mimeTypes[".json"] });
  response.end(JSON.stringify(result));
}

const server = http.createServer(async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "same-origin");
  try {
    const rawPath = new URL(request.url, "http://localhost").pathname;
    if (rawPath.startsWith("/api/torrent/")) {
      await torrent.handleRequest(request, response);
      return;
    }
    const pathname = decodeURIComponent(rawPath);
    if (
      pathname === "/api/plugin/health" ||
      pathname === "/api/plugin/fetch" ||
      pathname === "/api/playback" ||
      pathname === "/api/playback/close"
    ) {
      if (request.method !== "POST") {
        response.writeHead(405, { Allow: "POST" }).end();
        return;
      }
      await handleServiceRequest(request, response, pathname);
      return;
    }
    if (!["GET", "HEAD"].includes(request.method)) {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    if (/^\/api\/playback\/[\w-]{32}\/\d+(?:\/[\w.-]+)?$/.test(pathname)) {
      await servePlayback(request, response, pathname);
      return;
    }
    const file =
      pathname.slice(pathname.startsWith(assetBase) ? assetBase.length : 1) || "index.html";
    if (
      /[\\:\0]/.test(file) ||
      file
        .split("/")
        .some((segment) => !segment || segment.startsWith(".") || /[. ]$/.test(segment))
    ) {
      response.writeHead(400).end();
      return;
    }
    if (file.toLowerCase() === "nuvio.env.js") {
      response.writeHead(200, { "Content-Type": mimeTypes[".js"] });
      response.end(runtime);
      return;
    }
    if (file === "index.html") {
      response.writeHead(200, {
        "Content-Type": mimeTypes[".html"],
        "Content-Length": index.length
      });
      response.end(index);
      return;
    }
    if (file === "sw.js") {
      response.writeHead(200, { "Content-Type": mimeTypes[".js"] });
      response.end(`self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil((async () => {
  await self.clients.claim();
  const keys = await caches.keys();
  await Promise.all(keys.filter(key => key.startsWith("nuvio-app-shell-")).map(key => caches.delete(key)));
  await self.registration.unregister();
})()));`);
      return;
    }
    const filePath = path.join(distDir, file);
    const info = await stat(filePath).catch(() => null);
    if (!info?.isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "Content-Type": mimeTypes[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Content-Length": info.size
    });
    if (request.method === "HEAD") response.end();
    else await pipeline(createReadStream(filePath), response);
  } catch (error) {
    if (response.destroyed) return;
    if (response.headersSent) {
      response.destroy();
      return;
    }
    const status =
      error.statusCode ||
      error.status ||
      (error instanceof URIError || error instanceof SyntaxError || error.code === "ERR_INVALID_URL"
        ? 400
        : 502);
    response.writeHead(status).end();
  }
});

try {
  await access(path.join(distDir, "index.html"));
  await access(path.join(distDir, "app.bundle.js"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  const { runBuild } = await import("./build.mjs");
  await runBuild();
}

// An earlier service worker matches cached bundles by path, ignoring query strings.
const index = Buffer.from(
  (await readFile(path.join(distDir, "index.html"), "utf8"))
    .replace("<head>", `<head><base href="${assetBase}">`)
    .replace('src="nuvio.env.js"', 'src="/nuvio.env.js"')
);

server.listen(port, host, () => {
  console.log(`Serving Nuvio TV at http://${host}:${server.address().port}/`);
  if (!media) console.warn("FFmpeg and FFprobe are required to convert incompatible media.");
  if (!verifySession)
    console.warn("Configure local.properties to enable account and plugin services.");
});

for (const event of ["SIGINT", "SIGTERM"]) {
  process.once(event, async () => {
    server.close();
    server.closeAllConnections();
    await Promise.all([shutdownPlayback(), torrent.close()]);
  });
}
