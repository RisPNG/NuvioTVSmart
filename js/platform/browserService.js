import { httpRequest } from "../core/network/httpClient.js";
import { SessionStore } from "../core/storage/sessionStore.js";
import { ServerConfigurationStore } from "../data/local/serverConfigurationStore.js";

export function canUseBrowserService() {
  return (
    globalThis.__NUVIO_ENV__?.BROWSER_SERVER === true &&
    Boolean(SessionStore.accessToken) &&
    !SessionStore.isAnonymousSession &&
    !ServerConfigurationStore.getActive().isCustom
  );
}

export function requestBrowserService(path, payload, { signal, timeoutMs, keepalive } = {}) {
  if (!canUseBrowserService()) {
    throw new Error("Sign in with your Nuvio account to use the browser service");
  }
  return httpRequest(path, {
    method: "POST",
    body: JSON.stringify(payload),
    mode: "same-origin",
    redirect: "error",
    keepalive,
    signal,
    timeoutMs
  });
}

export const BrowserPlaybackProxy = {
  requiresProxy(url, headers, { hls = false } = {}) {
    return (
      /^https?:\/\//i.test(url) &&
      new URL(url).origin !== globalThis.location.origin &&
      (Object.keys(headers).length > 0 ||
        hls ||
        (url.startsWith("http:") && globalThis.location.protocol === "https:"))
    );
  },

  async resolve(url, headers, options = {}) {
    const source = new URL(url, globalThis.location.origin);
    const torrent =
      source.origin === globalThis.location.origin && source.pathname.startsWith("/api/torrent/");
    const inspect =
      globalThis.__NUVIO_ENV__?.MEDIA &&
      !options.hls &&
      !options.live &&
      (torrent ||
        (/^https?:$/.test(source.protocol) &&
          source.origin !== globalThis.location.origin &&
          !source.port));
    const required = this.requiresProxy(url, headers, options);
    if (!inspect && !required) return { url, proxied: false };
    const capabilities = inspect ? options.capabilities : null;
    const result = await requestBrowserService(
      "/api/playback",
      { url, headers, capabilities },
      { signal: options.signal, timeoutMs: 30000 }
    );
    if (result.direct) return { url, proxied: false };
    const playback = new URL(result.url, globalThis.location.origin);
    const id = playback.pathname.split("/")[3];
    options.signal?.addEventListener(
      "abort",
      () => {
        if (canUseBrowserService())
          requestBrowserService("/api/playback/close", { id }, { keepalive: true }).catch(() => {});
      },
      { once: true }
    );
    return {
      url: playback.href,
      proxied: true,
      conversion: result.mode ? { url: playback.href, duration: result.duration, offset: 0 } : null
    };
  }
};
