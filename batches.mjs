// Batch endpoints: GET /crypto/prices?symbols=BTC,ETH,SOL and GET /stocks/quotes?symbols=AAPL,MSFT
// Reuse the single-symbol data functions (which have their own short caches). Partial success: a symbol that fails is
// returned with an error; 502 (not settled) only when no symbol returned data.
import { cryptoPriceData } from "./web-crypto-ai.mjs";
import { stockQuoteData } from "./market-extra.mjs";

export const BATCH_MAX = 10;
const CRYPTO_CURRENCIES = new Set(["usd", "eur", "rub", "gbp", "btc", "eth"]);

/** Parses ?symbols=A,B,C (also accepts ?symbol= as an alias). -> { symbols } or { error }. */
export function parseSymbols(q, { kind }) {
  const raw = q.symbols !== undefined ? q.symbols : q.symbol;
  if (typeof raw !== "string" || !raw.trim()) return { error: "symbols is required: 1-" + BATCH_MAX + " comma-separated symbols, e.g. " + (kind === "crypto" ? "BTC,ETH,SOL" : "AAPL,MSFT,NVDA") };
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return { error: "symbols is required: 1-" + BATCH_MAX + " comma-separated symbols" };
  const re = kind === "crypto" ? /^[A-Za-z0-9-]{1,32}$/ : /^[A-Za-z0-9.\-^=]{1,15}$/;
  const bad = parts.find((s) => !re.test(s));
  if (bad) return { error: "invalid symbol '" + bad.slice(0, 20) + "'" };
  const symbols = [...new Set(parts.map((s) => s.toUpperCase()))];
  if (symbols.length > BATCH_MAX) return { error: "too many symbols (" + symbols.length + "); max " + BATCH_MAX + " per call" };
  if (kind === "crypto" && q.currency !== undefined && String(q.currency).trim() !== "" && !CRYPTO_CURRENCIES.has(String(q.currency).trim().toLowerCase())) {
    return { error: "currency must be one of: " + [...CRYPTO_CURRENCIES].join(", ") };
  }
  return { symbols };
}

const errText = (e) => String(e?.detail || e?.message || e || "failed").slice(0, 200);

async function runBatch(symbols, fn, key) {
  const res = await Promise.allSettled(symbols.map((s) => Promise.resolve().then(() => fn(s))));
  const items = [], errors = {};
  res.forEach((r, i) => {
    const s = symbols[i];
    if (r.status === "fulfilled" && r.value) items.push({ [key]: s, ok: true, ...r.value });
    else errors[s] = r.status === "rejected" ? errText(r.reason) : "no data";
  });
  const body = { requested: symbols.length, count: items.length, items, failed: Object.keys(errors), errors, fetched_at: new Date().toISOString() };
  if (!items.length) return [502, { error: "upstream_unavailable", detail: "no symbol returned data", ...body }];
  return [200, { ...body, partial: items.length < symbols.length }];
}

/** -> [status, body] */
export async function cryptoPrices(q, fns = {}) {
  const p = parseSymbols(q, { kind: "crypto" });
  if (p.error) return [400, { error: p.error }];
  const f = fns.price || cryptoPriceData;
  const currency = q.currency ? String(q.currency).trim().toLowerCase() : "usd";
  const [st, body] = await runBatch(p.symbols, (s) => f({ symbol: s, ...(currency ? { currency } : {}) }), "requested_symbol");
  return [st, { currency: (currency || "usd").toUpperCase(), ...body }];
}

export async function stockQuotes(q, fns = {}) {
  const p = parseSymbols(q, { kind: "stocks" });
  if (p.error) return [400, { error: p.error }];
  const f = fns.quote || stockQuoteData;
  return runBatch(p.symbols, (s) => f({ symbol: s }), "requested_symbol");
}
