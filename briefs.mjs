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


// ---------- GET /polymarket/brief?query=&limit= ($0.008) ----------
import { fetchText, mapPolymarketEvent, mapKalshiEvent, cryptoDexData, cryptoDexInputError } from "./market-extra.mjs";
import { parseTerms, matchesTerms } from "./news-logic.mjs";

export const BRIEF_LIMIT = { def: 5, min: 1, max: 10 };
/** Optional ?limit= : undefined/"" -> default 5, clamped to 1..10; non-numeric -> null (caller returns 400). */
const briefLimit = (q) => parseNumParam(q.limit, BRIEF_LIMIT);
const qstr = (v) => (typeof v === "string" ? v.trim() : "");

export function polymarketBriefInputError(q) {
  if (q.query !== undefined && (typeof q.query !== "string" || q.query.trim().length > 100)) return "query must be a string of at most 100 characters";
  if (q.limit !== undefined && q.limit !== "" && (typeof q.limit !== "string" || briefLimit(q) === null)) return "limit must be a number (1-10, default 5)";
  return null;
}

const GAMMA = "https://gamma-api.polymarket.com";
const numOr0 = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
async function getJson(url, timeoutMs = 12000) {
  const r = await fetchText(url, { timeoutMs });
  if (!r.ok) throw new Error(new URL(url).hostname + " HTTP " + r.status);
  try { return JSON.parse(r.text); } catch { throw new Error(new URL(url).hostname + " invalid JSON"); }
}

/** Polymarket: query -> gamma public-search; no query -> active events ranked by 24h volume. */
async function polymarketMarkets(query, limit) {
  let events, mode;
  if (query) {
    const j = await getJson(GAMMA + "/public-search?q=" + encodeURIComponent(query) + "&limit_per_type=" + Math.max(limit, 10) + "&events_status=active");
    events = j.events || [];
    mode = "search";
  } else {
    const j = await getJson(GAMMA + "/events?active=true&closed=false&order=volume24hr&ascending=false&limit=" + Math.max(limit * 2, 10));
    events = Array.isArray(j) ? j : j.events || [];
    mode = "top_24h_volume";
  }
  const mapped = events.filter((e) => !e.closed).map(mapPolymarketEvent).filter((e) => e.markets.length);
  if (!query) mapped.sort((a, b) => numOr0(b.volume_24h_usd) - numOr0(a.volume_24h_usd));
  const out = mapped.slice(0, limit);
  return { mode, query: query || null, count: out.length, events: out, source: "Polymarket gamma-api (gamma-api.polymarket.com)" };
}

// Kalshi open events (no text query): one page of open events, ranked locally by traded volume. Cached 5 min.
let KALSHI_TOP = { at: 0, events: null };
async function kalshiTopEvents() {
  if (KALSHI_TOP.events && Date.now() - KALSHI_TOP.at < 5 * 60_000) return KALSHI_TOP.events;
  const j = await getJson("https://api.elections.kalshi.com/trade-api/v2/events?status=open&with_nested_markets=true&limit=200", 15000);
  const events = (j.events || []).filter((e) => (e.markets || []).length);
  if (events.length) KALSHI_TOP = { at: Date.now(), events };
  return events;
}

/** Kalshi: query -> existing /predict/markets Kalshi matching; no query -> top open events by volume. */
async function kalshiMarkets(query, limit, predict) {
  if (query) {
    const r = await predict({ q: query, venue: "kalshi", limit: String(Math.min(limit, 25)) });
    const events = (r.events || []).filter((e) => e.venue === "kalshi").slice(0, limit);
    return { mode: "search", query, count: events.length, events, source: "Kalshi trade API (api.elections.kalshi.com/trade-api/v2)" };
  }
  const events = (await kalshiTopEvents()).map(mapKalshiEvent).sort((a, b) => numOr0(b.volume) - numOr0(a.volume)).slice(0, limit);
  return { mode: "top_volume", query: null, count: events.length, events, source: "Kalshi trade API (api.elections.kalshi.com/trade-api/v2/events)" };
}

const NEWS_STOP = new Set(["will", "the", "a", "an", "of", "in", "on", "to", "be", "by", "for", "and", "or", "is", "at", "who", "what", "which", "vs", "2025", "2026", "2027"]);
const pickNews = (it) => ({ id: it.id, published_at: it.published_at, importance: it.importance, source_url: it.source_url, text_en: it.text_en });

/** MarketTwits items matching all query words (fallback: any word, then any word from the top market titles). Never throws. */
export function newsForPrediction(items, query, titles = [], limit = 5) {
  const list = Array.isArray(items) ? items : [];
  const words = (s) => parseTerms(s).filter((w) => w.length >= 3 && !NEWS_STOP.has(w));
  let terms = query ? words(query) : [];
  let mode = query ? "query_all_words" : "top_market_titles";
  if (!terms.length) { terms = [...new Set(titles.flatMap(words))].slice(0, 12); mode = "top_market_titles"; }
  let hits = terms.length ? list.filter((it) => matchesTerms(String(it.text_en || ""), terms)) : [];
  if (!hits.length && terms.length > 1) {
    hits = list.filter((it) => { const t = String(it.text_en || "").toLowerCase(); return terms.some((w) => t.includes(w)); });
    mode += "_any_word";
  }
  const out = hits.slice(0, limit).map(pickNews);
  return { mode, terms, count: out.length, items: out };
}

const statusOf = (names, ok, errors) => Object.fromEntries(names.map((n) => [n, ok.includes(n) ? "ok" : "error"]));

const defaultPoly = { polymarket: polymarketMarkets, kalshi: kalshiMarkets, predict: predictMarketsData };

/**
 * -> [status, body]. Parts: polymarket, kalshi, news. 200 if Polymarket succeeds or at least 2 of 3 parts succeed; else 502.
 */
export async function polymarketBrief(q, readNews = () => [], fns = {}) {
  const f = { ...defaultPoly, ...fns };
  const query = qstr(q.query);
  const limit = briefLimit(q) ?? BRIEF_LIMIT.def;
  const { values, errors, ok } = await settleAll({
    polymarket: () => f.polymarket(query, limit),
    kalshi: () => f.kalshi(query, limit, f.predict),
  });
  let news = null;
  try {
    const titles = [...(values.polymarket?.events || []), ...(values.kalshi?.events || [])].slice(0, 6).map((e) => e.title || "");
    news = newsForPrediction(readNews() || [], query, titles, 5);
    ok.push("news");
  } catch (e) { errors.news = errText(e); }
  const names = ["polymarket", "kalshi", "news"];
  const okOrdered = names.filter((n) => ok.includes(n));
  const body = { fetchedAt: new Date().toISOString(), query: query || null, limit,
    polymarket: values.polymarket, kalshi: values.kalshi, news,
    sources: { polymarket: values.polymarket?.source || null, kalshi: values.kalshi?.source || null, news: "MarketTwits feed (local store)" },
    source_status: statusOf(names, okOrdered, errors), sources_ok: okOrdered, degraded: okOrdered.length < 3, partial: okOrdered.length < 3, errors };
  if (!okOrdered.includes("polymarket") && okOrdered.length < 2) {
    return [502, { error: "upstream_unavailable", detail: "Polymarket failed and fewer than 2 of 3 sources answered", ...body }];
  }
  return [200, body];
}

// ---------- GET /defi/brief?chain=&token= ($0.008) ----------
const CHAIN_ALIASES = { base: "Base", eth: "Ethereum", ethereum: "Ethereum", mainnet: "Ethereum", sol: "Solana", solana: "Solana",
  arb: "Arbitrum", arbitrum: "Arbitrum", op: "OP Mainnet", optimism: "OP Mainnet", bsc: "BSC", bnb: "BSC", polygon: "Polygon", matic: "Polygon",
  avax: "Avalanche", avalanche: "Avalanche" };
const LLAMA_TO_DEX_CHAIN = { Base: "base", Ethereum: "ethereum", Solana: "solana", Arbitrum: "arbitrum", "OP Mainnet": "optimism", BSC: "bsc",
  Polygon: "polygon", Avalanche: "avalanche" };
export const normalizeChain = (s) => { const k = qstr(s).toLowerCase(); return CHAIN_ALIASES[k] || qstr(s); };
const dexChainId = (chain) => LLAMA_TO_DEX_CHAIN[chain] || chain.toLowerCase().replace(/\s+/g, "-");

export function defiBriefInputError(q) {
  if (q.chain !== undefined && (typeof q.chain !== "string" || !/^[A-Za-z0-9 .\-]{0,40}$/.test(q.chain.trim()))) return "chain must be a chain name like Base, Ethereum or Solana";
  if (q.token !== undefined && (typeof q.token !== "string" || q.token.trim().length > 100 || cryptoDexInputError({ q: q.token.trim() || "x" }))) return "token must be a DEX token symbol/name or token/pair address (1-100 characters)";
  return null;
}

let LLAMA_PROTOCOLS = { at: 0, list: null };
async function llamaProtocols() {
  if (LLAMA_PROTOCOLS.list && Date.now() - LLAMA_PROTOCOLS.at < 10 * 60_000) return LLAMA_PROTOCOLS.list;
  const list = await getJson("https://api.llama.fi/protocols", 20000);
  if (Array.isArray(list) && list.length) LLAMA_PROTOCOLS = { at: Date.now(), list };
  return list;
}
const r2 = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(Number(v).toFixed(2)));

/** DeFiLlama: chain TVL (+ rank, 1d/7d change), top protocols by chain TVL, chain DEX volume 24h, stablecoin supply. */
async function defiTvl(chain, top = 8) {
  const errors = [];
  const [chains, protos, dexVol, stables] = await Promise.allSettled([
    getJson("https://api.llama.fi/v2/chains"),
    llamaProtocols(),
    getJson("https://api.llama.fi/overview/dexs/" + encodeURIComponent(chain.toLowerCase()) + "?excludeTotalDataChart=true&excludeTotalDataChartBreakdown=true"),
    getJson("https://stablecoins.llama.fi/stablecoinchains"),
  ]);
  const val = (r, name) => { if (r.status === "fulfilled") return r.value; errors.push(name + ": " + errText(r.reason)); return null; };
  const ch = val(chains, "chains"), pr = val(protos, "protocols"), dv = val(dexVol, "dex volume"), st = val(stables, "stablecoins");
  if (!ch && !pr) throw new Error("DeFiLlama unavailable: " + errors.join("; "));
  const sorted = Array.isArray(ch) ? [...ch].sort((a, b) => numOr0(b.tvl) - numOr0(a.tvl)) : [];
  const idx = sorted.findIndex((c) => String(c.name).toLowerCase() === chain.toLowerCase());
  const me = idx >= 0 ? sorted[idx] : null;
  const chainName = me?.name || chain;
  const topProtocols = Array.isArray(pr) ? pr.filter((p) => p.chainTvls && Number.isFinite(Number(p.chainTvls[chainName])))
    .map((p) => ({ name: p.name, slug: p.slug || null, category: p.category || null, tvl_usd: r2(p.chainTvls[chainName]), change_1d_pct: r2(p.change_1d), change_7d_pct: r2(p.change_7d) }))
    .sort((a, b) => numOr0(b.tvl_usd) - numOr0(a.tvl_usd)).slice(0, top) : null;
  const stable = Array.isArray(st) ? st.find((c) => String(c.name).toLowerCase() === chainName.toLowerCase()) : null;
  if (!me && !(topProtocols && topProtocols.length)) throw new Error("unknown chain '" + chain + "' on DeFiLlama" + (errors.length ? "; " + errors.join("; ") : ""));
  return { chain: chainName, tvl_usd: r2(me?.tvl), rank_by_tvl: idx >= 0 ? idx + 1 : null,
    top_protocols: topProtocols, protocol_count_on_chain: Array.isArray(pr) ? pr.filter((p) => p.chainTvls && p.chainTvls[chainName] !== undefined).length : null,
    dex_volume: dv ? { volume_24h_usd: r2(dv.total24h), change_1d_pct: r2(dv.change_1d), volume_7d_usd: r2(dv.total7d),
      top_dexes: (dv.protocols || []).slice().sort((a, b) => numOr0(b.total24h) - numOr0(a.total24h)).slice(0, 5)
        .map((p) => ({ name: p.displayName || p.name, volume_24h_usd: r2(p.total24h), change_1d_pct: r2(p.change_1d) })) } : null,
    stablecoin_supply_usd: stable ? r2(Object.values(stable.totalCirculatingUSD || {}).reduce((s, v) => s + numOr0(v), 0)) : null,
    ...(errors.length ? { partial: true, notes: errors } : {}),
    source: "DeFiLlama (api.llama.fi/v2/chains, api.llama.fi/protocols, api.llama.fi/overview/dexs, stablecoins.llama.fi)" };
}

const defaultDefi = { tvl: defiTvl, dex: cryptoDexData, funding: cryptoFundingData, sentiment: cryptoSentimentData };

/**
 * -> [status, body]. Parts: tvl (DeFiLlama), dexPairs (/crypto/dex helper), market (funding of the token + Fear & Greed/trending;
 * ok if funding or sentiment succeeds). 200 if at least 2 of 3 parts succeed; else 502.
 */
export async function defiBrief(q, fns = {}) {
  const f = { ...defaultDefi, ...fns };
  const chain = normalizeChain(q.chain) || "Base";
  const token = qstr(q.token) || "ETH";
  const fundingSymbol = /^[A-Za-z0-9]{1,15}$/.test(token) ? token.toUpperCase() : null;
  const { values, errors } = await settleAll({
    tvl: () => f.tvl(chain),
    dexPairs: () => f.dex({ q: token, chain: dexChainId(chain), limit: "8" }),
    funding: () => { if (!fundingSymbol) throw new Error("token is an address; funding needs a symbol"); return f.funding({ symbol: fundingSymbol }); },
    sentiment: () => f.sentiment({ limit: "10" }),
  });
  const marketOk = values.funding !== null || values.sentiment !== null;
  const market = marketOk ? { funding_symbol: fundingSymbol, funding: values.funding, sentiment: values.sentiment } : null;
  const ok = [values.tvl !== null ? "tvl" : null, values.dexPairs !== null ? "dexPairs" : null, marketOk ? "market" : null].filter(Boolean);
  const names = ["tvl", "dexPairs", "market"];
  if (!marketOk) errors.market = [errors.funding, errors.sentiment].filter(Boolean).join("; ");
  const body = { fetchedAt: new Date().toISOString(), chain, token,
    tvl: values.tvl, dexPairs: values.dexPairs, market,
    sources: { tvl: "DeFiLlama", dexPairs: "DexScreener / GeckoTerminal fallback (/crypto/dex)", market: "OKX perpetual funding (/crypto/funding) + alternative.me Fear & Greed + CoinGecko trending (/crypto/sentiment)" },
    source_status: statusOf(names, ok, errors), sources_ok: ok, degraded: ok.length < 3, partial: ok.length < 3, errors };
  if (ok.length < 2) return [502, { error: "upstream_unavailable", detail: "fewer than 2 DeFi sources answered", ...body }];
  return [200, body];
}


// =====================================================================================================
// Revenue combos: GET /market/brief ($0.015), GET /token/due-diligence ($0.015), GET /ru/brief ($0.008)
// Same partial-success semantics as the other briefs: failed parts are null and listed in errors;
// 502 (never settled) only when too few parts answered.
// =====================================================================================================
import { getKeyRate, getIndex, getMovers, getFuel } from "./ru-data.mjs";
import { countryNews } from "./news-logic.mjs";
import { stockQuotes } from "./batches.mjs";

const partOf = ([status, body]) => { if (status !== 200) throw new Error(body?.detail || body?.error || "HTTP " + status); return body; };

function parseSymbolsSafe(raw) {
  if (typeof raw !== "string") return "stocks must be a comma list of up to 10 tickers";
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.length || parts.length > 10) return "stocks must be a comma list of 1-10 tickers";
  if (parts.some((s) => !/^[A-Za-z0-9.\-^=]{1,15}$/.test(s))) return "stocks contains an invalid ticker";
  return null;
}
export function marketBriefInputError(q) {
  if (q.crypto !== undefined && (typeof q.crypto !== "string" || !/^[A-Za-z0-9]{1,15}$/.test(q.crypto.trim()))) return "crypto must be a symbol like BTC, ETH, SOL";
  if (q.stocks !== undefined) { const p = parseSymbolsSafe(q.stocks); if (p) return p; }
  return macroBriefInputError(q);
}

const defaultMarket = { crypto: cryptoBrief, stocks: stockQuotes, macro: macroBrief, prediction: polymarketBrief };

/**
 * -> [status, body]. Parts: crypto (BTC brief), stocks (quotes), macro (macro brief), predictionMarkets (top Polymarket/Kalshi),
 * topNews (high-importance MarketTwits, never fails). 200 if at least 3 of 5 parts succeed, else 502.
 */
export async function marketBrief(q, readNews = () => [], fns = {}) {
  const f = { ...defaultMarket, ...fns };
  const crypto = normCrypto(qstr(q.crypto) || "BTC");
  const stocks = qstr(q.stocks) || "^GSPC,^IXIC,AAPL,NVDA,MSFT";
  const hours = macroBriefHours(q);
  const { values, errors } = await settleAll({
    crypto: async () => partOf(await f.crypto({ symbol: crypto })),
    stocks: async () => partOf(await f.stocks({ symbols: stocks })),
    macro: async () => partOf(await f.macro({ hours: String(hours) }, readNews)),
    predictionMarkets: async () => partOf(await f.prediction({ limit: "5" }, readNews)),
    topNews: () => {
      const items = (readNews() || []).filter((it) => it.importance === "high").slice(0, 10).map(pickNews);
      return { count: items.length, items };
    },
  });
  const names = ["crypto", "stocks", "macro", "predictionMarkets", "topNews"];
  const ok = names.filter((n) => values[n] !== null && values[n] !== undefined);
  const body = { fetchedAt: new Date().toISOString(), crypto_symbol: crypto, hours,
    crypto: values.crypto, stocks: values.stocks, macro: values.macro, predictionMarkets: values.predictionMarkets, topNews: values.topNews,
    source_status: statusOf(names, ok, errors), sources_ok: ok, partial: ok.length < names.length, errors };
  if (ok.length < 3) return [502, { error: "upstream_unavailable", detail: "fewer than 3 market sources answered", ...body }];
  return [200, body];
}

export function tokenDueDiligenceInputError(q) {
  const t = qstr(q.token);
  if (t && (t.length > 100 || !(/^[A-Za-z0-9-]{1,32}$/.test(t) || /^0x[a-fA-F0-9]{40}$/.test(t)))) return "token must be a symbol (BTC, ETH, PEPE) or an ERC-20 address 0x...";
  if (q.chain !== undefined && (typeof q.chain !== "string" || !/^[a-z0-9-]{1,30}$/i.test(q.chain.trim()))) return "chain must be a DexScreener chain id like ethereum, solana, base";
  return null;
}

const defaultDD = { price: cryptoPriceData, dex: cryptoDexData, whales: cryptoWhalesData, funding: cryptoFundingData,
  derivatives: cryptoDerivativesData, sentiment: cryptoSentimentData };

/**
 * -> [status, body]. Parts: price, dex (liquidity/pairs), whales, funding, derivatives, sentiment (+ news, never fails).
 * 200 if at least 3 of the 6 upstream parts succeed, else 502.
 */
export async function tokenDueDiligence(q, readNews = () => [], fns = {}) {
  const f = { ...defaultDD, ...fns };
  const token = qstr(q.token);
  const isAddr = /^0x[a-fA-F0-9]{40}$/.test(token);
  const sym = isAddr ? null : normCrypto(token);
  const chain = qstr(q.chain).toLowerCase();
  const { values, errors } = await settleAll({
    price: () => { if (!sym) throw new Error("token is an address; spot price needs a symbol"); return f.price({ symbol: sym }); },
    dex: () => f.dex({ q: token, ...(chain ? { chain } : {}), limit: "8" }),
    whales: () => f.whales({ token, limit: "10" }),
    funding: () => { if (!sym) throw new Error("token is an address; funding needs a symbol"); return f.funding({ symbol: sym }); },
    derivatives: () => { if (!sym) throw new Error("token is an address; derivatives need a symbol"); return f.derivatives({ symbol: sym }); },
    sentiment: () => f.sentiment({ limit: "10" }),
  });
  let items = [];
  try { items = readNews() || []; } catch { items = []; }
  const news = sym ? newsForSymbol(items, sym, [], 5) : { query: [token], count: 0, items: [] };
  const upstream = ["price", "dex", "whales", "funding", "derivatives", "sentiment"];
  const okUp = upstream.filter((n) => values[n] !== null && values[n] !== undefined);
  const pairs = Array.isArray(values.dex?.pairs) ? values.dex.pairs : [];
  const liquidity = pairs.length ? Math.round(pairs.reduce((s, p) => s + (Number(p.liquidity_usd) || 0), 0)) : null;
  const flags = [];
  if (liquidity !== null && liquidity < 50_000) flags.push("low DEX liquidity (< $50k across returned pairs)");
  const fr = Number(values.funding?.funding_rate_pct);
  if (Number.isFinite(fr) && Math.abs(fr) > 0.05) flags.push("elevated perpetual funding rate");
  const body = { fetchedAt: new Date().toISOString(), token, symbol: sym, chain: chain || null,
    price: values.price, dex: values.dex, dex_liquidity_usd_top_pairs: liquidity, whales: values.whales, funding: values.funding,
    derivatives: values.derivatives, sentiment: values.sentiment, news, risk_flags: flags,
    source_status: statusOf(upstream, okUp, errors), sources_ok: okUp, partial: okUp.length < upstream.length, errors };
  if (okUp.length < 3) return [502, { error: "upstream_unavailable", detail: "fewer than 3 token sources answered", ...body }];
  return [200, body];
}

const HOURS_DAY_RU = { def: 24, min: 1, max: 168 };
export function ruBriefInputError(q) {
  if (q.hours !== undefined && q.hours !== "" && parseNumParam(q.hours, HOURS_DAY_RU) === null) return "hours must be a number (1-168, default 24)";
  return null;
}

const defaultRu = { keyRate: getKeyRate, fx: getFx, index: getIndex, movers: getMovers, fuel: getFuel };

function settleWithinRu(p, ms = 8000) {
  let timer;
  return Promise.race([p, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("rosstat timeout")), ms); timer.unref?.(); })])
    .finally(() => clearTimeout(timer));
}

/**
 * -> [status, body]. Parts: keyRate (CBR), fx (CBR USD/EUR/CNY), moexIndex (IMOEX, RTSI), moexMovers, fuel (Rosstat, optional),
 * news (Russia-related translated MarketTwits, never fails). 200 if at least 2 upstream parts succeed, else 502.
 */
export async function ruBrief(q, readNews = () => [], fns = {}) {
  const f = { ...defaultRu, ...fns };
  const hours = parseNumParam(q.hours, HOURS_DAY_RU) ?? HOURS_DAY_RU.def;
  const { values, errors } = await settleAll({
    keyRate: () => f.keyRate({ months: 12 }),
    fx: () => f.fx({ codes: ["USD", "EUR", "CNY"] }),
    moexIndex: () => f.index(["IMOEX", "RTSI"]),
    moexMovers: () => f.movers({ limit: 5, minValue: 5e6 }),
    fuel: () => settleWithinRu(f.fuel({ weeks: 1 })),
    news: () => {
      let items = [];
      try { items = readNews() || []; } catch { items = []; }
      const c = countryNews(items, "RU", hours, "all");
      return { hours, count: c.count, high_count: c.high_count, top_topics: c.top_topics, items: c.latest };
    },
  });
  const upstream = ["keyRate", "fx", "moexIndex", "moexMovers", "fuel"];
  const okUp = upstream.filter((n) => values[n] !== null && values[n] !== undefined);
  const names = [...upstream, "news"];
  const ok = names.filter((n) => values[n] !== null && values[n] !== undefined);
  const body = { fetchedAt: new Date().toISOString(), hours,
    key_rate: values.keyRate, fx: values.fx, moex_index: values.moexIndex, moex_movers: values.moexMovers, fuel: values.fuel, news: values.news,
    sources: { key_rate: "Bank of Russia (cbr.ru)", fx: "Bank of Russia official rates (cbr.ru)", moex: "Moscow Exchange ISS (delayed ~15 min)",
      fuel: "Rosstat weekly average fuel prices", news: "MarketTwits (t.me/markettwits), translated to English" },
    source_status: statusOf(names, ok, errors), sources_ok: ok, partial: okUp.length < upstream.length, errors };
  if (okUp.length < 2) return [502, { error: "upstream_unavailable", detail: "fewer than 2 Russian-market sources answered", ...body }];
  return [200, body];
}
