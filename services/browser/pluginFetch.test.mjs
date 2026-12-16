import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { fetchPluginResource, pluginHealth } from "./pluginFetch.mjs";

Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: (key) => (key === "access_token" ? "fixture-session" : null) }
});
globalThis.Worker = class {};
globalThis.__NUVIO_ENV__ = { BROWSER_SERVER: true };
const { PluginServiceClient } = await import("../../js/platform/pluginServiceClient.js");
const { getPluginCapabilitySnapshot, PLUGIN_QUOTAS } =
  await import("../../js/core/player/pluginPolicy.js");
const provider = "https://provider.example/catalog";
const publicAddress = { address: "1.1.1.1", family: 4 };

function mockProviders(t, ...responses) {
  const attempts = [];
  const lookup = t.mock.method(dns, "lookup", async (host) => {
    if (host === "mixed.example") return [publicAddress, { address: "192.168.1.2", family: 4 }];
    if (host === "::1") return [{ address: "::1", family: 6 }];
    return [publicAddress];
  });
  syncBuiltinESMExports();
  t.after(() => {
    lookup.mock.restore();
    syncBuiltinESMExports();
  });
  t.mock.method(http, "request", () => assert.fail("Unexpected HTTP request"));
  t.mock.method(https, "request", (url, options, respond) => {
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.end = (body) => {
      attempts.push({ url, body, ...options });
      const { headers = {}, status = 200, bytes = Buffer.alloc(0) } = responses.shift();
      respond(Object.assign(Readable.from([bytes]), { headers, statusCode: status }));
    };
    return request;
  });
  return attempts;
}

test("the browser checks the service handshake and keeps account credentials out of provider requests", async (t) => {
  const bytes = Buffer.from([0, 239, 255]);
  const attempts = mockProviders(t, { bytes });
  t.mock.method(globalThis, "fetch", async (path, options) => {
    assert.equal(options.headers.Authorization, "Bearer fixture-session");
    assert.equal(options.method, "POST");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.redirect, "error");
    if (path === "/api/plugin/health") return Response.json(pluginHealth);
    assert.equal(path, "/api/plugin/fetch");
    return Response.json(await fetchPluginResource(JSON.parse(options.body), options.signal));
  });
  assert.equal(getPluginCapabilitySnapshot().candidate, false);
  assert.equal(PluginServiceClient.getService(), null);
  globalThis.__NUVIO_ALLOW_BROWSER_PLUGIN_RUNTIME__ = true;
  t.after(() => {
    delete globalThis.__NUVIO_ALLOW_BROWSER_PLUGIN_RUNTIME__;
    PluginServiceClient.resetHealthCache();
  });
  assert.equal(getPluginCapabilitySnapshot().candidate, true);
  assert.equal((await PluginServiceClient.ensureReady()).returnValue, true);
  const result = await PluginServiceClient.fetch({
    url: provider,
    method: "POST",
    bodyKind: "base64",
    bodyBase64: bytes.toString("base64"),
    responseEncoding: "base64",
    headers: { Referer: "https://provider.example/", Host: "other.example", Connection: "close" }
  });
  assert.deepEqual(Buffer.from(result.bodyBase64, "base64"), bytes);
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempts[0].body, bytes);
  assert.equal(attempts[0].headers.referer, "https://provider.example/");
  assert.equal(attempts[0].headers.host, undefined);
  assert.equal(attempts[0].headers.connection, undefined);
  assert.equal(attempts[0].headers.authorization, undefined);
});

test("canceling a worker fetch aborts the browser request and releases its request ID", async (t) => {
  globalThis.__NUVIO_ALLOW_BROWSER_PLUGIN_RUNTIME__ = true;
  t.after(() => {
    delete globalThis.__NUVIO_ALLOW_BROWSER_PLUGIN_RUNTIME__;
  });
  const started = Promise.withResolvers();
  t.mock.method(console, "error", () => {});
  t.mock.method(
    globalThis,
    "fetch",
    (_, { signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        started.resolve(signal);
      })
  );
  const result = PluginServiceClient.fetch({
    url: provider,
    requestId: "worker-fetch",
    signal: new AbortController().signal,
    androidResponseContract: true
  });
  const signal = await Promise.race([started.promise, result]);
  assert.ok(signal instanceof AbortSignal);
  assert.equal(await PluginServiceClient.cancel("worker-fetch"), true);
  assert.equal(signal.aborted, true);
  assert.equal((await result).status, 0);
  assert.equal(await PluginServiceClient.cancel("worker-fetch"), false);
});

test("the transport pins a public address and rejects mixed DNS or a private redirect target", async (t) => {
  const attempts = mockProviders(t, { status: 302, headers: { location: "https://[::1]/data" } });
  for (const url of ["https://mixed.example", provider]) {
    await assert.rejects(fetchPluginResource({ url }, new AbortController().signal), {
      statusCode: 403
    });
  }
  assert.equal(attempts.length, 1);
  attempts[0].lookup("provider.example", { all: true }, (error, addresses) => {
    assert.ifError(error);
    assert.deepEqual(addresses, [publicAddress]);
  });
});

test("a provider redirect changes POST to GET without forwarding credentials or body to another origin", async (t) => {
  const location = "https://other.example/result";
  const attempts = mockProviders(
    t,
    { status: 303, headers: { location } },
    { bytes: Buffer.from("result") }
  );
  const result = await fetchPluginResource(
    {
      url: provider,
      headers: { Authorization: "provider-token", Cookie: "provider-cookie" },
      method: "POST",
      bodyKind: "text",
      body: "payload"
    },
    new AbortController().signal
  );
  assert.equal(result.url, location);
  assert.equal(result.body, "result");
  assert.equal(attempts[0].headers.authorization, "provider-token");
  assert.equal(attempts[1].method, "GET");
  assert.equal(attempts[1].body, undefined);
  assert.equal(attempts[1].headers.authorization, undefined);
  assert.equal(attempts[1].headers.cookie, undefined);
});

test("the transport refuses insecure redirects and cross-origin body replay", async (t) => {
  const attempts = mockProviders(
    t,
    { status: 302, headers: { location: "http://provider.example/data" } },
    { status: 307, headers: { location: "https://other.example/data" } }
  );
  for (const method of ["GET", "POST"]) {
    await assert.rejects(
      fetchPluginResource({ url: provider, method, body: "payload" }, new AbortController().signal),
      { statusCode: 403 }
    );
  }
  assert.equal(attempts.length, 2);
});

test("decoded worker responses are bounded separately from repository downloads and retain upstream status", async (t) => {
  const { maxCodeBytes, maxFetchBytes } = PLUGIN_QUOTAS.modern;
  const bytes = gzipSync(Buffer.alloc(maxFetchBytes + 1, 97));
  const headers = { "content-encoding": "gzip" };
  mockProviders(t, { status: 404, bytes, headers }, { bytes, headers });
  const payload = { url: provider, maxResponseBytes: maxCodeBytes };
  const worker = await fetchPluginResource(
    { ...payload, executionId: "worker" },
    new AbortController().signal
  );
  assert.equal(worker.status, 404);
  assert.equal(worker.ok, false);
  assert.equal(worker.body.length, maxFetchBytes);
  assert.equal(worker.truncated, true);
  const code = await fetchPluginResource(payload, new AbortController().signal);
  assert.equal(code.body.length, maxFetchBytes + 1);
  assert.equal(code.truncated, false);
});
