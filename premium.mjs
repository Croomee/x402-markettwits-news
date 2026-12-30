// Premium paid report routes ($0.05-$0.10): parallel composition of existing real data sources
// with per-source timeouts, partial-failure handling, deterministic heuristics (explicitly labeled,
// not financial advice), and 502 on insufficient upstream coverage (so x402 payment is not settled).
import { cryptoPriceData, cryptoWhalesData, cryptoFundingData } from "./web-crypto-ai.mjs";
import {
  cryptoDerivativesData, cryptoSentimentData, cryptoDexData,
  stockSymbolInputError, stockQuoteData, stockHistoryData, secFilingsData, predictMarketsData,
} from "./market-extra.mjs";
import {
  parseNumParam, parseTerms, matchesTerms, scoreText, topTopics, trendingTopics,
  movers, dataSurprises, digest, countryNews,
} from "./news-logic.mjs";
import { getFx, getKeyRate, getIndex, getMovers, getFuel } from "./ru-data.mjs";
import { parseChannelList, channelLatest } from "./tg.mjs";
import { newsForSymbol, tokenDueDiligenceInputError } from "./briefs.mjs";

const DISCLAIMER = "Deterministic heuristic analysis from live public data feeds; not financial advice.";
const qstr = (v) => (typeof v === "string" ? v.trim() : "");
const round = (n, d = 3) => (Number.isFinite(n) ? Number(n.toFixed(d)) : null);
const normCrypto = (s) => s.trim().toUpperCase().replace(/[^A-Z0-9-]/g, "");
const pickNews = (it) => ({
  id: it.id, published_at: it.published_at, importance: it.importance,
  source_url: it.source_url, text_en: it.text_en,
});

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    Promise.resolve().then(() => promise),
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error(`${label} timeout (${ms}ms)`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

async function settleAllTimed(entries, perSourceMs = 9000) {
  const names = Object.keys(entries);
  const settled = await Promise.allSettled(names.map((k) => withTimeout(entries[k](), perSourceMs, k)));
  const values = {}, errors = {}, ok = [];
  settled.forEach((r, i) => {
    const k = names[i];
    if (r.status === "fulfilled" && r.value !== null && r.value !== undefined) {
      values[k] = r.value;
      ok.push(k);
    } else {
      values[k] = null;
      errors[k] = r.status === "rejected" ? (r.reason?.message || String(r.reason)) : "empty response";
    }
  });
  return { values, errors, ok };
}

function statusOf(names, ok, errors) {
  const okSet = new Set(ok);
  return Object.fromEntries(names.map((n) => [n, okSet.has(n) ? "ok" : (errors[n] ? "error" : "skipped")]));
}

function riskLevelFromFlags(flags) {
  if (flags.some((f) => f.severity === "high")) return "high";
  if (flags.some((f) => f.severity === "medium")) return "medium";
  return "low";
}

function newsSentimentSummary(items) {
  if (!items.length) return { count: 0, score: 0, label: "neutral", positive: 0, negative: 0, neutral: 0 };
  let total = 0, pos = 0, neg = 0, neu = 0;
  for (const it of items) {
    const s = scoreText(it.text_en || "");
    total += s;
    if (s > 0) pos++; else if (s < 0) neg++; else neu++;
  }
  const avg = round(total / items.length, 3);
  const label = avg >= 0.35 ? "bullish" : avg <= -0.35 ? "bearish" : "neutral";
  return { count: items.length, score: avg, label, positive: pos, negative: neg, neutral: neu };
}

// ---------- 1. GET /premium/token-report?token=ETH ($0.10) ----------
export function tokenReportInputError(q) {
  return tokenDueDiligenceInputError(q);
}

const defaultTokenFns = {
  price: cryptoPriceData,
  dex: cryptoDexData,
  whales: cryptoWhalesData,
  funding: cryptoFundingData,
  derivatives: cryptoDerivativesData,
  sentiment: cryptoSentimentData,
};

/**
 * -> [status, body]. Deep token report combining price, DEX liquidity, whale flows,
 * perpetual funding, OKX derivatives, market sentiment, MarketTwits mentions, risk flags & summary.
 * 200 if >=3 upstream parts succeed (>=2 for 0x ERC-20 address where spot/funding/derivatives are skipped), else 502.
 */
export async function premiumTokenReport(q, readNews = () => [], fns = {}) {
  const f = { ...defaultTokenFns, ...fns };
  const token = qstr(q.token);
  const isAddr = /^0x[a-fA-F0-9]{40}$/.test(token);
  const sym = isAddr ? null : normCrypto(token);
  const chain = qstr(q.chain).toLowerCase();
  const timeoutMs = Number(fns._timeoutMs) || 9000;

  const { values, errors } = await settleAllTimed({
    price: () => { if (!sym) throw new Error("token is an address; spot price needs a symbol"); return f.price({ symbol: sym }); },
    dex: () => f.dex({ q: token, ...(chain ? { chain } : {}), limit: "10" }),
    whales: () => f.whales({ token, limit: "10" }),
    funding: () => { if (!sym) throw new Error("token is an address; funding needs a symbol"); return f.funding({ symbol: sym }); },
    derivatives: () => { if (!sym) throw new Error("token is an address; derivatives need a symbol"); return f.derivatives({ symbol: sym }); },
    sentiment: () => f.sentiment({ limit: "10" }),
  }, timeoutMs);

  let items = [];
  try { items = readNews() || []; } catch { items = []; }
  const news = sym ? newsForSymbol(items, sym, [], 10) : { query: [token], count: 0, items: [] };
  const newsSent = newsSentimentSummary(news.items || []);

  const upstream = ["price", "dex", "whales", "funding", "derivatives", "sentiment"];
  const okUp = upstream.filter((n) => values[n] !== null && values[n] !== undefined);
  const pairs = Array.isArray(values.dex?.pairs) ? values.dex.pairs : [];
  const totalLiquidity = pairs.length ? Math.round(pairs.reduce((s, p) => s + (Number(p.liquidity_usd) || 0), 0)) : null;
  const totalDexVol24 = pairs.length ? Math.round(pairs.reduce((s, p) => s + (Number(p.volume_24h_usd) || 0), 0)) : null;
  const topPair = pairs[0] || null;

  const risk_flags = [];
  if (totalLiquidity !== null && totalLiquidity < 50_000) {
    risk_flags.push({ code: "low_dex_liquidity", severity: "high", message: `Low DEX liquidity ($${totalLiquidity.toLocaleString()} across returned pairs)` });
  } else if (totalLiquidity !== null && totalLiquidity < 250_000) {
    risk_flags.push({ code: "thin_dex_liquidity", severity: "medium", message: `Moderate/thin DEX liquidity ($${totalLiquidity.toLocaleString()} across returned pairs)` });
  }
  const fr = Number(values.funding?.funding_rate_pct);
  if (Number.isFinite(fr) && Math.abs(fr) > 0.05) {
    risk_flags.push({ code: "extreme_funding", severity: "high", message: `Extreme perpetual funding rate (${fr}%)` });
  } else if (Number.isFinite(fr) && Math.abs(fr) > 0.03) {
    risk_flags.push({ code: "elevated_funding", severity: "medium", message: `Elevated perpetual funding rate (${fr}%)` });
  }
  const chg24 = Number(values.price?.change_24h_pct);
  if (Number.isFinite(chg24) && Math.abs(chg24) > 15) {
    risk_flags.push({ code: "high_24h_volatility", severity: "high", message: `Large 24h price move (${chg24 > 0 ? "+" : ""}${chg24}%)` });
  } else if (Number.isFinite(chg24) && Math.abs(chg24) > 8) {
    risk_flags.push({ code: "elevated_24h_volatility", severity: "medium", message: `Notable 24h price move (${chg24 > 0 ? "+" : ""}${chg24}%)` });
  }
  const lsRatio = Number(values.derivatives?.long_short_account_ratio?.ratio);
  if (Number.isFinite(lsRatio) && (lsRatio > 2.5 || lsRatio < 0.5)) {
    risk_flags.push({ code: "crowded_positioning", severity: "medium", message: `Crowded OKX long/short account ratio (${lsRatio})` });
  }
  const fng = Number(values.sentiment?.fear_greed?.value ?? values.sentiment?.fear_greed?.current?.value);
  if (Number.isFinite(fng) && (fng <= 20 || fng >= 80)) {
    risk_flags.push({ code: "extreme_market_sentiment", severity: "low", message: `Extreme crypto Fear & Greed index (${fng})` });
  }
  if (newsSent.count >= 2 && newsSent.label === "bearish") {
    risk_flags.push({ code: "negative_news_flow", severity: "medium", message: `Negative MarketTwits news sentiment (${newsSent.negative}/${newsSent.count} negative)` });
  }

  // Deterministic heuristic bias
  let biasScore = 0;
  if (Number.isFinite(chg24)) biasScore += chg24 > 2 ? 0.3 : chg24 < -2 ? -0.3 : 0;
  if (Number.isFinite(fr)) biasScore += fr > 0.01 ? 0.2 : fr < -0.01 ? -0.2 : 0;
  if (newsSent.count > 0) biasScore += Math.max(-0.5, Math.min(0.5, newsSent.score * 0.3));
  biasScore = round(Math.max(-1, Math.min(1, biasScore)), 3);
  const bias = biasScore >= 0.2 ? "bullish" : biasScore <= -0.2 ? "bearish" : "neutral";
  const risk_level = riskLevelFromFlags(risk_flags);

  const summary = {
    heuristic: true,
    disclaimer: DISCLAIMER,
    headline: `${sym || token}: ${bias} heuristic bias, ${risk_level} risk (${risk_flags.length} flag${risk_flags.length === 1 ? "" : "s"}), ${okUp.length}/${upstream.length} upstream feeds ok.`,
    bias,
    bias_score: biasScore,
    risk_level,
    key_metrics: {
      price_usd: values.price?.price ?? null,
      change_24h_pct: Number.isFinite(chg24) ? chg24 : null,
      funding_rate_pct: Number.isFinite(fr) ? fr : null,
      open_interest_usd: values.derivatives?.open_interest?.usd ?? null,
      long_short_ratio: Number.isFinite(lsRatio) ? lsRatio : null,
      dex_liquidity_usd_top_pairs: totalLiquidity,
      dex_volume_24h_usd_top_pairs: totalDexVol24,
      fear_greed_index: Number.isFinite(fng) ? fng : null,
      news_mentions: news.count,
      news_sentiment: newsSent.label,
    },
  };

  const body = {
    fetchedAt: new Date().toISOString(),
    token, symbol: sym, chain: chain || null,
    summary,
    risk_flags,
    due_diligence: {
      price: values.price,
      dex: values.dex,
      top_dex_pair: topPair,
      dex_liquidity_usd_top_pairs: totalLiquidity,
      dex_volume_24h_usd_top_pairs: totalDexVol24,
    },
    derivatives_and_funding: { funding: values.funding, derivatives: values.derivatives },
    whales: values.whales,
    sentiment: values.sentiment,
    news: { ...news, sentiment: newsSent },
    source_status: statusOf(upstream, okUp, errors),
    sources_ok: okUp,
    partial: okUp.length < upstream.length,
    errors,
  };

  const minOk = isAddr ? 2 : 3;
  if (okUp.length < minOk) {
    return [502, { error: "upstream_unavailable", detail: `fewer than ${minOk} token sources answered`, ...body }];
  }
  return [200, body];
}

// ---------- 2. GET /premium/company-report?ticker=AAPL ($0.10) ----------
export function companyReportInputError(q) {
  const ticker = qstr(q.ticker || q.symbol);
  if (!ticker) return "ticker is required (e.g. AAPL, NVDA, MSFT)";
  return stockSymbolInputError({ symbol: ticker });
}

export function computeHistoryStats(history) {
  const candles = Array.isArray(history?.candles) ? history.candles.filter((c) => Number.isFinite(Number(c?.close)) && Number(c.close) > 0) : [];
  if (candles.length < 2) return null;
  const closes = candles.map((c) => Number(c.close));
  const first = closes[0], last = closes[closes.length - 1];
  const periodReturn = ((last - first) / first) * 100;
  const retN = (n) => (closes.length > n ? ((last - closes[closes.length - 1 - n]) / closes[closes.length - 1 - n]) * 100 : null);
  const dailyRets = [];
  for (let i = 1; i < closes.length; i++) dailyRets.push((closes[i] - closes[i - 1]) / closes[i - 1]);
  const mean = dailyRets.reduce((s, r) => s + r, 0) / dailyRets.length;
  const variance = dailyRets.reduce((s, r) => s + (r - mean) ** 2, 0) / Math.max(1, dailyRets.length - 1);
  const annVol = Math.sqrt(variance) * Math.sqrt(252) * 100;
  let peak = closes[0], maxDd = 0;
  for (const c of closes) {
    if (c > peak) peak = c;
    const dd = ((c - peak) / peak) * 100;
    if (dd < maxDd) maxDd = dd;
  }
  const high = Math.max(...candles.map((c) => Number(c.high) || Number(c.close)));
  const low = Math.min(...candles.map((c) => Number(c.low) || Number(c.close)));
  const distHigh = high > 0 ? ((last - high) / high) * 100 : null;
  return {
    range: history.range || "3mo",
    interval: history.interval || "1d",
    candles_count: candles.length,
    first_close: round(first, 4),
    last_close: round(last, 4),
    period_return_pct: round(periodReturn, 3),
    return_5d_pct: round(retN(5), 3),
    return_20d_pct: round(retN(20), 3),
    annualized_volatility_pct: round(annVol, 2),
    max_drawdown_pct: round(maxDd, 2),
    high_period: round(high, 4),
    low_period: round(low, 4),
    distance_from_high_pct: round(distHigh, 2),
  };
}

const defaultCompanyFns = {
  quote: stockQuoteData,
  history: stockHistoryData,
  sec: secFilingsData,
  predict: predictMarketsData,
};

/**
 * -> [status, body]. Deep US company report: quote + 3mo history stats (returns, volatility, drawdown) +
 * recent SEC filings + related MarketTwits news + relevant prediction markets + risk flags & summary.
 * 200 if >=2 upstream parts succeed, else 502.
 */
export async function premiumCompanyReport(q, readNews = () => [], fns = {}) {
  const f = { ...defaultCompanyFns, ...fns };
  const ticker = qstr(q.ticker || q.symbol).toUpperCase();
  const timeoutMs = Number(fns._timeoutMs) || 9000;

  const { values, errors } = await settleAllTimed({
    quote: () => f.quote({ symbol: ticker }),
    history: () => f.history({ symbol: ticker, range: "3mo", interval: "1d" }),
    secFilings: () => f.sec({ ticker, limit: "10" }),
    predictionMarkets: () => f.predict({ q: ticker, venue: "all", limit: "5" }),
  }, timeoutMs);

  const histStats = computeHistoryStats(values.history);
  let items = [];
  try { items = readNews() || []; } catch { items = []; }
  const news = newsForSymbol(items, ticker, [values.quote?.name, values.secFilings?.company], 10);
  const newsSent = newsSentimentSummary(news.items || []);

  const upstream = ["quote", "history", "secFilings", "predictionMarkets"];
  const okUp = upstream.filter((n) => values[n] !== null && values[n] !== undefined);

  const risk_flags = [];
  if (histStats && histStats.annualized_volatility_pct > 45) {
    risk_flags.push({ code: "high_volatility", severity: "high", message: `High annualized volatility (${histStats.annualized_volatility_pct}%)` });
  } else if (histStats && histStats.annualized_volatility_pct > 30) {
    risk_flags.push({ code: "elevated_volatility", severity: "medium", message: `Elevated annualized volatility (${histStats.annualized_volatility_pct}%)` });
  }
  if (histStats && histStats.max_drawdown_pct < -20) {
    risk_flags.push({ code: "deep_drawdown", severity: "high", message: `Deep 3-month max drawdown (${histStats.max_drawdown_pct}%)` });
  } else if (histStats && histStats.max_drawdown_pct < -10) {
    risk_flags.push({ code: "moderate_drawdown", severity: "medium", message: `Notable 3-month max drawdown (${histStats.max_drawdown_pct}%)` });
  }
  const dayChg = Number(values.quote?.change_pct);
  if (Number.isFinite(dayChg) && Math.abs(dayChg) > 5) {
    risk_flags.push({ code: "sharp_daily_move", severity: "medium", message: `Sharp 1-day price move (${dayChg > 0 ? "+" : ""}${dayChg}%)` });
  }
  const filings = Array.isArray(values.secFilings?.filings) ? values.secFilings.filings : [];
  const cutoff14d = Date.now() - 14 * 86400e3;
  const recentMaterial = filings.filter((fl) => /^(8-K|10-K|10-Q)$/i.test(fl.form || "") && Date.parse(fl.filing_date || fl.filed_at || "") >= cutoff14d);
  if (recentMaterial.length > 0) {
    risk_flags.push({ code: "recent_material_sec_filing", severity: "low", message: `${recentMaterial.length} recent material SEC filing(s) (${recentMaterial.map((x) => x.form).slice(0, 3).join(", ")}) in last 14 days` });
  }
  if (newsSent.count >= 2 && newsSent.label === "bearish") {
    risk_flags.push({ code: "negative_news_flow", severity: "medium", message: `Negative MarketTwits news sentiment (${newsSent.negative}/${newsSent.count} negative)` });
  }

  const risk_level = riskLevelFromFlags(risk_flags);
  const companyName = values.quote?.name || values.secFilings?.company || ticker;
  const summary = {
    heuristic: true,
    disclaimer: DISCLAIMER,
    headline: `${companyName} (${ticker}): ${risk_level} risk (${risk_flags.length} flag${risk_flags.length === 1 ? "" : "s"}), ${okUp.length}/${upstream.length} upstream feeds ok.`,
    risk_level,
    key_metrics: {
      price: values.quote?.price ?? histStats?.last_close ?? null,
      currency: values.quote?.currency ?? values.history?.currency ?? "USD",
      change_pct: Number.isFinite(dayChg) ? dayChg : null,
      period_return_3m_pct: histStats?.period_return_pct ?? null,
      annualized_volatility_pct: histStats?.annualized_volatility_pct ?? null,
      max_drawdown_3m_pct: histStats?.max_drawdown_pct ?? null,
      sec_filings_returned: filings.length,
      news_mentions: news.count,
      news_sentiment: newsSent.label,
      prediction_markets_found: Array.isArray(values.predictionMarkets?.events) ? values.predictionMarkets.events.length : 0,
    },
  };

  const body = {
    fetchedAt: new Date().toISOString(),
    ticker,
    company: companyName,
    summary,
    risk_flags,
    quote: values.quote,
    history_stats: histStats,
    sec_filings: values.secFilings,
    prediction_markets: values.predictionMarkets,
    news: { ...news, sentiment: newsSent },
    source_status: statusOf(upstream, okUp, errors),
    sources_ok: okUp,
    partial: okUp.length < upstream.length,
    errors,
  };

  if (okUp.length < 2) {
    return [502, { error: "upstream_unavailable", detail: "fewer than 2 company data sources answered", ...body }];
  }
  return [200, body];
}

function strictIntError(raw, name, { min, max }) {
  if (raw === undefined || raw === "") return null;
  if (typeof raw !== "string" && typeof raw !== "number") return `${name} must be an integer (${min}-${max})`;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return `${name} must be an integer (${min}-${max})`;
  const n = Number(s);
  if (n < min || n > max) return `${name} must be between ${min} and ${max}`;
  return null;
}

// ---------- 3. GET /premium/news-signals?hours=24&assets= ($0.05) ----------
const SIGNAL_HOURS = { def: 24, min: 1, max: 168 };
const DEFAULT_ASSETS = ["BTC", "ETH", "OIL", "GOLD", "USD", "FED", "SP500", "RUB"];
const ASSET_ALIASES = {
  BTC: ["btc", "bitcoin"],
  ETH: ["eth", "ethereum", "ether"],
  SOL: ["sol", "solana"],
  OIL: ["oil", "brent", "wti", "crude", "opec"],
  GOLD: ["gold", "xau"],
  USD: ["usd", "dollar", "dxy"],
  EUR: ["eur", "euro", "ecb"],
  FED: ["fed", "fomc", "powell", "federal reserve"],
  SP500: ["s&p", "sp500", "spx", "nasdaq"],
  RUB: ["rub", "ruble", "rouble", "cbr", "moex", "bank of russia"],
  GAS: ["gas", "lng", "ttf"],
  CHINA: ["china", "pboc", "yuan", "cny"],
};

export function newsSignalsInputError(q) {
  const he = strictIntError(q.hours, "hours", SIGNAL_HOURS); if (he) return he;
  if (q.assets !== undefined && q.assets !== "") {
    if (typeof q.assets !== "string" || q.assets.length > 200) return "assets must be a comma-separated list (max 200 chars)";
    const list = q.assets.split(",").map((s) => s.trim()).filter(Boolean);
    if (list.length > 10) return "at most 10 assets/topics per call";
    if (list.some((a) => a.length > 32 || !/^[A-Za-z0-9._& -]+$/.test(a))) return "invalid asset/topic name in assets";
  }
  return null;
}

function matchesAsset(text, asset) {
  const key = asset.toUpperCase();
  const aliases = ASSET_ALIASES[key];
  const low = String(text || "").toLowerCase();
  if (aliases) return aliases.some((a) => low.includes(a));
  const terms = parseTerms(asset);
  return terms.length > 0 && matchesTerms(low, terms);
}

/**
 * -> [status, body]. Unique MarketTwits per-asset/topic heuristic signals with momentum vs previous window,
 * importance, sentiment, data surprises and evidence items. 502 if store is empty.
 */
export function premiumNewsSignals(q, readNews = () => [], nowMs = Date.now()) {
  const hours = parseNumParam(q.hours, SIGNAL_HOURS) ?? SIGNAL_HOURS.def;
  const rawAssets = qstr(q.assets);
  const requestedAssets = rawAssets
    ? [...new Set(rawAssets.split(",").map((s) => s.trim()).filter(Boolean))].slice(0, 10)
    : DEFAULT_ASSETS;

  let allItems = [];
  try { allItems = readNews() || []; } catch { allItems = []; }
  if (!allItems.length) {
    return [502, { error: "news_store_empty", detail: "MarketTwits news store has no items yet; payment not settled" }];
  }

  const curCutoff = nowMs - hours * 3600e3;
  const prevCutoff = nowMs - 2 * hours * 3600e3;
  const curItems = allItems.filter((it) => Date.parse(it.published_at || "") >= curCutoff);
  const prevItems = allItems.filter((it) => {
    const t = Date.parse(it.published_at || "");
    return t >= prevCutoff && t < curCutoff;
  });

  const surprisesAll = dataSurprises(allItems, hours, null, nowMs, 30);
  const moversAll = movers(allItems, hours, 0, nowMs, 10);
  const top = topTopics(curItems, 8);
  const trend = trendingTopics(curItems, prevItems, 8);

  const signals = requestedAssets.map((asset) => {
    const curMatches = curItems.filter((it) => matchesAsset(it.text_en, asset));
    const prevMatches = prevItems.filter((it) => matchesAsset(it.text_en, asset));
    const highCount = curMatches.filter((it) => it.importance === "high").length;
    const sent = newsSentimentSummary(curMatches);
    const assetSurprises = (surprisesAll.items || []).filter((it) => matchesAsset(it.text_en, asset));
    const momentum = prevMatches.length > 0
      ? round(curMatches.length / prevMatches.length, 2)
      : (curMatches.length > 0 ? curMatches.length : 0);

    // Heuristic bias score in [-1, 1] combining sentiment, high-importance weight, and mention volume
    let rawScore = 0;
    if (curMatches.length > 0) {
      const impBoost = 1 + Math.min(0.5, highCount * 0.15);
      rawScore = Math.max(-1, Math.min(1, (sent.score / 2) * impBoost));
    }
    const bias_score = round(rawScore, 3);
    const bias = curMatches.length === 0 ? "neutral" : bias_score >= 0.15 ? "bullish" : bias_score <= -0.15 ? "bearish" : "neutral";
    const confidence = curMatches.length >= 4 || highCount >= 2 ? "high" : curMatches.length >= 2 ? "medium" : "low";

    return {
      asset,
      bias,
      bias_score,
      confidence,
      mentions: curMatches.length,
      prev_window_mentions: prevMatches.length,
      momentum_ratio: momentum,
      high_importance_count: highCount,
      sentiment: sent,
      data_surprises_count: assetSurprises.length,
      evidence: curMatches.slice(0, 5).map(pickNews),
    };
  });

  // Sort active signals first when default watchlist was used
  if (!rawAssets) {
    signals.sort((a, b) => b.mentions - a.mentions || Math.abs(b.bias_score) - Math.abs(a.bias_score));
  }

  return [200, {
    fetchedAt: new Date(nowMs).toISOString(),
    source: "MarketTwits (t.me/markettwits), real-time English translations",
    heuristic: true,
    disclaimer: DISCLAIMER,
    hours,
    window: {
      current_items: curItems.length,
      previous_items: prevItems.length,
      high_importance_items: curItems.filter((it) => it.importance === "high").length,
    },
    signals,
    market_pulse: {
      top_topics: top,
      trending_topics: trend,
      data_surprises_count: surprisesAll.count ?? (surprisesAll.items?.length || 0),
      data_surprises_sample: (surprisesAll.items || []).slice(0, 5),
      price_movers: moversAll,
    },
  }];
}

// ---------- 4. GET /premium/macro-weekly ($0.10) ----------
const MACRO_DAYS = { def: 7, min: 1, max: 14 };
export function macroWeeklyInputError(q) {
  const de = strictIntError(q.days, "days", MACRO_DAYS); if (de) return de;
  return null;
}

const defaultMacroWeeklyFns = {
  predict: predictMarketsData,
  fx: getFx,
  keyRate: getKeyRate,
  sentiment: cryptoSentimentData,
};

/**
 * -> [status, body]. 7-day macro report: central banks, data surprises, energy/geopolitics digest from MarketTwits,
 * Fed & recession prediction markets, CBR FX & key rate, and crypto sentiment. 200 if >=2 external parts succeed, else 502.
 */
export async function premiumMacroWeekly(q, readNews = () => [], fns = {}) {
  const f = { ...defaultMacroWeeklyFns, ...fns };
  const days = parseNumParam(q.days, MACRO_DAYS) ?? MACRO_DAYS.def;
  const hours = days * 24;
  const timeoutMs = Number(fns._timeoutMs) || 9000;

  const { values, errors } = await settleAllTimed({
    fed_markets: () => f.predict({ q: "fed rate", venue: "all", limit: "6" }),
    recession_markets: () => f.predict({ q: "recession", venue: "all", limit: "6" }),
    cbr_fx: () => f.fx({ codes: ["USD", "EUR", "CNY"] }),
    cbr_key_rate: () => f.keyRate({ months: 12 }),
    crypto_sentiment: () => f.sentiment({ limit: "10" }),
  }, timeoutMs);

  let items = [];
  try { items = readNews() || []; } catch { items = []; }
  const fullDigest = digest(items, hours, Date.now(), 8);
  const macroSections = ["central_banks", "macro", "energy", "geopolitics"];
  const sections = Object.fromEntries(macroSections.filter((k) => fullDigest.sections?.[k]).map((k) => [k, fullDigest.sections[k]]));
  const surprises = dataSurprises(items, hours, null, Date.now(), 15);
  const topMovers = movers(items, hours, 1, Date.now(), 10);

  const upstream = ["fed_markets", "recession_markets", "cbr_fx", "cbr_key_rate", "crypto_sentiment"];
  const okUp = upstream.filter((n) => values[n] !== null && values[n] !== undefined);

  const risk_flags = [];
  const geoCount = sections.geopolitics?.count || sections.geopolitics?.items?.length || 0;
  const energyCount = sections.energy?.count || sections.energy?.items?.length || 0;
  if (geoCount >= 5) risk_flags.push({ code: "elevated_geopolitics_flow", severity: "medium", message: `${geoCount} geopolitics headlines in the ${days}-day window` });
  if (energyCount >= 5) risk_flags.push({ code: "elevated_energy_flow", severity: "low", message: `${energyCount} energy/commodities headlines in the ${days}-day window` });
  const fng = Number(values.crypto_sentiment?.fear_greed?.value ?? values.crypto_sentiment?.fear_greed?.current?.value);
  if (Number.isFinite(fng) && fng <= 25) risk_flags.push({ code: "risk_off_crypto_sentiment", severity: "medium", message: `Crypto Fear & Greed in fear zone (${fng})` });

  const summary = {
    heuristic: true,
    disclaimer: DISCLAIMER,
    headline: `${days}-day macro report: ${fullDigest.total_items ?? items.length} MarketTwits items analyzed, ${surprises.count ?? 0} data surprises, ${okUp.length}/${upstream.length} external feeds ok.`,
    risk_level: riskLevelFromFlags(risk_flags),
    key_metrics: {
      days,
      cbr_key_rate_pct: values.cbr_key_rate?.rate ?? null,
      usd_rub: values.cbr_fx?.rates?.find?.((r) => r.code === "USD")?.rate ?? null,
      crypto_fear_greed: Number.isFinite(fng) ? fng : null,
      fed_markets_count: values.fed_markets?.events?.length ?? 0,
      recession_markets_count: values.recession_markets?.events?.length ?? 0,
      data_surprises_count: surprises.count ?? 0,
    },
  };

  const body = {
    fetchedAt: new Date().toISOString(),
    days,
    hours,
    summary,
    risk_flags,
    markettwits_macro: {
      sections,
      data_surprises: surprises,
      price_movers: topMovers,
      top_topics: fullDigest.top_topics || topTopics(items, 8),
    },
    prediction_markets: {
      fed: values.fed_markets,
      recession: values.recession_markets,
    },
    cbr: {
      key_rate: values.cbr_key_rate,
      fx: values.cbr_fx,
    },
    crypto_sentiment: values.crypto_sentiment,
    source_status: statusOf(upstream, okUp, errors),
    sources_ok: okUp,
    partial: okUp.length < upstream.length,
    errors,
  };

  if (okUp.length < 2) {
    return [502, { error: "upstream_unavailable", detail: "fewer than 2 macro upstream sources answered", ...body }];
  }
  return [200, body];
}

// ---------- 5. GET /premium/russia-report ($0.08) ----------
const RU_HOURS = { def: 24, min: 1, max: 168 };
const DEFAULT_TG_CHANNELS = ["markettwits", "cbrstocks", "bitkogan"];

export function russiaReportInputError(q) {
  const he = strictIntError(q.hours, "hours", RU_HOURS); if (he) return he;
  if (q.channels !== undefined && q.channels !== "") {
    if (typeof q.channels !== "string" || !parseChannelList(q.channels, { max: 5 })) {
      return "channels must be 1-5 comma-separated public Telegram channel usernames";
    }
  }
  return null;
}

const defaultRussiaFns = {
  keyRate: getKeyRate,
  fx: getFx,
  index: getIndex,
  movers: getMovers,
  fuel: getFuel,
  tgLatest: channelLatest,
};

/**
 * -> [status, body]. Specialty Russian market report: CBR key rate & FX, MOEX indices + movers,
 * Rosstat fuel, translated Russian MarketTwits news, and highlights from public Telegram market channels.
 * 200 if >=2 upstream parts succeed, else 502.
 */
export async function premiumRussiaReport(q, readNews = () => [], fns = {}) {
  const f = { ...defaultRussiaFns, ...fns };
  const hours = parseNumParam(q.hours, RU_HOURS) ?? RU_HOURS.def;
  const channels = qstr(q.channels) ? parseChannelList(qstr(q.channels), { max: 5 }) : DEFAULT_TG_CHANNELS;
  const timeoutMs = Number(fns._timeoutMs) || 9000;

  const fetchTgHighlights = async () => {
    const res = await Promise.allSettled(channels.map((ch) => withTimeout(f.tgLatest(ch, { limit: 5 }), 7000, `tg:${ch}`)));
    const okChannels = [], chErrors = {}, posts = [];
    res.forEach((r, i) => {
      const ch = channels[i];
      if (r.status === "fulfilled" && r.value) {
        okChannels.push(ch);
        const list = Array.isArray(r.value.messages) ? r.value.messages : (Array.isArray(r.value.items) ? r.value.items : []);
        for (const m of list.slice(0, 4)) {
          posts.push({ channel: ch, id: m.id ?? null, date: m.date ?? null, views: m.views ?? null, url: m.url ?? null, text: (m.text || "").slice(0, 400) });
        }
      } else {
        chErrors[ch] = r.status === "rejected" ? (r.reason?.message || String(r.reason)) : "empty";
      }
    });
    if (!okChannels.length) throw new Error("all Telegram channels failed: " + JSON.stringify(chErrors));
    return { channels_requested: channels, channels_ok: okChannels, count: posts.length, highlights: posts.slice(0, 12), errors: chErrors };
  };

  const { values, errors } = await settleAllTimed({
    key_rate: () => f.keyRate({ months: 12 }),
    fx: () => f.fx({ codes: ["USD", "EUR", "CNY"] }),
    moex_index: () => f.index(["IMOEX", "RTSI"]),
    moex_movers: () => f.movers({ limit: 8, minValue: 5e6 }),
    fuel: () => withTimeout(f.fuel({ weeks: 4 }), Math.min(timeoutMs, 8000), "fuel"),
    telegram: fetchTgHighlights,
  }, timeoutMs);

  let items = [];
  try { items = readNews() || []; } catch { items = []; }
  const ruNews = countryNews(items, "RU", hours, "all");
  const newsObj = {
    hours,
    count: ruNews.count,
    high_count: ruNews.high_count,
    top_topics: ruNews.top_topics,
    sentiment: newsSentimentSummary(ruNews.latest || []),
    items: ruNews.latest,
  };

  const upstream = ["key_rate", "fx", "moex_index", "moex_movers", "fuel", "telegram"];
  const okUp = upstream.filter((n) => values[n] !== null && values[n] !== undefined);

  const imoex = values.moex_index?.items?.find?.((x) => x.code === "IMOEX") || null;
  const usdRate = values.fx?.rates?.find?.((r) => r.code === "USD") || null;
  const risk_flags = [];
  if (imoex && Number.isFinite(Number(imoex.pct)) && Math.abs(Number(imoex.pct)) >= 2.5) {
    risk_flags.push({ code: "moex_index_swing", severity: "medium", message: `IMOEX moved ${imoex.pct > 0 ? "+" : ""}${imoex.pct}%` });
  }
  if (usdRate && Number.isFinite(Number(usdRate.change_pct)) && Math.abs(Number(usdRate.change_pct)) >= 2) {
    risk_flags.push({ code: "rub_fx_swing", severity: "medium", message: `CBR USD/RUB moved ${usdRate.change_pct > 0 ? "+" : ""}${usdRate.change_pct}%` });
  }
  if (newsObj.sentiment.count >= 2 && newsObj.sentiment.label === "bearish") {
    risk_flags.push({ code: "negative_ru_news", severity: "low", message: `Negative Russian-market MarketTwits news tone` });
  }

  const summary = {
    heuristic: true,
    disclaimer: DISCLAIMER,
    headline: `Russia market report: CBR key rate ${values.key_rate?.rate ?? "n/a"}%, USD/RUB ${usdRate?.rate ?? "n/a"}, IMOEX ${imoex?.value ?? "n/a"}, ${okUp.length}/${upstream.length} upstream feeds ok.`,
    risk_level: riskLevelFromFlags(risk_flags),
    key_metrics: {
      key_rate_pct: values.key_rate?.rate ?? null,
      usd_rub: usdRate?.rate ?? null,
      imoex_value: imoex?.value ?? null,
      imoex_pct: imoex?.pct ?? null,
      ru_news_count: newsObj.count,
      telegram_highlights_count: values.telegram?.count ?? 0,
    },
  };

  const body = {
    fetchedAt: new Date().toISOString(),
    hours,
    summary,
    risk_flags,
    key_rate: values.key_rate,
    fx: values.fx,
    moex_index: values.moex_index,
    moex_movers: values.moex_movers,
    fuel: values.fuel,
    news: newsObj,
    telegram: values.telegram,
    sources: {
      key_rate: "Bank of Russia (cbr.ru)",
      fx: "Bank of Russia official rates (cbr.ru)",
      moex: "Moscow Exchange ISS (delayed ~15 min)",
      fuel: "Rosstat weekly average fuel prices",
      news: "MarketTwits (t.me/markettwits), translated to English",
      telegram: "Public Telegram market channels (t.me/s/*)",
    },
    source_status: statusOf([...upstream, "news"], [...okUp, "news"], errors),
    sources_ok: [...okUp, "news"],
    partial: okUp.length < upstream.length,
    errors,
  };

  if (okUp.length < 2) {
    return [502, { error: "upstream_unavailable", detail: "fewer than 2 Russian-market sources answered", ...body }];
  }
  return [200, body];
}
