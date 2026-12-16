import { createHash } from "node:crypto";

export function createNuvioSessionVerifier({ supabaseUrl, anonKey, authFetch = fetch } = {}) {
  if (!supabaseUrl || !anonKey) return null;
  let userUrl;
  try {
    userUrl = new URL("/auth/v1/user", supabaseUrl);
    if (userUrl.protocol !== "https:") return null;
  } catch {
    return null;
  }
  const cache = new Map();
  return async (token) => {
    const key = createHash("sha256").update(token).digest("base64url");
    const existing = cache.get(key);
    if (existing?.expires > Date.now()) return existing.result;
    const entry = { expires: Date.now() + 30_000 };
    entry.result = (async () => {
      try {
        const response = await authFetch(userUrl, {
          headers: { apikey: anonKey, Authorization: "Bearer " + token },
          redirect: "error",
          signal: AbortSignal.timeout(4000)
        });
        if (!response.ok) {
          await response.body?.cancel();
          return null;
        }
        const user = await response.json();
        return typeof user?.id === "string" && !user.is_anonymous ? user.id : null;
      } catch {
        cache.delete(key);
        return null;
      }
    })();
    cache.set(key, entry);
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    return entry.result;
  };
}
