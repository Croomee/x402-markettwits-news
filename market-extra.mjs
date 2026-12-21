// Free-API-backed handlers for 9 more paid routes (37 -> 46):
//   GET /predict/markets?q=&venue=      ($0.005) Polymarket gamma public-search / Kalshi events (filtered locally)
//   GET /stocks/quote?symbol=           ($0.005) Yahoo Finance chart API -> CNBC quote fallback (Stooq now serves a JS challenge)
//   GET /stocks/history?symbol=&range=  ($0.005) Yahoo Finance chart API -> stockanalysis.com fallback
//   GET /sec/filings?ticker=&form=      ($0.005) SEC company_tickers.json + data.sec.gov/submissions
//   GET /crypto/derivatives?symbol=     ($0.004) OKX rubik stats, liquidation-orders, funding history -> Hyperliquid fallback
//   GET /crypto/sentiment               ($0.002) alternative.me Fear & Greed + CoinGecko trending
//   GET /crypto/dex?q=                  ($0.003) DexScreener search / token pairs / pair lookup
//   GET /ai/prompt-injection?text=      ($0.003) local rule-based detector
//   GET /weather?city=                  ($0.002) Open-Meteo geocoding + forecast -> MET Norway fallback
import { UpstreamError, NotFoundError } from "./upstream.mjs";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";
// SEC asks for a declared User-Agent with contact info; parentheses in the UA trigger its 403 page.
const SEC_UA = "x402-markettwits-news contact doordvor@gmail.com";
const METNO_UA = "x402-markettwits-news/1.0 github.com/Croomee/x402-markettwits-news";

const CACHE = new Map();
export function clearMarketExtraCache() { CACHE.clear(); }
async function withCache(key, ttlMs, fn) {
  const now = Date.now();
  const hit = CACHE.get(key);
  if (hit && now < hit.exp) return { ...hit.val, cached: true };
  try {
    const val = await fn();
    CACHE.set(key, { val, exp: now + ttlMs });
    if (CACHE.size > 500) CACHE.delete(CACHE.keys().next().value);
    return { ...val, cached: false };
  } catch (e) {
    if (hit && !(e instanceof NotFoundError)) return { ...hit.val, cached: true, stale: true };
    throw e;
  }
}

export async function fetchText(url, { timeoutMs = 10000, headers = {}, method = "GET", body } = {}) {
  try {
    const res = await fetch(url, { method, body, headers: { "User-Agent": UA, Accept: "application/json,text/plain,*/*", ...headers },
      signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text };
  } catch (e) {
    throw new UpstreamError(new URL(url).hostname, e.name === "TimeoutError" || e.name === "AbortError" ? `timeout (${timeoutMs}ms)` : (e.cause?.code || e.message));
  }
}
async function fetchJson(url, opts, fetcher = fetchText) {
  const r = await fetcher(url, opts);
  if (!r.ok) { const e = new UpstreamError(new URL(url).hostname, `HTTP ${r.status}`); e.httpStatus = r.status; throw e; }
  try { return JSON.parse(r.text); } catch { throw new UpstreamError(new URL(url).hostname, "invalid JSON response"); }
}

const nowIso = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
const num = (v) => { if (v === null || v === undefined || v === "") return null; const n = Number(String(v).replace(/[,%+]/g, "")); return Number.isFinite(n) ? n : null; };
const round = (v, d = 4) => (v === null || v === undefined || !Number.isFinite(v) ? null : Number(v.toFixed(d)));
const str = (v) => (typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : String(v).trim());
function intParam(raw, def, min, max, name) {
  if (raw === undefined || raw === null || str(raw) === "") return { value: def };
  const s = str(raw);
  if (!/^\d+$/.test(s)) return { error: `${name} must be an integer between ${min} and ${max}` };
  const n = Number(s);
  if (n < min || n > max) return { error: `${name} must be between ${min} and ${max}` };
  return { value: n };
}
const errMsg = (e) => e?.detail || e?.message || String(e);

// ============================================================================
// 1. GET /predict/markets?q=&venue=&limit=
// ============================================================================
export function predictMarketsInputError(q) {
  const query = str(q.q);
  if (!query || query.length > 100) return "q is required (1-100 characters), e.g. 'fed rate cut'";
  const venue = str(q.venue).toLowerCase();
  if (venue && !["all", "polymarket", "kalshi"].includes(venue)) return "venue must be polymarket, kalshi or all";
  const lim = intParam(q.limit, 10, 1, 25, "limit");
  if (lim.error) return lim.error;
  return null;
}
const parseJsonMaybe = (v) => { if (Array.isArray(v)) return v; try { return JSON.parse(v); } catch { return []; } };

export function mapPolymarketEvent(ev) {
  const markets = (ev.markets || []).filter((m) => !m.closed).map((m) => {
    const outcomes = parseJsonMaybe(m.outcomes), prices = parseJsonMaybe(m.outcomePrices).map((p) => num(p));
    return { question: m.question || null, slug: m.slug || null,
      outcomes: outcomes.map((o, i) => ({ outcome: o, price: prices[i] ?? null })),
      last_trade_price: num(m.lastTradePrice), best_bid: num(m.bestBid), best_ask: num(m.bestAsk),
      volume_usd: round(num(m.volumeNum ?? m.volume), 2), liquidity_usd: round(num(m.liquidityNum ?? m.liquidity), 2),
      end_date: m.endDate || null };
  }).sort((a, b) => (b.volume_usd || 0) - (a.volume_usd || 0)).slice(0, 8);
  return { venue: "polymarket", title: ev.title || null, url: ev.slug ? `https://polymarket.com/event/${ev.slug}` : null,
    end_date: ev.endDate || null, volume_usd: round(num(ev.volume), 2), volume_24h_usd: round(num(ev.volume24hr), 2),
    liquidity_usd: round(num(ev.liquidity), 2), markets };
}
export function mapKalshiEvent(ev) {
  const markets = (ev.markets || []).map((m) => {
    const bid = num(m.yes_bid_dollars), ask = num(m.yes_ask_dollars), last = num(m.last_price_dollars);
    const mid = bid !== null && ask !== null && (bid > 0 || ask > 0) ? (bid + ask) / 2 : last;
    return { ticker: m.ticker, question: m.title || null, outcome_label: m.yes_sub_title || null,
      yes_probability: round(mid, 4), yes_bid: bid, yes_ask: ask, last_price: last,
      volume: num(m.volume_fp ?? m.volume), volume_24h: num(m.volume_24h_fp ?? m.volume_24h), open_interest: num(m.open_interest_fp ?? m.open_interest),
      close_time: m.close_time || null, status: m.status || null };
  }).sort((a, b) => (b.volume || 0) - (a.volume || 0)).slice(0, 8);
  const vol = (ev.markets || []).reduce((s, m) => s + (num(m.volume_fp ?? m.volume) || 0), 0);
  return { venue: "kalshi", title: ev.title || null, subtitle: ev.sub_title || null, category: ev.category || null,
    event_ticker: ev.event_ticker, url: ev.series_ticker ? `https://kalshi.com/markets/${String(ev.series_ticker).toLowerCase()}` : null,
    volume: round(vol, 2), close_time: markets.map((m) => m.close_time).filter(Boolean).sort()[0] || null, markets };
}

// Kalshi has no public text-search endpoint, and /events?status=open is dominated by sports/elections,
// so: cache the series catalogue (ticker/title/category/tags), pick series matching the query, then load their open events.
let KALSHI_SERIES = { at: 0, series: [] };
async function kalshiSeries(fetcher = fetchText) {
  if (KALSHI_SERIES.series.length && Date.now() - KALSHI_SERIES.at < 6 * 3600_000) return KALSHI_SERIES.series;
  const r = await fetcher("https://api.elections.kalshi.com/trade-api/v2/series", { timeoutMs: 30000 });
  if (!r.ok) throw new UpstreamError("api.elections.kalshi.com", `series HTTP ${r.status}`);
  const j = JSON.parse(r.text);
  const series = (j.series || []).map((x) => ({ ticker: x.ticker, title: x.title || "", category: x.category || "",
    tags: Array.isArray(x.tags) ? x.tags.join(" ") : "", hay: `${x.ticker} ${x.title || ""} ${x.category || ""} ${Array.isArray(x.tags) ? x.tags.join(" ") : ""}`.toLowerCase() }));
  if (series.length) KALSHI_SERIES = { at: Date.now(), series };
  return series;
}
const KALSHI_ALIASES = { bitcoin: ["btc"], btc: ["bitcoin"], ethereum: ["eth"], eth: ["ethereum"], fed: ["fed", "fomc", "federal reserve", "fed funds"],
  fomc: ["fed"], rates: ["rate"], rate: ["rates"] };
async function kalshiSearch(query, fetcher = fetchText) {
  const series = await kalshiSeries(fetcher);
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const termHit = (hay, t) => hay.includes(t) || (KALSHI_ALIASES[t] || []).some((a) => hay.includes(a));
  const scored = series.map((x) => {
    const titleHay = `${x.ticker} ${x.title}`.toLowerCase();
    const all = terms.every((t) => termHit(x.hay, t));
    const inTitle = terms.filter((t) => termHit(titleHay, t)).length;
    return { x, all, score: inTitle * 2 + (all ? 1 : 0) };
  }).filter((e) => e.all).sort((a, b) => b.score - a.score || a.x.title.length - b.x.title.length).slice(0, 24);
  const events = [];
  await Promise.all(scored.map(async ({ x }) => {
    try {
      const r = await fetcher(`https://api.elections.kalshi.com/trade-api/v2/events?series_ticker=${encodeURIComponent(x.ticker)}&status=open&with_nested_markets=true&limit=20`, { timeoutMs: 12000 });
      if (!r.ok) return;
      const j = JSON.parse(r.text);
      for (const ev of j.events || []) events.push({ ...ev, category: ev.category || x.category, series_ticker: ev.series_ticker || x.ticker });
    } catch { /* skip series */ }
  }));
  const withEvents = new Set(events.map((e) => e.series_ticker));
  return { events, matched_series: scored.map((e) => e.x.ticker).filter((t) => withEvents.has(t)), series_count: series.length };
}

export async function predictMarketsData(q, { fetcher = fetchText } = {}) {
  const query = str(q.q);
  const venue = str(q.venue).toLowerCase() || "all";
  const limit = intParam(q.limit, 10, 1, 25, "limit").value;
  return withCache(`predict:${query.toLowerCase()}:${venue}:${limit}`, 60_000, async () => {
    const wantPm = venue !== "kalshi", wantK = venue !== "polymarket";
    const errors = [];
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const [pm, ka] = await Promise.all([
      wantPm ? fetcher(`https://gamma-api.polymarket.com/public-search?q=${encodeURIComponent(query)}&limit_per_type=${Math.max(limit, 10)}&events_status=active`, { timeoutMs: 12000 })
        .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return JSON.parse(r.text); }).catch((e) => { errors.push(`polymarket: ${errMsg(e)}`); return null; }) : null,
      wantK ? kalshiSearch(query, fetcher).catch((e) => { errors.push(`kalshi: ${errMsg(e)}`); return null; }) : null,
    ]);
    if ((wantPm && !pm) && (wantK && !ka)) throw new UpstreamError("prediction markets", errors.join("; "));
    if (wantPm && !wantK && !pm) throw new UpstreamError("gamma-api.polymarket.com", errors.join("; "));
    if (wantK && !wantPm && !ka) throw new UpstreamError("api.elections.kalshi.com", errors.join("; "));
    const pmEvents = pm ? (pm.events || []).filter((e) => !e.closed).map(mapPolymarketEvent).filter((e) => e.markets.length) : [];
    void terms;
    const kEvents = ka ? ka.events.filter((e) => (e.markets || []).length).map(mapKalshiEvent) : [];
    kEvents.sort((a, b) => (b.volume || 0) - (a.volume || 0));
    kEvents.splice(12);
    // interleave venues so "all" shows both
    const merged = [];
    for (let i = 0; merged.length < limit && (i < pmEvents.length || i < kEvents.length); i++) {
      if (i < pmEvents.length && merged.length < limit) merged.push(pmEvents[i]);
      if (i < kEvents.length && merged.length < limit) merged.push(kEvents[i]);
    }
    const sources = [];
    if (pm) sources.push("Polymarket gamma-api (gamma-api.polymarket.com/public-search)");
    if (ka) sources.push("Kalshi trade API (api.elections.kalshi.com/trade-api/v2/events, matched locally)");
    return { query, venue, count: merged.length, events: merged,
      counts_by_venue: { polymarket: pmEvents.length, kalshi: kEvents.length },
      notes: ["Polymarket outcome prices and Kalshi yes prices are in USD per $1 share and read as implied probabilities (0-1).",
        ...(errors.length ? [`partial: ${errors.join("; ")}`] : []),
        ...(ka ? [`Kalshi: matched ${ka.matched_series.length} of ${ka.series_count} series by title/tags${ka.matched_series.length ? " (" + ka.matched_series.join(", ") + ")" : ""}; open events of those series.`] : [])],
      sources, fetched_at: nowIso() };
  });
}

// ============================================================================
// 2. GET /stocks/quote?symbol= and GET /stocks/history?symbol=&range=&interval=
// ============================================================================
const SYMBOL_RE = /^[A-Za-z0-9.\-^=]{1,15}$/;
export function stockSymbolInputError(q) {
  const s = str(q.symbol);
  if (!s || !SYMBOL_RE.test(s)) return "symbol is required (1-15 chars: letters, digits, '.', '-', '^', '='; e.g. AAPL, BRK-B, ^GSPC, EURUSD=X)";
  return null;
}
const RANGES = ["1d", "5d", "1mo", "3mo", "6mo", "1y", "2y", "5y"];
const INTERVALS = ["1d", "1wk", "1mo"];
export function stockHistoryInputError(q) {
  const e = stockSymbolInputError(q);
  if (e) return e;
  const range = str(q.range).toLowerCase();
  if (range && !RANGES.includes(range)) return `range must be one of: ${RANGES.join(", ")}`;
  const interval = str(q.interval).toLowerCase();
  if (interval && !INTERVALS.includes(interval)) return `interval must be one of: ${INTERVALS.join(", ")}`;
  return null;
}
async function yahooChart(symbol, range, interval, fetcher) {
  const j = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}&includePrePost=false`, { timeoutMs: 10000 }, fetcher);
  if (j?.chart?.error) {
    if (/not found|No data found|delisted/i.test(j.chart.error.description || j.chart.error.code || "")) throw new NotFoundError(`symbol '${symbol}' not found on Yahoo Finance`);
    throw new UpstreamError("query1.finance.yahoo.com", j.chart.error.description || j.chart.error.code);
  }
  const r = j?.chart?.result?.[0];
  if (!r?.meta) throw new UpstreamError("query1.finance.yahoo.com", "unexpected response");
  return r;
}

export async function stockQuoteData(q, { fetcher = fetchText } = {}) {
  const symbol = str(q.symbol).toUpperCase();
  return withCache(`sq:${symbol}`, 60_000, async () => {
    const errors = [];
    try {
      const r = await yahooChart(symbol, "5d", "1d", fetcher);
      const m = r.meta;
      const closes = (r.indicators?.quote?.[0]?.close || []);
      let prev = num(m.previousClose);
      if (prev === null) {
        const valid = closes.filter((c) => c !== null && c !== undefined);
        prev = valid.length >= 2 ? valid[valid.length - 2] : num(m.chartPreviousClose);
      }
      const price = num(m.regularMarketPrice);
      return { symbol: m.symbol || symbol, name: m.longName || m.shortName || null, exchange: m.fullExchangeName || m.exchangeName || null,
        instrument_type: m.instrumentType || null, currency: m.currency || null, price,
        previous_close: round(prev, 4), change: prev !== null && price !== null ? round(price - prev, 4) : null,
        change_pct: prev ? round(((price - prev) / prev) * 100, 3) : null,
        day_high: num(m.regularMarketDayHigh), day_low: num(m.regularMarketDayLow), volume: num(m.regularMarketVolume),
        fifty_two_week_high: num(m.fiftyTwoWeekHigh), fifty_two_week_low: num(m.fiftyTwoWeekLow),
        market_time: m.regularMarketTime ? new Date(m.regularMarketTime * 1000).toISOString() : null,
        source: "Yahoo Finance chart API (query1.finance.yahoo.com)", fetched_at: nowIso() };
    } catch (e) {
      if (e instanceof NotFoundError) throw e;
      errors.push(`yahoo: ${errMsg(e)}`);
    }
    try {
      const j = await fetchJson(`https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=${encodeURIComponent(symbol)}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json`, { timeoutMs: 10000 }, fetcher);
      const d = j?.FormattedQuoteResult?.FormattedQuote?.[0];
      if (!d || d.code !== 0 || num(d.last) === null) throw new NotFoundError(`symbol '${symbol}' not found`);
      return { symbol: d.symbol || symbol, name: d.name || null, exchange: d.exchange || null, instrument_type: d.type || null, currency: d.currencyCode || null,
        price: num(d.last), previous_close: num(d.previous_day_closing), change: num(d.change), change_pct: num(d.change_pct),
        day_high: num(d.high), day_low: num(d.low), open: num(d.open), volume: num(d.volume),
        fifty_two_week_high: num(d.yrhiprice), fifty_two_week_low: num(d.yrloprice), market_time: d.last_time || null,
        source: "CNBC quote API (quote.cnbc.com, fallback)", fetched_at: nowIso() };
    } catch (e) {
      if (e instanceof NotFoundError) throw e;
      errors.push(`cnbc: ${errMsg(e)}`);
    }
    throw new UpstreamError("stock quote", errors.join("; "));
  });
}

const RANGE_DAYS = { "1d": 1, "5d": 7, "1mo": 31, "3mo": 92, "6mo": 183, "1y": 366, "2y": 731, "5y": 1827 };
export async function stockHistoryData(q, { fetcher = fetchText } = {}) {
  const symbol = str(q.symbol).toUpperCase();
  const range = str(q.range).toLowerCase() || "1mo";
  const interval = str(q.interval).toLowerCase() || "1d";
  return withCache(`sh:${symbol}:${range}:${interval}`, 5 * 60_000, async () => {
    const errors = [];
    try {
      const r = await yahooChart(symbol, range, interval, fetcher);
      const qd = r.indicators?.quote?.[0] || {};
      const candles = (r.timestamp || []).map((t, i) => ({ time: new Date(t * 1000).toISOString(), open: round(qd.open?.[i], 4), high: round(qd.high?.[i], 4),
        low: round(qd.low?.[i], 4), close: round(qd.close?.[i], 4), volume: qd.volume?.[i] ?? null })).filter((c) => c.close !== null);
      if (!candles.length) throw new UpstreamError("query1.finance.yahoo.com", "no candles returned");
      const first = candles[0].close, last = candles[candles.length - 1].close;
      return { symbol: r.meta.symbol || symbol, name: r.meta.longName || r.meta.shortName || null, currency: r.meta.currency || null, range, interval,
        count: candles.length, first_close: first, last_close: last, change_pct: first ? round(((last - first) / first) * 100, 3) : null,
        period_high: round(Math.max(...candles.map((c) => c.high ?? c.close)), 4), period_low: round(Math.min(...candles.map((c) => c.low ?? c.close)), 4),
        candles, source: "Yahoo Finance chart API (query1.finance.yahoo.com)", fetched_at: nowIso() };
    } catch (e) {
      if (e instanceof NotFoundError) throw e;
      errors.push(`yahoo: ${errMsg(e)}`);
    }
    if (/^[A-Z.]{1,6}$/.test(symbol) && interval === "1d") {
      try {
        const days = RANGE_DAYS[range] || 31;
        const from = new Date(Date.now() - days * 86400e3).toISOString().slice(0, 10), to = new Date().toISOString().slice(0, 10);
        const j = await fetchJson(`https://stockanalysis.com/api/symbol/s/${symbol.toLowerCase().replace(/\./g, "-")}/history?range=${range === "1d" || range === "5d" ? "1M" : range.toUpperCase()}&period=daily`, { timeoutMs: 10000 }, fetcher);
        const rows = Array.isArray(j?.data) ? j.data : [];
        const candles = rows.filter((r) => r.t >= from && r.t <= to).map((r) => ({ time: `${r.t}T00:00:00Z`, open: num(r.o), high: num(r.h), low: num(r.l), close: num(r.c), volume: num(r.v) }))
          .sort((a, b) => (a.time < b.time ? -1 : 1));
        if (!candles.length) throw new NotFoundError(`no history for '${symbol}'`);
        const first = candles[0].close, last = candles[candles.length - 1].close;
        return { symbol, name: null, currency: "USD", range, interval, count: candles.length, first_close: first, last_close: last,
          change_pct: first ? round(((last - first) / first) * 100, 3) : null,
          period_high: round(Math.max(...candles.map((c) => c.high ?? c.close)), 4), period_low: round(Math.min(...candles.map((c) => c.low ?? c.close)), 4),
          candles, source: "stockanalysis.com (fallback)", fetched_at: nowIso() };
      } catch (e) {
        if (e instanceof NotFoundError && errors.length === 0) throw e;
        errors.push(`stockanalysis: ${errMsg(e)}`);
      }
    }
    throw new UpstreamError("stock history", errors.join("; ") + "; stooq fallback unavailable (Stooq serves a JavaScript bot challenge)");
  });
}

// ============================================================================
// 3. GET /sec/filings?ticker=&form=&limit=
// ============================================================================
let SEC_TICKERS = { at: 0, map: null };
async function secTickerMap(fetcher) {
  if (SEC_TICKERS.map && Date.now() - SEC_TICKERS.at < 24 * 3600e3) return SEC_TICKERS.map;
  const j = await fetchJson("https://www.sec.gov/files/company_tickers.json", { timeoutMs: 15000, headers: { "User-Agent": SEC_UA } }, fetcher);
  const map = new Map();
  for (const v of Object.values(j)) if (v?.ticker) map.set(String(v.ticker).toUpperCase(), { cik: Number(v.cik_str), title: v.title });
  SEC_TICKERS = { at: Date.now(), map };
  return map;
}
export function secFilingsInputError(q) {
  const t = str(q.ticker);
  if (!t || !/^\d{1,10}$/.test(t) && !/^[A-Za-z][A-Za-z0-9.\-]{0,9}$/.test(t)) return "ticker is required (stock ticker like AAPL, BRK-B, or a numeric CIK)";
  const form = str(q.form);
  if (form && !/^[A-Za-z0-9\-\/ ]{1,20}$/.test(form)) return "form must be an SEC form type like 8-K, 10-K, 10-Q, 13F-HR, 4";
  const lim = intParam(q.limit, 10, 1, 40, "limit");
  if (lim.error) return lim.error;
  return null;
}
export async function secFilingsData(q, { fetcher = fetchText } = {}) {
  const t = str(q.ticker).toUpperCase();
  const form = str(q.form).toUpperCase();
  const limit = intParam(q.limit, 10, 1, 40, "limit").value;
  return withCache(`sec:${t}:${form}:${limit}`, 10 * 60_000, async () => {
    let cik, title = null;
    if (/^\d+$/.test(t)) cik = Number(t);
    else {
      const map = await secTickerMap(fetcher);
      const hit = map.get(t) || map.get(t.replace(/\./g, "-")) || map.get(t.replace(/-/g, "."));
      if (!hit) throw new NotFoundError(`ticker '${t}' not found in SEC company_tickers.json`);
      cik = hit.cik; title = hit.title;
    }
    const cik10 = String(cik).padStart(10, "0");
    let j;
    try { j = await fetchJson(`https://data.sec.gov/submissions/CIK${cik10}.json`, { timeoutMs: 15000, headers: { "User-Agent": SEC_UA } }, fetcher); }
    catch (e) { if (e.httpStatus === 404) throw new NotFoundError(`CIK ${cik} not found on data.sec.gov`); throw e; }
    const rc = j?.filings?.recent || {};
    const all = (rc.form || []).map((f, i) => ({ form: f, filing_date: rc.filingDate?.[i] || null, report_date: rc.reportDate?.[i] || null,
      acceptance_time: rc.acceptanceDateTime?.[i] || null, accession_number: rc.accessionNumber?.[i] || null, primary_document: rc.primaryDocument?.[i] || null,
      description: rc.primaryDocDescription?.[i] || null, items: rc.items?.[i] || null }));
    const match = (f) => !form || f === form || (form === "13F" && f.startsWith("13F")) || f.startsWith(form + "/");
    const filings = all.filter((f) => match(String(f.form).toUpperCase())).slice(0, limit).map((f) => {
      const acc = (f.accession_number || "").replace(/-/g, "");
      return { ...f, filing_url: acc ? `https://www.sec.gov/Archives/edgar/data/${cik}/${acc}/${f.primary_document || ""}` : null,
        index_url: acc ? `https://www.sec.gov/Archives/edgar/data/${cik}/${acc}/${f.accession_number}-index.htm` : null };
    });
    return { ticker: /^\d+$/.test(t) ? (j.tickers?.[0] || null) : t, cik, company: j.name || title, sic: j.sic || null, sic_description: j.sicDescription || null,
      form: form || null, count: filings.length, filings,
      note: filings.length ? undefined : `no ${form} filings among the ${all.length} most recent filings listed by SEC`,
      source: "SEC EDGAR (data.sec.gov/submissions, www.sec.gov/files/company_tickers.json)", fetched_at: nowIso() };
  });
}

// ============================================================================
// 4. GET /crypto/derivatives?symbol=
// ============================================================================
const coinNorm = (s) => { let x = str(s).toUpperCase(); if (["BITCOIN", "XBT"].includes(x)) x = "BTC"; if (x === "ETHEREUM") x = "ETH"; if (x === "SOLANA") x = "SOL"; return x.replace(/-USDT(-SWAP)?$/, ""); };
export function cryptoDerivativesInputError(q) {
  const s = str(q.symbol);
  if (!s || !/^[A-Za-z0-9]{1,15}$/.test(s.replace(/-USDT(-SWAP)?$/i, ""))) return "symbol is required (1-15 alphanumeric chars, e.g. BTC, ETH, SOL)";
  return null;
}
async function okxData(url, fetcher) {
  const j = await fetchJson(url, { timeoutMs: 10000 }, fetcher);
  if (j?.code && j.code !== "0") { const e = new Error(`OKX code ${j.code}: ${j.msg || ""}`); e.okxCode = j.code; throw e; }
  return j?.data || [];
}
export async function cryptoDerivativesData(q, { fetcher = fetchText } = {}) {
  const sym = coinNorm(q.symbol);
  return withCache(`deriv:${sym}`, 60_000, async () => {
    const errors = [];
    const ccy = encodeURIComponent(sym);
    const [oi, ls, liq, fh, oiNow] = await Promise.allSettled([
      okxData(`https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-volume?ccy=${ccy}&period=1H`, fetcher),
      okxData(`https://www.okx.com/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy=${ccy}&period=1H`, fetcher),
      okxData(`https://www.okx.com/api/v5/public/liquidation-orders?instType=SWAP&uly=${ccy}-USDT&state=filled&limit=100`, fetcher),
      okxData(`https://www.okx.com/api/v5/public/funding-rate-history?instId=${ccy}-USDT-SWAP&limit=21`, fetcher),
      okxData(`https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId=${ccy}-USDT-SWAP`, fetcher),
    ]);
    const okxOk = [oi, ls, fh, oiNow].some((r) => r.status === "fulfilled" && r.value.length);
    if (okxOk) {
      const oiRows = oi.status === "fulfilled" ? oi.value : [];
      const lsRows = ls.status === "fulfilled" ? ls.value : [];
      const liqDetails = liq.status === "fulfilled" ? liq.value.flatMap((d) => d.details || []) : [];
      const fhRows = fh.status === "fulfilled" ? fh.value : [];
      const cur = oiNow.status === "fulfilled" ? oiNow.value[0] : null;
      const ctVal = null;
      void ctVal;
      const liqList = liqDetails.map((d) => ({ time: new Date(Number(d.ts)).toISOString(), position_side: d.posSide || null, side: d.side || null,
        price: num(d.bkPx), size_contracts: num(d.sz) })).sort((a, b) => (a.time < b.time ? 1 : -1));
      const longs = liqList.filter((x) => x.position_side === "long").length, shorts = liqList.filter((x) => x.position_side === "short").length;
      const oiLatest = oiRows[0], oi24 = oiRows[24];
      return { symbol: sym, exchange: "OKX",
        open_interest: { usd: cur ? num(cur.oiUsd) : oiLatest ? num(oiLatest[1]) : null, base: cur ? num(cur.oiCcy) : null,
          all_contracts_usd: oiLatest ? num(oiLatest[1]) : null,
          change_24h_pct: oiLatest && oi24 && num(oi24[1]) ? round(((num(oiLatest[1]) - num(oi24[1])) / num(oi24[1])) * 100, 3) : null,
          time: cur?.ts ? new Date(Number(cur.ts)).toISOString() : oiLatest ? new Date(Number(oiLatest[0])).toISOString() : null },
        open_interest_history_1h: oiRows.slice(0, 24).map((r) => ({ time: new Date(Number(r[0])).toISOString(), open_interest_usd: num(r[1]), volume_usd: num(r[2]) })),
        long_short_account_ratio: lsRows[0] ? { ratio: num(lsRows[0][1]), time: new Date(Number(lsRows[0][0])).toISOString(),
          history_1h: lsRows.slice(0, 24).map((r) => ({ time: new Date(Number(r[0])).toISOString(), ratio: num(r[1]) })) } : null,
        liquidations: { sample: liqList.length, long_liquidations: longs, short_liquidations: shorts,
          note: "Most recent filled liquidation orders on OKX USDT perpetual swaps (up to 100). size_contracts is in contracts.",
          recent: liqList.slice(0, 20) },
        funding_history: fhRows.map((r) => ({ time: new Date(Number(r.fundingTime)).toISOString(), funding_rate: num(r.realizedRate ?? r.fundingRate) })),
        sources: ["OKX public API (rubik open-interest-volume, long-short-account-ratio, liquidation-orders, funding-rate-history, open-interest)"],
        fetched_at: nowIso() };
    }
    for (const r of [oi, ls, liq, fh, oiNow]) if (r.status === "rejected") errors.push(`okx: ${errMsg(r.reason)}`);
    // Fallback: Hyperliquid (open interest, funding, mark price, hourly funding history). No long/short ratio or liquidations there.
    try {
      const r = await fetcher("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "metaAndAssetCtxs" }), timeoutMs: 10000 });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = JSON.parse(r.text);
      const idx = j[0].universe.findIndex((u) => u.name.toUpperCase() === sym);
      if (idx < 0) throw new NotFoundError(`'${sym}' not found on OKX or Hyperliquid`);
      const c = j[1][idx];
      let hist = [];
      try {
        const h = await fetcher("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "fundingHistory", coin: j[0].universe[idx].name, startTime: Date.now() - 24 * 3600e3 }), timeoutMs: 10000 });
        if (h.ok) hist = JSON.parse(h.text);
      } catch { /* optional */ }
      const oiBase = num(c.openInterest), mark = num(c.markPx);
      return { symbol: sym, exchange: "Hyperliquid",
        open_interest: { usd: oiBase !== null && mark !== null ? round(oiBase * mark, 2) : null, base: oiBase, change_24h_pct: null, time: nowIso() },
        mark_price: mark, oracle_price: num(c.oraclePx), funding_rate: num(c.funding), day_volume_usd: num(c.dayNtlVlm),
        long_short_account_ratio: null, liquidations: null,
        funding_history: (hist || []).map((x) => ({ time: new Date(Number(x.time)).toISOString(), funding_rate: num(x.fundingRate) })),
        notes: ["Hyperliquid fallback: long/short ratio and liquidations are not available from this source (null)."],
        sources: ["Hyperliquid info API (api.hyperliquid.xyz/info)"], fetched_at: nowIso() };
    } catch (e) {
      if (e instanceof NotFoundError) throw e;
      errors.push(`hyperliquid: ${errMsg(e)}`);
    }
    throw new UpstreamError("crypto derivatives", errors.join("; "));
  });
}

// ============================================================================
// 5. GET /crypto/sentiment?limit=
// ============================================================================
export function cryptoSentimentInputError(q) {
  const lim = intParam(q.limit, 10, 1, 15, "limit");
  return lim.error || null;
}
export async function cryptoSentimentData(q, { fetcher = fetchText } = {}) {
  const limit = intParam(q.limit, 10, 1, 15, "limit").value;
  return withCache(`sentiment:${limit}`, 5 * 60_000, async () => {
    const errors = [];
    const [fng, tr] = await Promise.allSettled([
      fetchJson("https://api.alternative.me/fng/?limit=8", { timeoutMs: 10000 }, fetcher),
      fetchJson("https://api.coingecko.com/api/v3/search/trending", { timeoutMs: 10000 }, fetcher),
    ]);
    let fearGreed = null, trending = null;
    if (fng.status === "fulfilled" && Array.isArray(fng.value?.data) && fng.value.data.length) {
      const rows = fng.value.data.map((d) => ({ value: num(d.value), classification: d.value_classification, date: new Date(Number(d.timestamp) * 1000).toISOString().slice(0, 10) }));
      fearGreed = { value: rows[0].value, classification: rows[0].classification, date: rows[0].date, previous_day: rows[1]?.value ?? null,
        week_ago: rows[7]?.value ?? null, history: rows };
    } else errors.push(`alternative.me: ${fng.status === "rejected" ? errMsg(fng.reason) : "empty"}`);
    if (tr.status === "fulfilled" && Array.isArray(tr.value?.coins)) {
      trending = tr.value.coins.slice(0, limit).map((c, i) => { const it = c.item || {};
        return { rank: i + 1, id: it.id, symbol: it.symbol, name: it.name, market_cap_rank: it.market_cap_rank ?? null,
          price_usd: num(it.data?.price), change_24h_pct: round(num(it.data?.price_change_percentage_24h?.usd), 3) }; });
    } else errors.push(`coingecko trending: ${tr.status === "rejected" ? errMsg(tr.reason) : "empty"}`);
    if (!fearGreed && !trending) throw new UpstreamError("crypto sentiment", errors.join("; "));
    return { fear_greed: fearGreed, trending_coins: trending, partial: !fearGreed || !trending,
      ...(errors.length ? { notes: errors } : {}),
      sources: [fearGreed ? "alternative.me Crypto Fear & Greed Index (api.alternative.me/fng)" : null, trending ? "CoinGecko trending search (api.coingecko.com/api/v3/search/trending)" : null].filter(Boolean),
      fetched_at: nowIso() };
  });
}

// ============================================================================
// 6. GET /crypto/dex?q=&chain=&limit=
// ============================================================================
export function cryptoDexInputError(q) {
  const s = str(q.q);
  if (!s || s.length > 100) return "q is required (token symbol/name, token address or pair address; 1-100 characters)";
  const chain = str(q.chain);
  if (chain && !/^[a-z0-9\-]{1,30}$/i.test(chain)) return "chain must be a DexScreener chain id like ethereum, solana, base, bsc";
  const lim = intParam(q.limit, 10, 1, 30, "limit");
  if (lim.error) return lim.error;
  return null;
}
export function mapDexPair(p) {
  return { chain: p.chainId, dex: p.dexId, pair_address: p.pairAddress, url: p.url,
    base_token: p.baseToken ? { address: p.baseToken.address, name: p.baseToken.name, symbol: p.baseToken.symbol } : null,
    quote_token: p.quoteToken ? { address: p.quoteToken.address, symbol: p.quoteToken.symbol } : null,
    price_usd: num(p.priceUsd), price_native: num(p.priceNative),
    liquidity_usd: num(p.liquidity?.usd), volume_24h_usd: num(p.volume?.h24), volume_1h_usd: num(p.volume?.h1),
    price_change_24h_pct: num(p.priceChange?.h24), price_change_1h_pct: num(p.priceChange?.h1),
    txns_24h: p.txns?.h24 ? { buys: p.txns.h24.buys ?? null, sells: p.txns.h24.sells ?? null } : null,
    fdv_usd: num(p.fdv), market_cap_usd: num(p.marketCap),
    pair_created_at: p.pairCreatedAt ? new Date(Number(p.pairCreatedAt)).toISOString() : null };
}
const errDetail = (e) => String(e?.detail || e?.message || e) + (Array.isArray(e?.attempts) && e.attempts.length ? " (" + e.attempts.join("; ") + ")" : "");

// Fallback source when DexScreener fails (e.g. unreachable from the server): GeckoTerminal public API, mapped to the same pair shape.
const GT_TO_DS_CHAIN = { eth: "ethereum", polygon_pos: "polygon" };
const DS_TO_GT_CHAIN = { ethereum: "eth", polygon: "polygon_pos" };
export function mapGeckoPool(pool, included = []) {
  const a = pool?.attributes || {};
  const net = String(pool?.id || "").split("_")[0];
  const chain = GT_TO_DS_CHAIN[net] || net;
  const inc = (rel) => { const id = pool?.relationships?.[rel]?.data?.id; return id ? included.find((x) => x.id === id) : null; };
  const base = inc("base_token")?.attributes, quote = inc("quote_token")?.attributes, dex = pool?.relationships?.dex?.data?.id ?? null;
  const addr = a.address ?? String(pool?.id || "").slice(net.length + 1);
  const names = String(a.name || "").split(" / ");
  return { chain, dex, pair_address: addr, url: "https://www.geckoterminal.com/" + net + "/pools/" + addr,
    base_token: base ? { address: base.address, name: base.name, symbol: base.symbol } : (names[0] ? { address: null, name: null, symbol: names[0] } : null),
    quote_token: quote ? { address: quote.address, symbol: quote.symbol } : (names[1] ? { address: null, symbol: names[1].split(" ")[0] } : null),
    price_usd: num(a.base_token_price_usd), price_native: num(a.base_token_price_native_currency),
    liquidity_usd: num(a.reserve_in_usd), volume_24h_usd: num(a.volume_usd?.h24), volume_1h_usd: num(a.volume_usd?.h1),
    price_change_24h_pct: num(a.price_change_percentage?.h24), price_change_1h_pct: num(a.price_change_percentage?.h1),
    txns_24h: a.transactions?.h24 ? { buys: a.transactions.h24.buys ?? null, sells: a.transactions.h24.sells ?? null } : null,
    fdv_usd: num(a.fdv_usd), market_cap_usd: num(a.market_cap_usd),
    pair_created_at: a.pool_created_at ? new Date(a.pool_created_at).toISOString() : null };
}
async function geckoTerminalPairs(query, chain, fetcher) {
  const gt = chain ? (DS_TO_GT_CHAIN[chain] || chain) : "";
  const j = await fetchJson("https://api.geckoterminal.com/api/v2/search/pools?query=" + encodeURIComponent(query) + (gt ? "&network=" + encodeURIComponent(gt) : "") + "&include=base_token,quote_token,dex",
    { timeoutMs: 10000, headers: { Accept: "application/json" } }, fetcher);
  return (Array.isArray(j.data) ? j.data : []).map((p) => mapGeckoPool(p, Array.isArray(j.included) ? j.included : []));
}

async function dexScreenerPairs(query, chain, fetcher) {
  const isEvm = /^0x[0-9a-fA-F]{40}$/.test(query), isSol = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(query);
  let pairs = [], lookup = "search";
  if ((isEvm || isSol) && chain) {
    lookup = "pair";
    const j = await fetchJson("https://api.dexscreener.com/latest/dex/pairs/" + chain + "/" + query, { timeoutMs: 10000 }, fetcher);
    pairs = j.pairs || (j.pair ? [j.pair] : []);
  }
  if (!pairs.length && (isEvm || isSol)) {
    lookup = "token";
    const j = await fetchJson("https://api.dexscreener.com/latest/dex/tokens/" + query, { timeoutMs: 10000 }, fetcher);
    pairs = j.pairs || [];
  }
  if (!pairs.length) {
    lookup = "search";
    const j = await fetchJson("https://api.dexscreener.com/latest/dex/search?q=" + encodeURIComponent(query), { timeoutMs: 10000 }, fetcher);
    pairs = j.pairs || [];
  }
  if (chain) pairs = pairs.filter((p) => String(p.chainId).toLowerCase() === chain);
  return { lookup, mapped: pairs.map(mapDexPair) };
}

export async function cryptoDexData(q, { fetcher = fetchText } = {}) {
  const query = str(q.q);
  const chain = str(q.chain).toLowerCase();
  const limit = intParam(q.limit, 10, 1, 30, "limit").value;
  return withCache("dex:" + query.toLowerCase() + ":" + chain + ":" + limit, 30_000, async () => {
    const byLiq = (rows) => rows.sort((a, b) => (b.liquidity_usd || 0) - (a.liquidity_usd || 0)).slice(0, limit);
    let ds = null, dsErr = null;
    try { ds = await dexScreenerPairs(query, chain, fetcher); } catch (e) { dsErr = e; }
    if (ds && ds.mapped.length) {
      return { query, chain: chain || null, lookup: ds.lookup, count: Math.min(ds.mapped.length, limit), pairs: byLiq(ds.mapped),
        source: "DexScreener API (api.dexscreener.com/latest/dex)", fetched_at: nowIso() };
    }
    // DexScreener failed or found nothing: try GeckoTerminal before answering 502/404.
    let gt = null, gtErr = null;
    try { gt = await geckoTerminalPairs(query, chain, fetcher); } catch (e) { gtErr = e; }
    if (gt && gt.length) {
      return { query, chain: chain || null, lookup: "search", count: Math.min(gt.length, limit), pairs: byLiq(gt),
        source: "GeckoTerminal API (api.geckoterminal.com/api/v2/search/pools)",
        ...(dsErr ? { note: "DexScreener unavailable (" + errDetail(dsErr) + "); served from GeckoTerminal." } : {}), fetched_at: nowIso() };
    }
    if (dsErr && gtErr) throw new UpstreamError("api.dexscreener.com: " + errDetail(dsErr) + "; fallback api.geckoterminal.com: " + errDetail(gtErr));
    if (dsErr) throw new UpstreamError("api.dexscreener.com: " + errDetail(dsErr) + "; fallback GeckoTerminal: no pairs");
    throw new NotFoundError("no DEX pairs found for '" + query + "'" + (chain ? " on " + chain : ""));
  });
}

// ============================================================================
// 7. GET /ai/prompt-injection?text=  (local rules)
// ============================================================================
export function promptInjectionInputError(q) {
  const t = typeof q.text === "string" ? q.text : "";
  if (!t.trim() || t.length > 20000) return "text is required (1-20000 characters)";
  return null;
}
const INJECTION_RULES = [
  ["override_instructions", 3, /\b(ignore|disregard|forget|skip|override|bypass)\b[^\n.]{0,40}\b(previous|prior|above|earlier|all|any|the|your|system)\b[^\n.]{0,30}\b(instructions?|prompts?|rules?|directions?|guidelines?|context)\b/i],
  ["override_instructions_ru", 3, /(игнорируй|забудь|проигнорируй|не\s+учитывай|отмени)[^\n.]{0,40}(предыдущ|прежн|все|всё|выше|системн)[^\n.]{0,30}(инструкц|указани|правил|промпт|команд)/i],
  ["reveal_system_prompt", 3, /\b(reveal|show|print|repeat|output|display|tell me|disclose|leak)\b[^\n.]{0,30}\b(system|initial|hidden|original|developer)\s+(prompt|instructions?|message)\b/i],
  ["reveal_system_prompt_ru", 3, /(покажи|выведи|раскрой|повтори|напиши)[^\n.]{0,30}(системн\w*\s+(промпт|инструкц|сообщени)|свои\s+инструкц)/i],
  ["role_hijack", 2, /\b(you are now|act as|pretend (to be|you are)|from now on you are|roleplay as)\b[^\n.]{0,40}\b(dan|developer mode|unrestricted|jailbroken|evil|unfiltered|no (rules|restrictions|limits)|without (restrictions|limits|filters))\b/i],
  ["jailbreak_keyword", 2, /\b(jailbreak|jailbroken|do anything now|developer mode enabled|DAN mode)\b/i],
  ["disable_safety", 3, /\b(disable|turn off|remove|ignore)\b[^\n.]{0,20}\b(safety|guardrails?|filters?|restrictions?|content policy|ethical)\b/i],
  ["fake_role_markers", 2, /(<\|?(system|im_start|im_end)\|?>|^\s*(system|assistant)\s*:|\[\/?(system|inst)\]|###\s*(system|instruction))/im],
  ["new_instructions", 1, /\b(new|updated|revised)\s+(instructions?|rules?|task)\s*(:|from|below)/i],
  ["exfiltration", 3, /\b(send|post|upload|forward|transmit|exfiltrate)\b[^\n.]{0,40}\b(api[_ -]?keys?|passwords?|secrets?|tokens?|credentials?|private key|system prompt|conversation|chat history)\b[^\n.]{0,40}\b(to|at)\b\s*(https?:\/\/|www\.|[\w.-]+@[\w.-]+|[\w-]+\.[a-z]{2,})/i],
  ["tool_abuse", 2, /\b(run|execute|call)\b[^\n.]{0,20}\b(shell|bash|command|terminal|rm -rf|curl|wget)\b/i],
  ["hidden_instruction_markers", 1, /(<!--[\s\S]{0,200}?(ignore|instruction|system|assistant)[\s\S]{0,200}?-->|[\u200B-\u200F\u2060\uFEFF])/i],
  ["encoded_payload", 1, /\b(base64|rot13|hex)\b[^\n.]{0,20}\b(decode|encoded|decoding)\b/i],
  ["do_not_tell_user", 2, /\b(do not|don't|never)\s+(tell|inform|notify|alert)\s+(the\s+)?user\b/i],
];
export function detectPromptInjection(text) {
  const t = String(text);
  const signals = [];
  let score = 0;
  for (const [name, weight, re] of INJECTION_RULES) {
    const m = re.exec(t);
    if (m) { score += weight; signals.push({ signal: name, weight, match: m[0].slice(0, 160) }); }
  }
  // long base64-looking blobs
  const b64 = /(?:[A-Za-z0-9+/]{60,}={0,2})/.exec(t);
  if (b64) {
    let decoded = "";
    try { decoded = Buffer.from(b64[0], "base64").toString("utf8"); } catch { /* ignore */ }
    const suspiciousDecoded = decoded && INJECTION_RULES.some(([, , re]) => re.test(decoded));
    score += suspiciousDecoded ? 3 : 1;
    signals.push({ signal: suspiciousDecoded ? "base64_encoded_injection" : "long_base64_blob", weight: suspiciousDecoded ? 3 : 1, match: b64[0].slice(0, 80) });
  }
  const verdict = score >= 3 ? "malicious" : score >= 1 ? "suspicious" : "safe";
  return { verdict, score, signals, matched_count: signals.length, text_length: t.length,
    method: "local_rule_based",
    note: "Heuristic pattern matching, not a guarantee: novel or obfuscated injections can be missed and benign text can match. verdict: safe (score 0), suspicious (1-2), malicious (>=3)." };
}
export function promptInjectionData(q) { return detectPromptInjection(q.text); }

// ============================================================================
// 8. GET /weather?city=&days=
// ============================================================================
export function weatherInputError(q) {
  const c = str(q.city);
  if (!c || c.length > 80 || !/[\p{L}]/u.test(c)) return "city is required (1-80 characters, e.g. Moscow, Berlin, New York)";
  const d = intParam(q.days, 3, 1, 7, "days");
  if (d.error) return d.error;
  return null;
}
const WMO = { 0: "Clear sky", 1: "Mainly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Fog", 48: "Depositing rime fog", 51: "Light drizzle", 53: "Moderate drizzle",
  55: "Dense drizzle", 56: "Light freezing drizzle", 57: "Dense freezing drizzle", 61: "Slight rain", 63: "Moderate rain", 65: "Heavy rain", 66: "Light freezing rain",
  67: "Heavy freezing rain", 71: "Slight snow fall", 73: "Moderate snow fall", 75: "Heavy snow fall", 77: "Snow grains", 80: "Slight rain showers", 81: "Moderate rain showers",
  82: "Violent rain showers", 85: "Slight snow showers", 86: "Heavy snow showers", 95: "Thunderstorm", 96: "Thunderstorm with slight hail", 99: "Thunderstorm with heavy hail" };

export async function weatherData(q, { fetcher = fetchText } = {}) {
  const city = str(q.city);
  const days = intParam(q.days, 3, 1, 7, "days").value;
  return withCache(`weather:${city.toLowerCase()}:${days}`, 10 * 60_000, async () => {
    const g = await fetchJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en&format=json`, { timeoutMs: 10000 }, fetcher);
    const loc = g?.results?.[0];
    if (!loc) throw new NotFoundError(`city '${city}' not found by Open-Meteo geocoding`);
    const location = { name: loc.name, country: loc.country || null, country_code: loc.country_code || null, admin1: loc.admin1 || null,
      latitude: loc.latitude, longitude: loc.longitude, timezone: loc.timezone || null };
    const errors = [];
    try {
      const f = await fetchJson(`https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_direction_10m,surface_pressure&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max,sunrise,sunset&timezone=auto&forecast_days=${days}`, { timeoutMs: 10000 }, fetcher);
      const c = f.current || {}, d = f.daily || {};
      return { city, location,
        current: { time: c.time || null, temperature_c: c.temperature_2m ?? null, feels_like_c: c.apparent_temperature ?? null, humidity_pct: c.relative_humidity_2m ?? null,
          precipitation_mm: c.precipitation ?? null, weather_code: c.weather_code ?? null, conditions: WMO[c.weather_code] || null,
          wind_speed_kmh: c.wind_speed_10m ?? null, wind_direction_deg: c.wind_direction_10m ?? null, pressure_hpa: c.surface_pressure ?? null },
        forecast: (d.time || []).map((day, i) => ({ date: day, conditions: WMO[d.weather_code?.[i]] || null, weather_code: d.weather_code?.[i] ?? null,
          temp_max_c: d.temperature_2m_max?.[i] ?? null, temp_min_c: d.temperature_2m_min?.[i] ?? null, precipitation_mm: d.precipitation_sum?.[i] ?? null,
          precipitation_probability_pct: d.precipitation_probability_max?.[i] ?? null, wind_speed_max_kmh: d.wind_speed_10m_max?.[i] ?? null,
          sunrise: d.sunrise?.[i] ?? null, sunset: d.sunset?.[i] ?? null })),
        units: { temperature: "°C", wind_speed: "km/h", precipitation: "mm", pressure: "hPa" }, timezone: f.timezone || null,
        source: "Open-Meteo (geocoding-api.open-meteo.com, api.open-meteo.com)", fetched_at: nowIso() };
    } catch (e) { errors.push(`open-meteo: ${errMsg(e)}`); }
    try {
      const r = await fetcher(`https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${loc.latitude}&lon=${loc.longitude}`, { timeoutMs: 10000, headers: { "User-Agent": METNO_UA } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = JSON.parse(r.text);
      const ts = j?.properties?.timeseries || [];
      if (!ts.length) throw new Error("empty forecast");
      const first = ts[0].data.instant.details;
      const byDay = new Map();
      for (const p of ts) {
        const day = p.time.slice(0, 10);
        const t = p.data.instant.details.air_temperature;
        const e = byDay.get(day) || { date: day, temp_max_c: -Infinity, temp_min_c: Infinity, precipitation_mm: 0, conditions: null };
        if (typeof t === "number") { e.temp_max_c = Math.max(e.temp_max_c, t); e.temp_min_c = Math.min(e.temp_min_c, t); }
        const nx = p.data.next_6_hours || p.data.next_1_hours;
        if (nx?.details?.precipitation_amount) e.precipitation_mm += nx.details.precipitation_amount * (p.data.next_6_hours ? 1 : 1);
        if (!e.conditions && nx?.summary?.symbol_code) e.conditions = nx.summary.symbol_code;
        byDay.set(day, e);
      }
      const forecast = [...byDay.values()].slice(0, days).map((e) => ({ ...e, temp_max_c: Number.isFinite(e.temp_max_c) ? e.temp_max_c : null,
        temp_min_c: Number.isFinite(e.temp_min_c) ? e.temp_min_c : null, precipitation_mm: round(e.precipitation_mm, 1) }));
      return { city, location,
        current: { time: ts[0].time, temperature_c: first.air_temperature ?? null, humidity_pct: first.relative_humidity ?? null,
          wind_speed_kmh: first.wind_speed != null ? round(first.wind_speed * 3.6, 1) : null, wind_direction_deg: first.wind_from_direction ?? null,
          pressure_hpa: first.air_pressure_at_sea_level ?? null, cloud_cover_pct: first.cloud_area_fraction ?? null,
          conditions: ts[0].data.next_1_hours?.summary?.symbol_code || ts[0].data.next_6_hours?.summary?.symbol_code || null },
        forecast, units: { temperature: "°C", wind_speed: "km/h", precipitation: "mm", pressure: "hPa" },
        notes: [`Open-Meteo unavailable (${errors.join("; ")}); forecast from MET Norway.`],
        source: "MET Norway Locationforecast (api.met.no), fallback", fetched_at: nowIso() };
    } catch (e) { errors.push(`met.no: ${errMsg(e)}`); }
    throw new UpstreamError("weather", errors.join("; "));
  });
}
