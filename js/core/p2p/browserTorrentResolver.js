import { Platform } from "../../platform/index.js";
import { canUseBrowserService, requestBrowserService } from "../../platform/browserService.js";
import { TorrentSettingsStore } from "../../data/local/torrentSettingsStore.js";
import { AuthManager } from "../auth/authManager.js";
import { SessionStore } from "../storage/sessionStore.js";
import { getMagnetUri, getTrackerSources, normalizeInfoHash } from "./webosEngineFsResolver.js";

const ENDPOINT = "/api/torrent";

function torrentSource(stream) {
  const resolve = stream.clientResolve || stream.raw?.clientResolve || {};
  if (String(resolve.type || "").toLowerCase() === "debrid") return null;
  const magnet = getMagnetUri(stream);
  const xt =
    magnet && new URL(magnet).searchParams.getAll("xt").find((value) => /^urn:btih:/i.test(value));
  const locator = [stream.url, stream.externalUrl, stream.raw?.url, stream.raw?.externalUrl].find(
    (value) => /^torrent:/i.test(value)
  );
  const infoHash = normalizeInfoHash(
    stream.infoHash ||
      stream.raw?.infoHash ||
      resolve.infoHash ||
      xt?.slice(9) ||
      locator?.match(/^torrent:\/*([a-f0-9]{40})/i)?.[1]
  );
  if (!infoHash) return null;
  const fileIdx = stream.fileIdx ?? stream.raw?.fileIdx ?? resolve.fileIdx;
  return {
    infoHash,
    fileIdx:
      fileIdx != null &&
      fileIdx !== "" &&
      Number.isSafeInteger(Number(fileIdx)) &&
      Number(fileIdx) >= 0
        ? Number(fileIdx)
        : null,
    sources: getTrackerSources(stream, magnet).slice(0, 32),
    filename:
      stream.behaviorHints?.filename || stream.raw?.behaviorHints?.filename || resolve.filename
  };
}

export const BrowserTorrentResolver = {
  supportsP2p() {
    return (
      Platform.isBrowser() &&
      globalThis.__NUVIO_ENV__?.TORRENT_ENDPOINT === ENDPOINT &&
      canUseBrowserService()
    );
  },

  canResolveStream(stream = {}) {
    return (
      this.supportsP2p() && TorrentSettingsStore.get().p2pEnabled && Boolean(torrentSource(stream))
    );
  },

  async resolve(stream, { signal, season, episode }) {
    const settings = TorrentSettingsStore.get();
    const source = torrentSource(stream);
    if (!source || !settings.p2pEnabled || !this.supportsP2p()) return { status: "unsupported" };
    const lifetime = AbortSignal.any([signal, AuthManager.getSessionSignal()]);
    const generation = AuthManager.sessionGeneration;
    const token = SessionStore.accessToken;
    let result;
    try {
      result = await requestBrowserService(
        `${ENDPOINT}/resolve`,
        {
          ...source,
          ...(Number.isSafeInteger(season) && season > 0 ? { season } : {}),
          ...(Number.isSafeInteger(episode) && episode > 0 ? { episode } : {}),
          enableUpload: false
        },
        { signal: lifetime, timeoutMs: 60000 }
      );
    } catch (error) {
      if (lifetime.aborted) return { status: "aborted" };
      return {
        status: "torrent_failed",
        detail: error.status ? `HTTP ${error.status}` : "Torrent service unavailable"
      };
    }
    const id = result?.leaseId;
    if (!/^[a-f0-9]{48}$/.test(id)) return { status: "torrent_invalid_response" };
    const lease = `${ENDPOINT}/${id}`;
    let heartbeat;
    const release = () => {
      clearInterval(heartbeat);
      const accessToken =
        generation === AuthManager.sessionGeneration ? SessionStore.accessToken || token : token;
      void fetch(lease, {
        method: "DELETE",
        mode: "same-origin",
        redirect: "error",
        credentials: "omit",
        headers: { Authorization: `Bearer ${accessToken}` },
        keepalive: true,
        signal: AbortSignal.timeout(5000)
      }).catch(() => {});
    };
    if (lifetime.aborted || generation !== AuthManager.sessionGeneration) {
      release();
      return { status: "aborted" };
    }
    if (!result.filename || result.url !== `${lease}/file/${encodeURIComponent(result.filename)}`) {
      release();
      return { status: "torrent_invalid_response" };
    }
    lifetime.addEventListener("abort", release, { once: true });
    heartbeat = setInterval(
      () => {
        void fetch(`${lease}/stats`, {
          mode: "same-origin",
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
          signal: AbortSignal.timeout(5000)
        })
          .then((response) => response.body?.cancel())
          .catch(() => {});
      },
      4 * 60 * 1000
    );
    return {
      status: "success",
      stream: {
        url: new URL(result.url, globalThis.location.origin).href,
        infoHash: source.infoHash,
        fileIdx: result.fileIdx,
        sources: source.sources,
        mimeType: result.mimeType,
        sourceType: result.mimeType,
        behaviorHints: {
          ...(stream.behaviorHints || stream.raw?.behaviorHints),
          filename: result.filename,
          videoSize: result.size
        }
      }
    };
  }
};
