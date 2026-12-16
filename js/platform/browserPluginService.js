import { requestBrowserService } from "./browserService.js";

const activeRequests = new Map();

export const BrowserPluginService = {
  health() {
    return requestBrowserService("/api/plugin/health", {}, { timeoutMs: 5000 });
  },

  async fetch(payload, { signal, timeoutMs }) {
    const controller = new AbortController();
    activeRequests.set(payload.requestId, controller);
    try {
      return await requestBrowserService("/api/plugin/fetch", payload, {
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        timeoutMs
      });
    } finally {
      activeRequests.delete(payload.requestId);
    }
  },

  async cancel({ requestId }) {
    const controller = activeRequests.get(requestId);
    if (!controller) return false;
    controller.abort();
    return true;
  }
};
