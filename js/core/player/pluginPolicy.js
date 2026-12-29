import { hasVidaaRuntime } from "../../platform/vidaa/companion.js";
import { Platform } from "../../platform/index.js";
import { TizenCapabilities } from "../../platform/tizen/tizenCapabilities.js";
import { PLUGIN_QUOTAS } from "./pluginProtocol.js";

export { PLUGIN_QUOTAS };

function parseVersion(value) {
  const match = String(value || "").match(/(\d+)(?:\.(\d+))?/);
  if (!match) {
    return 0;
  }
  return Number(match[1]) * 100 + Number(match[2] || 0);
}

function chromiumVersion() {
  const value = String(globalThis.navigator?.userAgent || "");
  const match = value.match(/(?:Chrome|Chromium)\/(\d{2,3})/i);
  return match ? Number(match[1]) || 0 : 0;
}

function snapshotFields(
  platform,
  quota,
  {
    appSupported = true,
    normalAddonsSupported = appSupported,
    candidate = false,
    executable = false,
    reason = ""
  } = {}
) {
  return {
    platform,
    appSupported,
    normalAddonsSupported,
    candidate,
    executable,
    supportLevel: candidate
      ? quota === PLUGIN_QUOTAS.limited
        ? "limited"
        : "full"
      : "unsupported",
    reason,
    pluginServiceAvailable: false,
    localJsPluginSupported: executable,
    pluginMemoryBudget: Number(quota.memoryLimitBytes || 0),
    pluginMaxConcurrency: Number(quota.maxConcurrent || 0),
    quota
  };
}

export function getPluginCapabilitySnapshot() {
  const platform = Platform.getName();
  const hasWorker = typeof globalThis.Worker === "function";
  const hasWebAssembly = typeof globalThis.WebAssembly === "object";
  if (platform === "browser" && globalThis.__NUVIO_ALLOW_BROWSER_PLUGIN_RUNTIME__ !== true) {
    return snapshotFields(platform, PLUGIN_QUOTAS.limited, {
      reason: "The browser plugin service is disabled"
    });
  }

  if (!hasWorker || !hasWebAssembly) {
    return snapshotFields(platform, PLUGIN_QUOTAS.limited, {
      reason: "Worker and WebAssembly are required"
    });
  }

  if (platform === "vidaa") {
    const packaged = hasVidaaRuntime();
    return {
      ...snapshotFields(platform, PLUGIN_QUOTAS.limited, {
        appSupported: true,
        normalAddonsSupported: true,
        candidate: packaged,
        reason: packaged ? "Waiting for VIDAA runtime handshake" : "VIDAA service unavailable"
      }),
      precheckPassed: packaged,
      pluginServicePackaged: packaged
    };
  }
  if (platform === "tizen") {
    const capabilities = TizenCapabilities.get();
    const tizenVersion = parseVersion(capabilities.tizenVersion);
    const chrome = capabilities.chromiumMajorVersion || chromiumVersion();
    const appSupported = tizenVersion === 0 || tizenVersion >= 400;
    const pluginServicePackaged = globalThis.__NUVIO_TIZEN_PLUGIN_SERVICE_ENABLED__ !== false;
    if (!capabilities.tizenPluginVersionSupported) {
      return {
        ...snapshotFields(platform, PLUGIN_QUOTAS.limited, {
          appSupported,
          normalAddonsSupported: appSupported,
          reason: "Tizen plugin support starts at Tizen 5.0"
        }),
        tizenVersion: capabilities.tizenVersion,
        chromiumMajorVersion: chrome,
        precheckPassed: false,
        pluginServicePackaged
      };
    }
    if (!pluginServicePackaged) {
      return {
        ...snapshotFields(platform, PLUGIN_QUOTAS.limited, {
          appSupported,
          normalAddonsSupported: appSupported,
          reason: "The packaged Tizen plugin service is missing"
        }),
        tizenVersion: capabilities.tizenVersion,
        chromiumMajorVersion: chrome,
        precheckPassed: false,
        pluginServicePackaged
      };
    }
    return {
      ...snapshotFields(platform, PLUGIN_QUOTAS.modern, {
        appSupported,
        normalAddonsSupported: appSupported,
        candidate: true,
        reason: "Waiting for the packaged plugin service and QuickJS worker handshake"
      }),
      tizenVersion: capabilities.tizenVersion,
      chromiumMajorVersion: chrome,
      precheckPassed: true,
      pluginServicePackaged
    };
  }

  if (platform === "webos") {
    const version = Platform.getWebOsMajorVersion();
    const appSupported = version === 0 || version >= 5;
    const pluginServicePackaged = globalThis.__NUVIO_WEBOS_PLUGIN_SERVICE_ENABLED__ !== false;
    if (version > 0 && version < 5) {
      return {
        ...snapshotFields(platform, PLUGIN_QUOTAS.limited, {
          appSupported: false,
          normalAddonsSupported: false,
          reason: "Plugin execution requires LG webOS 5.0"
        }),
        webOsMajorVersion: version,
        precheckPassed: false,
        pluginServicePackaged
      };
    }
    if (!pluginServicePackaged) {
      return {
        ...snapshotFields(platform, PLUGIN_QUOTAS.limited, {
          appSupported,
          normalAddonsSupported: appSupported,
          reason: "The packaged webOS plugin service is missing"
        }),
        webOsMajorVersion: version,
        precheckPassed: false,
        pluginServicePackaged
      };
    }
    // Same quota as Android on every supported webOS; how many providers run
    // at once adapts to the TV in pluginResourceGovernor.js.
    const quota = PLUGIN_QUOTAS.modern;
    return {
      ...snapshotFields(platform, quota, {
        appSupported,
        normalAddonsSupported: appSupported,
        candidate: true,
        reason: "Waiting for the packaged plugin service and QuickJS worker handshake"
      }),
      webOsMajorVersion: version,
      precheckPassed: true,
      pluginServicePackaged
    };
  }

  return {
    ...snapshotFields(platform, PLUGIN_QUOTAS.modern, {
      candidate: true,
      reason: "Waiting for the plugin runtime handshake"
    }),
    precheckPassed: true
  };
}
