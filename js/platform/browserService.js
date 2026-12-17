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

export function requestBrowserService(path, payload, { signal, timeoutMs } = {}) {
  if (!canUseBrowserService()) {
    throw new Error("Sign in with your Nuvio account to use the browser service");
  }
  return httpRequest(path, {
    method: "POST",
    body: JSON.stringify(payload),
    mode: "same-origin",
    redirect: "error",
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

  async resolve(url, headers, options) {
    if (!this.requiresProxy(url, headers, options)) return { url, proxied: false };
    const result = await requestBrowserService("/api/playback", { url, headers });
    return { url: new URL(result.url, globalThis.location.origin).href, proxied: true };
  }
};
