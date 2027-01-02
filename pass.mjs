// Day pass: one x402 payment buys a stateless HMAC-signed bearer token that waives per-call payments for 24 h.
//   GET /pass/day      $0.50  tier "day"      -> all paid routes except /premium/* and /pass/*
//   GET /pass/day-pro  $2.00  tier "day-pro"  -> all paid routes including /premium/* (not /pass/*)
// Token: "x402pass.<base64url(JSON payload)>.<base64url(HMAC-SHA256)>", payload { v, tier, iat, exp, payer, nonce }.
// Usage per token (nonce) is counted in memory; the counter resets when the process restarts (accepted on Render Free).
import crypto from "node:crypto";

export const PASS_TTL_SEC = 24 * 3600;
export const PASS_PREFIX = "x402pass.";
export const PASS_TIERS = {
  day: { path: "/pass/day", price_usd: 0.5, premium: false },
  "day-pro": { path: "/pass/day-pro", price_usd: 2, premium: true },
};
const TIER_BY_PATH = new Map(Object.entries(PASS_TIERS).map(([tier, t]) => [t.path, tier]));

const b64u = (buf) => Buffer.from(buf).toString("base64url");

/**
 * Resolves the HMAC secret. PASS_SECRET wins; otherwise a stable key is derived (HKDF-SHA256) from existing server
 * secrets (INGEST_TOKEN, CDP_API_KEY_SECRET). Nothing is hardcoded: with no secret at all a random per-process key is
 * used (passes stop working after a restart). -> { secret: Buffer, source, warning|null }
 */
export function resolvePassSecret(env = process.env) {
  const explicit = String(env.PASS_SECRET || "").trim();
  if (explicit) return { secret: Buffer.from(explicit, "utf8"), source: "PASS_SECRET", warning: null };
  const parts = [env.INGEST_TOKEN, env.CDP_API_KEY_SECRET].map((s) => String(s || "").trim()).filter(Boolean);
  if (parts.length) {
    const secret = Buffer.from(crypto.hkdfSync("sha256", parts.join("|"), "x402-markettwits-news", "day-pass-hmac-v1", 32));
    return { secret, source: "derived", warning: "PASS_SECRET is not set; day-pass tokens are signed with a key derived from existing server secrets. Set PASS_SECRET for an independent key." };
  }
  return { secret: crypto.randomBytes(32), source: "random", warning: "PASS_SECRET and other server secrets are not set; day-pass tokens are signed with a random per-process key and stop working after a restart." };
}

export function createPassManager({ secret, maxCalls = 1000, ttlSec = PASS_TTL_SEC, now = () => Date.now() } = {}) {
  if (!secret) throw new Error("pass secret is required");
  const key = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret), "utf8");
  const usage = new Map(); // nonce -> { used, exp (ms) }
  const stats = { issued: { day: 0, "day-pro": 0 }, calls: 0, rejected: { expired: 0, invalid: 0, limit: 0, tier: 0 } };

  const sign = (body) => crypto.createHmac("sha256", key).update(body).digest();

  function issue({ tier, payer = null }) {
    if (!PASS_TIERS[tier]) throw new Error("unknown pass tier " + tier);
    const iat = Math.floor(now() / 1000);
    const payload = { v: 1, tier, iat, exp: iat + ttlSec, payer: payer ? String(payer).toLowerCase() : null, nonce: crypto.randomBytes(12).toString("base64url") };
    const body = PASS_PREFIX + b64u(JSON.stringify(payload));
    stats.issued[tier]++;
    return { token: body + "." + b64u(sign(body)), payload };
  }

  /** -> { ok: true, payload } | { ok: false, error: "pass_invalid" | "pass_expired", ... } */
  function verify(token) {
    const t = String(token || "").trim();
    if (!t.startsWith(PASS_PREFIX) || t.length > 2048) return { ok: false, error: "pass_invalid" };
    const i = t.lastIndexOf(".");
    if (i <= PASS_PREFIX.length) return { ok: false, error: "pass_invalid" };
    const body = t.slice(0, i);
    let sig;
    try { sig = Buffer.from(t.slice(i + 1), "base64url"); } catch { return { ok: false, error: "pass_invalid" }; }
    const want = sign(body);
    if (sig.length !== want.length || !crypto.timingSafeEqual(sig, want)) return { ok: false, error: "pass_invalid" };
    let p;
    try { p = JSON.parse(Buffer.from(body.slice(PASS_PREFIX.length), "base64url").toString("utf8")); } catch { return { ok: false, error: "pass_invalid" }; }
    if (!p || p.v !== 1 || !PASS_TIERS[p.tier] || !Number.isInteger(p.exp) || typeof p.nonce !== "string" || !p.nonce) return { ok: false, error: "pass_invalid" };
    if (p.exp * 1000 <= now()) return { ok: false, error: "pass_expired", payload: p };
    return { ok: true, payload: p };
  }

  function prune() {
    const t = now();
    for (const [k, v] of usage) if (v.exp <= t) usage.delete(k);
  }

  /** Counts one call for the token. -> { ok, used, remaining } */
  function consume(payload) {
    prune();
    const u = usage.get(payload.nonce) || { used: 0, exp: payload.exp * 1000 };
    if (u.used >= maxCalls) return { ok: false, used: u.used, remaining: 0 };
    u.used++;
    usage.set(payload.nonce, u);
    stats.calls++;
    return { ok: true, used: u.used, remaining: maxCalls - u.used };
  }

  function usedOf(payload) { return usage.get(payload.nonce)?.used || 0; }

  /** Reads a pass token from X-Pass or Authorization: Bearer x402pass... (other Authorization values are ignored). */
  function tokenFromRequest(req) {
    const x = req.get("x-pass");
    if (x && x.trim()) return x.trim().replace(/^Bearer\s+/i, "");
    const a = req.get("authorization");
    const m = a && /^\s*Bearer\s+(\S+)\s*$/i.exec(a);
    if (m && m[1].startsWith(PASS_PREFIX)) return m[1];
    return null;
  }

  const covers = (tier, routePath) => !TIER_BY_PATH.has(routePath) && (PASS_TIERS[tier].premium || !routePath.startsWith("/premium/"));

  /**
   * Express middleware placed before the x402 payment middleware.
   * isPaidPath(path) -> paid route; isPreview(req) -> free preview request (never consumes a pass).
   */
  function middleware({ isPaidPath, isPreview = () => false, onUse = () => {} }) {
    return (req, res, next) => {
      if (req.method !== "GET" || !isPaidPath(req.path) || isPreview(req)) return next();
      const token = tokenFromRequest(req);
      if (!token) return next();
      const base = { pass: true, buy: { day: "/pass/day ($0.50)", "day-pro": "/pass/day-pro ($2.00)" } };
      const v = verify(token);
      if (!v.ok) {
        stats.rejected[v.error === "pass_expired" ? "expired" : "invalid"]++;
        const expired = v.error === "pass_expired";
        return res.status(401).set("Cache-Control", "no-store").json({ ...base, error: v.error,
          detail: expired ? "This day pass has expired. Buy a new pass, or remove the pass header and pay per call via x402." : "The day pass token is invalid or was altered. Buy a pass, or remove the pass header and pay per call via x402.",
          ...(expired ? { tier: v.payload.tier, expired_at: new Date(v.payload.exp * 1000).toISOString() } : {}) });
      }
      const p = v.payload;
      if (!covers(p.tier, req.path)) {
        stats.rejected.tier++;
        const isPassRoute = TIER_BY_PATH.has(req.path);
        return res.status(403).set("Cache-Control", "no-store").json({ ...base, error: isPassRoute ? "pass_not_applicable" : "pass_tier_insufficient",
          tier: p.tier, route: req.path,
          detail: isPassRoute ? "Passes cannot be used to buy another pass; pay for /pass/* with x402, or remove the pass header to see the 402 challenge."
            : "The day pass does not cover /premium/* routes. Buy /pass/day-pro ($2.00, 24 h, includes premium), or remove the pass header and pay this route per call via x402." });
      }
      const c = consume(p);
      if (!c.ok) {
        stats.rejected.limit++;
        return res.status(429).set("Cache-Control", "no-store").json({ ...base, error: "pass_limit_reached", tier: p.tier, max_calls: maxCalls, used: c.used,
          expires_at: new Date(p.exp * 1000).toISOString(),
          detail: `This pass has used all ${maxCalls} calls. Buy a new pass, or remove the pass header and pay per call via x402.` });
      }
      req.passAuth = { tier: p.tier, nonce: p.nonce };
      res.set("X-Pass-Tier", p.tier).set("X-Pass-Remaining", String(c.remaining)).set("X-Pass-Expires", new Date(p.exp * 1000).toISOString());
      onUse({ route: req.path, tier: p.tier });
      return next();
    };
  }

  /** Response body for a settled pass purchase. */
  function purchaseResponse(tier, req) {
    const payer = payerFromPaymentHeader(req.get("payment-signature") || req.get("x-payment"));
    const { token, payload } = issue({ tier, payer });
    const t = PASS_TIERS[tier];
    return {
      pass: tier, token, token_type: "Bearer",
      expires_at: new Date(payload.exp * 1000).toISOString(), valid_for_seconds: payload.exp - payload.iat,
      max_calls: maxCalls, payer: payload.payer,
      covers: t.premium ? "All paid routes, including /premium/* (not /pass/*)." : "All paid routes except /premium/* and /pass/*.",
      usage: { headers: ["Authorization: Bearer <token>", "X-Pass: <token>"], note: "Send the token on each call instead of an x402 payment. Each response reports X-Pass-Remaining and X-Pass-Expires." },
      errors: { 401: "pass_expired or pass_invalid", 403: "pass_tier_insufficient (day pass on /premium/*)", 429: "pass_limit_reached" },
      note: "Keep the token secret. The call counter is kept in memory and resets if the server restarts; the expiry does not change.",
    };
  }

  function statsSnapshot() {
    prune();
    return { issued: { ...stats.issued }, calls: stats.calls, active_tokens: usage.size, rejected: { ...stats.rejected }, max_calls_per_pass: maxCalls,
      note: "Day-pass counters are in memory and reset on restart. issued counts passes returned by /pass/*; calls counts paid-route calls served with a pass." };
  }

  return { issue, verify, consume, usedOf, tokenFromRequest, middleware, purchaseResponse, statsSnapshot, maxCalls };
}

/** Extracts the payer address from a base64 x402 payment header (v2 exact: payload.authorization.from). */
export function payerFromPaymentHeader(raw) {
  if (!raw) return null;
  try {
    const j = JSON.parse(Buffer.from(String(raw), "base64").toString("utf8"));
    const from = j?.payload?.authorization?.from || j?.payload?.from || j?.authorization?.from || null;
    return typeof from === "string" && /^0x[0-9a-fA-F]{40}$/.test(from) ? from.toLowerCase() : null;
  } catch { return null; }
}

export const tierForPassPath = (p) => TIER_BY_PATH.get(p) || null;
