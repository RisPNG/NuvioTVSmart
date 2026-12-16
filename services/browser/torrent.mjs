import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import mime from "mime";
import WebTorrent from "webtorrent";
import { blockedIPv4, isPublicAddress } from "./network.mjs";
import { parseByteRange } from "./playback.mjs";
import {
  hasDebridVideoExtension,
  selectDebridFile
} from "../../js/core/debrid/debridFileSelection.js";

const PREFIX = "/api/torrent";
const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000;

export function createTorrentBridge({
  verifySession,
  enabled = true,
  workDir = path.join(tmpdir(), "nuvio-tv-smart-torrent"),
  clientFactory = null,
  lookupImpl = lookup,
  metadataTimeoutMs = 30000,
  maxActiveTorrents = 2,
  maxCacheBytes = 8 * 1024 ** 3,
  maxFileBytes = 4 * 1024 ** 3,
  maxLeasesPerUser = 4,
  maxReaders = 8,
  maxConnections = 35,
  idleMs = 15 * 60 * 1000,
  handoffIdleMs = 3 * 60 * 60 * 1000,
  sweepIntervalMs = 30000,
  streamTimeoutMs = 60000,
  now = Date.now
} = {}) {
  const torrents = new Map();
  const leases = new Map();
  const pendingByUser = new Map();
  let client = null;
  let starting = null;
  let sessionDir = null;
  let closed = false;
  let closing = null;

  async function destroyTorrent(entry) {
    if (entry.destroying) return entry.destroying;
    entry.closing = true;
    entry.rejectReady?.(Object.assign(new Error("torrent_unavailable"), { status: 503 }));
    entry.destroying = (async () => {
      for (const [id, lease] of leases) {
        if (lease.entry === entry) leases.delete(id);
      }
      for (const reader of entry.readers) reader.destroy();
      if (entry.initializing) await entry.initializing.catch(() => {});
      if (entry.torrent && !entry.torrent.destroyed) {
        await new Promise((resolve) => entry.torrent.destroy({ destroyStore: true }, resolve));
      }
      if (entry.directory)
        await rm(entry.directory, { recursive: true, force: true, maxRetries: 3 });
      if (torrents.get(entry.hash) === entry) torrents.delete(entry.hash);
    })();
    return entry.destroying;
  }

  async function expireLeases() {
    for (const [id, lease] of leases) {
      if (!lease.readers.size && now() - lease.lastUsed >= lease.idleMs) leases.delete(id);
    }
    await Promise.all(
      [...torrents.values()]
        .filter(
          (entry) =>
            !entry.waiters &&
            !entry.readers.size &&
            ![...leases.values()].some((lease) => lease.entry === entry)
        )
        .map((entry) => destroyTorrent(entry))
    );
  }

  const sweep = setInterval(
    () => {
      expireLeases().catch(() => {});
    },
    Math.max(10, Math.min(sweepIntervalMs, idleMs))
  );
  sweep.unref();

  async function prepareTorrent(entry, announce) {
    if (!starting) {
      starting = (async () => {
        await mkdir(workDir, { recursive: true });
        for (const cached of await readdir(workDir, { withFileTypes: true })) {
          const owner = /^bridge-(\d+)-(\d+)-[A-Za-z0-9_-]+$/.exec(cached.name);
          if (!cached.isDirectory() || !owner) continue;
          const pid = Number(owner[1]);
          let active = pid === process.pid && Number(owner[2]) >= PROCESS_STARTED_AT;
          if (pid !== process.pid && Number.isSafeInteger(pid) && pid > 0) {
            try {
              process.kill(pid, 0);
              active = true;
            } catch (error) {
              if (error.code !== "ESRCH") active = true;
            }
          }
          if (!active)
            await rm(path.join(workDir, cached.name), {
              recursive: true,
              force: true,
              maxRetries: 3
            });
        }
        sessionDir = await mkdtemp(path.join(workDir, `bridge-${process.pid}-${Date.now()}-`));
        const options = {
          maxConns: maxConnections,
          natUpnp: false,
          natPmp: false,
          lsd: false,
          webSeeds: false,
          tracker: { wrtc: false },
          blocklist: blockedIPv4.map(([address, prefix]) => `${address}/${prefix}`),
          utp: false,
          uploadLimit: 64 * 1024
        };
        client = clientFactory ? await clientFactory(options) : new WebTorrent(options);
        client.on("error", () => {
          for (const active of torrents.values()) {
            active.rejectReady?.(Object.assign(new Error("torrent_unavailable"), { status: 502 }));
            destroyTorrent(active).catch(() => {});
          }
        });
        return client;
      })();
    }
    await starting;
    if (closed || entry.closing || client.destroyed)
      throw Object.assign(new Error("torrent_unavailable"), { status: 503 });
    entry.directory = path.join(sessionDir, entry.hash);
    await mkdir(entry.directory, { recursive: true });
    if (closed || entry.closing)
      throw Object.assign(new Error("torrent_unavailable"), { status: 503 });
    entry.torrent = client.add(entry.hash, {
      announce,
      path: entry.directory,
      deselect: true,
      uploads: false,
      destroyStoreOnDestroy: true,
      storeCacheSlots: 0
    });
    const torrent = entry.torrent;
    torrent.on("wire", (wire) => {
      wire.prependListener("request", () => wire.choke());
    });
    let timeout;
    await new Promise((resolve, reject) => {
      timeout = setTimeout(() => {
        reject(Object.assign(new Error("metadata_timeout"), { status: 504 }));
      }, metadataTimeoutMs);
      entry.rejectReady = reject;
      torrent.once("ready", resolve);
      torrent.on("error", () => {
        reject(Object.assign(new Error("torrent_unavailable"), { status: 502 }));
        destroyTorrent(entry).catch(() => {});
      });
      if (torrent.ready) resolve();
    }).finally(() => {
      clearTimeout(timeout);
      entry.rejectReady = null;
    });
    if (closed || entry.closing || torrent.destroyed)
      throw Object.assign(new Error("torrent_unavailable"), { status: 502 });
    for (const file of torrent.files) {
      const relative = path.relative(entry.directory, path.resolve(entry.directory, file.path));
      if (
        !relative ||
        relative.startsWith("..") ||
        path.isAbsolute(relative) ||
        !Number.isSafeInteger(file.length) ||
        file.length < 0 ||
        !Number.isSafeInteger(file.offset) ||
        file.offset < 0
      ) {
        throw Object.assign(new Error("invalid_torrent_metadata"), { status: 502 });
      }
    }
    if (
      !Number.isSafeInteger(torrent.pieceLength) ||
      torrent.pieceLength <= 0 ||
      !Number.isSafeInteger(torrent.length) ||
      torrent.length <= 0
    )
      throw Object.assign(new Error("invalid_torrent_metadata"), { status: 502 });
  }

  async function authorizeRequest(request) {
    const origin = request.headers.origin;
    const protocol = String(
      request.headers["x-forwarded-proto"] || (request.socket.encrypted ? "https" : "http")
    )
      .split(",")[0]
      .trim();
    const host = request.headers.host;
    let sameOrigin = false;
    try {
      const parsed = new URL(origin);
      sameOrigin =
        parsed.origin === `${protocol}://${host}` &&
        (!request.headers["sec-fetch-site"] || request.headers["sec-fetch-site"] === "same-origin");
    } catch {}
    if (!sameOrigin) throw Object.assign(new Error("same_origin_required"), { status: 403 });
    const token = /^Bearer ([^\s]+)$/i.exec(String(request.headers.authorization || ""))?.[1];
    const userId = token && verifySession ? await verifySession(token) : null;
    if (!userId) throw Object.assign(new Error("authentication_required"), { status: 401 });
    return userId;
  }

  async function validateTorrentRequest(body) {
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).some(
        (key) =>
          ![
            "infoHash",
            "fileIdx",
            "sources",
            "filename",
            "season",
            "episode",
            "enableUpload"
          ].includes(key)
      )
    ) {
      throw Object.assign(new Error("invalid_request"), { status: 400 });
    }
    if (typeof body.infoHash !== "string" || !/^[a-f0-9]{40}$/i.test(body.infoHash))
      throw Object.assign(new Error("invalid_info_hash"), { status: 400 });
    const hash = body.infoHash.toLowerCase();
    if (body.fileIdx != null && !(Number.isSafeInteger(body.fileIdx) && body.fileIdx >= 0))
      throw Object.assign(new Error("invalid_file_index"), { status: 400 });
    if (
      (body.filename != null &&
        (typeof body.filename !== "string" || body.filename.length > 1024)) ||
      [body.season, body.episode].some(
        (value) => value != null && (!Number.isSafeInteger(value) || value < 1)
      ) ||
      (body.enableUpload != null && typeof body.enableUpload !== "boolean")
    )
      throw Object.assign(new Error("invalid_request"), { status: 400 });
    if (body.sources != null && (!Array.isArray(body.sources) || body.sources.length > 32))
      throw Object.assign(new Error("invalid_tracker"), { status: 400 });
    const announce = [];
    for (const source of body.sources || []) {
      if (typeof source !== "string" || source.length > 2048)
        throw Object.assign(new Error("invalid_tracker"), { status: 400 });
      if (/^dht:/i.test(source)) {
        if (source.slice(4).toLowerCase() !== hash)
          throw Object.assign(new Error("invalid_tracker"), { status: 400 });
        continue;
      }
      let tracker;
      try {
        tracker = new URL(source.replace(/^tracker:/i, ""));
      } catch {
        throw Object.assign(new Error("invalid_tracker"), { status: 400 });
      }
      const hostname = tracker.hostname
        .replace(/^\[|\]$/g, "")
        .replace(/\.$/, "")
        .toLowerCase();
      const family = isIP(hostname);
      if (
        !["udp:", "http:", "https:", "ws:", "wss:"].includes(tracker.protocol) ||
        tracker.username ||
        tracker.password ||
        tracker.hash ||
        !hostname ||
        (!family &&
          (!hostname.includes(".") ||
            /(?:^|\.)(?:localhost|local|lan|internal|home\.arpa)$/.test(hostname))) ||
        (family && !isPublicAddress({ address: hostname, family }))
      ) {
        throw Object.assign(new Error("invalid_tracker"), { status: 400 });
      }
      if (tracker.protocol !== "udp:") continue;
      if (!tracker.port || Number(tracker.port) < 1 || Number(tracker.port) > 65535)
        throw Object.assign(new Error("invalid_tracker"), { status: 400 });
      let addresses;
      try {
        addresses = family
          ? [{ address: hostname, family }]
          : await lookupImpl(hostname, { all: true });
      } catch {
        continue;
      }
      if (!addresses.length) continue;
      if (!addresses.every(isPublicAddress))
        throw Object.assign(new Error("invalid_tracker"), { status: 400 });
      const address = addresses.find((candidate) => candidate.family === 4);
      if (!address) continue;
      tracker.hostname = address.address;
      announce.push(tracker.href);
    }
    return { hash, announce: [...new Set(announce)] };
  }

  return {
    async handleRequest(request, response) {
      let status = 200;
      let payload;
      let pendingUser = null;
      let waitingEntry = null;
      let reader = null;
      let readerLease = null;
      let createdLease = null;
      const aborted = new AbortController();
      const abort = () => {
        if (!response.writableFinished) aborted.abort();
      };
      request.once("aborted", abort);
      response.once("close", abort);
      try {
        const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
        if (url.pathname === `${PREFIX}/health` && request.method === "GET") {
          payload = {
            ok: true,
            enabled: Boolean(enabled),
            ready: Boolean(enabled && verifySession && !closed && !client?.destroyed),
            uploadEnabled: false
          };
        } else if (!enabled || closed) {
          status = 503;
          payload = { ok: false, error: "disabled" };
        } else if (url.pathname === `${PREFIX}/resolve`) {
          if (request.method !== "POST")
            throw Object.assign(new Error("method_not_allowed"), { status: 405 });
          const userId = await authorizeRequest(request);
          await expireLeases();
          if (
            (pendingByUser.get(userId) || 0) +
              [...leases.values()].filter((lease) => lease.userId === userId).length >=
            maxLeasesPerUser
          )
            throw Object.assign(new Error("lease_limit"), { status: 429 });
          pendingUser = userId;
          pendingByUser.set(userId, (pendingByUser.get(userId) || 0) + 1);
          const chunks = [];
          let size = 0;
          for await (const chunk of request.iterator({ destroyOnReturn: false })) {
            size += chunk.length;
            if (size > 16384) throw Object.assign(new Error("request_too_large"), { status: 413 });
            chunks.push(chunk);
          }
          let parsed;
          try {
            parsed = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
          } catch {
            throw Object.assign(new Error("invalid_request"), { status: 400 });
          }
          const { hash, announce } = await validateTorrentRequest(parsed);
          if (aborted.signal.aborted) return;
          let entry = torrents.get(hash);
          if (!entry) {
            if (torrents.size >= maxActiveTorrents)
              throw Object.assign(new Error("torrent_limit"), { status: 429 });
            entry = {
              hash,
              torrent: null,
              directory: null,
              waiters: 0,
              readers: new Set(),
              files: new Map(),
              reservedBytes: 0,
              closing: false
            };
            torrents.set(hash, entry);
            entry.initializing = prepareTorrent(entry, announce);
          }
          if (entry.closing) throw Object.assign(new Error("torrent_unavailable"), { status: 503 });
          waitingEntry = entry;
          entry.waiters++;
          await Promise.race([
            entry.initializing,
            new Promise((_, reject) =>
              aborted.signal.addEventListener(
                "abort",
                () => reject(Object.assign(new Error("request_aborted"), { status: 499 })),
                { once: true }
              )
            )
          ]);
          if (aborted.signal.aborted) return;
          let fileIdx = parsed.fileIdx;
          if (fileIdx == null) {
            const chosen = selectDebridFile(
              entry.torrent.files.map((file, index) => ({
                index,
                name: file.name,
                path: file.path,
                size: file.length
              })),
              parsed
            );
            if (!chosen) throw Object.assign(new Error("video_file_not_found"), { status: 422 });
            fileIdx = chosen.index;
          }
          const file = entry.torrent.files[fileIdx];
          if (!file) throw Object.assign(new Error("file_not_found"), { status: 404 });
          if (!hasDebridVideoExtension(file.name))
            throw Object.assign(new Error("video_file_not_found"), { status: 422 });
          if (file.length <= 0 || file.length > maxFileBytes)
            throw Object.assign(new Error("file_too_large"), { status: 413 });
          if (!entry.files.has(fileIdx)) {
            const pieceLength = entry.torrent.pieceLength;
            const reserve = Math.min(
              entry.torrent.length,
              (Math.ceil((file.offset + file.length) / pieceLength) -
                Math.floor(file.offset / pieceLength)) *
                pieceLength
            );
            if (
              [...torrents.values()].reduce((sum, active) => sum + active.reservedBytes, 0) +
                reserve >
              maxCacheBytes
            )
              throw Object.assign(new Error("cache_limit"), { status: 507 });
            entry.files.set(fileIdx, reserve);
            entry.reservedBytes += reserve;
          }
          const leaseId = randomBytes(24).toString("hex");
          const filename = path.basename(file.name.replaceAll("\\", "/"));
          const streamPath = `${PREFIX}/${leaseId}/file/${encodeURIComponent(filename)}`;
          leases.set(leaseId, {
            id: leaseId,
            userId,
            entry,
            file,
            fileIdx,
            path: streamPath,
            readers: new Set(),
            idleMs,
            lastUsed: now()
          });
          createdLease = leaseId;
          payload = {
            ok: true,
            url: streamPath,
            leaseId,
            filename,
            size: file.length,
            fileIdx,
            mimeType: mime.getType(filename) || "application/octet-stream",
            uploadEnabled: false,
            expiresAt: now() + idleMs
          };
        } else {
          const match = new RegExp(
            `^${PREFIX}/([a-f0-9]{48})(?:/(file/[^/]+|stats|handoff))?$`
          ).exec(url.pathname);
          const lease = match && leases.get(match[1]);
          if (!lease || url.search || (!match[2] && request.method !== "DELETE"))
            throw Object.assign(new Error("lease_not_found"), { status: 404 });
          if (!lease.readers.size && now() - lease.lastUsed >= lease.idleMs) {
            leases.delete(lease.id);
            await expireLeases();
            throw Object.assign(new Error("lease_not_found"), { status: 404 });
          }
          if (request.method === "DELETE" && !match[2]) {
            if ((await authorizeRequest(request)) !== lease.userId)
              throw Object.assign(new Error("lease_not_found"), { status: 404 });
            leases.delete(lease.id);
            for (const active of lease.readers) active.destroy();
            await expireLeases();
            payload = { ok: true };
          } else if (match[2] === "handoff" && request.method === "POST") {
            if (
              (await authorizeRequest(request)) !== lease.userId ||
              leases.get(lease.id) !== lease ||
              lease.entry.closing ||
              (!lease.readers.size && now() - lease.lastUsed >= lease.idleMs)
            )
              throw Object.assign(new Error("lease_not_found"), { status: 404 });
            lease.idleMs = Math.max(idleMs, handoffIdleMs);
            lease.lastUsed = now();
            payload = { ok: true, expiresAt: lease.lastUsed + lease.idleMs };
          } else if (match[2] === "stats" && request.method === "GET") {
            const torrent = lease.entry.torrent;
            lease.lastUsed = now();
            payload = {
              ok: true,
              peers: torrent.numPeers,
              downloaded: lease.file.downloaded,
              downloadSpeed: torrent.downloadSpeed,
              uploaded: torrent.uploaded,
              uploadSpeed: torrent.uploadSpeed,
              uploadEnabled: false
            };
          } else if (["GET", "HEAD"].includes(request.method) && lease.path === url.pathname) {
            if (
              [...torrents.values()].reduce((sum, entry) => sum + entry.readers.size, 0) >=
              maxReaders
            )
              throw Object.assign(new Error("reader_limit"), { status: 429 });
            lease.lastUsed = now();
            const range = request.headers.range
              ? parseByteRange(request.headers.range, lease.file.length)
              : null;
            if (request.headers.range && !range) {
              response.writeHead(416, {
                "Content-Range": `bytes */${lease.file.length}`,
                "Cache-Control": "no-store"
              });
              response.end();
              return;
            }
            response.writeHead(range ? 206 : 200, {
              "Content-Type": mime.getType(lease.file.name) || "application/octet-stream",
              "Content-Length": range ? range.end - range.start + 1 : lease.file.length,
              "Accept-Ranges": "bytes",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
              ...(range
                ? { "Content-Range": `bytes ${range.start}-${range.end}/${lease.file.length}` }
                : {})
            });
            if (request.method === "HEAD") {
              response.end();
              return;
            }
            readerLease = lease;
            // WebTorrent treats end=0 as an omitted end, so read at most two bytes and trim the response to its requested length.
            reader = lease.file.createReadStream(
              range ? { start: range.start, end: Math.max(1, range.end) } : {}
            );
            lease.readers.add(reader);
            lease.entry.readers.add(reader);
            reader.on("data", () => {
              lease.lastUsed = now();
            });
            response.setTimeout(streamTimeoutMs, () => response.destroy());
            if (range) {
              let remaining = range.end - range.start + 1;
              await pipeline(
                reader,
                new Transform({
                  transform(chunk, _encoding, callback) {
                    const bytes = Math.min(remaining, chunk.length);
                    remaining -= bytes;
                    callback(null, chunk.subarray(0, bytes));
                  }
                }),
                response
              );
            } else await pipeline(reader, response);
            return;
          } else throw Object.assign(new Error("method_not_allowed"), { status: 405 });
        }
      } catch (error) {
        if (aborted.signal.aborted || response.destroyed) return;
        if (response.headersSent) {
          response.destroy();
          return;
        }
        status = error.status || 502;
        payload = { ok: false, error: error.status ? error.message : "torrent_unavailable" };
      } finally {
        request.removeListener("aborted", abort);
        response.removeListener("close", abort);
        if (createdLease && (aborted.signal.aborted || response.destroyed))
          leases.delete(createdLease);
        if (pendingUser) {
          const pending = pendingByUser.get(pendingUser) - 1;
          if (pending) pendingByUser.set(pendingUser, pending);
          else pendingByUser.delete(pendingUser);
        }
        if (waitingEntry) waitingEntry.waiters--;
        if (reader) {
          reader.destroy();
          readerLease.readers.delete(reader);
          readerLease.entry.readers.delete(reader);
          readerLease.lastUsed = now();
          response.setTimeout(0);
        }
        await expireLeases();
      }
      if (payload && !response.destroyed) {
        response.writeHead(status, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff"
        });
        response.end(JSON.stringify(payload));
      }
    },

    resolveSourceUrl(raw, request) {
      const value = String(raw || "");
      let url;
      try {
        url = new URL(value, `http://${request.headers.host}`);
      } catch {
        return raw;
      }
      if (!url.pathname.startsWith(`${PREFIX}/`)) return raw;
      const match = new RegExp(`^${PREFIX}/([a-f0-9]{48})/file/[^/]+$`).exec(url.pathname);
      const lease = match && leases.get(match[1]);
      if (
        !enabled ||
        closed ||
        url.host !== request.headers.host ||
        !/^https?:$/.test(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !lease ||
        lease.path !== url.pathname ||
        (!lease.readers.size && now() - lease.lastUsed >= lease.idleMs)
      )
        throw Object.assign(new Error("lease_not_found"), { status: 404 });
      const port = request.socket.localPort;
      if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw Object.assign(new Error("torrent_unavailable"), { status: 503 });
      return `http://127.0.0.1:${port}${lease.path}`;
    },

    async close() {
      if (closing) return closing;
      closed = true;
      clearInterval(sweep);
      closing = (async () => {
        for (const entry of torrents.values())
          entry.rejectReady?.(Object.assign(new Error("torrent_unavailable"), { status: 503 }));
        await Promise.all([...torrents.values()].map((entry) => destroyTorrent(entry)));
        if (starting) await starting.catch(() => {});
        if (client && !client.destroyed) await new Promise((resolve) => client.destroy(resolve));
        if (sessionDir) await rm(sessionDir, { recursive: true, force: true, maxRetries: 3 });
        leases.clear();
      })();
      return closing;
    }
  };
}
