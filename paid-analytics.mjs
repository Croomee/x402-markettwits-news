// Paid-call analytics: records every successfully SETTLED x402 payment (via the resource server's onAfterSettle hook,
// which only runs after the handler answered < 400 and the facilitator settled the payment).
// Kept in memory (bounded) and appended best-effort to a JSONL file (Render's disk is ephemeral; that is accepted).
// On startup the file is re-read (last 24 h) so a restart within the same instance keeps the 24 h window.
import fs from "node:fs";
import path from "node:path";

const DAY_MS = 24 * 3600e3;
const round6 = (n) => Math.round(n * 1e6) / 1e6;

export function createPaidAnalytics({ file = null, maxRecords = 50_000, now = () => Date.now(), log = console } = {}) {
  let records = []; // { t, ts, route, price_usd, payer, tx, cache }
  const startedAt = now();

  function load() {
    if (!file) return 0;
    try {
      if (!fs.existsSync(file)) return 0;
      const cutoff = now() - DAY_MS;
      const lines = fs.readFileSync(file, "utf8").split("\n");
      const loaded = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line);
          if (typeof r.t === "number" && r.t >= cutoff && typeof r.route === "string") loaded.push({ ...r, before_restart: true });
        } catch { /* skip bad line */ }
      }
      records = loaded.slice(-maxRecords);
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

  /** rec: { route, price_usd, payer, tx, cache } */
  function record(rec) {
    const t = now();
    const full = { t, ts: new Date(t).toISOString(), route: String(rec.route || ""), price_usd: round6(Number(rec.price_usd) || 0),
      payer: rec.payer ? String(rec.payer).toLowerCase() : null, tx: rec.tx || null,
      cache: rec.cache === "hit" ? "hit" : rec.cache === "miss" ? "miss" : "none" };
    records.push(full);
    if (records.length > maxRecords) records.splice(0, records.length - maxRecords);
    append(full);
    return full;
  }

  function aggregate(list) {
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
    const routes = [...byRoute.values()].map((e) => ({ route: e.route, paid_calls: e.paid_calls, usdc: round6(e.usdc),
      unique_payers: e.payers.size, cache_hits: e.cache_hits }))
      .sort((a, b) => b.paid_calls - a.paid_calls || b.usdc - a.usdc || a.route.localeCompare(b.route));
    const last = list.length ? list.reduce((m, r) => (r.t > m ? r.t : m), 0) : null;
    return { paid_calls: list.length, usdc_total: round6(usdc), unique_payers: payers.size, cache_hits: hits, cache_misses: misses,
      last_paid_at: last ? new Date(last).toISOString() : null, routes, top_routes: routes.slice(0, 10).map((r) => r.route) };
  }

  function stats() {
    const t = now();
    const sinceStart = records.filter((r) => !r.before_restart);
    const last24 = records.filter((r) => r.t >= t - DAY_MS);
    return {
      generated_at: new Date(t).toISOString(),
      process_started_at: new Date(startedAt).toISOString(),
      note: "Aggregates of successfully settled paid x402 calls only (failed/4xx/5xx calls are never settled and not counted). " +
        "Payer addresses are never exposed. since_start covers this process; last_24h also includes records reloaded from the local JSONL log after a restart.",
      since_start: aggregate(sinceStart),
      last_24h: aggregate(last24),
    };
  }

  return { record, stats, load, get size() { return records.length; }, _records: () => records };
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
