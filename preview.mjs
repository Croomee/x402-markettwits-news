// Free previews of paid routes: GET /preview?path=/crypto/price  or  GET <paid route>?preview=1
// Never calls upstreams: serves the last successful PAID response captured for that route (in memory, real data),
// otherwise the stored realistic example from the route definition. Always marked "preview": true.
// Rate-limited per client IP (default 60 requests / minute) so it cannot be used as a free data feed.

const PREVIEW_TRUE = new Set(["1", "true", "yes"]);
export const isPreviewRequest = (req) => req.method === "GET" && PREVIEW_TRUE.has(String(req.query?.preview ?? "").toLowerCase());

/** Shrink arrays so a preview stays small (max n items per array, recursively, depth-limited). */
export function shrink(v, n = 3, depth = 0) {
  if (depth > 6 || v === null || typeof v !== "object") return typeof v === "string" && v.length > 600 ? v.slice(0, 600) + "…" : v;
  if (Array.isArray(v)) return v.slice(0, n).map((x) => shrink(x, n, depth + 1));
  const out = {};
  for (const [k, val] of Object.entries(v)) out[k] = shrink(val, n, depth + 1);
  return out;
}

export function createPreviewStore({ maxEntries = 200 } = {}) {
  const last = new Map(); // route -> { body, at, query }
  return {
    capture(route, body, query = null) {
      if (!route || body === undefined) return;
      try {
        if (last.has(route)) last.delete(route);
        last.set(route, { body: structuredClone(body), at: Date.now(), query });
        while (last.size > maxEntries) last.delete(last.keys().next().value);
      } catch { /* ignore */ }
    },
    get(route) { return last.get(route); },
    get size() { return last.size; },
  };
}

export function createRateLimiter({ limit = 60, windowMs = 60_000, now = () => Date.now() } = {}) {
  const hits = new Map();
  return (key) => {
    const t = now();
    const e = hits.get(key);
    if (!e || e.reset <= t) { hits.set(key, { n: 1, reset: t + windowMs }); if (hits.size > 5000) for (const [k, v] of hits) if (v.reset <= t) hits.delete(k); return { ok: true, remaining: limit - 1 }; }
    e.n++;
    return { ok: e.n <= limit, remaining: Math.max(0, limit - e.n), retryAfter: Math.ceil((e.reset - t) / 1000) };
  };
}

/**
 * Builds the preview JSON for a paid route definition.
 * routesByPath: Map path -> route def; hidden: Set of paths hidden from discovery.
 */
export function buildPreview(routePath, { routesByPath, store, priceOf, hidden = new Set() }) {
  const r = routesByPath.get(routePath);
  if (!r) return [404, { error: "unknown_path", detail: "path must be a paid route, e.g. /crypto/price", preview: true }];
  const cached = store.get(routePath);
  const sample = cached ? cached.body : (r.outputExample ?? { count: 1, items: [] });
  const price = String(priceOf(r)).replace(/^\$/, "");
  return [200, {
    preview: true,
    path: routePath,
    price_usd: price,
    sample_source: cached ? "last_paid_response" : "stored_example",
    sample_captured_at: cached ? new Date(cached.at).toISOString() : null,
    note: "Free preview: a small sample of the paid response shape (no upstream call is made). " +
      "Call GET " + routePath + " without preview=1 and pay the x402 price to get the full live response. " +
      "Payments are settled only after a successful (2xx) response; 400/404/502 are never charged.",
    how_to_pay: "GET " + routePath + " -> 402 with PAYMENT-REQUIRED header (x402 v2, USDC on Base); sign and retry with PAYMENT-SIGNATURE.",
    ...(hidden.has(routePath) ? { hidden_from_discovery: true } : {}),
    sample: shrink(sample),
  }];
}
