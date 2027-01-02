// Privacy-preserving, bounded, in-memory breakdown of the 402 funnel.
// Counts unpaid 402 challenges and requests carrying a payment header.
// Neither raw IPs nor their hashes are persisted or exposed.
import crypto from "node:crypto";
import net from "node:net";

const DAY_MS = 24 * 3600e3;

function clean(value) {
  if (typeof value !== "string") return "";
  return value.slice(0, 1024).toLowerCase()
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ").trim();
}

function redact(s) {
  return s
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g, "[email]")
    .replace(/[0-9a-f:.]+/g, (token) => {
      if (net.isIP(token)) return "[ip]";
      const embedded = token.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, (m) => net.isIP(m) ? "[ip]" : m);
      return embedded;
    });
}

export function normalizeUserAgent(raw) {
  let s = clean(raw);
  if (!s) return "(none)";
  s = redact(s);
  s = s.replace(/https?:\/\/[^\s;)]+/g, (u) => {
    try { return new URL(u).hostname; } catch { return "[url]"; }
  });
  if (s.startsWith("mozilla/")) {
    const special = [...s.matchAll(/([a-z0-9_.-]*(?:bot|crawl|spider|scan|x402|bazaar|glama|claude|openai|chatgpt|perplexity|anthropic|agent)[a-z0-9_.-]*)/g)]
      .map((m) => m[1]);
    if (special.length) s = [...new Set(special)].join(" ") + " (browser-like)";
    else {
      const browser = s.includes("edg/") ? "edge"
        : s.includes("opr/") ? "opera"
        : s.includes("firefox/") ? "firefox"
        : s.includes("chrome/") ? "chrome"
        : s.includes("safari/") ? "safari" : "mozilla";
        const os = s.includes("windows") ? "windows"
        : s.includes("android") ? "android"
        : s.includes("iphone") || s.includes("ipad") ? "ios"
        : s.includes("mac os") ? "macos"
        : s.includes("linux") ? "linux" : "other";
      s = "browser/" + browser + " (" + os + ")";
    }
  }
  s = s.replace(/\/v?\d+(?:[._]\d+)*/g, "/*");
  return Array.from(s).slice(0, 80).join("").trim() || "(none)";
}

export function normalizeReferer(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "(none)";
  try {
    const u = new URL(raw.slice(0, 2048));
    if (u.protocol !== "http:" && u.protocol !== "https:") return "(invalid)";
    const host = u.hostname.toLowerCase();
    if (net.isIP(host.replace(/^\[|\]$/g, ""))) return "[ip]";
    return redact(host).slice(0, 80);
  } catch { return "(invalid)"; }
}

function validIp(value) {
  if (typeof value !== "string") return null;
  let ip = value.trim();
  if (ip.toLowerCase().startsWith("::ffff:") && net.isIP(ip.slice(7)) === 4) ip = ip.slice(7);
  return net.isIP(ip) ? ip.toLowerCase() : null;
}

export function clientIp(req, onRender = process.env.RENDER === "true" || Boolean(process.env.RENDER_SERVICE_ID)) {
  const h = req.headers || {};
  // Render is behind Cloudflare, which overwrites cf-connecting-ip. The leftmost
  // X-Forwarded-For value (and therefore req.ip with trust proxy=true) can be spoofed.
  if (onRender) {
    const cf = validIp(h["cf-connecting-ip"]);
    if (cf) return cf;
    return validIp(req.ip) || validIp(req.socket?.remoteAddress);
  }
  return validIp(req.ip) || validIp(req.socket?.remoteAddress);
}

function adjust(map, key, delta) {
  const n = (map.get(key) || 0) + delta;
  if (n > 0) map.set(key, n); else map.delete(key);
}

function sorted(map) {
  return [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function top(map, n, name) {
  return sorted(map).slice(0, n).map(([k, count]) => ({ [name]: k, count }));
}

export function createTrafficAnalytics({ now = () => Date.now(), maxEvents = 50_000, maxClients = 10_000, onRender } = {}) {
  const salt = crypto.randomBytes(32);
  const startedAt = now();
  const pendingMcp = new Map();

  function aggregate() {
    return {
      requests: 0, with_payment_header: 0, without_payment_header: 0,
      ua: new Map(), routes: new Map(), referers: new Map(), clients: new Map(),
      overflow: { user_agents: 0, routes: 0, referers: 0, clients: 0 },
    };
  }
  const all = aggregate();
  const day = aggregate();
  let events = [];
  let head = 0;
  let dropped = 0;
  let droppedAt = 0;

  function entry(map, key, limit) {
    if (map.has(key)) return key;
    if (map.size < limit) {
      map.set(key, {
        count: 0, with_payment_header: 0, with_query: 0, mcp_requests: 0,
        routes: new Map(), clients: new Map(), routeOverflow: 0, clientOverflow: 0,
      });
      return key;
    }
    return null;
  }

  // Canonical keys are resolved once per aggregate and retained with the rolling event,
  // so expiration removes exactly the counters that were incremented.
  function update(a, data, flags, delta, canonical = null) {
    a.requests += delta;
    if (flags.payment) a.with_payment_header += delta;
    else a.without_payment_header += delta;

    const keys = canonical || {};
    const fields = [
      ["ua", a.ua, 200, "user_agents"],
      ["route", a.routes, 200, "routes"],
      ["ref", a.referers, 100, "referers"],
    ];
    for (const [field, map, limit, overflowName] of fields) {
      if (!canonical) keys[field] = entry(map, data[field], limit);
      const key = keys[field];
      if (key === null) {
        a.overflow[overflowName] += delta;
        continue;
      }
      const e = map.get(key);
      e.count += delta;
      if (flags.payment) e.with_payment_header += delta;
      if (flags.query) e.with_query += delta;
      if (flags.mcp) e.mcp_requests += delta;
      if (field === "ua") {
        if (!canonical) keys.uaRoute = e.routes.has(data.route) || e.routes.size < 100;
        if (keys.uaRoute) adjust(e.routes, data.route, delta);
        else e.routeOverflow += delta;
      }
    }

    if (!canonical) keys.client = Boolean(data.client && (a.clients.has(data.client) || a.clients.size < maxClients));
    if (keys.client) adjust(a.clients, data.client, delta);
    else if (data.client) a.overflow.clients += delta;

    if (keys.ua !== null && data.client) {
      const e = a.ua.get(keys.ua);
      if (!canonical) keys.uaClient = e.clients.has(data.client) || e.clients.size < 200;
      if (keys.uaClient) adjust(e.clients, data.client, delta);
      else e.clientOverflow += delta;
    }

    if (delta < 0) {
      for (const [field, map] of fields) {
        const key = keys[field];
        if (key !== null && map.get(key)?.count === 0) map.delete(key);
      }
    }
    return keys;
  }

  function removeOldest() {
    const e = events[head];
    if (!e) return null;
    events[head++] = undefined;
    update(day, e.data, e.flags, -1, e.keys);
    if (head > 1000 && head * 2 >= events.length) {
      events = events.slice(head);
      head = 0;
    }
    return e;
  }

  function prune() {
    const cutoff = now() - DAY_MS;
    while (head < events.length && events[head].t < cutoff) removeOldest();
  }

  function identity(req) {
    const h = req.headers || {};
    const ip = clientIp(req, onRender);
    const client = ip ? crypto.createHmac("sha256", salt).update(ip).digest("base64url").slice(0, 22) : null;
    return {
      ua: normalizeUserAgent(h["user-agent"]),
      ref: normalizeReferer(h.referer ?? h.referrer),
      client,
    };
  }

  function describe(req) {
    const id = req.headers?.["x-internal-traffic-id"];
    if (typeof id === "string" && pendingMcp.has(id)) return { ...pendingMcp.get(id), mcp: true };
    return { ...identity(req), mcp: false };
  }

  function record({ route, identity: source, payment = false, query = false }) {
    prune();
    while (events.length - head >= maxEvents && events.length > head) {
      const removed = removeOldest();
      dropped++;
      droppedAt = removed.t;
    }
    const data = { route: String(route).slice(0, 120), ua: source.ua, ref: source.ref, client: source.client };
    const flags = { payment: Boolean(payment), query: Boolean(query), mcp: Boolean(source.mcp) };
    update(all, data, flags, 1);
    const keys = update(day, data, flags, 1);
    events.push({ t: now(), data, flags, keys });
  }

  // Attribute loopback calls made by the remote MCP endpoint to the original caller.
  // Only the already-hashed identity is kept, and only for the duration of the call.
  function mcpFetch(req, fetchImpl = fetch) {
    let source;
    try { source = identity(req); } catch { return fetchImpl; }
    return async (url, options = {}) => {
      const id = crypto.randomBytes(16).toString("hex");
      if (pendingMcp.size < 1000) pendingMcp.set(id, source);
      try {
        return await fetchImpl(url, { ...options, headers: { ...options.headers, "x-internal-traffic-id": id } });
      } finally {
        pendingMcp.delete(id);
      }
    };
  }

  function render(a) {
    const byCount = (map) => [...map.entries()].sort((x, y) => y[1].count - x[1].count || x[0].localeCompare(y[0]));
    const clientCounts = [...a.clients.values()].sort((x, y) => y - x);
    return {
      storage: "memory",
      collecting_since: new Date(startedAt).toISOString(),
      requests: a.requests,
      with_payment_header: a.with_payment_header,
      without_payment_header: a.without_payment_header,
      distinct_clients: a.clients.size,
      clients_capped: a.overflow.clients > 0,
      // Anonymous activity distribution; no identifiers are returned.
      top_client_request_counts: clientCounts.slice(0, 10),
      top_user_agents: byCount(a.ua).slice(0, 100).map(([ua, e]) => ({
        user_agent: ua,
        count: e.count,
        challenges: e.count - e.with_payment_header,
        with_payment_header: e.with_payment_header,
        without_payment_header: e.count - e.with_payment_header,
        with_query: e.with_query,
        mcp_requests: e.mcp_requests,
        distinct_clients: e.clients.size,
        distinct_clients_capped: e.clientOverflow > 0,
        distinct_routes: e.routes.size,
        top_routes: top(e.routes, 10, "route"),
      })),
      top_routes: byCount(a.routes).slice(0, 20).map(([route, e]) => ({
        route,
        count: e.count,
        with_payment_header: e.with_payment_header,
        without_payment_header: e.count - e.with_payment_header,
        with_query: e.with_query,
      })),
      top_referers: byCount(a.referers).slice(0, 20).map(([referer, e]) => ({ referer, count: e.count })),
      overflow: { ...a.overflow },
    };
  }

  function stats() {
    prune();
    const recent = render(day);
    recent.dropped_events = droppedAt >= now() - DAY_MS ? dropped : 0;
    return { since_start: render(all), last_24h: recent };
  }

  return { describe, record, mcpFetch, stats };
}

