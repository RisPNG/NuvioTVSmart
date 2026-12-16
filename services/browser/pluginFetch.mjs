import { validateHeaderValue } from "node:http";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { PLUGIN_PROTOCOL_VERSION, PLUGIN_QUOTAS } from "../../js/core/player/pluginProtocol.js";
import { validatePluginFetchRequest } from "../../js/core/player/pluginSecurity.js";
import packageInfo from "../../package.json" with { type: "json" };
import { requestPublicResource } from "./network.mjs";

const quota = PLUGIN_QUOTAS.modern;
const REQUEST_HEADERS = new Set([
  "accept",
  "accept-language",
  "authorization",
  "cache-control",
  "content-type",
  "cookie",
  "origin",
  "range",
  "referer",
  "user-agent",
  "x-requested-with",
  "x-user-agent"
]);
const RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "content-encoding",
  "location",
  "set-cookie"
];
const DECODERS = { gzip: createGunzip, deflate: createInflate, br: createBrotliDecompress };

export const pluginHealth = {
  returnValue: true,
  protocolVersion: PLUGIN_PROTOCOL_VERSION,
  serviceVersion: 1,
  runtimeVersion: `${packageInfo.name}/${packageInfo.version}`,
  quickjsVersion: `quickjs-emscripten/${packageInfo.dependencies["quickjs-emscripten"]} (app-worker)`,
  workerSupport: true,
  maxConcurrency: quota.maxConcurrent,
  memoryTier: "bounded",
  jsPluginCapability: true,
  networkBoundary: true
};

export async function fetchPluginResource(data, signal) {
  const validated = validatePluginFetchRequest(data, { maxBodyBytes: quota.maxFetchBytes });
  if (!validated.ok || (data.method && data.method !== validated.method)) {
    throw Object.assign(new Error("invalid_plugin_request"), { statusCode: 400 });
  }
  const { url, method, bodyKind } = validated;
  const headers = { "accept-encoding": "identity" };
  for (const [key, value] of Object.entries(validated.headers)) {
    const name = key.toLowerCase();
    if (!REQUEST_HEADERS.has(name) || value.length > 8192) continue;
    try {
      validateHeaderValue(name, value);
    } catch {
      throw Object.assign(new Error("invalid_header"), { statusCode: 400 });
    }
    headers[name] = value;
  }
  let body;
  if (method !== "GET" && bodyKind !== "none") {
    body =
      bodyKind === "base64"
        ? Buffer.from(validated.bodyBase64, "base64")
        : Buffer.from(validated.body);
    headers["content-length"] = body.length;
  }

  const limit = Math.max(
    1,
    Math.min(
      data.executionId ? quota.maxFetchBytes : Math.max(quota.maxCodeBytes, quota.maxManifestBytes),
      Number(data.maxResponseBytes) || quota.maxFetchBytes
    )
  );
  const upstream = await requestPublicResource(url, { method, headers, body, signal });
  try {
    const status = upstream.statusCode;
    const responseHeaders = {};
    for (const name of RESPONSE_HEADERS) {
      if (upstream.headers[name] != null) responseHeaders[name] = String(upstream.headers[name]);
    }
    const chunks = [];
    let size = 0;
    let truncated = false;
    if (status !== 204 && status !== 304) {
      const encoding = (responseHeaders["content-encoding"] || "identity").toLowerCase();
      if (encoding !== "identity" && !Object.hasOwn(DECODERS, encoding)) {
        throw Object.assign(new Error("unsupported_encoding"), { statusCode: 502 });
      }
      const decoder = encoding === "identity" ? null : DECODERS[encoding]();
      if (decoder) upstream.once("error", (error) => decoder.destroy(error));
      const stream = decoder ? upstream.pipe(decoder) : upstream;
      for await (const chunk of stream) {
        signal.throwIfAborted();
        const part = chunk.subarray(0, limit - size);
        chunks.push(part);
        size += part.length;
        if (part.length < chunk.length) {
          truncated = true;
          break;
        }
      }
    }
    const bytes = Buffer.concat(chunks, size);
    return {
      returnValue: true,
      ok: status >= 200 && status < 300,
      status,
      statusText: upstream.statusMessage || "",
      url: upstream.url,
      headers: responseHeaders,
      body: bytes.toString("utf8"),
      ...(data.responseEncoding === "base64" ? { bodyBase64: bytes.toString("base64") } : {}),
      truncated
    };
  } finally {
    upstream.destroy();
  }
}
