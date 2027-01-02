// Paid-call & 402 funnel analytics:
// - Paid calls: records every successfully SETTLED x402 payment (via onAfterSettle, after handler < 400).
// - 402 funnel: counts per paid route: unpaid 402 challenges, payment attempts (with payment header),
//   verify/settle failures, and successful settlements, plus conversion rate.
// Kept in memory (bounded) and appended best-effort to a JSONL file (Render's disk is ephemeral; that is accepted).
// On startup the file is re-read (last 24 h) so a restart within the same instance keeps the 24 h window.
// Payer addresses and client IPs are NEVER exposed in stats().
import fs from "node:fs";
import path from "node:path";
import { createTrafficAnalytics } from "./funnel-traffic.mjs";

const DAY_MS = 24 * 3600e3;
const round6 = (n) => Math.round(n * 1e6) / 1e6;
const round4 = (n) => Math.round(n * 1e4) / 1e4;
const FUNNEL_EVENTS = new Set(["challenge", "attempt", "failed", "settled", "pass_use"]);

export function createPaidAnalytics({ file = null, maxRecords = 50_000, now = () => Date.now(), log = console } = {}) {
  let records = [];      // settled payments: { t, ts, route, price_usd, payer, tx, cache }
  let funnelEvents = []; // funnel events: { kind: "funnel", t, ts, route, event }
  const startedAt = now();
  const traffic = createTrafficAnalytics({ now });

  function load() {
    if (!file) return 0;
    try {
      if (!fs.existsSync(file)) return 0;
      const cutoff = now() - DAY_MS;
      const lines = fs.readFileSync(file, "utf8").split("\n");
      const loadedPaid = [];
      const loadedFunnel = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line);
          if (typeof r.t !== "number" || r.t < cutoff || typeof r.route !== "string") continue;
          if (r.kind === "funnel") {
            if (FUNNEL_EVENTS.has(r.event)) loadedFunnel.push({ ...r, before_restart: true });
          } else {
            loadedPaid.push({ ...r, before_restart: true });
          }
        } catch { /* skip bad line */ }
      }
      records = loadedPaid.slice(-maxRecords);
      funnelEvents = loadedFunnel.slice(-maxRecords);
      return records.length;
    } catch (e) { log.error?.("[stats] could not read " + file + ": " + e.message); return 0; }
  }

  function append(rec) {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, JSON.stringify(rec) + "\n");
    } catch (e) { log.error?.("[stats] append failed: " + e.message); }
  }

  /** Records a successfully settled payment. rec: { route, price_usd, payer, tx, cache } */
  function record(rec) {
    const t = now();
    const full = {
      t, ts: new Date(t).toISOString(), route: String(rec.route || ""),
      price_usd: round6(Number(rec.price_usd) || 0),
      payer: rec.payer ? String(rec.payer).toLowerCase() : null,
      tx: rec.tx || null,
      cache: rec.cache === "hit" ? "hit" : rec.cache === "miss" ? "miss" : "none",
    };
    records.push(full);
    if (records.length > maxRecords) records.splice(0, records.length - maxRecords);
    append(full);
    return full;
  }

  /** Records a 402 funnel event for a paid route (no IPs or payer addresses). event: "challenge" | "attempt" | "failed" | "settled" */
  function recordFunnel({ route, event }) {
    if (!route || !FUNNEL_EVENTS.has(event)) return null;
    const t = now();
    const full = { kind: "funnel", t, ts: new Date(t).toISOString(), route: String(route), event };
    funnelEvents.push(full);
    if (funnelEvents.length > maxRecords) funnelEvents.splice(0, funnelEvents.length - maxRecords);
    append(full);
    return full;
  }

  function aggregateFunnel(paidList, fList) {
    const byRoute = new Map();
    const entry = (route) => {
      let e = byRoute.get(route);
      if (!e) { e = { route, challenges: 0, attempts: 0, settled: 0, failed: 0 }; byRoute.set(route, e); }
      return e;
    };
    for (const r of paidList) entry(r.route).settled++;
    for (const f of fList) {
      const e = entry(f.route);
      if (f.event === "pass_use") { e.pass_calls = (e.pass_calls || 0) + 1; continue; }
      if (f.event === "challenge") e.challenges++;
      else if (f.event === "attempt") e.attempts++;
      else if (f.event === "failed") e.failed++;
      else if (f.event === "settled") e.settled++;
    }
    let challenges = 0, attempts = 0, settled = 0, failed = 0, passCalls = 0;
    const routes = [...byRoute.values()].map((e) => {
      e.pass_calls = e.pass_calls || 0;
      challenges += e.challenges; attempts += e.attempts; settled += e.settled; failed += e.failed; passCalls += e.pass_calls;
      const denom = Math.max(e.challenges, e.attempts);
      return { ...e, conversion: denom > 0 ? round4(e.settled / denom) : 0 };
    }).sort((a, b) => b.challenges - a.challenges || b.attempts - a.attempts || b.settled - a.settled || a.route.localeCompare(b.route));
    const denom = Math.max(challenges, attempts);
    return { challenges, attempts, settled, failed, pass_calls: passCalls, conversion: denom > 0 ? round4(settled / denom) : 0, routes };
  }

  function aggregate(list, fList, trafficStats) {
    const byRoute = new Map();
    const payers = new Set();
    let usdc = 0, hits = 0, misses = 0;
    for (const r of list) {
      usdc += r.price_usd;
      if (r.payer) payers.add(r.payer);
      if (r.cache === "hit") hits++; else if (r.cache === "miss") misses++;
      const e = byRoute.get(r.route) || { route: r.route, paid_calls: 0, usdc: 0, payers: new Set(), cache_hits: 0 };
      e.paid_calls++; e.usdc += r.price_usd; if (r.payer) e.payers.add(r.payer); if (r.cache === "hit") e.cache_hits++;
      byRoute.set(r.route, e);
    }
    const routes = [...byRoute.values()].map((e) => ({
      route: e.route, paid_calls: e.paid_calls, usdc: round6(e.usdc),
      unique_payers: e.payers.size, cache_hits: e.cache_hits,
    })).sort((a, b) => b.paid_calls - a.paid_calls || b.usdc - a.usdc || a.route.localeCompare(b.route));
    const last = list.length ? list.reduce((m, r) => (r.t > m ? r.t : m), 0) : null;
    return {
      paid_calls: list.length, usdc_total: round6(usdc), unique_payers: payers.size,
      cache_hits: hits, cache_misses: misses,
      last_paid_at: last ? new Date(last).toISOString() : null,
      routes, top_routes: routes.slice(0, 10).map((r) => r.route),
      funnel: { ...aggregateFunnel(list, fList), traffic: trafficStats },
    };
  }

  function stats() {
    const t = now();
    const trafficStats = traffic.stats();
    const sinceStart = records.filter((r) => !r.before_restart);
    const last24 = records.filter((r) => r.t >= t - DAY_MS);
    const fSinceStart = funnelEvents.filter((r) => !r.before_restart);
    const fLast24 = funnelEvents.filter((r) => r.t >= t - DAY_MS);
    return {
      generated_at: new Date(t).toISOString(),
      process_started_at: new Date(startedAt).toISOString(),
      note: "Aggregates of paid x402 calls and the 402 payment funnel (unpaid challenges, payment attempts, verify/settle failures, settled calls). " +
        "Payer addresses and client IPs are never exposed. since_start covers this process; last_24h also includes records reloaded from the local JSONL log after a restart.",
      since_start: aggregate(sinceStart, fSinceStart, trafficStats.since_start),
      last_24h: aggregate(last24, fLast24, trafficStats.last_24h),
    };
  }

  return {
    record, recordFunnel, stats, load, traffic,
    get size() { return records.length; },
    _records: () => records,
    _funnelEvents: () => funnelEvents,
  };
}

/** Extracts the analytics fields from an x402 onAfterSettle context. priceOf(route) -> "$0.005". */
export function settledRecordFrom(ctx, priceOf) {
  const req = ctx?.transportContext?.request;
  const route = req?.routePattern || req?.path || "";
  const headers = ctx?.transportContext?.responseHeaders || {};
  const xc = String(headers["x-cache"] ?? headers["X-Cache"] ?? "").toUpperCase();
  const amount = ctx?.result?.amount ?? ctx?.requirements?.amount;
  let price = null;
  if (amount !== undefined && amount !== null && /^\d+$/.test(String(amount))) price = Number(amount) / 1e6;
  if (price === null && priceOf) price = Number(String(priceOf(route)).replace(/^\$/, "")) || 0;
  const payer = ctx?.result?.payer || ctx?.paymentPayload?.payload?.authorization?.from || null;
  return { route, price_usd: price ?? 0, payer, tx: ctx?.result?.transaction || null, cache: xc === "HIT" ? "hit" : xc === "MISS" ? "miss" : "none" };
}

/** Extracts a route path from an x402 verify/settle failure hook context. */
export function routeFromHookCtx(ctx) {
  const req = ctx?.transportContext?.request;
  if (req?.routePattern) return String(req.routePattern);
  if (req?.path) return String(req.path);
  const url = ctx?.paymentPayload?.resource?.url;
  if (typeof url === "string") {
    try { return new URL(url).pathname; } catch { /* ignore */ }
  }
  return "";
}
