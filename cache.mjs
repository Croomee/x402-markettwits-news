// Bounded in-memory TTL cache for successful (HTTP 200) JSON responses of hot paid endpoints.
// Only upstream data is cached: x402 payment still happens on every call (the cache sits in the route handlers,
// which run only after the payment middleware has verified and settled the payment).
// Eviction: least-recently-used. When full, the least recently read/written entry is dropped first.

export function createTtlCache({ maxEntries = 500, now = () => Date.now() } = {}) {
  const map = new Map(); // key -> { value, expiresAt }
  function get(key) {
    const e = map.get(key);
    if (!e) return undefined;
    if (e.expiresAt <= now()) { map.delete(key); return undefined; }
    map.delete(key); map.set(key, e); // LRU touch
    return e.value;
  }
  function set(key, value, ttlMs) {
    if (!(ttlMs > 0)) return;
    if (map.has(key)) map.delete(key);
    map.set(key, { value, expiresAt: now() + ttlMs });
    while (map.size > maxEntries) map.delete(map.keys().next().value);
  }
  function prune() { const t = now(); for (const [k, e] of map) if (e.expiresAt <= t) map.delete(k); }
  return { get, set, prune, clear: () => map.clear(), get size() { return map.size; } };
}

/** Stable cache key: path + query params sorted by name (and value), so ?a=1&b=2 == ?b=2&a=1. */
export function cacheKey(pathname, query = {}) {
  const pairs = [];
  for (const [k, v] of Object.entries(query || {})) {
    if (v === undefined) continue;
    for (const x of Array.isArray(v) ? v : [v]) pairs.push([k, typeof x === "object" && x !== null ? JSON.stringify(x) : String(x)]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return pathname + "?" + pairs.map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v)).join("&");
}

// Per-route TTLs (ms) for hot endpoints.
export const CACHE_TTL_MS = {
  "/crypto/price": 15_000, "/crypto/funding": 15_000, "/crypto/derivatives": 15_000, "/crypto/dex": 15_000,
  "/crypto/brief": 15_000, "/stocks/quote": 15_000,
  "/crypto/whales": 30_000, "/crypto/sentiment": 30_000, "/predict/markets": 30_000, "/stock/brief": 30_000, "/macro/brief": 30_000, "/polymarket/brief": 30_000, "/defi/brief": 30_000,
  "/crypto/prices": 15_000, "/stocks/quotes": 15_000, "/market/brief": 30_000, "/token/due-diligence": 30_000, "/ru/brief": 30_000,
  "/sec/filings": 60_000, "/weather": 60_000,
  "/premium/token-report": 60_000, "/premium/company-report": 60_000, "/premium/news-signals": 30_000,
  "/premium/macro-weekly": 120_000, "/premium/russia-report": 60_000,
};

/**
 * Wraps an Express handler: on a cache hit for a 200 body, replies with the cached JSON and X-Cache: HIT;
 * otherwise runs the handler and, if it answered 200 with JSON, stores the body (X-Cache: MISS).
 * Non-200 answers (400/404/502) are never cached.
 */
export function withResponseCache(cache, ttlMs, handler, { keyOf = (req) => cacheKey(req.path, req.query) } = {}) {
  return async (req, res, next) => {
    const key = keyOf(req);
    const hit = cache.get(key);
    if (hit !== undefined) {
      res.set("X-Cache", "HIT");
      return res.status(200).json(structuredClone(hit));
    }
    const origJson = res.json.bind(res);
    let captured = false;
    res.json = (body) => {
      if (!captured) {
        captured = true;
        if (res.statusCode === 200 && body !== undefined) {
          try { cache.set(key, structuredClone(body), ttlMs); } catch { /* non-cloneable: skip */ }
          if (!res.headersSent) res.set("X-Cache", "MISS");
        }
      }
      return origJson(body);
    };
    try { return await handler(req, res, next); }
    finally { res.json = origJson; }
  };
}
