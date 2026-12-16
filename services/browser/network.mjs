import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

export const blockedIPv4 = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4]
];
const blocked = new BlockList();
for (const [address, bits] of blockedIPv4) blocked.addSubnet(address, bits, "ipv4");
for (const [address, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20]
])
  blocked.addSubnet(address, bits, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress({ address, family }) {
  if (isIP(address) !== family || address.includes("%")) return false;
  if (family === 4) return !blocked.check(address, "ipv4");
  return family === 6 && globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

export async function requestPublicResource(
  source,
  { method = "GET", headers = {}, body, signal } = {}
) {
  let url = new URL(source);
  for (let hop = 0; hop <= 5; hop++) {
    if (!["https:", "http:"].includes(url.protocol) || url.port || url.username || url.password) {
      throw Object.assign(Error("invalid_target"), { statusCode: 403 });
    }
    const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true });
    signal?.throwIfAborted();
    if (!addresses.length || !addresses.every(isPublicAddress)) {
      throw Object.assign(Error("non_public_address"), { statusCode: 403 });
    }
    const client = url.protocol === "https:" ? https : http;
    const response = await new Promise((resolve, reject) => {
      const request = client.request(
        url,
        {
          method,
          headers,
          signal,
          agent: false,
          lookup(_hostname, options, done) {
            if (options.all) done(null, addresses);
            else done(null, addresses[0].address, addresses[0].family);
          }
        },
        resolve
      );
      request.on("error", reject);
      request.setTimeout(30000, () => request.destroy(Error("upstream_timeout")));
      request.end(body);
    });
    const {
      statusCode,
      headers: { location }
    } = response;
    if (!location || ![301, 302, 303, 307, 308].includes(statusCode)) {
      response.url = url.href;
      return response;
    }
    response.destroy();
    const next = new URL(location, url);
    if (url.protocol === "https:" && next.protocol !== "https:") {
      throw Object.assign(Error("insecure_redirect"), { statusCode: 403 });
    }
    if (
      (statusCode === 303 && method !== "HEAD") ||
      ([301, 302].includes(statusCode) && method === "POST")
    ) {
      method = "GET";
      body = undefined;
      headers = { ...headers };
      delete headers["content-length"];
      delete headers["content-type"];
    }
    if (url.origin !== next.origin) {
      if (body) throw Object.assign(Error("cross_origin_body"), { statusCode: 403 });
      headers = Object.fromEntries(
        Object.entries(headers).filter(([name]) =>
          ["accept", "accept-encoding", "accept-language", "user-agent", "range"].includes(
            name.toLowerCase()
          )
        )
      );
    }
    url = next;
  }
  throw Object.assign(Error("redirect_limit"), { statusCode: 502 });
}
