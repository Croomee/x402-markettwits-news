// Combo (aggregated) paid endpoints: GET /crypto/brief and GET /stock/brief.
// Each runs the existing single-endpoint data functions in parallel (Promise.allSettled) and returns one combined JSON.
import { cryptoPriceData, cryptoWhalesData, cryptoFundingData } from "./web-crypto-ai.mjs";
import { cryptoDerivativesData, cryptoSentimentData, stockQuoteData, secFilingsData, stockSymbolInputError } from "./market-extra.mjs";

// Same symbol rules as /crypto/derivatives (accepted by every crypto sub-source).
export function cryptoBriefInputError(q) {
  const s = typeof q.symbol === "string" ? q.symbol.trim() : "";
  if (!s || !/^[A-Za-z0-9]{1,15}$/.test(s.replace(/-USDT(-SWAP)?$/i, ""))) return "symbol is required (1-15 alphanumeric chars, e.g. BTC, ETH, SOL)";
  return null;
}
export function stockBriefInputError(q) { return stockSymbolInputError(q); }

const normCrypto = (s) => {
  let x = String(s || "").trim().toUpperCase();
  if (["BITCOIN", "XBT"].includes(x)) x = "BTC";
  if (x === "ETHEREUM") x = "ETH";
  if (x === "SOLANA") x = "SOL";
  return x.replace(/-USDT(-SWAP)?$/, "");
};
const errText = (e) => String(e?.detail || e?.message || e || "failed").slice(0, 300);

async function settleAll(parts) {
  const names = Object.keys(parts);
  const res = await Promise.allSettled(names.map((n) => Promise.resolve().then(parts[n])));
  const values = {}, errors = {};
  res.forEach((r, i) => {
    if (r.status === "fulfilled") values[names[i]] = r.value;
    else { values[names[i]] = null; errors[names[i]] = errText(r.reason); }
  });
  return { values, errors, ok: names.filter((n) => values[n] !== null && values[n] !== undefined) };
}

const defaultCrypto = { price: cryptoPriceData, funding: cryptoFundingData, derivatives: cryptoDerivativesData, whales: cryptoWhalesData, sentiment: cryptoSentimentData };

/** -> [status, body]. 200 if >= 2 of the 5 sub-sources succeed, else 502. */
export async function cryptoBrief(q, fns = {}) {
  const f = { ...defaultCrypto, ...fns };
  const symbol = normCrypto(q.symbol);
  const { values, errors, ok } = await settleAll({
    price: () => f.price({ symbol }),
    funding: () => f.funding({ symbol }),
    derivatives: () => f.derivatives({ symbol }),
    whales: () => f.whales({ token: symbol, limit: "5" }),
    sentiment: () => f.sentiment({ limit: "10" }),
  });
  const body = { symbol, fetchedAt: new Date().toISOString(), price: values.price, funding: values.funding, derivatives: values.derivatives,
    whales: values.whales, sentiment: values.sentiment, sources_ok: ok, partial: ok.length < 5, errors };
  if (ok.length < 2) return [502, { error: "upstream_unavailable", detail: "fewer than 2 crypto sources answered", ...body }];
  return [200, body];
}

const NAME_STOP = new Set(["inc", "corp", "corporation", "co", "company", "ltd", "plc", "holdings", "holding", "group", "the",
  "class", "sa", "nv", "ag", "se", "&"]);
export function companyTerms(name) {
  if (!name) return [];
  const words = String(name).replace(/[(),.]/g, " ").split(/\s+/).filter((w) => w && !NAME_STOP.has(w.toLowerCase()));
  const first = words[0];
  return first && first.length >= 3 ? [first.toLowerCase()] : [];
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** MarketTwits items mentioning the ticker (#AAPL / $AAPL / AAPL) or the company name. Never throws. */
export function newsForSymbol(items, symbol, names = [], limit = 5) {
  try {
    const sym = String(symbol).toUpperCase();
    const symRe = new RegExp("(^|[^A-Za-z0-9])[#%$]?" + escapeRe(sym) + "([^A-Za-z0-9]|$)", sym.length <= 2 ? "" : "i");
    const nameTerms = [...new Set(names.flatMap(companyTerms))];
    const out = [];
    for (const it of items || []) {
      const text = String(it.text_en || "");
      const hit = symRe.test(text) || nameTerms.some((t) => new RegExp("(^|[^a-z0-9])" + escapeRe(t) + "([^a-z0-9]|$)", "i").test(text));
      if (hit) {
        out.push({ id: it.id, published_at: it.published_at, importance: it.importance, source_url: it.source_url, text_en: it.text_en });
        if (out.length >= limit) break;
      }
    }
    return { query: [sym, ...nameTerms], count: out.length, items: out };
  } catch {
    return { query: [String(symbol)], count: 0, items: [], note: "news lookup failed" };
  }
}

const defaultStock = { quote: stockQuoteData, sec: secFilingsData };

/** -> [status, body]. 200 if quote or SEC filings succeed; 502 only if both fail. News never fails. */
export async function stockBrief(q, readNews = () => [], fns = {}) {
  const f = { ...defaultStock, ...fns };
  const symbol = String(q.symbol || "").trim().toUpperCase();
  const { values, errors, ok } = await settleAll({
    quote: () => f.quote({ symbol }),
    secFilings: () => f.sec({ ticker: symbol, limit: "5" }),
  });
  let items = [];
  try { items = readNews(); } catch { items = []; }
  const news = newsForSymbol(items, symbol, [values.quote?.name, values.secFilings?.company], 5);
  const body = { symbol, fetchedAt: new Date().toISOString(), quote: values.quote, secFilings: values.secFilings, news,
    sources_ok: ok, partial: ok.length < 2, errors };
  if (ok.length === 0) return [502, { error: "upstream_unavailable", detail: "both stock quote and SEC filings failed", ...body }];
  return [200, body];
}

// ---------- GET /macro/brief?hours=24 ($0.008) ----------
import { digest as newsDigestFn, parseNumParam } from "./news-logic.mjs";
import { getFx } from "./ru-data.mjs";
import { predictMarketsData } from "./market-extra.mjs";

export const MACRO_HOURS = { def: 24, min: 1, max: 168 };
/** null when hours is valid (or absent -> default); otherwise an error message. */
export function macroBriefInputError(q) {
  return parseNumParam(q.hours, MACRO_HOURS) === null ? "hours must be a number (1-168, default 24)" : null;
}
export const macroBriefHours = (q) => parseNumParam(q.hours, MACRO_HOURS) ?? MACRO_HOURS.def;

const MACRO_SECTIONS = ["central_banks", "macro", "energy", "geopolitics"];
/** Keeps the macro-relevant digest sections (central banks, macro data, energy, geopolitics). */
function macroDigest(d) {
  const sections = Object.fromEntries(MACRO_SECTIONS.filter((k) => d.sections?.[k]).map((k) => [k, d.sections[k]]));
  return { ...d, sections };
}

const eventKey = (e) => `${e.venue || ""}:${e.id || e.slug || e.title || e.question || JSON.stringify(e).slice(0, 80)}`;

/** Top macro prediction markets: "fed rate" and "recession" searches on Polymarket/Kalshi, merged and de-duplicated, up to 5. */
async function macroPredictionMarkets(predict, limit = 5) {
  const queries = ["fed rate", "recession"];
  const res = await Promise.allSettled(queries.map((q) => predict({ q, venue: "all", limit: String(limit) })));
  const okRes = res.filter((r) => r.status === "fulfilled").map((r) => r.value);
  if (!okRes.length) throw new Error(res.map((r, i) => `${queries[i]}: ${errText(r.reason)}`).join("; "));
  const seen = new Set(), events = [];
  for (let i = 0; events.length < limit; i++) {
    let any = false;
    for (const r of okRes) {
      const e = r.events?.[i];
      if (!e) continue;
      any = true;
      const k = eventKey(e);
      if (!seen.has(k) && events.length < limit) { seen.add(k); events.push(e); }
    }
    if (!any) break;
  }
  return { queries, count: events.length, events, sources: [...new Set(okRes.flatMap((r) => r.sources || []))],
    ...(okRes.length < queries.length ? { partial: true } : {}) };
}

const defaultMacro = { predict: predictMarketsData, fx: getFx, sentiment: cryptoSentimentData, digest: newsDigestFn };

/**
 * -> [status, body]. Parts: newsDigest (MarketTwits sectioned digest, never fails), predictionMarkets, fx (CBR USD/EUR/CNY),
 * cryptoSentiment. 200 if at least 2 parts succeed, otherwise 502.
 */
export async function macroBrief(q, readNews = () => [], fns = {}) {
  const f = { ...defaultMacro, ...fns };
  const hours = macroBriefHours(q);
  const { values, errors, ok } = await settleAll({
    newsDigest: () => {
      let items = [];
      try { items = readNews() || []; } catch { items = []; }
      try { return macroDigest(f.digest(items, hours)); }
      catch (e) { return { hours, count: 0, sections: {}, note: "news digest unavailable: " + errText(e) }; }
    },
    predictionMarkets: () => macroPredictionMarkets(f.predict, 5),
    fx: () => f.fx({ codes: ["USD", "EUR", "CNY"] }),
    cryptoSentiment: () => f.sentiment({ limit: "10" }),
  });
  const body = { fetchedAt: new Date().toISOString(), hours, newsDigest: values.newsDigest, predictionMarkets: values.predictionMarkets,
    fx: values.fx, cryptoSentiment: values.cryptoSentiment, sources_ok: ok, partial: ok.length < 4, errors };
  if (ok.length < 2) return [502, { error: "upstream_unavailable", detail: "fewer than 2 macro sources answered", ...body }];
  return [200, body];
}
