import { httpRequest } from "../../../core/network/httpClient.js";
import { withNuvioUserAgentFallback } from "../../../core/network/nuvioClientHeaders.js";
import { PLUGIN_QUOTAS } from "../../../core/player/pluginProtocol.js";
import { canUseBrowserService, requestBrowserService } from "../../../platform/browserService.js";

async function requestAddonResource(url, options = {}) {
  try {
    return await withNuvioUserAgentFallback(url, options.headers, (headers) =>
      httpRequest(url, {
        ...options,
        headers,
        includeSessionAuth: false
      })
    );
  } catch (error) {
    if (!(error instanceof TypeError) || options.signal?.aborted || !canUseBrowserService()) {
      throw error;
    }
    const result = await requestBrowserService(
      "/api/plugin/fetch",
      { url, headers: options.headers, maxResponseBytes: PLUGIN_QUOTAS.modern.maxManifestBytes },
      options
    );
    if (!result.ok || result.truncated) throw error;
    return JSON.parse(result.body);
  }
}

export const AddonApi = {
  getManifest: requestAddonResource,
  getMeta: requestAddonResource,
  getStreams: requestAddonResource,
  getSubtitles: requestAddonResource
};
