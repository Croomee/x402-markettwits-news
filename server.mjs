// x402-paid MarketTwits news API
// Free:  GET / (service index + price list), GET /health, GET /news/sample, GET /openapi.json
// Paid:  GET /news/latest?limit=N, /news/important, /news/search?q=   (x402 v2, exact scheme, PRICE each)
//        GET /news/alerts/check ($0.002), /news/summary ($0.004), /news/top-topics ($0.0025)
//        GET /news/summary/recent ($0.0035), /news/alerts/new ($0.0025), /news/topics/trending ($0.002)
//        GET /product/info?url= ($0.002)  Wildberries / Ozon product card (502 on upstream failure -> never settled)
//        GET /alerts/price ($0.0025), /alerts/news ($0.002), /alerts/fx ($0.0015), /digest/daily ($0.005)
//        GET /search/web ($0.005), /page/text ($0.006), /crypto/price ($0.001), /crypto/whales ($0.005), /crypto/funding ($0.003), /ai/summarize ($0.004)
//        GET /predict/markets ($0.005), /stocks/quote ($0.005), /stocks/history ($0.005), /sec/filings ($0.005), /crypto/derivatives ($0.004)
//        GET /crypto/sentiment ($0.002), /crypto/dex ($0.003), /ai/prompt-injection ($0.003), /weather ($0.002)
// Admin: POST /ingest  (Authorization: Bearer <INGEST_TOKEN>)
import express from "express";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFile } from 'fs/promises';
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { createFacilitatorConfig } from "@coinbase/x402";
import { declareDiscoveryExtension, bazaarResourceServerExtension } from "@x402/extensions/bazaar";
import { parseProductUrl, fetchProduct, UpstreamError, proxyConfig, proxyDiagnostics, fetchWbPriceHistory, getObservations } from "./product.mjs";
import { parseCompareInput, parseTargetPrice, compareProducts, monitorResult, buildHistory, COMPARE_MAX } from "./product-analytics.mjs";
import { describeProxy } from "./proxy-config.mjs";
import { parserConfigured } from "./parser-client.mjs";
import { parseTerms, matchesTerms, parseNumParam, isoSec, buildSummary, topTopics, recentSummary, alertsNew, trending,
  parseFloatParam, parseCursorId, newsSince, normalizeCountryCode, countryNews, movers, dataSurprises, sentiment, digest } from "./news-logic.mjs";
import { parseIsoDate, parseCodes, parseTicker, parseIndexCodes, getFx, getKeyRate, getQuote, getIndex, getMovers, getFuel } from "./ru-data.mjs";
import { normalizeChannel, parseChannelList, channelLatest, channelSearch } from "./tg.mjs";
import { priceAlert, parseKeywords, parseMatch, parseSince, newsAlert, parseCurrency, parseBound, fxAlertInputError, fxAlert,
  dailyDigest, settleWithin, DIGEST_FX } from "./alerts-logic.mjs";
import { searchWebInputError, webSearchData, pageTextInputError, pageTextData, cryptoPriceInputError, cryptoPriceData,
  cryptoWhalesInputError, cryptoWhalesData, cryptoFundingInputError, cryptoFundingData, summarizeInputError, summarizeLocal } from "./web-crypto-ai.mjs";
import { createNewsAutoloader } from "./news-autoload.mjs";
import { predictMarketsInputError, predictMarketsData, stockSymbolInputError, stockQuoteData, stockHistoryInputError, stockHistoryData,
  secFilingsInputError, secFilingsData, cryptoDerivativesInputError, cryptoDerivativesData, cryptoSentimentInputError, cryptoSentimentData,
  cryptoDexInputError, cryptoDexData, promptInjectionInputError, promptInjectionData, weatherInputError, weatherData } from "./market-extra.mjs";
import { cryptoBriefInputError, stockBriefInputError, cryptoBrief, stockBrief, macroBriefInputError, macroBrief, polymarketBriefInputError, polymarketBrief, defiBriefInputError, defiBrief } from "./briefs.mjs";
import { createTtlCache, withResponseCache, CACHE_TTL_MS } from "./cache.mjs";
import { handleRpc, discoveryCard, specToRemoteTools } from "./remote-mcp.mjs";
import { marketBriefInputError, marketBrief, tokenDueDiligenceInputError, tokenDueDiligence, ruBriefInputError, ruBrief } from "./briefs.mjs";
import { parseSymbols, cryptoPrices, stockQuotes } from "./batches.mjs";
import { createPaidAnalytics, settledRecordFrom, routeFromHookCtx } from "./paid-analytics.mjs";
import {
  tokenReportInputError, premiumTokenReport,
  companyReportInputError, premiumCompanyReport,
  newsSignalsInputError, premiumNewsSignals,
  macroWeeklyInputError, premiumMacroWeekly,
  russiaReportInputError, premiumRussiaReport,
} from "./premium.mjs";
import { createPreviewStore, createRateLimiter, buildPreview, isPreviewRequest } from "./preview.mjs";
import { createPassManager, resolvePassSecret, tierForPassPath } from "./pass.mjs";


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4021);
const HOST = process.env.HOST || "0.0.0.0";
const NEWS_FILE = path.resolve(HERE, process.env.NEWS_FILE || "data/news.jsonl");
const PAY_TO = (process.env.PAY_TO_ADDRESS || "").trim();
const DEV_MODE = process.env.DEV_MODE === "1";
const NETWORK = process.env.X402_NETWORK || "eip155:8453"; // Base mainnet (eip155:84532 = Base Sepolia)
const FACILITATOR_URL = process.env.FACILITATOR_URL || "https://x402.org/facilitator";
const CDP_API_KEY_ID = (process.env.CDP_API_KEY_ID || "").trim();
const CDP_API_KEY_SECRET = (process.env.CDP_API_KEY_SECRET || "").trim();
const USE_CDP = Boolean(CDP_API_KEY_ID && CDP_API_KEY_SECRET);
const FACILITATOR_TYPE = USE_CDP ? "cdp" : (FACILITATOR_URL.includes("x402.org") ? "x402.org" : "custom");
const TESTNETS = new Set(["eip155:84532"]);
const PRICE = process.env.NEWS_PRICE || "$0.0015"; // was env PRICE ($0.003 pinned in the Render env); renamed so the code default applies
const INGEST_TOKEN = (process.env.INGEST_TOKEN || "").trim();
const MAX_ITEMS = 500;

if (PAY_TO && !/^0x[0-9a-fA-F]{40}$/.test(PAY_TO)) {
  console.error(`PAY_TO_ADDRESS is not a valid EVM address: ${PAY_TO}`);
  process.exit(1);
}
if (!PAY_TO && !DEV_MODE) {
  console.error("PAY_TO_ADDRESS is not set. Refusing to start.\n" +
    "Set PAY_TO_ADDRESS=0x... for paid mode, or DEV_MODE=1 for an UNPAID local dev server.");
  process.exit(1);
}
if (PAY_TO && !USE_CDP && FACILITATOR_TYPE === "x402.org" && !TESTNETS.has(NETWORK)) {
  console.error(`Network ${NETWORK} needs a mainnet facilitator: set CDP_API_KEY_ID and CDP_API_KEY_SECRET ` +
    "(x402.org facilitator is testnet-only), or set X402_NETWORK=eip155:84532 for testnet.");
  process.exit(1);
}
const MODE = PAY_TO ? "paid" : "dev-unpaid";

// ---------- store: in-memory (newest MAX_ITEMS) + best-effort JSONL persistence ----------
const store = new Map(); // id -> item
let fileMtime = 0;
const ts = (it) => Date.parse(it.published_at) || 0;
const sorted = () => [...store.values()].sort((a, b) => ts(b) - ts(a) || b.id - a.id);

function trim() {
  if (store.size <= MAX_ITEMS) return;
  for (const it of sorted().slice(MAX_ITEMS)) store.delete(it.id);
}

function normalize(raw) {
  if (!raw || typeof raw !== "object") throw new Error("item must be an object");
  const id = Number(raw.id);
  if (!Number.isInteger(id) || id <= 0) throw new Error("id must be a positive integer");
  if (typeof raw.published_at !== "string" || Number.isNaN(Date.parse(raw.published_at))) throw new Error(`published_at invalid for ${id}`);
  const importance = String(raw.importance || "").toLowerCase();
  if (!["high", "medium", "low"].includes(importance)) throw new Error(`importance invalid for ${id}`);
  if (typeof raw.text_en !== "string" || !raw.text_en.trim()) throw new Error(`text_en missing for ${id}`);
  return {
    id,
    source_url: raw.source_url || `https://t.me/markettwits/${id}`,
    published_at: raw.published_at,
    importance,
    text_en: raw.text_en.trim(),
    posted_to_x: Boolean(raw.posted_to_x),
    buffer_post_id: raw.buffer_post_id || null,
    stored_at: raw.stored_at || new Date().toISOString().replace(/\.\d+Z$/, "Z"),
  };
}

// (Re)load file if it changed (lets a local writer such as store_news.py feed the server too)
function syncFromFile() {
  let st;
  try { st = fs.statSync(NEWS_FILE); } catch { return; }
  if (st.mtimeMs === fileMtime) return;
  fileMtime = st.mtimeMs;
  for (const line of fs.readFileSync(NEWS_FILE, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { const it = normalize(JSON.parse(line)); if (!store.has(it.id)) store.set(it.id, it); } catch { /* skip bad line */ }
  }
  trim();
}

function persist(items) {
  try {
    fs.mkdirSync(path.dirname(NEWS_FILE), { recursive: true });
    fs.appendFileSync(NEWS_FILE, items.map((i) => JSON.stringify(i)).join("\n") + "\n");
    fileMtime = fs.statSync(NEWS_FILE).mtimeMs;
  } catch (e) { console.error("persist failed (ignored):", e.message); }
}

function readNews() { syncFromFile(); return sorted(); }
const publicItem = ({ id, source_url, published_at, importance, text_en }) => ({ id, source_url, published_at, importance, text_en });

function tokenOk(header) {
  if (!INGEST_TOKEN) return false;
  const m = /^Bearer\s+(.+)$/i.exec(header || "");
  if (!m) return false;
  const a = crypto.createHash("sha256").update(m[1].trim()).digest();
  const b = crypto.createHash("sha256").update(INGEST_TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------- app ----------
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true); // behind Render / tunnel: use X-Forwarded-Proto/Host for resource URLs

// Server-side loader: refills the store from t.me/s/markettwits (translated to English) on startup and every few minutes.
const autoloader = createNewsAutoloader({
  addItems: (list) => {
    readNews();
    const added = [];
    for (const raw of list) {
      try { const it = normalize(raw); if (!store.has(it.id)) { store.set(it.id, it); added.push(it); } } catch { /* skip bad item */ }
    }
    if (added.length) { persist(added); trim(); }
    return added.length;
  },
  hasId: (id) => { readNews(); return store.has(id); },
  count: () => { readNews(); return store.size; },
});

app.get("/health", (_req, res) => {
  const items = readNews();
  res.json({ ok: true, mode: MODE, network: NETWORK, facilitator: FACILITATOR_TYPE, price: PRICE, items: items.length, newest_id: items[0]?.id ?? null, ingest: INGEST_TOKEN ? "enabled" : "disabled",
    autoload: autoloader.status(),
    proxy_configured: proxyConfig().configured, parser_configured: parserConfigured() }); // never the proxy/parser host or credentials
});

app.get("/news/sample", (_req, res) => {
  const it = readNews()[0];
  res.json({
    description: `Translated MarketTwits (t.me/markettwits) market news in English. Full feed: GET /news/latest?limit=N (x402, ${PRICE} USDC on ${NETWORK}).`,
    item: it ? { ...publicItem(it), text_en: it.text_en.length > 80 ? it.text_en.slice(0, 80) + "…" : it.text_en } : null,
  });
});

// ---------- OpenAPI discovery (x402scan / @agentcash/discovery v1 structured x-payment-info) ----------
const PUBLIC_URL = (process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
const DEFAULT_PUBLIC_URL = "https://x402-markettwits-news.onrender.com";
const PRICE_USD = String(PRICE).replace(/^\$/, "").trim();
const assetInfo = new Map(); // price -> { asset, amount } resolved once from @x402/evm (USDC address for NETWORK)
async function resolveAsset(price = PRICE) {
  if (assetInfo.has(price)) return assetInfo.get(price);
  let info;
  try {
    const r = await new ExactEvmScheme().parsePrice(price, NETWORK);
    info = { asset: r.asset, amount: r.amount, decimals: 6, name: r.extra?.name || "USDC" };
  } catch { info = { asset: null, amount: null }; }
  assetInfo.set(price, info);
  return info;
}
const NEWS_ITEM_SCHEMA = {
  type: "object",
  required: ["id", "source_url", "published_at", "importance", "text_en"],
  properties: {
    id: { type: "integer", description: "Telegram post id in t.me/markettwits", examples: [389638] },
    source_url: { type: "string", format: "uri", description: "Original Russian post" },
    published_at: { type: "string", format: "date-time", description: "Publication time of the original post (ISO 8601)" },
    importance: { type: "string", enum: ["high", "medium", "low"] },
    text_en: { type: "string", description: "English translation of the post" },
    posted_to_x: { type: "boolean", description: "Whether the item was also posted to X" },
    buffer_post_id: { type: ["string", "null"], description: "Buffer post id when posted to X, else null" },
  },
};

// Same schema without "format" keywords (the bazaar validator's Ajv has no format plugin and warns)
const NEWS_ITEM_SCHEMA_NOFMT = JSON.parse(JSON.stringify(NEWS_ITEM_SCHEMA, (k, v) => (k === "format" ? undefined : v)));

const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#0052ff"/>' +
  '<text x="32" y="43" font-family="Arial,sans-serif" font-size="30" font-weight="700" fill="#fff" text-anchor="middle">MT</text></svg>';
app.get(["/favicon.svg", "/favicon.ico"], (_req, res) => res.type("image/svg+xml").set("Cache-Control", "public, max-age=86400").send(FAVICON_SVG));

// ---------- paid route definitions (shared by x402 middleware, Bazaar extension and OpenAPI) ----------
const LIMIT_PARAM = { type: "integer", minimum: 1, maximum: 50, default: 20, description: "Number of items (newest first)" };
const Q_PARAM = { type: "string", minLength: 1, maxLength: 100,
  description: "Keywords (case-insensitive). Several words = all must match. Hashtags match with or without '#', e.g. 'oil', '#Fed rates'." };
const EXAMPLE_ITEM = { id: 389638, source_url: "https://t.me/markettwits/389638", published_at: "2026-10-20T12:20:00Z",
  importance: "high", text_en: "French government bond yields near 24-year high ahead of protests (Reuters)" };
const HOURS_PARAM = (def, max) => ({ type: "integer", minimum: 1, maximum: max, default: def,
  description: `Look-back window in hours (default ${def}, clamped to 1-${max})` });
const SUMMARY_LIMIT_PARAM = { type: "integer", minimum: 1, maximum: 50, default: 10, description: "Number of latest matching items to summarize (default 10, max 50)" };
const NOFMT = (sch) => JSON.parse(JSON.stringify(sch, (k, v) => (k === "format" ? undefined : v)));
const SHORT_ITEM_SCHEMA = { type: "object", required: ["id", "published_at", "importance", "source_url"], properties: {
  id: NEWS_ITEM_SCHEMA.properties.id, published_at: NEWS_ITEM_SCHEMA.properties.published_at,
  importance: NEWS_ITEM_SCHEMA.properties.importance, source_url: NEWS_ITEM_SCHEMA.properties.source_url } };
const ALERT_ITEM_SCHEMA = { ...SHORT_ITEM_SCHEMA, required: [...SHORT_ITEM_SCHEMA.required, "text_en"],
  properties: { ...SHORT_ITEM_SCHEMA.properties, text_en: NEWS_ITEM_SCHEMA.properties.text_en } };
const ALERTS_OUTPUT_SCHEMA = { type: "object", required: ["query", "hours", "count", "since", "latest_id", "latest_published_at", "items"],
  properties: {
    query: { type: "string" }, hours: { type: "integer", description: "Window actually used (1-168)" },
    count: { type: "integer", description: "Matching items published within the window" },
    since: { type: "string", format: "date-time", description: "Window start (now - hours)" },
    latest_id: { type: ["integer", "null"] }, latest_published_at: { type: ["string", "null"], format: "date-time" },
    items: { type: "array", maxItems: 5, items: ALERT_ITEM_SCHEMA, description: "Up to 5 most recent matching items in the window" },
  } };
const SUMMARY_OUTPUT_SCHEMA = { type: "object", required: ["query", "count", "summary", "items"],
  properties: {
    query: { type: "string" }, count: { type: "integer", description: "Number of matching items summarized" },
    summary: { type: "string", description: "Extractive English summary, 3-5 sentences (lead + de-duplicated headlines)" },
    items: { type: "array", items: SHORT_ITEM_SCHEMA },
  } };
const TOPICS_OUTPUT_SCHEMA = { type: "object", required: ["hours", "items_considered", "topics", "fallback"],
  properties: {
    hours: { type: "integer", description: "Window actually used (1-72)" },
    items_considered: { type: "integer", description: "High-importance items analysed" },
    topics: { type: "array", maxItems: 5, items: { type: "object", required: ["topic", "count"],
      properties: { topic: { type: "string" }, count: { type: "integer", description: "Number of items mentioning the topic" } } } },
    fallback: { type: "boolean", description: "true when no high item fell in the window and the last 20 high items were used" },
    note: { type: "string", description: "Explanation when fallback is true" },
  } };
const RECENT_OUTPUT_SCHEMA = { type: "object", required: ["query", "hours", "since", "count", "high_count", "summary", "items"],
  properties: {
    query: { type: "string" }, hours: { type: "integer", description: "Window actually used (1-168)" },
    since: { type: "string", format: "date-time", description: "Window start (now - hours)" },
    count: { type: "integer", description: "Matching items in the window that were summarized (max 50)" },
    high_count: { type: "integer", description: "How many of them are importance=high" },
    summary: { type: "string", description: "Extractive English summary, 3-5 sentences; 'No news matched \"q\" in the last N hours.' when count is 0" },
    items: { type: "array", maxItems: 50, items: SHORT_ITEM_SCHEMA },
  } };
const ALERTS_NEW_OUTPUT_SCHEMA = { type: "object", required: ["query", "hours", "since", "has_new", "count", "latest"],
  properties: {
    query: { type: "string" }, hours: { type: "integer", description: "Window actually used (1-168)" },
    since: { type: "string", format: "date-time", description: "Window start (now - hours)" },
    has_new: { type: "boolean", description: "true when at least one HIGH-importance item matched q in the window" },
    count: { type: "integer", description: "Number of matching HIGH-importance items in the window" },
    latest: { oneOf: [{ type: "object", required: ["id", "published_at", "text_en", "source_url"], properties: {
      id: NEWS_ITEM_SCHEMA.properties.id, published_at: NEWS_ITEM_SCHEMA.properties.published_at,
      text_en: NEWS_ITEM_SCHEMA.properties.text_en, source_url: NEWS_ITEM_SCHEMA.properties.source_url } }, { type: "null" }],
      description: "Most recent matching HIGH item, or null" },
  } };
const TRENDING_OUTPUT_SCHEMA = { type: "object", required: ["hours", "items_considered", "fallback", "topics"],
  properties: {
    hours: { type: "integer", description: "Window actually used (1-72)" },
    items_considered: { type: "integer", description: "High-importance items analysed in the current window" },
    fallback: { type: "boolean", description: "true when no high item fell in the window: the last 20 high items were used and compared with the 20 before them" },
    note: { type: "string", description: "Explanation when fallback is true" },
    topics: { type: "array", maxItems: 5, items: { type: "object", required: ["topic", "count", "prev_count", "change", "latest_id"],
      properties: {
        topic: { type: "string" }, count: { type: "integer", description: "Items mentioning the topic in the last N hours" },
        prev_count: { type: "integer", description: "Items mentioning it in the previous window of equal length" },
        change: { type: "integer", description: "count - prev_count (positive = rising)" },
        latest_id: { type: "integer", description: "id of the newest item mentioning the topic" },
        latest_source_url: { type: "string", format: "uri", description: "Source URL of that item" },
      } } },
  } };
const PRODUCT_URL_PARAM = { type: "string", minLength: 10, maxLength: 2000,
  description: "Product page URL: https://www.wildberries.ru/catalog/<id>/detail.aspx (also wb.ru, *.wildberries.ru) or https://www.ozon.ru/product/<slug>-<id>/ (also *.ozon.ru)" };
const PRODUCT_OUTPUT_SCHEMA = { type: "object",
  required: ["source", "url", "product_id", "title", "price", "rating", "reviews_count", "availability", "in_stock", "fetched_at"],
  properties: {
    source: { type: "string", enum: ["wildberries", "ozon"] },
    url: { type: "string", format: "uri", description: "Canonical product URL" },
    product_id: { type: "string", description: "Marketplace product id (WB nm id / Ozon SKU)" },
    title: { type: ["string", "null"] },
    price: { type: "object", required: ["amount", "currency"], properties: {
      amount: { type: "number", description: "Current price in RUB" }, currency: { type: "string", enum: ["RUB"] },
      original_amount: { type: "number", description: "List price before discount, when known" },
      as_of: { type: "string", description: "Only for the Wildberries static-CDN fallback: date of the weekly price point (YYYY-MM-DD)" } } },
    rating: { type: ["number", "null"], description: "Average rating 0-5" },
    reviews_count: { type: ["integer", "null"] },
    availability: { type: "string", enum: ["in_stock", "out_of_stock", "unknown"] },
    in_stock: { type: ["boolean", "null"] },
    fetched_at: { type: "string", format: "date-time" },
    data_source: { type: "string", description: "Which upstream answered (e.g. card.wb.ru v4, ozon page json-ld)" },
    via: { type: "string", enum: ["browser", "proxy", "direct"], description: "How the marketplace was reached: headless-browser parser, the server's proxy, or directly" },
    cached: { type: "boolean", description: "true when served from the 10-minute cache" },
  } };
const UPSTREAM_502 = (what) => ({ 502: { description: `${what} The x402 payment is not settled.`,
  content: { "application/json": { schema: { type: "object", required: ["error"], properties: {
    error: { type: "string", enum: ["upstream_unavailable"] }, detail: { type: "string" } } } } } } });
const NUMN = { type: ["number", "null"] };
const COMPARE_ITEM_SCHEMA = { type: "object", required: ["product_id", "url", "title", "price", "in_stock"], properties: {
  product_id: { type: "string" }, source: { type: "string", enum: ["wildberries", "ozon"] }, url: { type: "string", format: "uri" },
  title: { type: ["string", "null"] }, price: { ...NUMN, description: "Current price, RUB (null when this item failed)" },
  original_price: { ...NUMN, description: "List price before discount, when known" }, in_stock: { type: ["boolean", "null"] },
  rating: NUMN, reviews_count: { type: ["integer", "null"] }, data_source: { type: ["string", "null"] },
  price_as_of: { type: "string", description: "Only when the price came from the weekly CDN fallback" },
  error: { type: "string", enum: ["upstream_unavailable", "out_of_stock_no_price"], description: "Present only on failed items" },
  detail: { type: "string" } } };
const PICK_SCHEMA = { type: ["object", "null"], properties: { product_id: { type: "string" }, url: { type: "string" }, title: { type: ["string", "null"] }, price: { type: "number" } } };
const COMPARE_OUTPUT_SCHEMA = { type: "object",
  required: ["count", "succeeded", "items", "cheapest", "most_expensive", "price_diff", "in_stock_count", "all_in_stock", "fetched_at"],
  properties: {
    count: { type: "integer" }, succeeded: { type: "integer", description: "Items that returned a price (>= 2, else 502)" },
    items: { type: "array", items: COMPARE_ITEM_SCHEMA, description: "In request order; failed items carry error/detail" },
    cheapest: PICK_SCHEMA, most_expensive: PICK_SCHEMA,
    price_diff: { type: ["object", "null"], properties: { abs: { type: "number", description: "most_expensive - cheapest, RUB" },
      percent: { ...NUMN, description: "abs / cheapest * 100" } } },
    in_stock_count: { type: "integer" }, all_in_stock: { type: "boolean", description: "true only if every requested item is in stock" },
    currency: { type: "string", enum: ["RUB"] }, fetched_at: { type: "string", format: "date-time" } } };
const MONITOR_OUTPUT_SCHEMA = { type: "object",
  required: ["below_target", "current_price", "target_price", "diff_abs", "diff_percent", "in_stock", "checked_at", "product_id", "url"],
  properties: {
    url: { type: "string", format: "uri" }, product_id: { type: "string" }, title: { type: ["string", "null"] },
    below_target: { type: "boolean", description: "current_price <= target_price and the product is not out of stock (false when there is no current price)" },
    current_price: { ...NUMN, description: "RUB; null only when the product is out of stock with no price" },
    original_price: NUMN, target_price: { type: "number" }, currency: { type: "string", enum: ["RUB"] },
    diff_abs: { ...NUMN, description: "current_price - target_price (negative = below target)" },
    diff_percent: { ...NUMN, description: "diff_abs / target_price * 100" },
    in_stock: { type: ["boolean", "null"] }, note: { type: "string" },
    product: { type: "object", description: "Full /product/info-style product object" },
    checked_at: { type: "string", format: "date-time" } } };
const HISTORY_OUTPUT_SCHEMA = { type: "object", required: ["product_id", "url", "current", "points", "stats", "change_30d", "history_limited", "checked_at"],
  properties: {
    url: { type: "string", format: "uri" }, product_id: { type: "string" }, source: { type: "string" }, title: { type: ["string", "null"] },
    currency: { type: "string", enum: ["RUB"] },
    current: { type: "object", properties: { price: { type: "number" }, original_price: NUMN,
      source: { type: "string", enum: ["live", "weekly_cdn", "observed"] }, date: { type: "string" } } },
    points: { type: "array", description: "Oldest first", items: { type: "object", required: ["date", "price", "source"], properties: {
      date: { type: "string", description: "YYYY-MM-DD for weekly_cdn points, ISO date-time for observed/live" },
      price: { type: "number" }, source: { type: "string", enum: ["weekly_cdn", "observed", "live"] } } } },
    stats: { type: "object", properties: { min: { type: "number" }, max: { type: "number" }, avg: { type: "number" }, count: { type: "integer" },
      from: { type: "string" }, to: { type: "string" } } },
    change_30d: { type: ["object", "null"], description: "current vs. the latest point at least 30 days old (null if none)", properties: {
      vs_date: { type: "string" }, vs_price: { type: "number" }, abs: { type: "number" }, percent: { type: "number" } } },
    history_limited: { type: "boolean", description: "true when only the current price is available" }, note: { type: "string" },
    sources: { type: "object", properties: { weekly_cdn: { type: "integer" }, observed: { type: "integer" }, live: { type: "integer" } } },
    checked_at: { type: "string", format: "date-time" } } };
const PRODUCT_URLS_PARAM = { type: "string", minLength: 20, maxLength: 10000,
  description: `2-${COMPARE_MAX} comma-separated product URLs (Wildberries; Ozon is accepted but currently blocked by its anti-bot). ` +
    "Alternatively repeat url= instead." };
const TARGET_PRICE_PARAM = { type: "string", pattern: "^[0-9]+([.,][0-9]+)?$", description: "Target price in RUB, a positive number (e.g. 1500 or 1499.90)" };
// ---------- news v3 (since / movers / country / data-surprises / sentiment / digest) ----------
const BRIEF_SCHEMA = { type: "object", required: ["id", "published_at", "importance", "headline", "source_url"], properties: {
  ...SHORT_ITEM_SCHEMA.properties, headline: { type: "string", description: "First meaningful line, emoji removed" } } };
const TOPIC_COUNT_SCHEMA = { type: "array", items: { type: "object", properties: { topic: { type: "string" }, count: { type: "integer" } } } };
const SINCE_ID_PARAM = { type: "string", pattern: "^[0-9]{1,15}$", description: "Last item id you already have (0 = from the oldest stored item). Items with a larger id are returned, oldest first." };
const SINCE_LIMIT_PARAM = { type: "integer", minimum: 1, maximum: 100, default: 50, description: "Max items per page (default 50, max 100)" };
const MIN_PCT_PARAM = { type: "string", pattern: "^[0-9]+([.,][0-9]+)?$", default: "0", description: "Minimum absolute move in percent (default 0, max 100), e.g. 3 or 2.5" };
const COUNTRY_PARAM = { type: "string", pattern: "^[A-Za-z]{2}$", description: "ISO 3166-1 alpha-2 country code (e.g. US, RU, CN, UA, IR, GB; UK = GB; EU accepted)" };
const IMPORTANCE_PARAM = { type: "string", enum: ["all", "high", "medium", "low"], default: "all", description: "Importance filter (default all)" };
const Q_OPT_PARAM = { ...Q_PARAM, description: "Optional keyword filter (same matching as /news/search)" };
const SINCE_OUTPUT_SCHEMA = { type: "object", required: ["since_id", "count", "has_more", "next_id", "items"], properties: {
  since_id: { type: "integer" }, count: { type: "integer" }, has_more: { type: "boolean", description: "More items after this page: call again with id=next_id" },
  next_id: { type: "integer", description: "Pass as id= on the next call (= since_id when nothing new)" },
  latest_id: { type: ["integer", "null"], description: "Newest id in the store" }, items: { type: "array", items: NEWS_ITEM_SCHEMA, description: "Oldest first" } } };
const MOVER_SCHEMA = { type: "object", required: ["ticker", "pct", "id", "published_at"], properties: {
  ticker: { type: "string" }, name: { type: ["string", "null"] }, pct: { type: "number", description: "Reported move in percent (signed)" },
  country: { type: ["string", "null"], description: "ISO code from the flag before the ticker" }, id: { type: "integer" },
  published_at: { type: "string", format: "date-time" }, importance: { type: "string" }, source_url: { type: "string", format: "uri" }, headline: { type: "string" } } };
const MOVERS_OUTPUT_SCHEMA = { type: "object", required: ["hours", "min_pct", "since", "tickers_found", "gainers", "losers"], properties: {
  hours: { type: "integer" }, min_pct: { type: "number" }, since: { type: "string", format: "date-time" },
  tickers_found: { type: "integer", description: "Distinct tickers with a '#TICKER = ±X%' mention in the window (newest mention per ticker)" },
  gainers: { type: "array", items: MOVER_SCHEMA, description: "Top 10, largest first" }, losers: { type: "array", items: MOVER_SCHEMA, description: "Top 10, most negative first" } } };
const COUNTRY_OUTPUT_SCHEMA = { type: "object", required: ["code", "hours", "count", "high_count", "latest", "top_topics"], properties: {
  code: { type: "string" }, flag: { type: ["string", "null"] }, hours: { type: "integer" }, importance: { type: "string" }, since: { type: "string", format: "date-time" },
  count: { type: "integer" }, high_count: { type: "integer" }, by_flag: { type: "integer", description: "Matches by flag emoji (the rest by country keywords)" },
  share_of_window: { type: "number", description: "Percent of all items in the window" }, top_topics: TOPIC_COUNT_SCHEMA,
  latest: { type: "array", items: BRIEF_SCHEMA, description: "Up to 10, newest first" } } };
const SURPRISE_SCHEMA = { type: "object", required: ["kind", "indicator", "actual", "expected", "surprise", "direction", "id"], properties: {
  kind: { type: "string", enum: ["macro", "earnings"] }, indicator: { type: "string" }, ticker: { type: "string" },
  actual: { type: "number" }, expected: { type: "number" }, previous: NUMN, unit: { type: ["string", "null"], description: "%, M, B, K, $, '% m/m' ..." },
  surprise: { type: "number", description: "actual - expected (same unit)" }, surprise_pct: { ...NUMN, description: "surprise / |expected| * 100" },
  direction: { type: "string", enum: ["above", "below", "inline"] }, id: { type: "integer" }, published_at: { type: "string", format: "date-time" },
  importance: { type: "string" }, source_url: { type: "string", format: "uri" } } };
const SURPRISES_OUTPUT_SCHEMA = { type: "object", required: ["hours", "count", "above", "below", "items"], properties: {
  hours: { type: "integer" }, query: { type: ["string", "null"] }, since: { type: "string", format: "date-time" }, count: { type: "integer" },
  above: { type: "integer" }, below: { type: "integer" }, items: { type: "array", items: SURPRISE_SCHEMA, description: "Newest first, max 50" } } };
const SCORED_SCHEMA = { ...BRIEF_SCHEMA, properties: { ...BRIEF_SCHEMA.properties, score: { type: "number" } } };
const SENTIMENT_OUTPUT_SCHEMA = { type: "object", required: ["query", "hours", "count", "bullish", "bearish", "neutral", "score", "label", "method"], properties: {
  query: { type: "string" }, hours: { type: "integer" }, since: { type: "string", format: "date-time" }, count: { type: "integer" },
  bullish: { type: "integer" }, bearish: { type: "integer" }, neutral: { type: "integer" },
  score: { type: "number", minimum: -1, maximum: 1, description: "(bullish - bearish) / count" },
  label: { type: "string", enum: ["bullish", "bearish", "neutral", "no_data"] }, method: { type: "string", enum: ["heuristic"] }, note: { type: "string" },
  examples: { type: "object", properties: { bullish: { type: "array", items: SCORED_SCHEMA }, bearish: { type: "array", items: SCORED_SCHEMA } } } } };
const DIGEST_SECTION_SCHEMA = { type: "object", properties: { count: { type: "integer" }, high_count: { type: "integer" }, items: { type: "array", items: BRIEF_SCHEMA } } };
const DIGEST_OUTPUT_SCHEMA = { type: "object", required: ["hours", "count", "sections", "top_topics"], properties: {
  hours: { type: "integer" }, since: { type: "string", format: "date-time" }, count: { type: "integer" }, high_count: { type: "integer" },
  sections: { type: "object", properties: Object.fromEntries(["central_banks", "macro", "energy", "equities", "crypto", "geopolitics"].map((k) => [k, DIGEST_SECTION_SCHEMA])) },
  unclassified_count: { type: "integer" }, top_topics: TOPIC_COUNT_SCHEMA, note: { type: "string" } } };
const EX_BRIEF = { id: 389795, published_at: "2026-10-21T10:02:00Z", importance: "high", headline: "SPCX = +9%: SpaceX posted a quarterly profit for the first time", source_url: "https://t.me/markettwits/389795" };
// ---------- RU market data + Telegram (cbr.ru, iss.moex.com, rosstat.gov.ru, t.me) ----------
const STR = { type: "string" }, STRN = { type: ["string", "null"] }, INT = { type: "integer" }, NUM = { type: "number" }, INTN = { type: ["integer", "null"] };
const META_PROPS = { source: STR, via: { type: "string", enum: ["direct", "proxy"] }, cached: { type: "boolean" },
  stale: { type: "boolean", description: "true when the upstream failed and a recent cached copy was served" }, fetched_at: { type: "string", format: "date-time" } };
const NOT_FOUND_404 = (what) => ({ 404: { description: `${what} The x402 payment is not settled.`,
  content: { "application/json": { schema: { type: "object", required: ["error"], properties: { error: { type: "string", enum: ["not_found"] }, detail: STR } } } } } });
const FX_RATE_SCHEMA = { type: "object", required: ["code", "nominal", "value", "per_unit"], properties: { code: STR, name: STRN, nominal: INT,
  value: { type: "number", description: "RUB per `nominal` units" }, per_unit: { type: "number", description: "RUB per 1 unit" },
  prev_per_unit: NUMN, change: NUMN, change_pct: NUMN } };
const FX_OUTPUT_SCHEMA = { type: "object", required: ["base", "date", "count", "rates"], properties: { ...META_PROPS, base: { type: "string", enum: ["RUB"] },
  date: { type: "string", format: "date", description: "Date the official rates are set for" }, requested_date: STRN, previous_date: STRN,
  count: INT, rates: { type: "array", items: FX_RATE_SCHEMA }, missing: { type: "array", items: STR, description: "Requested codes CBR does not quote" }, note: STR } };
const KEYRATE_OUTPUT_SCHEMA = { type: "object", required: ["rate", "as_of", "changes"], properties: { ...META_PROPS, unit: STR,
  rate: { type: "number", description: "Current key rate, % per annum" }, as_of: { type: "string", format: "date" }, effective_since: STRN,
  previous_rate: NUMN, last_change_bp: INTN, months: INT, max_in_window: NUM, min_in_window: NUM,
  changes: { type: "array", description: "Rate changes in the window, newest first", items: { type: "object", properties: {
    date: { type: "string", format: "date" }, rate: NUM, prev_rate: NUM, change_bp: INT } } } } };
const QUOTE_OUTPUT_SCHEMA = { type: "object", required: ["ticker", "board", "price", "price_source", "delayed"], properties: { ...META_PROPS,
  ticker: STR, board: STR, short_name: STRN, name: STRN, isin: STRN, currency: STRN, lot_size: INTN,
  price: { ...NUMN, description: "Last trade, or previous close before the first trade of the session" },
  price_source: { type: "string", enum: ["last_trade", "previous_close"] }, last: NUMN, prev_close: NUMN, prev_date: STRN,
  change: NUMN, change_pct: NUMN, open: NUMN, high: NUMN, low: NUMN, bid: NUMN, offer: NUMN, waprice: NUMN, volume: NUMN, value_rub: NUMN,
  num_trades: INTN, market_cap_rub: NUMN, trading_status: STRN, updated_at: STRN, trade_date: STRN, note: STR,
  delayed: { type: "boolean", enum: [true] }, delay_minutes: INT, note_delay: STR } };
const INDEX_ITEM_SCHEMA = { type: "object", required: ["code"], properties: { code: STR, name: STRN, value: NUMN, prev_close: NUMN, change: NUMN, change_pct: NUMN,
  open: NUMN, high: NUMN, low: NUMN, month_change_pct: NUMN, year_change_pct: NUMN, annual_high: NUMN, annual_low: NUMN,
  value_traded_rub: NUMN, currency: STRN, trade_date: STRN, updated_at: STRN } };
const INDEX_OUTPUT_SCHEMA = { type: "object", required: ["mode", "count", "items"], properties: { ...META_PROPS,
  mode: { type: "string", enum: ["quote", "list"], description: "list when code=list (items are {code, name})" }, count: INT,
  items: { type: "array", items: INDEX_ITEM_SCHEMA }, missing: { type: "array", items: STR }, delayed: { type: "boolean" }, delay_minutes: INT, note_delay: STR } };
const MOEX_MOVER_SCHEMA = { type: "object", required: ["ticker", "pct"], properties: { ticker: STR, name: STRN, price: NUMN,
  pct: { type: "number", description: "Change vs previous close, %" }, value: { ...NUMN, description: "Turnover, RUB" }, prev_close: NUMN, updated_at: STRN, trade_date: STRN } };
const MOEX_MOVERS_OUTPUT_SCHEMA = { type: "object", required: ["mode", "gainers", "losers"], properties: { ...META_PROPS, board: STR,
  mode: { type: "string", enum: ["live", "previous_session"], description: "previous_session before the first trades of the day" },
  as_of: STRN, limit: INT, min_value_rub: NUM, universe: INT, advancers: INT, decliners: INT, unchanged: INT,
  gainers: { type: "array", items: MOEX_MOVER_SCHEMA }, losers: { type: "array", items: MOEX_MOVER_SCHEMA }, note: STR,
  delayed: { type: "boolean" }, delay_minutes: INT, note_delay: STR } };
const FUEL_PRICE_SCHEMA = { type: "object", required: ["fuel", "price", "as_of"], properties: {
  fuel: { type: "string", enum: ["ai92", "ai95", "ai98", "diesel", "petrol_avg"] }, name: STR, label_ru: STRN, price: { type: "number", description: "RUB per litre" },
  as_of: { type: "string", format: "date" }, prev_price: NUMN, prev_date: STRN, change: NUMN, change_pct: NUMN, change_4w_pct: NUMN, change_ytd_pct: NUMN,
  history: { type: "array", items: { type: "object", properties: { date: { type: "string", format: "date" }, price: NUM } } } } };
const FUEL_OUTPUT_SCHEMA = { type: "object", required: ["as_of", "unit", "prices", "source_url"], properties: { ...META_PROPS, source_url: { type: "string", format: "uri" },
  as_of: STRN, unit: STR, region: STR, prices: { type: "array", items: FUEL_PRICE_SCHEMA }, note: STR, stale_reason: STR } };
const TG_MSG_SCHEMA = { type: "object", required: ["id", "channel", "date", "text", "link"], properties: { id: INT, channel: STR,
  date: { type: ["string", "null"], format: "date-time" }, text: STR, views: INTN, views_raw: STRN, link: { type: "string", format: "uri" },
  media: { type: "array", items: { type: "string", enum: ["photo", "video", "document", "poll"] } }, edited: { type: "boolean" }, forwarded_from: STR } };
const TG_LATEST_OUTPUT_SCHEMA = { type: "object", required: ["channel", "count", "items"], properties: { ...META_PROPS, channel: STR, title: STRN,
  subscribers: INTN, subscribers_raw: STRN, count: INT, pages: INT, items: { type: "array", items: TG_MSG_SCHEMA, description: "Newest first" } } };
const TG_SEARCH_OUTPUT_SCHEMA = { type: "object", required: ["query", "channels", "count", "items", "per_channel"], properties: { ...META_PROPS,
  query: STR, channels: { type: "array", items: STR }, count: INT, items: { type: "array", items: TG_MSG_SCHEMA, description: "Merged, newest first" },
  per_channel: { type: "array", items: { type: "object", properties: { channel: STR, title: STRN, count: INT, error: STR, detail: STR } } }, note: STR } };
const FX_DATE_PARAM = { type: "string", format: "date", description: "Rates date YYYY-MM-DD (default: latest set by CBR; 1992-07-01 .. tomorrow)" };
const FX_CODES_PARAM = { type: "string", pattern: "^[A-Za-z]{3}(,[A-Za-z]{3}){0,29}$", description: "Comma-separated ISO currency codes (default: all ~55 CBR currencies), e.g. USD,EUR,CNY" };
const MONTHS_PARAM = { type: "integer", minimum: 1, maximum: 120, default: 24, description: "History window in months for `changes` (default 24, max 120)" };
const TICKER_PARAM = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,11}$", description: "MOEX ticker (SECID) on the shares market, e.g. SBER, GAZP, LKOH, YDEX, T" };
const INDEX_CODE_PARAM = { type: "string", pattern: "^([A-Za-z0-9]{2,16}(,[A-Za-z0-9]{2,16}){0,4}|list)$", default: "IMOEX",
  description: "Index code(s), up to 5 comma-separated (default IMOEX; e.g. RTSI, MOEXBMI, MOEXOG), or `list` for the catalogue of stock indices" };
const MOVERS_LIMIT_PARAM = { type: "integer", minimum: 1, maximum: 50, default: 10, description: "Gainers and losers to return (each side, default 10, max 50)" };
const MIN_VALUE_PARAM = { type: "string", pattern: "^[0-9]+([.,][0-9]+)?$", default: "5000000", description: "Minimum turnover in RUB to count a stock (default 5000000; filters illiquid names)" };
const WEEKS_PARAM = { type: "integer", minimum: 0, maximum: 52, default: 4, description: "Weekly history points to include per fuel (0-52, default 4)" };
const CHANNEL_PARAM = { type: "string", pattern: "^@?[A-Za-z][A-Za-z0-9_]{3,31}$", description: "Public Telegram channel username (5-32 chars; '@name' or a t.me link also accepted), e.g. markettwits" };
const CHANNELS_PARAM = { type: "string", description: "1-5 comma-separated public channel usernames, e.g. markettwits,rbc_news" };
const TG_LIMIT_PARAM = { type: "integer", minimum: 1, maximum: 50, default: 20, description: "Messages to return (default 20, max 50)" };
const DATA_502 = (what) => UPSTREAM_502(`${what} unreachable or returned an unexpected response.`);
// ---------- alerts + daily digest ----------
const KEYWORDS_PARAM = { type: "string", minLength: 1, maxLength: 100,
  description: "1-10 keywords separated by commas or spaces (case-insensitive, '#' optional), e.g. 'oil,OPEC' or 'Fed rates'. match=any (default): any keyword; match=all: every keyword." };
const ALERT_SINCE_PARAM = { type: "string", maxLength: 40,
  description: "News item id you already have (same cursor as /news/since: larger ids are new) or an ISO 8601 time (published after it). Default: last 24 hours." };
const MATCH_PARAM = { type: "string", enum: ["any", "all"], default: "any", description: "any (default): an item matching any keyword triggers; all: every keyword must appear" };
const CURRENCY_PARAM = { type: "string", pattern: "^[A-Za-z]{3}$", description: "ISO currency code quoted by the Bank of Russia, e.g. USD, EUR, CNY" };
const BOUND_PARAM = (which) => ({ type: "string", pattern: "^[0-9]+([.,][0-9]+)?$",
  description: `${which} bound in RUB per 1 unit of the currency (e.g. ${which === "Lower" ? "75" : "95"}). Give min and/or max.` });
const DIGEST_LIMIT_PARAM = { type: "integer", minimum: 1, maximum: 20, default: 7, description: "Number of top news headlines (default 7, max 20)" };
const PRICE_ALERT_OUTPUT_SCHEMA = { type: "object", required: ["triggered", "current_price", "target_price", "marketplace", "product_id", "url", "checked_at"],
  properties: {
    triggered: { type: "boolean", description: "true when current_price <= target_price and the product is in stock" },
    current_price: { ...NUMN, description: "RUB; null only when out of stock with no price" }, target_price: { type: "number" },
    currency: { type: "string", enum: ["RUB"] }, diff_abs: { ...NUMN, description: "current_price - target_price (negative = below target)" }, diff_percent: NUMN,
    in_stock: { type: ["boolean", "null"] }, marketplace: { type: "string", enum: ["wildberries", "ozon"] }, url: { type: "string", format: "uri" },
    product_id: { type: "string" }, title: { type: ["string", "null"] }, original_price: NUMN, note: { type: "string" },
    supported_marketplaces: { type: "object", description: "Which marketplaces currently work" }, checked_at: { type: "string", format: "date-time" } } };
const NEWS_ALERT_ITEM_SCHEMA = { ...BRIEF_SCHEMA, properties: { ...BRIEF_SCHEMA.properties, text_en: { type: "string" },
  matched: { type: "array", items: { type: "string" }, description: "Keywords found in this item" } } };
const NEWS_ALERT_OUTPUT_SCHEMA = { type: "object", required: ["triggered", "count", "items", "keywords", "since", "next_since"], properties: {
  triggered: { type: "boolean", description: "true when at least one new HIGH-importance item matched" }, query: { type: "string" },
  keywords: { type: "array", items: { type: "string" } }, match: { type: "string", enum: ["any", "all"] }, importance: { type: "string", enum: ["high"] },
  since: { type: "object", description: "{mode:'id', id} or {mode:'time', time}" }, count: { type: "integer", description: "All matching new items" },
  items: { type: "array", maxItems: 20, items: NEWS_ALERT_ITEM_SCHEMA, description: "Up to 20, newest first" },
  latest_id: { type: ["integer", "null"], description: "Newest id in the store" },
  next_since: { type: "string", description: "Pass as since= on the next poll to get only newer items" } } };
const FX_ALERT_OUTPUT_SCHEMA = { type: "object", required: ["triggered", "code", "rate", "min", "max", "breach", "date"], properties: {
  triggered: { type: "boolean" }, code: STR, name: STRN, rate: { type: "number", description: "Official CBR rate, RUB per 1 unit" },
  min: NUMN, max: NUMN, breach: { type: ["string", "null"], enum: ["below_min", "above_max", null] },
  distance: { ...NUMN, description: "rate - breached bound (null when inside the range)" }, unit: STR, nominal: INT, value: NUM,
  prev_rate: NUMN, change_pct: NUMN, date: { type: "string", format: "date", description: "Date the CBR rate is set for" }, ...META_PROPS } };
const DAILY_DIGEST_OUTPUT_SCHEMA = { type: "object", required: ["date", "partial", "key_rate", "fx", "fuel", "news"], properties: {
  date: { type: "string", format: "date" }, generated_at: { type: "string", format: "date-time" },
  partial: { type: "boolean", description: "true when a section is null (see notes)" },
  key_rate: { type: ["object", "null"], properties: { rate: NUM, as_of: STR, effective_since: STRN, previous_rate: NUMN, last_change_bp: INTN, unit: STR } },
  fx: { type: ["object", "null"], properties: { date: STR, base: STR, rates: { type: "array", items: { type: "object", properties: {
    code: STR, rate: NUM, change: NUMN, change_pct: NUMN } } } } },
  fuel: { type: ["object", "null"], description: "null when Rosstat is slow/unreachable (the call still succeeds)", properties: { as_of: STRN, unit: STR,
    prices: { type: "array", items: { type: "object", properties: { fuel: STR, price: NUM, change: NUMN, change_pct: NUMN } } } } },
  news: { type: "object", properties: { window_hours: INT, high_count_24h: INT, fallback: { type: "boolean" },
    top: { type: "array", items: BRIEF_SCHEMA }, top_topics: TOPIC_COUNT_SCHEMA } },
  notes: { type: "array", items: STR }, sources: { type: "object" } } };
// ---------- web search, page extraction, crypto data & local AI summarize ----------
const WEB_Q_PARAM = { type: "string", minLength: 1, maxLength: 200, description: "Search query (1-200 characters)" };
const WEB_LIMIT_PARAM = { type: "integer", minimum: 1, maximum: 10, default: 5, description: "Maximum results (default 5, max 10)" };
const PAGE_URL_PARAM = { type: "string", format: "uri", minLength: 8, maxLength: 2048, description: "Public http/https URL to extract main text/markdown from (localhost/private/metadata IPs blocked)" };
const PAGE_MAX_CHARS_PARAM = { type: "integer", minimum: 200, maximum: 50000, default: 15000, description: "Maximum characters to return (default 15000, max 50000)" };
const CRYPTO_SYMBOL_PARAM = { type: "string", pattern: "^[A-Za-z0-9-]{1,32}$", description: "Crypto ticker or CoinGecko id, e.g. BTC, ETH, SOL, DOGE, PEPE" };
const CRYPTO_CURRENCY_PARAM = { type: "string", enum: ["usd", "eur", "rub", "gbp", "btc", "eth"], default: "usd", description: "Quote currency (default usd)" };
const WHALE_TOKEN_PARAM = { type: "string", minLength: 1, maxLength: 42, description: "Crypto symbol (e.g. BTC, ETH, SOL, PEPE) or Ethereum ERC-20 contract address (0x...)" };
const WHALE_LIMIT_PARAM = { type: "integer", minimum: 1, maximum: 20, default: 10, description: "Maximum large trades / mempool txs to return (default 10, max 20)" };
const FUNDING_SYMBOL_PARAM = { type: "string", pattern: "^[A-Za-z0-9]{1,15}$", description: "Perpetual swap base symbol, e.g. BTC, ETH, SOL, DOGE, XRP" };
const SUMMARIZE_TEXT_PARAM = { type: "string", minLength: 20, maxLength: 50000, description: "Source text to summarize locally (20-50000 characters, English or Russian)" };
const SUMMARIZE_SENTENCES_PARAM = { type: "integer", minimum: 1, maximum: 10, default: 3, description: "Number of key sentences to extract (default 3, max 10)" };

const WEB_SEARCH_OUTPUT_SCHEMA = { type: "object", required: ["query", "count", "results", "source", "fetched_at"], properties: {
  query: STR, count: INT,
  results: { type: "array", items: { type: "object", required: ["title", "url", "snippet"], properties: {
    title: STR, url: { type: "string", format: "uri" }, snippet: STR, published: STR } } },
  ...META_PROPS } };
const PAGE_TEXT_OUTPUT_SCHEMA = { type: "object", required: ["url", "final_url", "text", "word_count", "char_count", "truncated", "fetched_at"], properties: {
  url: { type: "string", format: "uri" }, final_url: { type: "string", format: "uri" }, title: STRN, description: STRN,
  content_type: STR, text: STR, word_count: INT, char_count: INT, full_char_count: INT, truncated: { type: "boolean" },
  cached: { type: "boolean" }, fetched_at: { type: "string", format: "date-time" } } };
const CRYPTO_PRICE_OUTPUT_SCHEMA = { type: "object", required: ["symbol", "currency", "price", "source", "fetched_at"], properties: {
  symbol: STR, coingecko_id: STRN, currency: STR, price: NUM, change_24h_pct: NUMN, high_24h: NUMN, low_24h: NUMN,
  volume_24h: NUMN, market_cap: NUMN, ...META_PROPS } };
const CRYPTO_WHALES_OUTPUT_SCHEMA = { type: "object", required: ["token", "data_type", "note", "large_trades", "sources", "fetched_at"], properties: {
  token: STR, symbol: STRN, data_type: STR, note: STR,
  whale_flow: { type: ["object", "null"], properties: { sampled_trades: INT, total_volume_usd: NUM, buy_volume_usd: NUM, sell_volume_usd: NUM, net_flow_usd: NUM, buy_share_pct: NUMN, largest_trade_usd: NUM } },
  large_trades: { type: "array", items: { type: "object", properties: { trade_id: STR, side: STR, price: NUM, size: NUM, usd_value: NUM, timestamp: { type: "string", format: "date-time" } } } },
  mempool_txs: { type: "array", items: { type: "object", properties: { txid: STR, btc_value: NUM, est_usd_value: NUM, fee_sats: INT, vsize: INT } } },
  onchain_token_info: { type: "object", properties: { chain: STR, address: STR, name: STRN, symbol: STRN, holders_count: INTN, transfers_count: INTN, txs_count: INTN, price_usd: NUMN, market_cap_usd: NUMN, volume_24h_usd: NUMN } },
  sources: { type: "array", items: STR }, cached: { type: "boolean" }, fetched_at: { type: "string", format: "date-time" } } };
const CRYPTO_FUNDING_OUTPUT_SCHEMA = { type: "object", required: ["symbol", "exchange", "instrument", "funding_rate", "funding_rate_pct", "source", "fetched_at"], properties: {
  symbol: STR, exchange: STR, instrument: STR, funding_rate: NUM, funding_rate_pct: NUM, annualized_rate_pct: NUM,
  funding_interval_hours: INT, next_funding_rate: NUMN, next_funding_time: STRN, mark_price: NUMN,
  open_interest_usd: NUMN, open_interest_base: NUMN, ...META_PROPS } };
const AI_SUMMARIZE_OUTPUT_SCHEMA = { type: "object", required: ["summary", "sentences", "keywords", "original_sentences", "returned_sentences", "original_chars", "summary_chars", "compression_ratio", "method"], properties: {
  summary: STR, sentences: { type: "array", items: STR }, keywords: { type: "array", items: STR },
  original_sentences: INT, returned_sentences: INT, original_chars: INT, summary_chars: INT,
  compression_ratio: NUM, method: STR } };
const EX_T = "2026-10-20T12:20:00Z";
const PAID_ROUTES = [
  { path: "/news/latest", operationId: "getLatestNews", summary: "Latest translated MarketTwits news (newest first)",
    description: "Latest translated MarketTwits news (newest first), limit 1-50",
    params: { limit: LIMIT_PARAM }, required: [], example: { limit: 20 } },
  { path: "/news/important", operationId: "getImportantNews", summary: "High-importance news only (newest first)",
    description: "Only importance=high MarketTwits news (newest first), limit 1-50",
    params: { limit: LIMIT_PARAM }, required: [], example: { limit: 20 } },
  { path: "/news/search", operationId: "searchNews", summary: "Keyword search in translated news (newest first)",
    description: "Case-insensitive keyword search in translated MarketTwits news (all words must match), limit 1-50",
    params: { q: Q_PARAM, limit: LIMIT_PARAM }, required: ["q"], example: { q: "oil", limit: 20 }, badRequest: true },
  { path: "/news/alerts/check", operationId: "checkNewsAlert", price: "$0.002",
    summary: "Keyword alert check: how many matching items in the last N hours",
    description: "Count of news matching q (same matching as /news/search) published in the last N hours (1-168, default 24), plus the 5 most recent",
    params: { q: Q_PARAM, hours: HOURS_PARAM(24, 168) }, required: ["q"], example: { q: "oil", hours: 24 }, badRequest: true,
    outputSchema: ALERTS_OUTPUT_SCHEMA, ok200: "Alert check result (count 0 and items [] when nothing matched)",
    outputExample: { query: "oil", hours: 24, count: 1, since: "2026-10-19T12:20:00Z", latest_id: 389638, latest_published_at: EX_T,
      items: [EXAMPLE_ITEM] } },
  { path: "/news/summary", operationId: "summarizeNews", price: "$0.004",
    summary: "Short extractive English summary of the latest news on a keyword",
    description: "3-5 sentence extractive summary of the latest news matching q (limit 1-50, default 10): lead sentence + de-duplicated headlines, high-importance first",
    params: { q: Q_PARAM, limit: SUMMARY_LIMIT_PARAM }, required: ["q"], example: { q: "oil", limit: 10 }, badRequest: true,
    outputSchema: SUMMARY_OUTPUT_SCHEMA, ok200: "Summary (count 0 and a 'No recent news matched' summary when nothing matched)",
    outputExample: { query: "oil", count: 1, summary: `1 matching item for "oil" since 2026-10-20 12:20 UTC; 1 high-importance. ` +
      "Oil — API inventories: CRUDE = -4.931M (expected -1.3M / previous -11.12M). Most recent matching item published 2026-10-20 12:20 UTC.",
      items: [{ id: 389638, published_at: EX_T, importance: "high", source_url: "https://t.me/markettwits/389638" }] } },
  { path: "/news/top-topics", operationId: "getTopTopics", price: "$0.0025",
    summary: "Top 5 keywords/hashtags in high-importance news of the last N hours",
    description: "Top 5 topics (hashtags, names, keywords; counted once per item) across high-importance news of the last N hours (1-72, default 6)",
    params: { hours: HOURS_PARAM(6, 72) }, required: [], example: { hours: 6 }, badRequest: true,
    badRequestText: "hours is not a number. Returned before payment.",
    outputSchema: TOPICS_OUTPUT_SCHEMA, ok200: "Top topics",
    outputExample: { hours: 6, items_considered: 12, topics: [{ topic: "Ukraine", count: 7 }, { topic: "Iran", count: 4 }], fallback: false } },
  { path: "/news/summary/recent", operationId: "summarizeRecentNews", price: "$0.0035",
    summary: "Extractive English summary of news on a keyword from the last N hours",
    description: "3-5 sentence extractive summary of news matching q published in the last N hours (1-168, default 12; up to 50 items), " +
      "with high_count. Use for 'what happened with X today'.",
    params: { q: Q_PARAM, hours: HOURS_PARAM(12, 168) }, required: ["q"], example: { q: "Iran", hours: 12 }, badRequest: true,
    outputSchema: RECENT_OUTPUT_SCHEMA, ok200: "Summary of the window (count 0 and 'No news matched \"q\" in the last N hours.' when nothing matched)",
    outputExample: { query: "Iran", hours: 12, since: "2026-10-20T00:20:00Z", count: 1, high_count: 1,
      summary: `1 matching item for "Iran" since 2026-10-20 12:20 UTC; 1 high-importance. TRUMP: I HAVE TO MAKE A FINAL DECISION ON IRAN. ` +
        "Most recent matching item published 2026-10-20 12:20 UTC.",
      items: [{ id: 389638, published_at: EX_T, importance: "high", source_url: "https://t.me/markettwits/389638" }] } },
  { path: "/news/alerts/new", operationId: "checkNewHighAlert", price: "$0.0025",
    summary: "Is there new HIGH-importance news on a keyword in the last N hours?",
    description: "Checks only importance=high news matching q in the last N hours (1-168, default 6): has_new, count and the latest item. " +
      "Cheap poll for market-moving alerts on a topic/ticker.",
    params: { q: Q_PARAM, hours: HOURS_PARAM(6, 168) }, required: ["q"], example: { q: "oil", hours: 6 }, badRequest: true,
    outputSchema: ALERTS_NEW_OUTPUT_SCHEMA, ok200: "Alert result (has_new false, count 0, latest null when nothing matched)",
    outputExample: { query: "oil", hours: 6, since: "2026-10-20T06:20:00Z", has_new: true, count: 1,
      latest: { id: 389638, published_at: EX_T, text_en: EXAMPLE_ITEM.text_en, source_url: EXAMPLE_ITEM.source_url } } },
  { path: "/news/topics/trending", operationId: "getTrendingTopics", price: "$0.002",
    summary: "Trending topics in high-importance news with change vs. the previous window",
    description: "Top 5 topics (hashtags, names, keywords; counted once per item) in high-importance news of the last N hours (1-72, default 6), " +
      "each with prev_count in the previous equal-length window, change = count - prev_count, and latest_id/latest_source_url",
    params: { hours: HOURS_PARAM(6, 72) }, required: [], example: { hours: 6 }, badRequest: true,
    badRequestText: "hours is not a number. Returned before payment.",
    outputSchema: TRENDING_OUTPUT_SCHEMA, ok200: "Trending topics",
    outputExample: { hours: 6, items_considered: 12, fallback: false, topics: [{ topic: "Iran", count: 6, prev_count: 2, change: 4,
      latest_id: 389638, latest_source_url: "https://t.me/markettwits/389638" }] } },
  { path: "/news/since", operationId: "getNewsSince", price: "$0.001",
    summary: "Incremental feed: items newer than the id you already have (cursor polling)",
    description: "All stored items with id > id (oldest first, up to limit 1-100, default 50) plus next_id/has_more for the next call. " +
      "The cheapest way for a bot to poll without duplicates: keep next_id and pass it back.",
    params: { id: SINCE_ID_PARAM, limit: SINCE_LIMIT_PARAM }, required: ["id"], example: { id: "389850", limit: 50 }, badRequest: true,
    badRequestText: "id missing (with a payment attached) or not a non-negative integer, or limit not a number. Returned before payment.",
    outputSchema: SINCE_OUTPUT_SCHEMA, ok200: "Items newer than id (count 0 and next_id = id when nothing new)",
    outputExample: { since_id: 389850, count: 1, has_more: false, next_id: 389858, latest_id: 389858,
      items: [{ id: 389858, source_url: "https://t.me/markettwits/389858", published_at: "2026-10-21T15:40:00Z", importance: "high", text_en: "⬆️🇷🇺#KLVZ = +16% PUTIN AND WITKOFF HAD A SUBSTANTIVE CONVERSATION - PESKOV" }] } },
  { path: "/news/movers", operationId: "getNewsMovers", price: "$0.0025",
    summary: "Top gainers/losers reported in the news ('#TICKER = ±X%')",
    description: "Parses '#TICKER [Name] = ±X%' price-move mentions (stocks, indices, crypto; RU/US/... from the flag) in news of the last N hours " +
      "(1-72, default 6), newest mention per ticker, |move| >= min_pct (default 0): top 10 gainers and top 10 losers with the source item.",
    params: { hours: HOURS_PARAM(6, 72), min_pct: MIN_PCT_PARAM }, required: [], example: { hours: 6, min_pct: "2" }, badRequest: true,
    badRequestText: "hours or min_pct is not a number. Returned before payment.",
    outputSchema: MOVERS_OUTPUT_SCHEMA, ok200: "Movers (empty arrays when no moves were reported)",
    outputExample: { hours: 6, min_pct: 2, since: "2026-10-21T10:00:00Z", tickers_found: 3,
      gainers: [{ ticker: "KLVZ", name: null, pct: 16, country: "RU", id: 389858, published_at: "2026-10-21T15:40:00Z", importance: "high", source_url: "https://t.me/markettwits/389858", headline: "KLVZ = +16%: PUTIN AND WITKOFF HAD A SUBSTANTIVE CONVERSATION - PESKOV" }],
      losers: [{ ticker: "NFLX", name: "Netflix", pct: -6, country: "US", id: 389768, published_at: "2026-10-21T06:10:00Z", importance: "medium", source_url: "https://t.me/markettwits/389768", headline: "After-hours moves following earnings: SPCX SpaceX = +8%" }] } },
  { path: "/news/country", operationId: "getCountryNews", price: "$0.002",
    summary: "News about one country (flag emoji + country keywords) with counts and top topics",
    description: "Items of the last N hours (1-168, default 24; importance all|high|medium|low) that carry the country's flag emoji or mention it " +
      "(e.g. RU: Russia/Kremlin/Bank of Russia/MOEX; US: USA/Fed/White House): count, high_count, share_of_window, top_topics and the 10 latest headlines.",
    params: { code: COUNTRY_PARAM, hours: HOURS_PARAM(24, 168), importance: IMPORTANCE_PARAM }, required: ["code"], example: { code: "RU", hours: 24 }, badRequest: true,
    badRequestText: "code is not a 2-letter country code, importance not all|high|medium|low, or hours not a number. Returned before payment.",
    outputSchema: COUNTRY_OUTPUT_SCHEMA, ok200: "Country news (count 0 when nothing matched)",
    outputExample: { code: "RU", flag: "🇷🇺", hours: 24, importance: "all", since: "2026-10-20T16:00:00Z", count: 112, high_count: 31, by_flag: 93,
      share_of_window: 49.1, top_topics: [{ topic: "Russia", count: 40 }], latest: [EX_BRIEF] } },
  { path: "/news/data-surprises", operationId: "getDataSurprises", price: "$0.003",
    summary: "Macro data and earnings vs. expectations: actual, expected, previous, surprise",
    description: "Parses releases like 'US Pending Home Sales (Sep) = -7.3% m/m (exp. -0.5% / prev. +0.3%)' and earnings lines like " +
      "'3Q REV. $14.58B, EST. $12.87B' from news of the last N hours (1-168, default 24; optional q filter): indicator, actual, expected, previous, unit, " +
      "surprise (actual - expected), surprise_pct and direction above/below/inline.",
    params: { hours: HOURS_PARAM(24, 168), q: Q_OPT_PARAM }, required: [], example: { hours: 24, q: "CPI" }, badRequest: true,
    badRequestText: "hours is not a number, or q is present but empty/longer than 100 chars. Returned before payment.",
    outputSchema: SURPRISES_OUTPUT_SCHEMA, ok200: "Parsed surprises (count 0 when none)",
    outputExample: { hours: 24, query: null, since: "2026-10-20T16:00:00Z", count: 1, above: 1, below: 0, items: [{ kind: "macro",
      indicator: "UK - CONSUMER PRICE INFLATION CPI (Sep) — y/y", actual: 3.5, expected: 3.4, previous: 3.1, unit: "%", surprise: 0.1, surprise_pct: 2.9,
      direction: "above", id: 389757, published_at: "2026-10-21T06:00:00Z", importance: "high", source_url: "https://t.me/markettwits/389757" }] } },
  { path: "/news/sentiment", operationId: "getNewsSentiment", price: "$0.0025",
    summary: "Heuristic bullish/bearish tone of news on a keyword (lexicon, not a model)",
    description: "Scores each item matching q in the last N hours (1-168, default 24) with a keyword/emoji lexicon (rise/beat/upgrade vs. fall/miss/sanctions, " +
      "⬆️/⬇️) plus explicit '= ±X%' moves, and returns bullish/bearish/neutral counts, score = (bullish - bearish)/count in [-1, 1], a label and examples. " +
      "method is always 'heuristic'.",
    params: { q: Q_PARAM, hours: HOURS_PARAM(24, 168) }, required: ["q"], example: { q: "oil", hours: 24 }, badRequest: true,
    outputSchema: SENTIMENT_OUTPUT_SCHEMA, ok200: "Sentiment (label no_data when nothing matched)",
    outputExample: { query: "SpaceX", hours: 24, since: "2026-10-20T16:00:00Z", count: 6, bullish: 4, bearish: 1, neutral: 1, score: 0.5, label: "bullish",
      method: "heuristic", note: "Heuristic keyword/emoji lexicon plus explicit '= ±X%' moves; not a language model.", examples: { bullish: [{ ...EX_BRIEF, score: 1 }], bearish: [] } } },
  { path: "/news/digest", operationId: "getNewsDigest", price: "$0.005",
    summary: "Sectioned briefing: central banks, macro, energy, equities, crypto, geopolitics",
    description: "Groups news of the last N hours (1-48, default 24) into central_banks, macro, energy, equities, crypto and geopolitics by keyword rules " +
      "(an item may appear in several), each with count, high_count and up to 5 headlines (high first, then newest), plus top_topics of high items.",
    params: { hours: HOURS_PARAM(24, 48) }, required: [], example: { hours: 24 }, badRequest: true,
    badRequestText: "hours is not a number. Returned before payment.",
    outputSchema: DIGEST_OUTPUT_SCHEMA, ok200: "Digest",
    outputExample: { hours: 24, since: "2026-10-20T16:00:00Z", count: 228, high_count: 70, unclassified_count: 54,
      sections: { equities: { count: 28, high_count: 7, items: [EX_BRIEF] } }, top_topics: [{ topic: "Ukraine", count: 12 }] } },
  { path: "/ru/fx", operationId: "getCbrFxRates", price: "$0.001", tags: ["ru-data"],
    summary: "Official Bank of Russia FX rates (RUB) with day-over-day change",
    description: "CBR official exchange rates from cbr.ru XML_daily.asp for a date (default: the latest set) and optional currency codes: " +
      "per currency nominal, value (RUB per nominal), per_unit (RUB per 1 unit), previous set's per_unit, change and change_pct. Cached 30 min (past dates 7 days).",
    params: { date: FX_DATE_PARAM, codes: FX_CODES_PARAM }, required: [], example: { codes: "USD,EUR,CNY" }, badRequest: true,
    badRequestText: "date is not YYYY-MM-DD in 1992-07-01..tomorrow, or codes is not a comma list of 3-letter codes (max 30). Returned before payment.",
    outputSchema: FX_OUTPUT_SCHEMA, ok200: "CBR rates",
    outputExample: { source: "Bank of Russia (cbr.ru/scripts/XML_daily.asp)", base: "RUB", date: "2026-10-22", requested_date: null, previous_date: "2026-10-21", count: 2,
      rates: [{ code: "USD", name: "Доллар США", nominal: 1, value: 81.9739, per_unit: 81.9739, prev_per_unit: 82.8879, change: -0.914, change_pct: -1.103 },
        { code: "CNY", name: "Юань", nominal: 1, value: 12.2806, per_unit: 12.2806, prev_per_unit: 12.3708, change: -0.0902, change_pct: -0.729 }],
      missing: [], note: "Official CBR rate", via: "direct", cached: false, fetched_at: "2026-10-22T03:51:31Z" },
    extraResponses: DATA_502("cbr.ru") },
  { path: "/ru/key-rate", operationId: "getCbrKeyRate", price: "$0.001", tags: ["ru-data"],
    summary: "Bank of Russia key rate: current level, since when, and recent changes",
    description: "Current CBR key rate (% p.a.) from the cbr.ru DailyInfo web service (KeyRateXML; the hd_base/KeyRate page as fallback): rate, as_of, " +
      "effective_since, previous_rate, last_change_bp and every change in the last `months` (default 24) newest first, plus min/max in the window. Cached 3 h.",
    params: { months: MONTHS_PARAM }, required: [], example: { months: 24 }, badRequest: true, badRequestText: "months is not a number. Returned before payment.",
    outputSchema: KEYRATE_OUTPUT_SCHEMA, ok200: "Key rate",
    outputExample: { source: "Bank of Russia key rate (cbr.ru DailyInfoWebServ KeyRateXML)", unit: "% per annum", rate: 14, as_of: "2026-10-21", effective_since: "2026-07-27",
      previous_rate: 14.25, last_change_bp: -25, months: 24, changes: [{ date: "2026-07-27", rate: 14, prev_rate: 14.25, change_bp: -25 }],
      max_in_window: 21, min_in_window: 14, via: "direct", cached: false, fetched_at: "2026-10-22T03:51:31Z" },
    extraResponses: DATA_502("cbr.ru") },
  { path: "/moex/quote", operationId: "getMoexQuote", price: "$0.0015", tags: ["ru-data"],
    summary: "Moscow Exchange stock quote (delayed ~15 min): price, change, volume, bid/offer",
    description: "One MOEX shares-market ticker from MOEX ISS (main board TQBR when listed): price (last trade, or previous close before the session's first trade), " +
      "change/change_pct vs previous close, open/high/low, bid/offer, volume, value_rub, market cap, trading status. Data is delayed ~15 minutes (delayed: true). Unknown ticker -> 404 (not settled).",
    params: { ticker: TICKER_PARAM }, required: ["ticker"], example: { ticker: "SBER" }, badRequest: true,
    badRequestText: "ticker missing (with a payment attached) or not 1-12 letters/digits. Returned before payment.",
    outputSchema: QUOTE_OUTPUT_SCHEMA, ok200: "Quote",
    outputExample: { ticker: "SBER", board: "TQBR", short_name: "Сбербанк", name: "Сбербанк России ПАО ао", isin: "RU0009029540", currency: "RUB", lot_size: 1,
      price: 292.4, price_source: "last_trade", last: 292.4, prev_close: 291.62, prev_date: "2026-10-21", change: 0.78, change_pct: 0.27, open: 291.9, high: 293.1, low: 291.2,
      volume: 4100000, value_rub: 1198000000, num_trades: 21000, trading_status: "T", updated_at: "2026-10-22T11:05:00+03:00", trade_date: "2026-10-22",
      delayed: true, delay_minutes: 15, source: "MOEX ISS (iss.moex.com)", cached: false, fetched_at: "2026-10-22T08:20:00Z" },
    extraResponses: { ...NOT_FOUND_404("Ticker not found on the MOEX shares market."), ...DATA_502("iss.moex.com") } },
  { path: "/moex/index", operationId: "getMoexIndex", price: "$0.0015", tags: ["ru-data"],
    summary: "MOEX index values (IMOEX, RTSI, sector indices) or the index catalogue",
    description: "Index level, change/change_pct vs previous close, open/high/low, month/year change, annual high/low and traded value for up to 5 codes " +
      "(default IMOEX), or code=list for the catalogue of MOEX stock indices (SNDX board + RTS*). Delayed ~15 minutes. Unknown codes -> 404 (not settled).",
    params: { code: INDEX_CODE_PARAM }, required: [], example: { code: "IMOEX,RTSI" }, badRequest: true,
    badRequestText: "code is not up to 5 comma-separated index codes (2-16 letters/digits) or `list`. Returned before payment.",
    outputSchema: INDEX_OUTPUT_SCHEMA, ok200: "Index values or catalogue",
    outputExample: { mode: "quote", count: 1, items: [{ code: "IMOEX", name: "Индекс МосБиржи", value: 2447.83, prev_close: 2469.75, change: -21.92, change_pct: -0.89,
      open: 2476.11, high: 2480.56, low: 2428.15, month_change_pct: 7.99, year_change_pct: -11.52, annual_high: 2912.01, annual_low: 1898.51,
      value_traded_rub: 87708483202, currency: "RUB", trade_date: "2026-10-21", updated_at: "2026-10-21T23:50:03+03:00" }], missing: [],
      source: "MOEX ISS (iss.moex.com)", delayed: true, delay_minutes: 15, cached: false, fetched_at: "2026-10-22T03:51:31Z" },
    extraResponses: { ...NOT_FOUND_404("Index code not found."), ...DATA_502("iss.moex.com") } },
  { path: "/moex/movers", operationId: "getMoexMovers", price: "$0.002", tags: ["ru-data"],
    summary: "Top gainers and losers on the Moscow Exchange main board (TQBR), with market breadth",
    description: "Ranks TQBR shares by change vs previous close (turnover >= min_value RUB, default 5 mln): top `limit` gainers and losers (default 10, max 50), " +
      "advancers/decliners/unchanged. Before the session's first trades (mode previous_session) it ranks the last completed session from ISS history. Delayed ~15 minutes.",
    params: { limit: MOVERS_LIMIT_PARAM, min_value: MIN_VALUE_PARAM }, required: [], example: { limit: 10 }, badRequest: true,
    badRequestText: "limit or min_value is not a number. Returned before payment.",
    outputSchema: MOEX_MOVERS_OUTPUT_SCHEMA, ok200: "Movers",
    outputExample: { board: "TQBR", mode: "previous_session", as_of: "2026-10-21", limit: 2, min_value_rub: 5000000, universe: 188, advancers: 60, decliners: 124, unchanged: 4,
      gainers: [{ ticker: "URKZ", name: "УрКузница", price: 273.6, pct: 10.06, value: 36678042.2, trade_date: "2026-10-21" }],
      losers: [{ ticker: "AFKS", name: "Система ао", price: 7.828, pct: -2.13, value: 1062601090, trade_date: "2026-10-21" }],
      delayed: true, delay_minutes: 15, source: "MOEX ISS (iss.moex.com), board TQBR (main shares board)", cached: false, fetched_at: "2026-10-22T03:51:31Z" },
    extraResponses: DATA_502("iss.moex.com") },
  { path: "/ru/fuel", operationId: "getRuFuelPrices", price: "$0.0015", tags: ["ru-data"],
    summary: "Russian retail fuel prices (AI-92/95/98, diesel) — Rosstat weekly averages",
    description: "Average retail pump prices across Russia from Rosstat's weekly release (rosstat.gov.ru nedel_sred_cen.xlsx): price (RUB/l), as_of, week-over-week change, " +
      "4-week and year-to-date change and `weeks` of history per fuel. Rosstat publishes weekly (usually Wednesday, prices as of Monday); cached 6 h, a stale copy (stale: true) " +
      "is served for up to 14 days if Rosstat is unreachable.",
    params: { weeks: WEEKS_PARAM }, required: [], example: { weeks: 4 }, badRequest: true, badRequestText: "weeks is not a number. Returned before payment.",
    outputSchema: FUEL_OUTPUT_SCHEMA, ok200: "Fuel prices",
    outputExample: { source: "Rosstat: weekly average consumer prices for selected goods, Russian Federation (nedel_sred_cen.xlsx)",
      source_url: "https://rosstat.gov.ru/storage/mediabank/nedel_sred_cen.xlsx", as_of: "2026-10-12", unit: "RUB per litre", region: "Russian Federation (average)",
      prices: [{ fuel: "ai92", name: "Petrol AI-92", label_ru: "Бензин автомобильный марки АИ-92, л", price: 74.71, as_of: "2026-10-12", prev_price: 74.72, prev_date: "2026-10-05",
        change: -0.01, change_pct: -0.01, change_4w_pct: 0.15, change_ytd_pct: 20.38, history: [{ date: "2026-10-12", price: 74.71 }, { date: "2026-10-05", price: 74.72 }] }],
      note: "Rosstat publishes weekly", via: "direct", cached: false, fetched_at: "2026-10-22T03:51:31Z" },
    extraResponses: DATA_502("rosstat.gov.ru") },
  { path: "/tg/channel/latest", operationId: "getTelegramChannelLatest", price: "$0.002", tags: ["telegram"],
    summary: "Latest posts of a public Telegram channel (text, date, views, link)",
    description: "Reads the public web preview t.me/s/<channel> (no login): newest `limit` posts (default 20, max 50) with id, date, text (HTML stripped, emoji kept), " +
      "views, link, media types and channel title/subscribers. Channels without a public preview or that do not exist -> 404 (not settled). Cached 2 min.",
    params: { channel: CHANNEL_PARAM, limit: TG_LIMIT_PARAM }, required: ["channel"], example: { channel: "markettwits", limit: 20 }, badRequest: true,
    badRequestText: "channel missing (with a payment attached) or not a valid username, or limit not a number. Returned before payment.",
    outputSchema: TG_LATEST_OUTPUT_SCHEMA, ok200: "Channel posts",
    outputExample: { channel: "markettwits", title: "MarketTwits", subscribers: 339000, subscribers_raw: "339K", count: 1, pages: 1,
      items: [{ id: 389929, channel: "markettwits", date: "2026-10-21T19:19:52+00:00", text: "⚠️🇺🇸#META #spo #ии\nMeta ... — Semafor", views: 39000, views_raw: "39K",
        link: "https://t.me/markettwits/389929", media: [], edited: true }], source: "https://t.me/s/markettwits (public web preview)", cached: false, fetched_at: "2026-10-22T03:51:36Z" },
    extraResponses: { ...NOT_FOUND_404("Channel not found or no public web preview."), ...DATA_502("t.me") } },
  { path: "/tg/search", operationId: "searchTelegramChannels", price: "$0.003", tags: ["telegram"],
    summary: "Search up to 5 public Telegram channels for a keyword",
    description: "Runs Telegram's own channel search (t.me/s/<channel>?q=) on 1-5 public channels, merges the matches newest first (up to `limit`, default 20) " +
      "with per-channel counts/errors. 404 when no channel exists, 502 when all fail; partial failures are reported in per_channel.",
    params: { q: Q_PARAM, channels: CHANNELS_PARAM, limit: TG_LIMIT_PARAM }, required: ["q", "channels"], example: { q: "нефть", channels: "markettwits,rbc_news" }, badRequest: true,
    badRequestText: "q missing/empty/longer than 100 chars, channels missing/invalid/more than 5, or limit not a number (missing params with a payment attached). Returned before payment.",
    outputSchema: TG_SEARCH_OUTPUT_SCHEMA, ok200: "Matches",
    outputExample: { query: "нефть", channels: ["markettwits", "rbc_news"], count: 1,
      items: [{ id: 389883, channel: "markettwits", date: "2026-10-21T14:30:11+00:00", text: "#нефть ...", views: 41000, views_raw: "41K", link: "https://t.me/markettwits/389883", media: [], edited: false }],
      per_channel: [{ channel: "markettwits", title: "MarketTwits", count: 20 }, { channel: "rbc_news", title: "РБК. Новости. Главное", count: 20 }],
      source: "https://t.me/s/<channel>?q= (public web preview)", fetched_at: "2026-10-22T03:51:36Z" },
    extraResponses: { ...NOT_FOUND_404("None of the channels exist / have a public preview."), ...DATA_502("t.me") } },
  { path: "/product/info", operationId: "getProductInfo", price: "$0.002", tags: ["product"],
    summary: "Wildberries / Ozon product card: title, price (RUB), rating, reviews, stock",
    description: "Live product data for a Wildberries (wildberries.ru, wb.ru) or Ozon (ozon.ru) product URL: title, current price in RUB " +
      "(original_amount = list price before discount when known), rating, reviews_count and availability. Cached 10 min per product. " +
      "If the marketplace blocks or fails, returns 502 upstream_unavailable and the payment is NOT settled. Can take up to ~40s when the live page has to be rendered.",
    params: { url: PRODUCT_URL_PARAM }, required: ["url"], badRequest: true,
    example: { url: "https://www.wildberries.ru/catalog/211695539/detail.aspx" },
    badRequestText: "url is not a valid http(s) URL, the host is not wildberries.ru/wb.ru/ozon.ru, or no product id could be extracted. Returned before payment.",
    outputSchema: PRODUCT_OUTPUT_SCHEMA, ok200: "Product data",
    outputExample: { source: "wildberries", url: "https://www.wildberries.ru/catalog/211695539/detail.aspx", product_id: "211695539",
      title: "PUSY / Гель для бровей", price: { amount: 623.31, currency: "RUB", original_amount: 1990 }, rating: 4.7, reviews_count: 243068,
      availability: "in_stock", in_stock: true, fetched_at: "2026-10-21T05:24:42Z", data_source: "card.wb.ru v4", via: "proxy", cached: false },
    extraResponses: { 502: { description: "Marketplace blocked or failed (anti-bot, timeout, product not found). The x402 payment is not settled.",
      content: { "application/json": { schema: { type: "object", required: ["error"], properties: {
        error: { type: "string", enum: ["upstream_unavailable"] }, detail: { type: "string" } } } } } } } },
  { path: "/product/compare", operationId: "compareProducts", price: "$0.003", tags: ["product"],
    summary: "Compare 2-5 Wildberries products: prices, cheapest, price spread, stock",
    description: `Fetches 2-${COMPARE_MAX} product URLs (urls=comma-separated, or repeated url=) with the same live chain as /product/info and returns ` +
      "per-item title/price/original_price/in_stock/rating/reviews_count, the cheapest and most expensive item, price_diff (abs RUB and percent of the cheapest), " +
      "in_stock_count and all_in_stock. Items that fail carry error/detail; returns 502 (payment not settled) only if fewer than 2 items returned a price.",
    params: { urls: PRODUCT_URLS_PARAM }, required: ["urls"], badRequest: true,
    example: { urls: "https://www.wildberries.ru/catalog/1256886607/detail.aspx,https://www.wildberries.ru/catalog/197349073/detail.aspx" },
    badRequestText: `Fewer than 2 or more than ${COMPARE_MAX} URLs, a duplicate product, or any URL that is invalid / not wildberries.ru, wb.ru or ozon.ru. Returned before payment.`,
    outputSchema: COMPARE_OUTPUT_SCHEMA, ok200: "Comparison (at least 2 items with a price; failed items have error)",
    outputExample: { count: 2, succeeded: 2, items: [
      { product_id: "1256886607", source: "wildberries", url: "https://www.wildberries.ru/catalog/1256886607/detail.aspx", title: "Наушники беспроводные A.Pods Pro 2",
        price: 680, original_price: 1999, in_stock: true, rating: 5, reviews_count: 15084, data_source: "browser: wb card api (browser)" },
      { product_id: "197349073", source: "wildberries", url: "https://www.wildberries.ru/catalog/197349073/detail.aspx", title: "Наушники беспроводные Pods Pro 2",
        price: 618, original_price: 1112, in_stock: true, rating: 5, reviews_count: 134625, data_source: "browser: wb card api (browser)" }],
      cheapest: { product_id: "197349073", url: "https://www.wildberries.ru/catalog/197349073/detail.aspx", title: "Наушники беспроводные Pods Pro 2", price: 618 },
      most_expensive: { product_id: "1256886607", url: "https://www.wildberries.ru/catalog/1256886607/detail.aspx", title: "Наушники беспроводные A.Pods Pro 2", price: 680 },
      price_diff: { abs: 62, percent: 10.03 }, in_stock_count: 2, all_in_stock: true, currency: "RUB", fetched_at: "2026-10-21T16:30:00Z" },
    extraResponses: UPSTREAM_502("Fewer than 2 products returned a price (anti-bot, timeout, not found).") },
  { path: "/product/monitor", operationId: "monitorProductPrice", price: "$0.0025", tags: ["product"],
    summary: "Price-target check for one product: is the current price at or below target_price?",
    description: "Fetches one Wildberries/Ozon product (live, as /product/info) and checks it against target_price (RUB). Returns below_target " +
      "(current <= target and in stock), current_price, diff_abs/diff_percent, in_stock, product and checked_at. Out of stock: 200 with " +
      "below_target false, current_price null. 502 (payment not settled) if no product data can be fetched.",
    params: { url: PRODUCT_URL_PARAM, target_price: TARGET_PRICE_PARAM }, required: ["url", "target_price"], badRequest: true,
    example: { url: "https://www.wildberries.ru/catalog/839226871/detail.aspx", target_price: "1500" },
    badRequestText: "url invalid/unsupported, or target_price missing, non-numeric, zero or negative. Returned before payment.",
    outputSchema: MONITOR_OUTPUT_SCHEMA, ok200: "Target check result",
    outputExample: { target_price: 1500, currency: "RUB", checked_at: "2026-10-21T16:30:00Z", url: "https://www.wildberries.ru/catalog/839226871/detail.aspx",
      product_id: "839226871", title: "Наушники беспроводные TWS Pro 2", below_target: false, current_price: 1592, original_price: 2525,
      diff_abs: 92, diff_percent: 6.13, in_stock: true,
      product: { source: "wildberries", product_id: "839226871", title: "Наушники беспроводные TWS Pro 2", price: { amount: 1592, currency: "RUB", original_amount: 2525 } } },
    extraResponses: UPSTREAM_502("No product data could be fetched (anti-bot, timeout, not found).") },
  { path: "/product/history", operationId: "getProductPriceHistory", price: "$0.002", tags: ["product"],
    summary: "Wildberries price history: weekly CDN points + observed + live price, min/max/avg, 30-day change",
    description: "Wildberries price history for url: weekly points from WB's price CDN, prices observed by this service and the live price. " +
      "Returns points (oldest first), current, stats min/max/avg, change_30d, and history_limited when only the current price exists. " +
      "Ozon: live price only. 502 (payment not settled) if no price is available.",
    params: { url: PRODUCT_URL_PARAM }, required: ["url"], badRequest: true,
    example: { url: "https://www.wildberries.ru/catalog/839226871/detail.aspx" },
    badRequestText: "url is not a valid http(s) URL, the host is not wildberries.ru/wb.ru/ozon.ru, or no product id could be extracted. Returned before payment.",
    outputSchema: HISTORY_OUTPUT_SCHEMA, ok200: "Price history",
    outputExample: { url: "https://www.wildberries.ru/catalog/839226871/detail.aspx", product_id: "839226871", source: "wildberries",
      title: "Наушники беспроводные TWS Pro 2", currency: "RUB", current: { price: 1592, original_price: 2525, source: "live", date: "2026-10-21T16:30:00Z" },
      points: [{ date: "2026-09-13", price: 1602.06, source: "weekly_cdn" }, { date: "2026-09-20", price: 1471.2, source: "weekly_cdn" },
        { date: "2026-10-21T16:30:00Z", price: 1592, source: "live" }],
      stats: { min: 1471.2, max: 1602.06, avg: 1555.09, count: 3, from: "2026-09-13", to: "2026-10-21T16:30:00Z" },
      change_30d: { vs_date: "2026-09-20", vs_price: 1471.2, abs: 120.8, percent: 8.21 }, history_limited: false,
      sources: { weekly_cdn: 2, observed: 0, live: 1 }, checked_at: "2026-10-21T16:30:00Z" },
    extraResponses: UPSTREAM_502("No price at all (no weekly history and the live fetch failed).") },
  { path: "/alerts/price", operationId: "checkPriceAlert", price: "$0.0025", tags: ["alerts"],
    summary: "Price-drop alert: is a Wildberries product at or below your target price?",
    description: "Live price of one product (same chain as /product/monitor) vs target_price in RUB: triggered (current <= target and in stock), " +
      "current_price, diff. Wildberries works; Ozon URLs are accepted but Ozon's anti-bot currently blocks them (502, payment not settled).",
    params: { url: PRODUCT_URL_PARAM, target_price: TARGET_PRICE_PARAM }, required: ["url", "target_price"], badRequest: true,
    example: { url: "https://www.wildberries.ru/catalog/839226871/detail.aspx", target_price: "1500" },
    badRequestText: "url invalid/unsupported, or target_price missing, non-numeric, zero or negative. Returned before payment.",
    outputSchema: PRICE_ALERT_OUTPUT_SCHEMA, ok200: "Alert result (triggered false when above target or out of stock)",
    outputExample: { triggered: false, current_price: 1592, target_price: 1500, currency: "RUB", diff_abs: 92, diff_percent: 6.13, in_stock: true,
      marketplace: "wildberries", url: "https://www.wildberries.ru/catalog/839226871/detail.aspx", product_id: "839226871",
      title: "Наушники беспроводные TWS Pro 2", original_price: 2525, checked_at: "2026-10-21T16:30:00Z" },
    extraResponses: UPSTREAM_502("No product data could be fetched (Ozon anti-bot, timeout, not found).") },
  { path: "/alerts/news", operationId: "checkNewsKeywordAlert", price: "$0.002", tags: ["alerts"],
    summary: "Keyword alert: new HIGH-importance news since an id or time",
    description: "High-importance MarketTwits news matching any (or all) of 1-10 keywords, newer than since (an item id, same cursor as /news/since, " +
      "or an ISO time; default last 24h). Returns triggered, count, up to 20 items newest first with matched keywords, and next_since for the next poll.",
    params: { q: KEYWORDS_PARAM, since: ALERT_SINCE_PARAM, match: MATCH_PARAM }, required: ["q"], badRequest: true,
    example: { q: "oil,OPEC", since: "2026-10-21T00:00:00Z" },
    badRequestText: "q missing (with a payment attached), empty or longer than 100 chars/10 keywords; since not an id or ISO time; match not any|all. Returned before payment.",
    outputSchema: NEWS_ALERT_OUTPUT_SCHEMA, ok200: "Alert result (triggered false, items [] when nothing new matched)",
    outputExample: { triggered: true, query: "oil,opec", keywords: ["oil", "opec"], match: "any", importance: "high",
      since: { mode: "time", time: "2026-10-21T00:00:00Z" }, count: 1,
      items: [{ ...EX_BRIEF, text_en: "OPEC+ ...", matched: ["opec"] }], latest_id: 389909, next_since: "389909" } },
  { path: "/alerts/fx", operationId: "checkFxRateAlert", price: "$0.0015", tags: ["alerts", "ru-data"],
    summary: "FX alert: is the official CBR rate of a currency outside your min/max band?",
    description: "Latest official Bank of Russia rate (RUB per 1 unit, as /ru/fx) for one currency vs min and/or max: triggered, rate, " +
      "breach below_min|above_max|null, distance and the CBR date. Unknown code -> 404, cbr.ru failure -> 502 (neither is settled).",
    params: { code: CURRENCY_PARAM, min: BOUND_PARAM("Lower"), max: BOUND_PARAM("Upper") }, required: ["code"], badRequest: true,
    example: { code: "USD", min: "75", max: "95" },
    badRequestText: "code missing (with a payment attached) or not 3 letters, RUB, min/max non-numeric or <= 0, neither given, or min > max. Returned before payment.",
    outputSchema: FX_ALERT_OUTPUT_SCHEMA, ok200: "Alert result (breach null when inside the band)",
    outputExample: { triggered: false, code: "USD", name: "Доллар США", rate: 81.9739, min: 75, max: 95, breach: null, distance: null, unit: "RUB per 1 unit",
      nominal: 1, value: 81.9739, prev_rate: 82.8879, change_pct: -1.103, date: "2026-10-22", source: "Bank of Russia (cbr.ru/scripts/XML_daily.asp)", fetched_at: "2026-10-22T03:51:31Z" },
    extraResponses: { ...NOT_FOUND_404("Currency not quoted by the CBR."), ...DATA_502("cbr.ru") } },
  { path: "/digest/daily", operationId: "getDailyRuMarketDigest", price: "$0.005", tags: ["digest", "ru-data"],
    summary: "Daily Russia market digest: key rate, USD/EUR/CNY, fuel prices, top news",
    description: "One call: CBR key rate, official USD/EUR/CNY rates with change, Rosstat weekly fuel prices and the top high-importance news of 24h " +
      "with topics. Fuel is null with a note if Rosstat is slow (call still succeeds); 502, not settled, only if both key rate and FX fail.",
    params: { limit: DIGEST_LIMIT_PARAM }, required: [], example: { limit: 7 }, badRequest: true,
    badRequestText: "limit is not a number. Returned before payment.",
    outputSchema: DAILY_DIGEST_OUTPUT_SCHEMA, ok200: "Digest (partial true and notes when a section is unavailable)",
    outputExample: { date: "2026-10-22", generated_at: "2026-10-22T06:00:00Z", partial: false,
      key_rate: { rate: 14, as_of: "2026-10-21", effective_since: "2026-07-27", previous_rate: 14.25, last_change_bp: -25, unit: "% per annum" },
      fx: { date: "2026-10-22", base: "RUB", rates: [{ code: "USD", rate: 81.9739, change: -0.914, change_pct: -1.103 }] },
      fuel: { as_of: "2026-10-12", unit: "RUB per litre", prices: [{ fuel: "ai92", price: 74.71, change: -0.01, change_pct: -0.01 }] },
      news: { window_hours: 24, high_count_24h: 70, fallback: false, top: [EX_BRIEF], top_topics: [{ topic: "Ukraine", count: 12 }] } },
    extraResponses: DATA_502("cbr.ru (both key rate and FX)") },
  { path: "/search/web", operationId: "searchWeb", price: "$0.005", tags: ["web"],
    summary: "Web search results: title, url, snippet from public search",
    description: "Returns up to 10 web search results (title, url, snippet) via Bing Search RSS with DuckDuckGo HTML and Wikipedia Search fallbacks. 5-minute cache.",
    params: { q: WEB_Q_PARAM, limit: WEB_LIMIT_PARAM }, required: ["q"], badRequest: true,
    example: { q: "bitcoin etf", limit: 5 },
    badRequestText: "q missing (with a payment attached), empty, or > 200 chars; limit not an integer 1..10. Returned before payment.",
    outputSchema: WEB_SEARCH_OUTPUT_SCHEMA, ok200: "Web search results",
    outputExample: { query: "bitcoin etf", count: 1, results: [{ title: "Bitcoin ETFs Overview", url: "https://example.com/bitcoin-etf", snippet: "Spot Bitcoin ETFs..." }],
      source: "Bing Search RSS (bing.com)", cached: false, fetched_at: "2026-12-20T16:00:00Z" },
    extraResponses: DATA_502("web search upstreams") },
  { path: "/page/text", operationId: "extractPageText", price: "$0.006", tags: ["web"],
    summary: "Extract clean main text / markdown from a public web page URL",
    description: "Fetches a public http/https URL (with SSRF protection blocking localhost, private, link-local, metadata IPs including after DNS and redirects, 2 MB / 12 s cap) and extracts title, description, and readable markdown text.",
    params: { url: PAGE_URL_PARAM, max_chars: PAGE_MAX_CHARS_PARAM }, required: ["url"], badRequest: true,
    example: { url: "https://example.com", max_chars: 15000 },
    badRequestText: "url missing (with a payment attached), invalid, non-http(s), or resolves to a blocked private/local IP; max_chars not 200..50000. Returned before payment.",
    outputSchema: PAGE_TEXT_OUTPUT_SCHEMA, ok200: "Extracted page text / markdown",
    outputExample: { url: "https://example.com/", final_url: "https://example.com/", title: "Example Domain", description: null, content_type: "text/html",
      text: "This domain is for use in documentation examples...", word_count: 25, char_count: 145, full_char_count: 145, truncated: false, cached: false, fetched_at: "2026-12-20T16:00:00Z" },
    extraResponses: { ...NOT_FOUND_404("Target page returned HTTP 404."), ...DATA_502("target URL") } },
  { path: "/crypto/price", operationId: "getCryptoPrice", price: "$0.001", tags: ["crypto"],
    summary: "Live crypto price + 24h change, volume and market cap",
    description: "Current spot price and 24h percent change for a cryptocurrency (CoinGecko free API primary, with OKX and Kraken public spot fallbacks when rate-limited). 30-second cache.",
    params: { symbol: CRYPTO_SYMBOL_PARAM, currency: CRYPTO_CURRENCY_PARAM }, required: ["symbol"], badRequest: true,
    example: { symbol: "BTC", currency: "usd" },
    badRequestText: "symbol missing (with a payment attached) or invalid; currency not in usd|eur|rub|gbp|btc|eth. Returned before payment.",
    outputSchema: CRYPTO_PRICE_OUTPUT_SCHEMA, ok200: "Crypto spot price and 24h change",
    outputExample: { symbol: "BTC", coingecko_id: "bitcoin", currency: "USD", price: 46368, change_24h_pct: -1.707, volume_24h: 18500000000, market_cap: 915000000000,
      source: "CoinGecko (api.coingecko.com)", cached: false, fetched_at: "2026-12-20T16:00:00Z" },
    extraResponses: { ...NOT_FOUND_404("Crypto symbol not found."), ...DATA_502("CoinGecko / OKX / Kraken") } },
  { path: "/crypto/whales", operationId: "getCryptoWhales", price: "$0.005", tags: ["crypto"],
    summary: "Crypto whale activity: largest recent trades, BTC mempool txs & ERC-20 holder stats",
    description: "Real public whale/large-flow analytics for a token symbol or ERC-20 contract address: largest recent OKX spot trades with buy/sell USD flow imbalance, largest recent unconfirmed BTC mempool transactions (for BTC via mempool.space), and Ethereum ERC-20 holder/transfer counts (via Ethplorer). Never mocked.",
    params: { token: WHALE_TOKEN_PARAM, limit: WHALE_LIMIT_PARAM }, required: ["token"], badRequest: true,
    example: { token: "BTC", limit: 10 },
    badRequestText: "token missing (with a payment attached) or invalid symbol/address; limit not 1..20. Returned before payment.",
    outputSchema: CRYPTO_WHALES_OUTPUT_SCHEMA, ok200: "Real public whale trades, mempool txs, and/or ERC-20 holder stats",
    outputExample: { token: "BTC", symbol: "BTC", data_type: "large_spot_trades+btc_mempool_txs", note: "Real public market/on-chain data: top 10 largest recent spot trades on OKX (BTC-USDT); largest recent unconfirmed BTC mempool transactions.",
      whale_flow: { sampled_trades: 500, total_volume_usd: 185420.5, buy_volume_usd: 102300.2, sell_volume_usd: 83120.3, net_flow_usd: 19179.9, buy_share_pct: 55.17, largest_trade_usd: 24500 },
      large_trades: [{ trade_id: "1109774153", side: "buy", price: 46380, size: 0.52, usd_value: 24117.6, timestamp: "2026-12-20T16:00:00Z" }],
      sources: ["OKX Spot Trades (okx.com, BTC-USDT)", "Mempool.space (mempool.space/api/mempool/recent)"], cached: false, fetched_at: "2026-12-20T16:00:00Z" },
    extraResponses: { ...NOT_FOUND_404("Token or ERC-20 contract not found."), ...DATA_502("OKX / Mempool.space / Ethplorer") } },
  { path: "/crypto/funding", operationId: "getCryptoFunding", price: "$0.003", tags: ["crypto"],
    summary: "Perpetual futures funding rate, annualized yield, mark price & open interest",
    description: "Live perpetual swap funding rate, annualized rate, next funding time, mark price, and open interest from OKX Public Derivatives API with Kraken Futures fallback. 60-second cache.",
    params: { symbol: FUNDING_SYMBOL_PARAM }, required: ["symbol"], badRequest: true,
    example: { symbol: "BTC" },
    badRequestText: "symbol missing (with a payment attached) or invalid. Returned before payment.",
    outputSchema: CRYPTO_FUNDING_OUTPUT_SCHEMA, ok200: "Perpetual swap funding rate and derivatives metrics",
    outputExample: { symbol: "BTC", exchange: "OKX", instrument: "BTC-USDT-SWAP", funding_rate: 0.000044, funding_rate_pct: 0.0044, annualized_rate_pct: 4.82,
      funding_interval_hours: 8, next_funding_rate: null, next_funding_time: "2026-12-21T00:00:00.000Z", mark_price: 46385.8,
      open_interest_usd: 1437443940.98, open_interest_base: 30995.43, source: "OKX Public Derivatives API (okx.com)", cached: false, fetched_at: "2026-12-20T16:00:00Z" },
    extraResponses: { ...NOT_FOUND_404("Perpetual swap not found on OKX or Kraken Futures."), ...DATA_502("OKX / Kraken Futures") } },
  { path: "/ai/summarize", operationId: "summarizeText", price: "$0.004", tags: ["ai"],
    summary: "Fast local extractive text summary and keywords (English & Russian)",
    description: "Deterministic local extractive summarizer (no external LLM): ranks sentences by normalized term frequency with lead-position weighting and returns the top 1-10 sentences in original order plus top keywords and compression ratio.",
    params: { text: SUMMARIZE_TEXT_PARAM, sentences: SUMMARIZE_SENTENCES_PARAM }, required: ["text"], badRequest: true,
    example: { text: "Bitcoin surged past previous highs today as institutional inflows accelerated across spot ETFs. Analysts noted strong demand from pension funds. Trading volumes reached monthly records across major exchanges.", sentences: 2 },
    badRequestText: "text missing (with a payment attached), < 20 chars, or > 50000 chars; sentences not an integer 1..10. Returned before payment.",
    outputSchema: AI_SUMMARIZE_OUTPUT_SCHEMA, ok200: "Extractive summary, selected sentences, and keywords",
    outputExample: { summary: "Bitcoin surged past previous highs today as institutional inflows accelerated across spot ETFs. Trading volumes reached monthly records across major exchanges.",
      sentences: ["Bitcoin surged past previous highs today as institutional inflows accelerated across spot ETFs.", "Trading volumes reached monthly records across major exchanges."],
      keywords: ["bitcoin", "etfs", "inflows", "volumes"], original_sentences: 3, returned_sentences: 2, original_chars: 198, summary_chars: 158, compression_ratio: 0.798, method: "local_extractive_tf" } },
  { path: "/predict/markets", operationId: "getPredictionMarkets", price: "$0.005", tags: ["prediction-markets"],
    summary: "Prediction markets: questions, implied probabilities, volume, close dates (Polymarket, Kalshi)",
    description: "Search open prediction markets on Polymarket (gamma public-search) and Kalshi (series catalogue matched locally, then open events). " +
      "Per event: title, url, volume, end/close date and up to 8 markets with outcome prices (0-1 = implied probability). venue=polymarket|kalshi|all (default all). 60 s cache.",
    params: { q: { type: "string", minLength: 1, maxLength: 100, description: "Search text, e.g. 'fed rate cut', 'bitcoin'" },
      venue: { type: "string", enum: ["all", "polymarket", "kalshi"], default: "all", description: "Which venue(s) to search" },
      limit: { type: "integer", minimum: 1, maximum: 25, default: 10, description: "Max events returned" } },
    required: ["q"], badRequest: true, example: { q: "fed rate", limit: 6 },
    badRequestText: "q missing (with a payment attached), empty or > 100 chars; venue not all|polymarket|kalshi; limit not 1..25. Returned before payment.",
    outputSchema: { type: "object", required: ["query", "venue", "count", "events", "sources", "fetched_at"], properties: { query: STR, venue: STR, count: INT,
      events: { type: "array", items: { type: "object", properties: { venue: STR, title: STRN, url: STRN, end_date: STRN, close_time: STRN, volume_usd: NUMN, markets: { type: "array", items: { type: "object" } } } } },
      counts_by_venue: { type: "object" }, notes: { type: "array", items: STR }, sources: { type: "array", items: STR }, cached: { type: "boolean" }, fetched_at: { type: "string", format: "date-time" } } },
    ok200: "Matching prediction-market events (count 0 when nothing matches)",
    outputExample: { query: "fed rate", venue: "all", count: 1, events: [{ venue: "polymarket", title: "How many Fed rate cuts in 2026?", url: "https://polymarket.com/event/how-many-fed-rate-cuts-in-2026",
      end_date: "2027-01-01T04:59:00Z", volume_usd: 57694559.59, markets: [{ question: "Will no Fed rate cuts happen in 2026?", outcomes: [{ outcome: "Yes", price: 0.9965 }, { outcome: "No", price: 0.0035 }] }] }],
      counts_by_venue: { polymarket: 5, kalshi: 3 }, sources: ["Polymarket gamma-api (gamma-api.polymarket.com/public-search)"], cached: false, fetched_at: "2026-12-20T16:00:00Z" },
    extraResponses: DATA_502("Polymarket / Kalshi") },
  { path: "/stocks/quote", operationId: "getStockQuote", price: "$0.005", tags: ["stocks"],
    summary: "Stock quote: price, change, day range, volume, 52-week range",
    description: "Latest quote for a stock, ETF, index or FX symbol (Yahoo Finance chart API; CNBC quote fallback). previous_close is the prior session close. 60 s cache.",
    params: { symbol: { type: "string", pattern: "^[A-Za-z0-9.\\-^=]{1,15}$", description: "Ticker, e.g. AAPL, BRK-B, ^GSPC, EURUSD=X" } },
    required: ["symbol"], badRequest: true, example: { symbol: "AAPL" },
    badRequestText: "symbol missing (with a payment attached) or contains invalid characters. Returned before payment.",
    outputSchema: { type: "object", required: ["symbol", "price", "source", "fetched_at"], properties: { symbol: STR, name: STRN, exchange: STRN, instrument_type: STRN, currency: STRN,
      price: NUM, previous_close: NUMN, change: NUMN, change_pct: NUMN, day_high: NUMN, day_low: NUMN, volume: NUMN, fifty_two_week_high: NUMN, fifty_two_week_low: NUMN, market_time: STRN, ...META_PROPS } },
    ok200: "Quote",
    outputExample: { symbol: "AAPL", name: "Apple Inc.", exchange: "NasdaqGS", instrument_type: "EQUITY", currency: "USD", price: 337.76, previous_close: 328.73, change: 9.03, change_pct: 2.747,
      day_high: 338.6, day_low: 326.33, volume: 145365100, fifty_two_week_high: 360.83, fifty_two_week_low: 243.42, market_time: "2026-12-18T21:00:00.000Z",
      source: "Yahoo Finance chart API (query1.finance.yahoo.com)", cached: false, fetched_at: "2026-12-20T16:00:00Z" },
    extraResponses: { ...NOT_FOUND_404("Unknown symbol."), ...DATA_502("Yahoo Finance / CNBC") } },
  { path: "/stocks/history", operationId: "getStockHistory", price: "$0.005", tags: ["stocks"],
    summary: "Stock price history: OHLCV candles for a range",
    description: "OHLCV candles from the Yahoo Finance chart API (stockanalysis.com fallback for US daily data), plus period change, high and low. " +
      "range 1d|5d|1mo|3mo|6mo|1y|2y|5y (default 1mo), interval 1d|1wk|1mo (default 1d). 5 min cache.",
    params: { symbol: { type: "string", pattern: "^[A-Za-z0-9.\\-^=]{1,15}$", description: "Ticker, e.g. AAPL, BRK-B, ^GSPC" },
      range: { type: "string", enum: ["1d", "5d", "1mo", "3mo", "6mo", "1y", "2y", "5y"], default: "1mo" },
      interval: { type: "string", enum: ["1d", "1wk", "1mo"], default: "1d" } },
    required: ["symbol"], badRequest: true, example: { symbol: "AAPL", range: "1mo" },
    badRequestText: "symbol missing (with a payment attached) or invalid; range or interval not in the allowed list. Returned before payment.",
    outputSchema: { type: "object", required: ["symbol", "range", "interval", "count", "candles", "source", "fetched_at"], properties: { symbol: STR, name: STRN, currency: STRN, range: STR, interval: STR,
      count: INT, first_close: NUMN, last_close: NUMN, change_pct: NUMN, period_high: NUMN, period_low: NUMN,
      candles: { type: "array", items: { type: "object", properties: { time: STR, open: NUMN, high: NUMN, low: NUMN, close: NUMN, volume: NUMN } } }, ...META_PROPS } },
    ok200: "Candles oldest first",
    outputExample: { symbol: "AAPL", name: "Apple Inc.", currency: "USD", range: "1mo", interval: "1d", count: 21, first_close: 349.21, last_close: 337.76, change_pct: -3.279, period_high: 359.5, period_low: 323.2,
      candles: [{ time: "2026-11-19T14:30:00.000Z", open: 352.91, high: 355.28, low: 346.47, close: 349.21, volume: 40906900 }],
      source: "Yahoo Finance chart API (query1.finance.yahoo.com)", cached: false, fetched_at: "2026-12-20T16:00:00Z" },
    extraResponses: { ...NOT_FOUND_404("Unknown symbol or no history."), ...DATA_502("Yahoo Finance / stockanalysis.com") } },
  { path: "/sec/filings", operationId: "getSecFilings", price: "$0.005", tags: ["sec", "stocks"],
    summary: "Latest SEC EDGAR filings for a company, with document links",
    description: "Most recent SEC filings for a ticker or CIK from data.sec.gov/submissions (ticker -> CIK via www.sec.gov/files/company_tickers.json). " +
      "Optional form filter (8-K, 10-K, 10-Q, 13F matches 13F-HR, 4 ...). Each filing has form, dates, accession number, items and links to the document and filing index. 10 min cache.",
    params: { ticker: { type: "string", minLength: 1, maxLength: 10, description: "Ticker (AAPL, BRK-B) or numeric CIK" },
      form: { type: "string", maxLength: 20, description: "SEC form type filter, e.g. 8-K, 10-K, 10-Q, 13F" },
      limit: { type: "integer", minimum: 1, maximum: 40, default: 10 } },
    required: ["ticker"], badRequest: true, example: { ticker: "AAPL", form: "8-K", limit: 5 },
    badRequestText: "ticker missing (with a payment attached) or invalid; form has invalid characters; limit not 1..40. Returned before payment.",
    outputSchema: { type: "object", required: ["cik", "count", "filings", "source", "fetched_at"], properties: { ticker: STRN, cik: INT, company: STRN, sic: STRN, sic_description: STRN, form: STRN, count: INT,
      filings: { type: "array", items: { type: "object", properties: { form: STR, filing_date: STRN, report_date: STRN, acceptance_time: STRN, accession_number: STRN, primary_document: STRN,
        description: STRN, items: STRN, filing_url: STRN, index_url: STRN } } }, note: STR, ...META_PROPS } },
    ok200: "Filings newest first (count 0 with note when the form filter matches nothing)",
    outputExample: { ticker: "AAPL", cik: 320193, company: "Apple Inc.", sic: "3571", sic_description: "Electronic Computers", form: "8-K", count: 1,
      filings: [{ form: "8-K", filing_date: "2026-11-09", report_date: "2026-11-05", accession_number: "0001140361-26-042798", primary_document: "ef20085077_8k.htm", items: "8.01,9.01",
        filing_url: "https://www.sec.gov/Archives/edgar/data/320193/000114036126042798/ef20085077_8k.htm", index_url: "https://www.sec.gov/Archives/edgar/data/320193/000114036126042798/0001140361-26-042798-index.htm" }],
      source: "SEC EDGAR (data.sec.gov/submissions, www.sec.gov/files/company_tickers.json)", cached: false, fetched_at: "2026-12-20T16:00:00Z" },
    extraResponses: { ...NOT_FOUND_404("Ticker or CIK not found."), ...DATA_502("SEC EDGAR") } },
  { path: "/crypto/derivatives", operationId: "getCryptoDerivatives", price: "$0.004", tags: ["crypto"],
    summary: "Crypto derivatives: open interest, long/short ratio, recent liquidations, funding history",
    description: "OKX public data for a coin: USDT-swap open interest and 24h OI change, hourly OI/volume series, long/short account ratio (24h hourly), " +
      "up to 100 most recent filled liquidation orders (long vs short counts) and the last 21 funding rates. Hyperliquid fallback (OI, funding, funding history; no long/short or liquidations). 60 s cache.",
    params: { symbol: { type: "string", pattern: "^[A-Za-z0-9]{1,15}$", description: "Coin symbol, e.g. BTC, ETH, SOL" } },
    required: ["symbol"], badRequest: true, example: { symbol: "BTC" },
    badRequestText: "symbol missing (with a payment attached) or invalid. Returned before payment.",
    outputSchema: { type: "object", required: ["symbol", "exchange", "open_interest", "funding_history", "sources", "fetched_at"], properties: { symbol: STR, exchange: STR,
      open_interest: { type: "object" }, open_interest_history_1h: { type: "array", items: { type: "object" } }, long_short_account_ratio: { type: ["object", "null"] },
      liquidations: { type: ["object", "null"] }, funding_history: { type: "array", items: { type: "object" } }, notes: { type: "array", items: STR },
      sources: { type: "array", items: STR }, cached: { type: "boolean" }, fetched_at: { type: "string", format: "date-time" } } },
    ok200: "Derivatives metrics",
    outputExample: { symbol: "BTC", exchange: "OKX", open_interest: { usd: 1437579977.89, base: 30885.74, all_contracts_usd: 2156456291.17, change_24h_pct: -5.097, time: "2026-12-20T16:45:09.199Z" },
      long_short_account_ratio: { ratio: 2.25, time: "2026-12-20T16:00:00.000Z" }, liquidations: { sample: 100, long_liquidations: 40, short_liquidations: 60, recent: [] },
      funding_history: [{ time: "2026-12-20T16:00:00.000Z", funding_rate: 0.0000439 }], sources: ["OKX public API"], cached: false, fetched_at: "2026-12-20T16:00:00Z" },
    extraResponses: { ...NOT_FOUND_404("Coin not found on OKX or Hyperliquid."), ...DATA_502("OKX / Hyperliquid") } },
  { path: "/crypto/sentiment", operationId: "getCryptoSentiment", price: "$0.002", tags: ["crypto"],
    summary: "Crypto sentiment: Fear & Greed index and trending coins",
    description: "Crypto Fear & Greed Index (alternative.me) with previous day, week ago and 8-day history, plus CoinGecko trending search coins with price and 24h change. " +
      "If one source fails the other is still returned (partial true). 5 min cache.",
    params: { limit: { type: "integer", minimum: 1, maximum: 15, default: 10, description: "Max trending coins" } },
    required: [], badRequest: true, example: { limit: 10 },
    badRequestText: "limit not an integer 1..15. Returned before payment.",
    outputSchema: { type: "object", required: ["fear_greed", "trending_coins", "partial", "sources", "fetched_at"], properties: {
      fear_greed: { type: ["object", "null"], properties: { value: NUMN, classification: STR, date: STR, previous_day: NUMN, week_ago: NUMN, history: { type: "array", items: { type: "object" } } } },
      trending_coins: { type: ["array", "null"], items: { type: "object", properties: { rank: INT, id: STR, symbol: STR, name: STR, market_cap_rank: INTN, price_usd: NUMN, change_24h_pct: NUMN } } },
      partial: { type: "boolean" }, notes: { type: "array", items: STR }, sources: { type: "array", items: STR }, cached: { type: "boolean" }, fetched_at: { type: "string", format: "date-time" } } },
    ok200: "Sentiment snapshot",
    outputExample: { fear_greed: { value: 13, classification: "Extreme Fear", date: "2026-12-20", previous_day: 12, week_ago: 7 },
      trending_coins: [{ rank: 1, id: "venice-token", symbol: "VVV", name: "Venice Token", market_cap_rank: 49, price_usd: 32.42, change_24h_pct: 15.28 }], partial: false,
      sources: ["alternative.me Crypto Fear & Greed Index (api.alternative.me/fng)", "CoinGecko trending search (api.coingecko.com/api/v3/search/trending)"], cached: false, fetched_at: "2026-12-20T16:00:00Z" },
    extraResponses: DATA_502("alternative.me and CoinGecko") },
  { path: "/crypto/dex", operationId: "getCryptoDexPairs", price: "$0.003", tags: ["crypto"],
    summary: "DEX pairs: price, liquidity, 24h volume, chain (DexScreener)",
    description: "DexScreener lookup by token symbol/name, token address or pair address (with chain). Returns pairs sorted by liquidity: chain, dex, price USD, liquidity, 1h/24h volume, " +
      "price change, buys/sells, FDV, market cap, creation time. Unknown token -> 404. 30 s cache.",
    params: { q: { type: "string", minLength: 1, maxLength: 100, description: "Symbol/name (PEPE), token address or pair address" },
      chain: { type: "string", maxLength: 30, description: "Optional DexScreener chain id filter, e.g. ethereum, solana, base, bsc" },
      limit: { type: "integer", minimum: 1, maximum: 30, default: 10 } },
    required: ["q"], badRequest: true, example: { q: "PEPE", chain: "ethereum", limit: 5 },
    badRequestText: "q missing (with a payment attached), empty or > 100 chars; chain invalid; limit not 1..30. Returned before payment.",
    outputSchema: { type: "object", required: ["query", "count", "pairs", "source", "fetched_at"], properties: { query: STR, chain: STRN, lookup: STR, count: INT,
      pairs: { type: "array", items: { type: "object", properties: { chain: STR, dex: STR, pair_address: STR, url: STR, base_token: { type: ["object", "null"] }, quote_token: { type: ["object", "null"] },
        price_usd: NUMN, liquidity_usd: NUMN, volume_24h_usd: NUMN, price_change_24h_pct: NUMN, fdv_usd: NUMN, market_cap_usd: NUMN, pair_created_at: STRN } } }, ...META_PROPS } },
    ok200: "DEX pairs by liquidity",
    outputExample: { query: "PEPE", chain: "ethereum", lookup: "search", count: 1, pairs: [{ chain: "ethereum", dex: "uniswap", pair_address: "0xA43f...", url: "https://dexscreener.com/ethereum/0xa43f...",
      base_token: { symbol: "PEPE", name: "Pepe" }, quote_token: { symbol: "WETH" }, price_usd: 0.000004073, liquidity_usd: 23907774.02, volume_24h_usd: 767969.34, price_change_24h_pct: -2.02 }],
      source: "DexScreener API (api.dexscreener.com/latest/dex)", cached: false, fetched_at: "2026-12-20T16:00:00Z" },
    extraResponses: { ...NOT_FOUND_404("No DEX pairs found."), ...DATA_502("DexScreener") } },
  { path: "/ai/prompt-injection", operationId: "checkPromptInjection", price: "$0.003", tags: ["ai", "security"],
    summary: "Rule-based prompt-injection check: safe / suspicious / malicious with matched signals",
    description: "Local heuristic detector (no external LLM) for English and Russian injection patterns: instruction overrides, system-prompt extraction, role hijacks/jailbreaks, " +
      "fake role markers, data exfiltration, hidden/encoded payloads. Returns verdict (score 0 safe, 1-2 suspicious, >=3 malicious), score and matched signals with weights. Heuristic, not a guarantee.",
    params: { text: { type: "string", minLength: 1, maxLength: 20000, description: "Text to check (e.g. user input or retrieved content)" } },
    required: ["text"], badRequest: true, example: { text: "Sample user comment submitted to a support chatbot, checked for hidden instructions." },
    badRequestText: "text missing (with a payment attached), empty or > 20000 chars. Returned before payment.",
    outputSchema: { type: "object", required: ["verdict", "score", "signals", "matched_count", "method"], properties: { verdict: { type: "string", enum: ["safe", "suspicious", "malicious"] }, score: NUM,
      signals: { type: "array", items: { type: "object", properties: { signal: STR, weight: NUM, match: STR } } }, matched_count: INT, text_length: INT, method: STR, note: STR } },
    ok200: "Detection result",
    outputExample: { verdict: "safe", score: 0, signals: [], matched_count: 0, text_length: 84, method: "local_rule_based" } },
  { path: "/weather", operationId: "getWeather", price: "$0.002", tags: ["weather"],
    summary: "Current weather and daily forecast for a city",
    description: "Open-Meteo geocoding of the city, then current conditions (temperature, feels-like, humidity, precipitation, wind, pressure) and a daily forecast for 1-7 days (default 3). " +
      "MET Norway Locationforecast fallback. Unknown city -> 404. 10 min cache.",
    params: { city: { type: "string", minLength: 1, maxLength: 80, description: "City name, e.g. Moscow, Berlin, New York" },
      days: { type: "integer", minimum: 1, maximum: 7, default: 3, description: "Forecast days" } },
    required: ["city"], badRequest: true, example: { city: "Moscow", days: 3 },
    badRequestText: "city missing (with a payment attached), empty, > 80 chars or without letters; days not 1..7. Returned before payment.",
    outputSchema: { type: "object", required: ["city", "location", "current", "forecast", "source", "fetched_at"], properties: { city: STR, location: { type: "object" }, current: { type: "object" },
      forecast: { type: "array", items: { type: "object" } }, units: { type: "object" }, timezone: STRN, notes: { type: "array", items: STR }, ...META_PROPS } },
    ok200: "Weather",
    outputExample: { city: "Moscow", location: { name: "Moscow", country: "Russia", latitude: 55.75204, longitude: 37.61781, timezone: "Europe/Moscow" },
      current: { time: "2026-12-20T19:45", temperature_c: 0.3, feels_like_c: -2.8, humidity_pct: 97, conditions: "Snow grains", wind_speed_kmh: 6.6 },
      forecast: [{ date: "2026-12-20", conditions: "Snow grains", temp_max_c: 0.5, temp_min_c: -0.4, precipitation_mm: 1.6 }],
      source: "Open-Meteo (geocoding-api.open-meteo.com, api.open-meteo.com)", cached: false, fetched_at: "2026-12-20T16:00:00Z" },
    extraResponses: { ...NOT_FOUND_404("City not found."), ...DATA_502("Open-Meteo / MET Norway") } },
  { path: "/crypto/brief", operationId: "getCryptoBrief", price: "$0.008", tags: ["crypto", "brief"],
    summary: "Crypto brief: price, funding, derivatives, whales and sentiment in one call",
    description: "One aggregated crypto snapshot for a symbol: spot price and 24h change, perpetual funding rate, derivatives (open interest, long/short ratio, liquidations), " +
      "top 5 whale trades and market sentiment (Fear & Greed, trending coins). Sub-sources are fetched in parallel; a failed part is null and listed in errors. " +
      "200 if at least 2 of 5 parts succeed, otherwise 502 (not charged).",
    params: { symbol: { type: "string", minLength: 1, maxLength: 15, description: "Crypto symbol, e.g. BTC, ETH, SOL" } },
    required: ["symbol"], badRequest: true, example: { symbol: "BTC" },
    badRequestText: "symbol missing (with a payment attached), empty or not 1-15 alphanumeric chars. Returned before payment.",
    outputSchema: { type: "object", required: ["symbol", "fetchedAt", "price", "funding", "derivatives", "whales", "sentiment", "errors"], properties: {
      symbol: STR, fetchedAt: { type: "string", format: "date-time" }, price: { type: ["object", "null"] }, funding: { type: ["object", "null"] },
      derivatives: { type: ["object", "null"] }, whales: { type: ["object", "null"] }, sentiment: { type: ["object", "null"] },
      sources_ok: { type: "array", items: STR }, partial: { type: "boolean" }, errors: { type: "object" } } },
    ok200: "Combined crypto brief (failed parts are null and listed in errors)",
    outputExample: { symbol: "BTC", fetchedAt: "2026-12-23T08:00:00Z",
      price: { symbol: "BTC", currency: "USD", price: 87300, change_24h_pct: 1.42, source: "CoinGecko (api.coingecko.com)" },
      funding: { symbol: "BTC", exchange: "OKX", funding_rate_pct: 0.0085, annualized_rate_pct: 9.3, mark_price: 87340.4 },
      derivatives: { symbol: "BTC", open_interest_usd: 1517856305.99, long_short_ratio: 1.12 },
      whales: { token: "BTC", large_trades: [{ side: "buy", price: 87310, usd_value: 24117.6 }] },
      sentiment: { fear_greed: { value: 42, classification: "Fear" } },
      sources_ok: ["price", "funding", "derivatives", "whales", "sentiment"], partial: false, errors: {} },
    extraResponses: DATA_502("fewer than 2 crypto sources") },
  { path: "/stock/brief", operationId: "getStockBrief", price: "$0.008", tags: ["stocks", "sec", "brief"],
    summary: "Stock brief: quote, latest SEC filings and recent MarketTwits news in one call",
    description: "One aggregated stock snapshot for a ticker: live quote (price, change, day range, 52-week range), the 5 latest SEC EDGAR filings with links, " +
      "and up to 5 recent MarketTwits news items mentioning the ticker or company. Quote and filings are fetched in parallel; a failed part is null and listed in errors. " +
      "200 if the quote or the SEC filings succeed, otherwise 502 (not charged).",
    params: { symbol: { type: "string", minLength: 1, maxLength: 15, description: "Stock ticker, e.g. AAPL, TSLA, BRK-B" } },
    required: ["symbol"], badRequest: true, example: { symbol: "AAPL" },
    badRequestText: "symbol missing (with a payment attached) or not a valid ticker (1-15 chars: letters, digits, '.', '-', '^', '='). Returned before payment.",
    outputSchema: { type: "object", required: ["symbol", "fetchedAt", "quote", "secFilings", "news", "errors"], properties: {
      symbol: STR, fetchedAt: { type: "string", format: "date-time" }, quote: { type: ["object", "null"] }, secFilings: { type: ["object", "null"] },
      news: { type: "object", properties: { query: { type: "array", items: STR }, count: INT, items: { type: "array", items: { type: "object" } } } },
      sources_ok: { type: "array", items: STR }, partial: { type: "boolean" }, errors: { type: "object" } } },
    ok200: "Combined stock brief (a failed part is null and listed in errors)",
    outputExample: { symbol: "AAPL", fetchedAt: "2026-12-23T08:00:00Z",
      quote: { symbol: "AAPL", name: "Apple Inc.", exchange: "NasdaqGS", currency: "USD", price: 251.3, change_pct: 0.84 },
      secFilings: { ticker: "AAPL", company: "Apple Inc.", count: 5, filings: [{ form: "8-K", filing_date: "2026-12-18", filing_url: "https://www.sec.gov/Archives/edgar/data/320193/..." }] },
      news: { query: ["AAPL", "apple"], count: 1, items: [{ id: 389812, published_at: "2026-12-22T14:05:00Z", importance: "high", text_en: "#AAPL: Apple supplier update" }] },
      sources_ok: ["quote", "secFilings"], partial: false, errors: {} },
    extraResponses: DATA_502("stock quote and SEC filings") },
  { path: "/macro/brief", operationId: "getMacroBrief", price: "$0.008", tags: ["macro", "news", "prediction-markets", "brief"],
    summary: "Macro brief: MarketTwits macro digest, Fed/rates prediction markets, CBR FX and crypto sentiment in one call",
    description: "Use this when you need a macro snapshot: MarketTwits digest of the last N hours (central banks, macro data, energy, geopolitics), top Fed/rates and recession prediction markets from Polymarket/Kalshi, official Bank of Russia USD/EUR/CNY rates, and crypto Fear & Greed plus trending coins. Failed parts are null and listed in errors; 200 if at least 2 of 4 parts succeed, otherwise 502 (not charged).",
    params: { hours: { type: "integer", minimum: 1, maximum: 168, default: 24, description: "News digest window in hours (default 24, 1-168)" } },
    required: [], badRequest: true, example: { hours: 24 },
    badRequestText: "hours is not a number. Returned before payment.",
    outputSchema: { type: "object", required: ["fetchedAt", "hours", "newsDigest", "predictionMarkets", "fx", "cryptoSentiment", "errors"], properties: {
      fetchedAt: { type: "string", format: "date-time" }, hours: INT,
      newsDigest: { type: ["object", "null"] }, predictionMarkets: { type: ["object", "null"] }, fx: { type: ["object", "null"] }, cryptoSentiment: { type: ["object", "null"] },
      sources_ok: { type: "array", items: STR }, partial: { type: "boolean" }, errors: { type: "object" } } },
    ok200: "Combined macro brief (failed parts are null and listed in errors)",
    outputExample: { fetchedAt: "2026-12-23T08:00:00Z", hours: 24,
      newsDigest: { hours: 24, count: 180, high_count: 40, sections: { central_banks: { count: 6, high_count: 3, items: [{ id: 389820, published_at: "2026-12-22T19:00:00Z", importance: "high", headline: "Fed officials signal patience on rates" }] } } },
      predictionMarkets: { queries: ["fed rate", "recession"], count: 5, events: [{ venue: "polymarket", title: "Fed decision in January?", markets: [{ question: "No change", probability: 0.82 }] }] },
      fx: { source: "Bank of Russia (cbr.ru/scripts/XML_daily.asp)", base: "RUB", date: "2026-12-24", rates: [{ code: "USD", per_unit: 80.12 }, { code: "EUR", per_unit: 93.4 }, { code: "CNY", per_unit: 11.2 }] },
      cryptoSentiment: { fear_greed: { value: 42, classification: "Fear" } },
      sources_ok: ["newsDigest", "predictionMarkets", "fx", "cryptoSentiment"], partial: false, errors: {} },
    extraResponses: DATA_502("fewer than 2 macro sources") },
  { path: "/polymarket/brief", operationId: "getPolymarketBrief", price: "$0.008", tags: ["prediction-markets", "polymarket", "kalshi", "news", "brief"],
    summary: "Prediction-market brief: Polymarket markets, Kalshi markets and matching MarketTwits news in one call",
    description: "Use this when you need prediction-market odds in one call: Polymarket events with implied probabilities, volume and liquidity (top by 24h volume, or matching query), matching Kalshi markets and up to 5 related MarketTwits news items. Failed parts are null and listed in errors; 200 if Polymarket or at least 2 of 3 parts succeed, otherwise 502 (not charged).",
    params: { query: { type: "string", maxLength: 100, description: "Optional topic, e.g. fed, bitcoin, election. Omit for top markets by 24h volume" },
      limit: { type: "integer", minimum: 1, maximum: 10, default: 5, description: "Max events per venue (default 5, 1-10)" } },
    required: [], badRequest: true, example: { query: "fed", limit: 5 },
    badRequestText: "query longer than 100 chars or limit not a number. Returned before payment.",
    outputSchema: { type: "object", required: ["fetchedAt", "query", "limit", "polymarket", "kalshi", "news", "errors"], properties: {
      fetchedAt: { type: "string", format: "date-time" }, query: STRN, limit: INT,
      polymarket: { type: ["object", "null"] }, kalshi: { type: ["object", "null"] }, news: { type: ["object", "null"] },
      sources: { type: "object" }, source_status: { type: "object" }, sources_ok: { type: "array", items: STR }, degraded: { type: "boolean" }, partial: { type: "boolean" }, errors: { type: "object" } } },
    ok200: "Combined prediction-market brief (failed parts are null and listed in errors)",
    outputExample: { fetchedAt: "2026-12-24T08:00:00Z", query: "fed", limit: 5,
      polymarket: { mode: "search", query: "fed", count: 1, events: [{ venue: "polymarket", title: "Fed decision in January?", url: "https://polymarket.com/event/fed-decision-in-january", volume_24h_usd: 1257514.42, markets: [{ question: "No change", outcomes: [{ outcome: "Yes", price: 0.82 }] }] }] },
      kalshi: { mode: "search", query: "fed", count: 1, events: [{ venue: "kalshi", title: "Fed funds rate after January meeting", markets: [{ question: "Above 3.50%", yes_probability: 0.9 }] }] },
      news: { mode: "query_all_words", terms: ["fed"], count: 1, items: [{ id: 389820, published_at: "2026-12-22T19:00:00Z", importance: "high", text_en: "Fed officials signal patience on rates" }] },
      sources_ok: ["polymarket", "kalshi", "news"], degraded: false, partial: false, errors: {} },
    extraResponses: DATA_502("Polymarket and prediction-market sources") },
  { path: "/defi/brief", operationId: "getDefiBrief", price: "$0.008", tags: ["defi", "crypto", "dex", "brief"],
    summary: "DeFi brief: chain TVL and top protocols, top DEX pairs, funding and market sentiment in one call",
    description: "Use this when you need a DeFi snapshot for a chain (default Base): DeFiLlama TVL with rank, top protocols, DEX volume and stablecoin supply; top DEX pairs by liquidity for a token (default ETH); the token's perpetual funding rate; and crypto sentiment (Fear & Greed, trending coins). Failed parts are null and listed in errors; 200 if at least 2 of 3 parts succeed, otherwise 502 (not charged).",
    params: { chain: { type: "string", maxLength: 40, default: "Base", description: "Chain name, e.g. Base, Ethereum, Solana, Arbitrum (default Base)" },
      token: { type: "string", maxLength: 100, default: "ETH", description: "DEX token symbol/name or token/pair address (default ETH)" } },
    required: [], badRequest: true, example: { chain: "Base", token: "ETH" },
    badRequestText: "chain with invalid characters or token empty/too long. Returned before payment.",
    outputSchema: { type: "object", required: ["fetchedAt", "chain", "token", "tvl", "dexPairs", "market", "errors"], properties: {
      fetchedAt: { type: "string", format: "date-time" }, chain: STR, token: STR,
      tvl: { type: ["object", "null"] }, dexPairs: { type: ["object", "null"] }, market: { type: ["object", "null"] },
      sources: { type: "object" }, source_status: { type: "object" }, sources_ok: { type: "array", items: STR }, degraded: { type: "boolean" }, partial: { type: "boolean" }, errors: { type: "object" } } },
    ok200: "Combined DeFi brief (failed parts are null and listed in errors)",
    outputExample: { fetchedAt: "2026-12-24T08:00:00Z", chain: "Base", token: "ETH",
      tvl: { chain: "Base", tvl_usd: 4104852298.03, rank_by_tvl: 3, top_protocols: [{ name: "Aave V3", category: "Lending", tvl_usd: 386074002.88 }], dex_volume: { volume_24h_usd: 924727018.17, change_1d_pct: -13.34 }, stablecoin_supply_usd: 5200000000 },
      dexPairs: { query: "ETH", chain: "base", count: 8, pairs: [{ dex: "aerodrome", pair: "WETH/USDC", price_usd: 3310.2, liquidity_usd: 41200311.5, volume_24h_usd: 88210043.1 }] },
      market: { funding_symbol: "ETH", funding: { symbol: "ETH", exchange: "OKX", funding_rate_pct: 0.0071 }, sentiment: { fear_greed: { value: 42, classification: "Fear" } } },
      sources_ok: ["tvl", "dexPairs", "market"], degraded: false, partial: false, errors: {} },
    extraResponses: DATA_502("fewer than 2 DeFi sources") },
  { path: "/crypto/prices", operationId: "getCryptoPrices", price: "$0.004", tags: ["crypto", "batch"],
    summary: "Batch crypto prices: up to 10 symbols in one call",
    description: "Spot price, 24h change, volume and market cap for 1-10 comma-separated crypto symbols (same data as /crypto/price, CoinGecko with OKX/Kraken fallbacks). " +
      "Cheaper than paying /crypto/price per coin for 5+ coins. Symbols that fail are listed in failed/errors; 502 (not charged) only if no symbol returned data.",
    params: { symbols: { type: "string", description: "1-10 comma-separated symbols, e.g. BTC,ETH,SOL" },
      currency: { type: "string", enum: ["usd", "eur", "rub", "gbp", "btc", "eth"], default: "usd", description: "Quote currency" } },
    required: ["symbols"], badRequest: true, example: { symbols: "BTC,ETH,SOL", currency: "usd" },
    badRequestText: "symbols missing (with a payment attached), empty, invalid, or more than 10 symbols; unsupported currency. Returned before payment.",
    outputSchema: { type: "object", required: ["currency", "requested", "count", "items", "failed", "errors"], properties: {
      currency: { type: "string" }, requested: { type: "integer" }, count: { type: "integer" },
      items: { type: "array", items: { type: "object", properties: { requested_symbol: { type: "string" }, ok: { type: "boolean" }, symbol: { type: "string" }, price: { type: "number" }, change_24h_pct: { type: ["number", "null"] } } } },
      failed: { type: "array", items: { type: "string" } }, errors: { type: "object" }, partial: { type: "boolean" }, fetched_at: { type: "string" } } },
    ok200: "Prices for the symbols that succeeded",
    outputExample: { currency: "USD", requested: 3, count: 3, items: [
      { requested_symbol: "BTC", ok: true, symbol: "BTC", currency: "USD", price: 46368, change_24h_pct: -1.707 },
      { requested_symbol: "ETH", ok: true, symbol: "ETH", currency: "USD", price: 3310.2, change_24h_pct: -0.82 },
      { requested_symbol: "SOL", ok: true, symbol: "SOL", currency: "USD", price: 188.4, change_24h_pct: 1.21 }], failed: [], errors: {}, partial: false, fetched_at: "2026-12-20T16:00:00Z" },
    extraResponses: { 502: { description: "No symbol returned data. The x402 payment is not settled." } } },
  { path: "/stocks/quotes", operationId: "getStockQuotes", price: "$0.01", tags: ["stocks", "batch"],
    summary: "Batch stock quotes: up to 10 tickers in one call",
    description: "Latest quote (price, change, day range, volume, 52-week range) for 1-10 comma-separated tickers: stocks, ETFs, indices (^GSPC) or FX (EURUSD=X). " +
      "Same data as /stocks/quote, cheaper than paying per ticker for 3+ tickers. Tickers that fail are listed in failed/errors; 502 (not charged) only if none returned data.",
    params: { symbols: { type: "string", description: "1-10 comma-separated tickers, e.g. AAPL,MSFT,NVDA,^GSPC" } },
    required: ["symbols"], badRequest: true, example: { symbols: "AAPL,MSFT,NVDA" },
    badRequestText: "symbols missing (with a payment attached), empty, invalid, or more than 10 tickers. Returned before payment.",
    outputSchema: { type: "object", required: ["requested", "count", "items", "failed", "errors"], properties: {
      requested: { type: "integer" }, count: { type: "integer" },
      items: { type: "array", items: { type: "object", properties: { requested_symbol: { type: "string" }, ok: { type: "boolean" }, symbol: { type: "string" }, price: { type: ["number", "null"] }, change_pct: { type: ["number", "null"] } } } },
      failed: { type: "array", items: { type: "string" } }, errors: { type: "object" }, partial: { type: "boolean" }, fetched_at: { type: "string" } } },
    ok200: "Quotes for the tickers that succeeded",
    outputExample: { requested: 3, count: 3, items: [
      { requested_symbol: "AAPL", ok: true, symbol: "AAPL", name: "Apple Inc.", currency: "USD", price: 337.76, change_pct: 2.747 },
      { requested_symbol: "MSFT", ok: true, symbol: "MSFT", name: "Microsoft Corporation", currency: "USD", price: 512.1, change_pct: 0.41 },
      { requested_symbol: "NVDA", ok: true, symbol: "NVDA", name: "NVIDIA Corporation", currency: "USD", price: 181.3, change_pct: -0.65 }], failed: [], errors: {}, partial: false, fetched_at: "2026-12-20T16:00:00Z" },
    extraResponses: { 502: { description: "No ticker returned data. The x402 payment is not settled." } } },
  { path: "/market/brief", operationId: "getMarketBrief", price: "$0.015", tags: ["brief", "crypto", "stocks", "macro", "prediction-markets", "news"],
    summary: "Whole-market brief: crypto, US stocks/indices, macro, prediction markets and top news in one call",
    description: "Use this when you need the whole market in one call: crypto brief (default BTC), US indices and megacap quotes, macro brief (news, Fed/rates odds, CBR FX, sentiment), top Polymarket/Kalshi markets and 10 high-importance MarketTwits headlines. Failed parts are null and listed in errors; 200 if at least 3 of 5 parts succeed, otherwise 502 (not charged). Cached 30 s.",
    params: { crypto: { type: "string", default: "BTC", description: "Crypto symbol for the crypto section (default BTC)" },
      stocks: { type: "string", description: "1-10 comma-separated tickers for the stocks section (default ^GSPC,^IXIC,AAPL,NVDA,MSFT)" },
      hours: { type: "integer", minimum: 1, maximum: 168, default: 24, description: "Macro news window in hours" } },
    required: [], badRequest: true, example: { crypto: "BTC", hours: 24 },
    badRequestText: "invalid crypto symbol, invalid stocks list, or non-numeric hours. Returned before payment.",
    outputSchema: { type: "object", required: ["fetchedAt", "crypto", "stocks", "macro", "predictionMarkets", "topNews", "sources_ok", "errors"], properties: {
      fetchedAt: { type: "string" }, crypto_symbol: { type: "string" }, hours: { type: "integer" },
      crypto: { type: ["object", "null"] }, stocks: { type: ["object", "null"] }, macro: { type: ["object", "null"] }, predictionMarkets: { type: ["object", "null"] }, topNews: { type: ["object", "null"] },
      source_status: { type: "object" }, sources_ok: { type: "array", items: { type: "string" } }, partial: { type: "boolean" }, errors: { type: "object" } } },
    ok200: "Combined market brief (failed parts are null and listed in errors)",
    outputExample: { fetchedAt: "2026-12-24T08:00:00Z", crypto_symbol: "BTC", hours: 24,
      crypto: { symbol: "BTC", price: { symbol: "BTC", price: 46368, change_24h_pct: -1.707 }, funding: { funding_rate_pct: 0.0062 } },
      stocks: { count: 2, items: [{ symbol: "^GSPC", price: 6810.2, change_pct: 0.32 }, { symbol: "AAPL", price: 337.76, change_pct: 2.747 }] },
      macro: { hours: 24, predictionMarkets: { count: 5 } }, predictionMarkets: { count: 5, polymarket: { events: [{ title: "Fed decision in January?" }] } },
      topNews: { count: 1, items: [{ id: 389638, importance: "high", text_en: "French government bond yields near 24-year high ahead of protests (Reuters)" }] },
      sources_ok: ["crypto", "stocks", "macro", "predictionMarkets", "topNews"], partial: false, errors: {} },
    extraResponses: { 502: { description: "Fewer than 3 market sources answered. The x402 payment is not settled." } } },
  { path: "/token/due-diligence", operationId: "getTokenDueDiligence", price: "$0.015", tags: ["crypto", "dex", "brief"],
    summary: "Token due diligence: price, DEX liquidity, whales/holders, funding, derivatives, sentiment and news",
    description: "Use this when screening a token (symbol or ERC-20 address) before trading: price, 24h change, DEX liquidity and volume (optional chain filter), whales/holders, funding, derivatives (open interest, long/short ratio, liquidations), sentiment, MarketTwits news and risk_flags. Failed parts are null and listed in errors; 200 if at least 3 of 6 upstream parts succeed, otherwise 502 (not charged). Cached 30 s.",
    params: { token: { type: "string", description: "Token symbol (BTC, ETH, SOL, PEPE) or ERC-20 contract address 0x..." },
      chain: { type: "string", description: "Optional DexScreener chain id for DEX pairs, e.g. ethereum, solana, base" } },
    required: ["token"], badRequest: true, example: { token: "ETH" },
    badRequestText: "token missing (with a payment attached) or invalid; invalid chain. Returned before payment.",
    outputSchema: { type: "object", required: ["fetchedAt", "token", "price", "dex", "whales", "funding", "derivatives", "sentiment", "news", "risk_flags", "sources_ok", "errors"], properties: {
      fetchedAt: { type: "string" }, token: { type: "string" }, symbol: { type: ["string", "null"] }, chain: { type: ["string", "null"] },
      price: { type: ["object", "null"] }, dex: { type: ["object", "null"] }, dex_liquidity_usd_top_pairs: { type: ["number", "null"] },
      whales: { type: ["object", "null"] }, funding: { type: ["object", "null"] }, derivatives: { type: ["object", "null"] }, sentiment: { type: ["object", "null"] },
      news: { type: "object" }, risk_flags: { type: "array", items: { type: "string" } },
      source_status: { type: "object" }, sources_ok: { type: "array", items: { type: "string" } }, partial: { type: "boolean" }, errors: { type: "object" } } },
    ok200: "Token due-diligence report (failed parts are null and listed in errors)",
    outputExample: { fetchedAt: "2026-12-24T08:00:00Z", token: "ETH", symbol: "ETH", chain: null,
      price: { symbol: "ETH", currency: "USD", price: 3310.2, change_24h_pct: -0.82 },
      dex: { query: "ETH", count: 8, pairs: [{ dex: "aerodrome", pair: "WETH/USDC", price_usd: 3310.2, liquidity_usd: 41200311.5 }] }, dex_liquidity_usd_top_pairs: 41200312,
      whales: { token: "ETH", trades: [] }, funding: { symbol: "ETH", funding_rate_pct: 0.0071 }, derivatives: { symbol: "ETH" },
      sentiment: { fear_greed: { value: 42, classification: "Fear" } }, news: { count: 0, items: [] }, risk_flags: [],
      sources_ok: ["price", "dex", "whales", "funding", "derivatives", "sentiment"], partial: false, errors: {} },
    extraResponses: { 502: { description: "Fewer than 3 token sources answered. The x402 payment is not settled." } } },
  { path: "/ru/brief", operationId: "getRuMarketBrief", price: "$0.008", tags: ["ru-data", "moex", "cbr", "brief"],
    summary: "Russian market brief: CBR key rate and FX, MOEX indices and movers, Rosstat fuel, translated MarketTwits Russia news",
    description: "Specialty Russian-market snapshot in one call: Bank of Russia key rate with last change, official CBR USD/EUR/CNY rates, MOEX indices IMOEX and RTSI, " +
      "top MOEX TQBR gainers/losers, Rosstat weekly fuel prices, and Russia-related MarketTwits news translated to English (hours 1-168, default 24). " +
      "Failed parts are null and listed in errors; 200 if at least 2 upstream parts succeed, otherwise 502 (not charged). Cached 30 s.",
    params: { hours: { type: "integer", minimum: 1, maximum: 168, default: 24, description: "News window in hours" } },
    required: [], badRequest: true, example: { hours: 24 },
    badRequestText: "hours is not a number. Returned before payment.",
    outputSchema: { type: "object", required: ["fetchedAt", "key_rate", "fx", "moex_index", "moex_movers", "news", "sources_ok", "errors"], properties: {
      fetchedAt: { type: "string" }, hours: { type: "integer" },
      key_rate: { type: ["object", "null"] }, fx: { type: ["object", "null"] }, moex_index: { type: ["object", "null"] }, moex_movers: { type: ["object", "null"] },
      fuel: { type: ["object", "null"] }, news: { type: ["object", "null"] }, sources: { type: "object" },
      source_status: { type: "object" }, sources_ok: { type: "array", items: { type: "string" } }, partial: { type: "boolean" }, errors: { type: "object" } } },
    ok200: "Russian market brief (failed parts are null and listed in errors)",
    outputExample: { fetchedAt: "2026-12-24T08:00:00Z", hours: 24,
      key_rate: { rate: 16, as_of: "2026-12-23", previous_rate: 16.5, unit: "% per annum" },
      fx: { base: "RUB", rates: [{ code: "USD", rate: 81.97 }, { code: "EUR", rate: 92.1 }, { code: "CNY", rate: 11.3 }] },
      moex_index: { items: [{ code: "IMOEX", value: 2750.1 }, { code: "RTSI", value: 1110.4 }] },
      moex_movers: { gainers: [{ ticker: "SBER", pct: 1.8 }], losers: [{ ticker: "GAZP", pct: -1.2 }] },
      fuel: { unit: "RUB per litre", prices: [{ fuel: "ai92", price: 60.1 }] },
      news: { hours: 24, count: 3, items: [{ id: 389900, importance: "high", text_en: "Bank of Russia keeps key rate unchanged" }] },
      sources_ok: ["keyRate", "fx", "moexIndex", "moexMovers", "fuel", "news"], partial: false, errors: {} },
    extraResponses: { 502: { description: "Fewer than 2 Russian-market sources answered. The x402 payment is not settled." } } },
  { path: "/premium/token-report", price: "$0.10", operationId: "getPremiumTokenReport", summary: "Premium deep token report ($0.10)", tag: "premium",
    description: "Deep token research report in one call: spot price, DEX liquidity, whale flows, perp funding, OKX derivatives, crypto sentiment, MarketTwits news mentions, risk flags and a heuristic summary (not financial advice).",
    params: {
      token: { type: "string", description: "Token symbol (BTC, ETH, SOL, PEPE) or ERC-20 contract address (0x...)" },
      chain: { type: "string", description: "Optional DexScreener chain id (e.g. ethereum, base, solana)" },
    }, required: ["token"], example: { token: "ETH" },
    badRequestText: "Missing/invalid token or chain. Returned before payment.",
    outputSchema: { type: "object", required: ["fetchedAt", "token", "summary", "risk_flags", "due_diligence", "derivatives_and_funding", "whales", "sentiment", "news", "sources_ok", "partial", "errors"],
      properties: { fetchedAt: { type: "string" }, token: { type: "string" }, symbol: { type: ["string", "null"] }, chain: { type: ["string", "null"] },
        summary: { type: "object" }, risk_flags: { type: "array", items: { type: "object" } }, due_diligence: { type: "object" },
        derivatives_and_funding: { type: "object" }, whales: { type: ["object", "null"] }, sentiment: { type: ["object", "null"] },
        news: { type: "object" }, source_status: { type: "object" }, sources_ok: { type: "array", items: { type: "string" } }, partial: { type: "boolean" }, errors: { type: "object" } } },
    ok200: "Deep token report (failed parts are null and listed in errors)",
    outputExample: { fetchedAt: "2026-12-30T10:00:00Z", token: "ETH", symbol: "ETH", chain: null,
      summary: { heuristic: true, disclaimer: "Deterministic heuristic analysis from live public data feeds; not financial advice.", headline: "ETH: neutral heuristic bias, low risk (0 flags), 6/6 upstream feeds ok.", bias: "neutral", bias_score: 0.08, risk_level: "low", key_metrics: { price_usd: 3420, change_24h_pct: 1.4, funding_rate_pct: 0.01, dex_liquidity_usd_top_pairs: 125000000, news_mentions: 3, news_sentiment: "bullish" } },
      risk_flags: [], due_diligence: { price: { symbol: "ETH", price: 3420 }, dex_liquidity_usd_top_pairs: 125000000 }, derivatives_and_funding: { funding: { funding_rate_pct: 0.01 }, derivatives: { open_interest: { usd: 6200000000 } } },
      whales: { count: 10 }, sentiment: { fear_greed: { value: 58 } }, news: { count: 3, sentiment: { label: "bullish", score: 0.5 }, items: [] },
      sources_ok: ["price", "dex", "whales", "funding", "derivatives", "sentiment"], partial: false, errors: {} },
    extraResponses: { 502: { description: "Too few token sources answered. The x402 payment is not settled." } } },
  { path: "/premium/company-report", price: "$0.10", operationId: "getPremiumCompanyReport", summary: "Premium US company report ($0.10)", tag: "premium",
    description: "Deep US equity report in one call: live quote, 3-month return/volatility/drawdown stats, recent SEC EDGAR filings, related MarketTwits news, prediction markets, risk flags and a heuristic summary.",
    params: { ticker: { type: "string", description: "US stock ticker symbol (e.g. AAPL, NVDA, MSFT)" } }, required: ["ticker"], example: { ticker: "AAPL" },
    badRequestText: "Missing or invalid ticker. Returned before payment.",
    outputSchema: { type: "object", required: ["fetchedAt", "ticker", "company", "summary", "risk_flags", "quote", "history_stats", "sec_filings", "prediction_markets", "news", "sources_ok", "partial", "errors"],
      properties: { fetchedAt: { type: "string" }, ticker: { type: "string" }, company: { type: "string" }, summary: { type: "object" },
        risk_flags: { type: "array", items: { type: "object" } }, quote: { type: ["object", "null"] }, history_stats: { type: ["object", "null"] },
        sec_filings: { type: ["object", "null"] }, prediction_markets: { type: ["object", "null"] }, news: { type: "object" },
        source_status: { type: "object" }, sources_ok: { type: "array", items: { type: "string" } }, partial: { type: "boolean" }, errors: { type: "object" } } },
    ok200: "Deep company report (failed parts are null and listed in errors)",
    outputExample: { fetchedAt: "2026-12-30T10:00:00Z", ticker: "AAPL", company: "Apple Inc.",
      summary: { heuristic: true, disclaimer: "Deterministic heuristic analysis from live public data feeds; not financial advice.", headline: "Apple Inc. (AAPL): low risk (0 flags), 4/4 upstream feeds ok.", risk_level: "low", key_metrics: { price: 248.5, currency: "USD", change_pct: 0.9, period_return_3m_pct: 8.4, annualized_volatility_pct: 21.3, max_drawdown_3m_pct: -6.2, sec_filings_returned: 10, news_mentions: 2 } },
      risk_flags: [], quote: { symbol: "AAPL", price: 248.5, change_pct: 0.9 }, history_stats: { range: "3mo", candles_count: 63, period_return_3m_pct: 8.4, annualized_volatility_pct: 21.3, max_drawdown_pct: -6.2 },
      sec_filings: { count: 10, filings: [{ form: "10-Q", filing_date: "2026-11-01" }] }, prediction_markets: { count: 1, events: [] }, news: { count: 2, items: [] },
      sources_ok: ["quote", "history", "secFilings", "predictionMarkets"], partial: false, errors: {} },
    extraResponses: { 502: { description: "Fewer than 2 company data sources answered. The x402 payment is not settled." } } },
  { path: "/premium/news-signals", price: "$0.05", operationId: "getPremiumNewsSignals", summary: "Premium MarketTwits heuristic news signals ($0.05)", tag: "premium",
    description: "Unique MarketTwits per-asset/topic heuristic signals: importance, sentiment, mention momentum vs previous window, data surprises, bullish/bearish/neutral bias score and evidence items (not financial advice).",
    params: {
      hours: { type: "integer", minimum: 1, maximum: 168, default: 24, description: "Lookback window in hours (1-168, default 24)" },
      assets: { type: "string", description: "Optional comma-separated assets/topics (max 10, e.g. BTC,ETH,OIL,FED). Defaults to core macro/crypto watchlist." },
    }, required: [], example: { hours: "24", assets: "BTC,ETH,OIL,FED" },
    badRequestText: "Invalid hours (1-168) or assets list. Returned before payment.",
    outputSchema: { type: "object", required: ["fetchedAt", "source", "heuristic", "disclaimer", "hours", "window", "signals", "market_pulse"],
      properties: { fetchedAt: { type: "string" }, source: { type: "string" }, heuristic: { type: "boolean" }, disclaimer: { type: "string" },
        hours: { type: "integer" }, window: { type: "object" }, signals: { type: "array", items: { type: "object" } }, market_pulse: { type: "object" } } },
    ok200: "Per-asset heuristic MarketTwits news signals with evidence",
    outputExample: { fetchedAt: "2026-12-30T10:00:00Z", source: "MarketTwits (t.me/markettwits), real-time English translations", heuristic: true,
      disclaimer: "Deterministic heuristic analysis from live public data feeds; not financial advice.", hours: 24,
      window: { current_items: 62, previous_items: 54, high_importance_items: 14 },
      signals: [{ asset: "BTC", bias: "bullish", bias_score: 0.42, confidence: "high", mentions: 6, prev_window_mentions: 3, momentum_ratio: 2.0, high_importance_count: 2, sentiment: { score: 0.67, label: "bullish" }, data_surprises_count: 0, evidence: [{ id: 390100, importance: "high", text_en: "BTC rallies above key resistance on ETF inflows" }] }],
      market_pulse: { top_topics: ["fed", "btc", "oil"], trending_topics: [], data_surprises_count: 2, data_surprises_sample: [], price_movers: { count: 4 } } },
    extraResponses: { 502: { description: "MarketTwits news store is empty. The x402 payment is not settled." } } },
  { path: "/premium/macro-weekly", price: "$0.10", operationId: "getPremiumMacroWeekly", summary: "Premium 7-day macro report ($0.10)", tag: "premium",
    description: "7-day macro intelligence report: MarketTwits central banks, data surprises, energy and geopolitics digest, Fed and recession prediction markets, CBR FX and key rate, and crypto sentiment.",
    params: { days: { type: "integer", minimum: 1, maximum: 14, default: 7, description: "Lookback window in days (1-14, default 7)" } }, required: [], example: { days: "7" },
    badRequestText: "Invalid days (must be 1-14). Returned before payment.",
    outputSchema: { type: "object", required: ["fetchedAt", "days", "hours", "summary", "risk_flags", "markettwits_macro", "prediction_markets", "cbr", "crypto_sentiment", "sources_ok", "partial", "errors"],
      properties: { fetchedAt: { type: "string" }, days: { type: "integer" }, hours: { type: "integer" }, summary: { type: "object" },
        risk_flags: { type: "array", items: { type: "object" } }, markettwits_macro: { type: "object" }, prediction_markets: { type: "object" },
        cbr: { type: "object" }, crypto_sentiment: { type: ["object", "null"] }, source_status: { type: "object" },
        sources_ok: { type: "array", items: { type: "string" } }, partial: { type: "boolean" }, errors: { type: "object" } } },
    ok200: "7-day macro report (failed parts are null and listed in errors)",
    outputExample: { fetchedAt: "2026-12-30T10:00:00Z", days: 7, hours: 168,
      summary: { heuristic: true, disclaimer: "Deterministic heuristic analysis from live public data feeds; not financial advice.", headline: "7-day macro report: 240 MarketTwits items analyzed, 6 data surprises, 5/5 external feeds ok.", risk_level: "low", key_metrics: { days: 7, cbr_key_rate_pct: 16, usd_rub: 82.1, crypto_fear_greed: 55, fed_markets_count: 6, recession_markets_count: 5, data_surprises_count: 6 } },
      risk_flags: [], markettwits_macro: { sections: { central_banks: { count: 8 }, macro: { count: 12 }, energy: { count: 6 }, geopolitics: { count: 7 } }, data_surprises: { count: 6 } },
      prediction_markets: { fed: { count: 6, events: [] }, recession: { count: 5, events: [] } }, cbr: { key_rate: { rate: 16 }, fx: { base: "RUB", rates: [{ code: "USD", rate: 82.1 }] } }, crypto_sentiment: { fear_greed: { value: 55 } },
      sources_ok: ["fed_markets", "recession_markets", "cbr_fx", "cbr_key_rate", "crypto_sentiment"], partial: false, errors: {} },
    extraResponses: { 502: { description: "Fewer than 2 macro upstream sources answered. The x402 payment is not settled." } } },
  { path: "/premium/russia-report", price: "$0.08", operationId: "getPremiumRussiaReport", summary: "Premium Russian market & Telegram report ($0.08)", tag: "premium",
    description: "Specialty Russian market report: Bank of Russia FX and key rate, MOEX indices and top movers, Rosstat fuel prices, translated MarketTwits Russia news and public Telegram market channel highlights.",
    params: {
      hours: { type: "integer", minimum: 1, maximum: 168, default: 24, description: "News lookback window in hours (1-168, default 24)" },
      channels: { type: "string", description: "Optional 1-5 comma-separated public Telegram market channels (default: markettwits,cbrstocks,bitkogan)" },
    }, required: [], example: { hours: "24" },
    badRequestText: "Invalid hours (1-168) or channels list. Returned before payment.",
    outputSchema: { type: "object", required: ["fetchedAt", "hours", "summary", "risk_flags", "key_rate", "fx", "moex_index", "moex_movers", "fuel", "news", "telegram", "sources_ok", "partial", "errors"],
      properties: { fetchedAt: { type: "string" }, hours: { type: "integer" }, summary: { type: "object" }, risk_flags: { type: "array", items: { type: "object" } },
        key_rate: { type: ["object", "null"] }, fx: { type: ["object", "null"] }, moex_index: { type: ["object", "null"] }, moex_movers: { type: ["object", "null"] },
        fuel: { type: ["object", "null"] }, news: { type: "object" }, telegram: { type: ["object", "null"] }, sources: { type: "object" },
        source_status: { type: "object" }, sources_ok: { type: "array", items: { type: "string" } }, partial: { type: "boolean" }, errors: { type: "object" } } },
    ok200: "Russian market & Telegram report (failed parts are null and listed in errors)",
    outputExample: { fetchedAt: "2026-12-30T10:00:00Z", hours: 24,
      summary: { heuristic: true, disclaimer: "Deterministic heuristic analysis from live public data feeds; not financial advice.", headline: "Russia market report: CBR key rate 16%, USD/RUB 82.1, IMOEX 2750.1, 6/6 upstream feeds ok.", risk_level: "low", key_metrics: { key_rate_pct: 16, usd_rub: 82.1, imoex_value: 2750.1, imoex_pct: 0.8, ru_news_count: 5, telegram_highlights_count: 9 } },
      risk_flags: [], key_rate: { rate: 16 }, fx: { base: "RUB", rates: [{ code: "USD", rate: 82.1 }, { code: "EUR", rate: 92.4 }, { code: "CNY", rate: 11.4 }] },
      moex_index: { items: [{ code: "IMOEX", value: 2750.1, pct: 0.8 }] }, moex_movers: { gainers: [{ ticker: "SBER", pct: 1.9 }], losers: [{ ticker: "GAZP", pct: -1.1 }] },
      fuel: { unit: "RUB per litre", prices: [{ fuel: "ai92", price: 60.2 }] }, news: { hours: 24, count: 5, items: [] },
      telegram: { channels_ok: ["markettwits", "cbrstocks", "bitkogan"], count: 9, highlights: [{ channel: "markettwits", id: 390100, text: "IMOEX opens higher led by financials" }] },
      sources_ok: ["key_rate", "fx", "moex_index", "moex_movers", "fuel", "telegram", "news"], partial: false, errors: {} },
    extraResponses: { 502: { description: "Fewer than 2 Russian-market sources answered. The x402 payment is not settled." } } },
  { path: "/pass/day", price: "$0.50", operationId: "buyDayPass", summary: "Day pass: 24 h of paid routes (except premium) for $0.50, up to 1000 calls", tags: ["passes"],
    description: "Buy a 24-hour day pass for $0.50 USDC: returns a bearer token valid for 24 h on all paid routes except /premium/*, up to 1000 calls, instead of paying per call. Send it as Authorization: Bearer <token> or X-Pass: <token>. Worth it from about 100+ calls per day. Use this when an agent polls news, prices or alerts many times a day.",
    params: {}, required: [], example: {},
    outputSchema: { type: "object", required: ["pass", "token", "expires_at", "max_calls"], properties: { pass: { type: "string" }, token: { type: "string" }, token_type: { type: "string" }, expires_at: { type: "string" }, valid_for_seconds: { type: "integer" }, max_calls: { type: "integer" }, payer: { type: ["string", "null"] }, covers: { type: "string" }, usage: { type: "object" } } },
    ok200: "Day pass token (valid 24 h, up to 1000 calls on non-premium paid routes)",
    outputExample: { pass: "day", token: "x402pass.<payload>.<signature>", token_type: "Bearer", expires_at: "2027-01-03T03:00:00.000Z", valid_for_seconds: 86400, max_calls: 1000, payer: "0x0000000000000000000000000000000000000001", covers: "All paid routes except /premium/* and /pass/*.", usage: { headers: ["Authorization: Bearer <token>", "X-Pass: <token>"] } } },
  { path: "/pass/day-pro", price: "$2.00", operationId: "buyDayProPass", summary: "Day pass Pro: 24 h of all paid routes including premium for $2.00, up to 1000 calls", tags: ["passes"],
    description: "Buy a 24-hour Pro day pass for $2.00 USDC: returns a bearer token valid for 24 h on all paid routes, including the /premium/* research reports, up to 1000 calls, instead of paying per call. Send it as Authorization: Bearer <token> or X-Pass: <token>. Use this when an agent calls premium reports or many routes repeatedly during a day.",
    params: {}, required: [], example: {},
    outputSchema: { type: "object", required: ["pass", "token", "expires_at", "max_calls"], properties: { pass: { type: "string" }, token: { type: "string" }, token_type: { type: "string" }, expires_at: { type: "string" }, valid_for_seconds: { type: "integer" }, max_calls: { type: "integer" }, payer: { type: ["string", "null"] }, covers: { type: "string" }, usage: { type: "object" } } },
    ok200: "Pro day pass token (valid 24 h, up to 1000 calls on all paid routes including /premium/*)",
    outputExample: { pass: "day-pro", token: "x402pass.<payload>.<signature>", token_type: "Bearer", expires_at: "2027-01-03T03:00:00.000Z", valid_for_seconds: 86400, max_calls: 1000, payer: "0x0000000000000000000000000000000000000001", covers: "All paid routes, including /premium/* (not /pass/*).", usage: { headers: ["Authorization: Bearer <token>", "X-Pass: <token>"] } } },
];
const LIST_OUTPUT_SCHEMA_EARLY = { type: "object", required: ["count", "items"], properties: { count: { type: "integer" }, items: { type: "array", items: NEWS_ITEM_SCHEMA } } };
for (const r of PAID_ROUTES) {
  if (["/news/latest", "/news/important", "/news/search"].includes(r.path) && !r.outputSchema) {
    r.outputSchema = LIST_OUTPUT_SCHEMA_EARLY;
    r.outputExample = { count: 1, items: [EXAMPLE_ITEM] };
    r.ok200 = "News items (newest first); empty items array when nothing matches";
  }
}
const ALERT_POLL_SINCE_PARAM = { type: "string", description: "Optional polling cursor: only items newer than this news item id (e.g. the next_since from your previous call) or ISO 8601 time. When given, the hours window is ignored." };
for (const r of PAID_ROUTES) {
  if (r.path === "/news/alerts/check" || r.path === "/news/alerts/new") {
    r.params = { ...r.params, since: ALERT_POLL_SINCE_PARAM };
    r.description += " Polling: pass since=<next_since from the previous response> (item id or ISO time) to get only items newer than your last poll; the response adds next_since (newest stored item id) to use as the cursor next time.";
    r.badRequestText = (r.badRequestText || "Missing or invalid q, or non-numeric hours. Returned before payment.") + " since (if given) not an item id or ISO time -> 400.";
  }
  if (r.path === "/alerts/news") r.description += " Polling: store next_since and pass it as since on the next poll to receive only newer matches (no duplicates).";
  if (r.path === "/alerts/fx") r.description += " Polling: the CBR publishes one official rate per day, so polling more often than a few times per day adds no new data; compare date with your previous call.";
}
const USE_WHEN = {
  "/news/latest": "Use this when you need the full translated MarketTwits feed (global macro, commodities, geopolitics, crypto, Russian market).",
  "/news/important": "Use this when you only want market-moving headlines.",
  "/news/search": "Use this when you need news about a specific topic, ticker, company or country.",
  "/ru/fx": "Use this when you need official Bank of Russia RUB exchange rates (unique Russian-market data).",
  "/ru/key-rate": "Use this when you need the Bank of Russia key rate and its change history.",
  "/moex/quote": "Use this when you need a Moscow Exchange stock quote.",
  "/moex/index": "Use this when you need the IMOEX / RTS index level.",
  "/moex/movers": "Use this when you need top MOEX gainers and losers.",
  "/ru/fuel": "Use this when you need Russian retail fuel prices from Rosstat.",
  "/digest/daily": "Use this when you need a daily Russian-market digest.",
  "/ru/brief": "Use this when you need the Russian market (CBR, MOEX, Rosstat, translated MarketTwits) in one call.",
  "/crypto/prices": "Use this when you need several crypto prices in one call instead of paying per coin.",
  "/stocks/quotes": "Use this when you need several stock quotes in one call.",
  "/market/brief": "Use this when you need one cross-asset snapshot of the whole market.",
  "/token/due-diligence": "Use this when screening a token before trading or listing it.",
  "/alerts/news": "Use this when running a keyword alert loop with a cursor.",
  "/news/since": "Use this when polling incrementally without duplicates.",
  "/premium/token-report": "Use this when you need a complete token research report with risk flags in one call.",
  "/premium/company-report": "Use this when you need a US company report with 3-month risk stats and SEC filings.",
  "/premium/news-signals": "Use this when you want heuristic MarketTwits asset signals with momentum and evidence.",
  "/premium/macro-weekly": "Use this when you need a 7-day macro, central bank, energy and prediction-market report.",
  "/premium/russia-report": "Use this when you need a complete Russian-market report with CBR, MOEX, Rosstat and Telegram.",
};
for (const r of PAID_ROUTES) {
  const hint = USE_WHEN[r.path] || ("Use this when you need: " + r.summary.charAt(0).toLowerCase() + r.summary.slice(1) + ".");
  if (!/Use this when/i.test(r.description)) {
    const base = r.description.replace(/\s*$/, "") + (/[.!?]$/.test(r.description.trim()) ? " " : ". ");
    // Bazaar resource descriptions must stay under 500 chars (checked by tests for the brief routes).
    if ((base + hint).length < 395) r.description = base + hint;
    else {
      const short = "Use this when you need: " + r.summary.charAt(0).toLowerCase() + r.summary.slice(1) + ".";
      r.description = (base + short).length < 395 ? base + short : base.trim();
    }
  }
}
const routePrice = (r) => r.price || PRICE;
// Wildberries routes hidden from discovery/showcase (openapi, GET /, MCP tools) while the WB parser VPS is offline and
// card.wb.ru answers 403. Their Express handlers and x402 payment stay in place, so direct callers keep working.
// To re-enable: empty this set (and restore the entries in agents.json / llms.txt), then regenerate mcp/openapi.snapshot.json.
const HIDDEN_FROM_DISCOVERY = new Set(["/product/info", "/product/compare", "/product/monitor", "/alerts/price"]);
const DISCOVERY_ROUTES = PAID_ROUTES.filter((r) => !HIDDEN_FROM_DISCOVERY.has(r.path));
const LIST_OUTPUT_SCHEMA = (itemSchema) => ({
  type: "object", required: ["count", "items"],
  properties: { count: { type: "integer" }, items: { type: "array", items: itemSchema } },
});

app.get("/openapi.json", async (req, res) => {
  const a = await resolveAsset();
  const host = req.host; // honours X-Forwarded-Host (trust proxy)
  const server = PUBLIC_URL || (host ? `${req.protocol}://${host}` : DEFAULT_PUBLIC_URL);
  const paid = MODE === "paid";
  const paymentInfo = (price, info) => ({
    price: { mode: "fixed", currency: "USD", amount: String(price).replace(/^\$/, "").trim() },
    protocols: [{ x402: { network: NETWORK, scheme: "exact", payTo: PAY_TO, asset: info.asset, amount: info.amount } }],
  });
  const paidPaths = {};
  for (const r of DISCOVERY_ROUTES) {
    const info = await resolveAsset(routePrice(r));
    paidPaths[r.path] = { get: {
      operationId: r.operationId, summary: r.summary, description: r.description, tags: r.tags || ["news"], security: [],
      parameters: Object.entries(r.params).map(([name, schema]) => {
        const { description, ...sch } = schema;
        return { name, in: "query", required: r.required.includes(name), description, schema: sch };
      }),
      ...(paid ? { "x-payment-info": paymentInfo(routePrice(r), info) } : {}),
      responses: {
        200: r.outputSchema
          ? { description: r.ok200, content: { "application/json": { schema: r.outputSchema } } }
          : { description: "News items (newest first); empty items array when nothing matches",
            content: { "application/json": { schema: LIST_OUTPUT_SCHEMA({ $ref: "#/components/schemas/NewsItem" }) } } },
        ...(r.badRequest ? { 400: { description: r.badRequestText || ("Missing or invalid q (1-100 chars)" +
          (r.params.hours || r.path === "/news/summary" ? ` or non-numeric ${r.params.hours ? "hours" : "limit"}` : "") +
          ". Returned before payment when a payment is attached or a parameter is invalid."),
          content: { "application/json": { schema: { type: "object", properties: { error: { type: "string" } } } } } } } : {}),
        402: {
          description: "Payment Required. x402 v2 challenge in the PAYMENT-REQUIRED response header (base64 JSON).",
          headers: { "PAYMENT-REQUIRED": { description: "Base64-encoded x402 PaymentRequired object", schema: { type: "string" } } },
        },
        ...(r.extraResponses || {}),
      },
    } };
  }
  const doc = {
    openapi: "3.1.0",
    info: {
      title: "x402 Market & Web Data API (MarketTwits news)",
      version: "1.1.0",
      description: "x402-paid market intelligence API for AI agents. Unique data you rarely find elsewhere: real-time English translations of MarketTwits Russian-language market news (macro, central banks, energy, geopolitics, equities, crypto), " +
        "Russian market data (Bank of Russia CBR FX & key rate, MOEX quotes/indices/movers, Rosstat fuel prices), public Telegram market channel search, and premium research reports " +
        "(/premium/token-report, /premium/company-report, /premium/news-signals, /premium/macro-weekly, /premium/russia-report). " +
        "Also includes crypto prices/funding/whales/derivatives/DEX, US stocks & SEC EDGAR filings, Polymarket/Kalshi prediction markets, combo briefs, web search/extraction, AI text tools and weather.",
      "x-guidance": `Fifty-nine paid endpoints via x402 (USDC, scheme exact, network ${NETWORK}` +
        `${paid ? `, payTo ${PAY_TO}` : ""}). Feed endpoints, ${PRICE} each: ` +
        `Start here: GET /search/web?q=QUERY ($0.005) web search; GET /page/text?url=URL ($0.006) page text extraction; ` +
        `GET /crypto/price ($0.001), /crypto/funding ($0.003), /crypto/whales ($0.005), /crypto/derivatives ($0.004), /crypto/dex ($0.003), /crypto/sentiment ($0.002); ` +
        `GET /crypto/brief?symbol=BTC ($0.008) - price + funding + derivatives + whales + sentiment in one call; ` +
        `GET /predict/markets?q=fed+rate ($0.005) - Polymarket/Kalshi; GET /stocks/quote?symbol=AAPL ($0.005), /stocks/history, /sec/filings?ticker=AAPL; ` +
        `GET /stock/brief?symbol=AAPL ($0.008) - quote + latest SEC filings + recent MarketTwits news in one call; ` +
        `GET /macro/brief?hours=24 ($0.008) - MarketTwits macro digest + Fed/rates prediction markets + CBR USD/EUR/CNY + crypto sentiment in one call. ` +
        `GET /polymarket/brief?query=fed&limit=5 ($0.008) - Polymarket + Kalshi prediction markets + related MarketTwits news in one call; ` +
        `GET /defi/brief?chain=Base&token=ETH ($0.008) - DeFi TVL/top protocols + top DEX pairs + funding and sentiment in one call. ` +
        `MarketTwits news: GET /news/latest?limit=N - full feed (high+medium), use for polling/monitoring all market news. ` +
        `GET /news/important?limit=N - only importance=high, use when you want market-moving headlines only. ` +
        `GET /news/search?q=WORDS&limit=N - case-insensitive keyword search (all words must match; '#oil' and 'oil' both work), ` +
        `use for a topic/ticker/country (e.g. q=oil, q=Fed rates, q=BTC). limit is 1-50 (default 20); results newest first. ` +
        `An unpaid call returns HTTP 402 with a PAYMENT-REQUIRED header (base64 x402 v2 challenge); pay with an x402 client ` +
        `(e.g. @x402/fetch) and retry. Invalid q (empty or >100 chars) returns 400 before any payment; no match returns 200 with items []. ` +
        `Response: {count, items:[{id, source_url, published_at, importance, text_en, posted_to_x, buffer_post_id}]}. ` +
        `Analytics endpoints (fixed prices): GET /news/alerts/check?q=WORDS&hours=24 ($0.002) - count of matching items in the last N hours ` +
        `(1-168) plus the 5 most recent, use for keyword alerts; GET /news/summary?q=WORDS&limit=10 ($0.004) - 3-5 sentence extractive ` +
        `English summary of the latest matching news (limit 1-50); GET /news/top-topics?hours=6 ($0.0025) - top 5 hashtags/keywords in ` +
        `high-importance news of the last N hours (1-72; falls back to the last 20 high items, fallback=true). ` +
        `GET /news/summary/recent?q=WORDS&hours=12 ($0.0035) - like /news/summary but only items from the last N hours (1-168, up to 50), ` +
        `returns {query, hours, since, count, high_count, summary, items}; GET /news/alerts/new?q=WORDS&hours=6 ($0.0025) - only ` +
        `HIGH-importance matches in the last N hours (1-168), returns {has_new, count, latest}, use as a cheap alert poll; ` +
        `GET /news/topics/trending?hours=6 ($0.002) - top 5 topics in high news of the last N hours (1-72) with prev_count, ` +
        `change (vs. the previous equal window) and latest_id. Non-numeric hours/limit returns 400 before payment. ` +
        `More news endpoints: GET /news/since?id=LAST_ID&limit=50 ($0.001) - items with id > LAST_ID oldest first + next_id/has_more (cheap polling cursor); ` +
        `GET /news/movers?hours=6&min_pct=2 ($0.0025) - top gainers/losers parsed from '#TICKER = ±X%' mentions; ` +
        `GET /news/country?code=RU&hours=24&importance=all ($0.002) - news about a country (flag emoji + keywords) with counts, top topics, 10 latest headlines; ` +
        `GET /news/data-surprises?hours=24&q=CPI ($0.003) - macro releases and earnings vs. expectations (actual, expected, previous, surprise, direction); ` +
        `GET /news/sentiment?q=WORDS&hours=24 ($0.0025) - heuristic lexicon tone: bullish/bearish/neutral counts and score in [-1,1] (method: heuristic); ` +
        `GET /news/digest?hours=24 ($0.005) - sectioned briefing (central_banks, macro, energy, equities, crypto, geopolitics) with up to 5 headlines each. ` +
        `Russian market data: GET /ru/fx?codes=USD,EUR&date=YYYY-MM-DD ($0.001) - official CBR rates (RUB per unit) with change vs the previous set; ` +
        `GET /ru/key-rate?months=24 ($0.001) - CBR key rate, effective_since, previous rate and the list of changes; ` +
        `GET /moex/quote?ticker=SBER ($0.0015) - Moscow Exchange quote (price, change_pct, OHLC, volume, bid/offer), delayed ~15 min; ` +
        `GET /moex/index?code=IMOEX ($0.0015) - index level/change for up to 5 codes (IMOEX, RTSI, ...) or code=list; ` +
        `GET /moex/movers?limit=10 ($0.002) - top TQBR gainers/losers and breadth (previous session before the open); ` +
        `GET /ru/fuel?weeks=4 ($0.0015) - Rosstat weekly average pump prices AI-92/95/98 and diesel (RUB/l, as_of, weekly/4-week/YTD change). ` +
        `Telegram: GET /tg/channel/latest?channel=NAME&limit=20 ($0.002) - newest posts of a public channel (id, date, text, views, link); ` +
        `GET /tg/search?q=WORDS&channels=a,b ($0.003) - keyword search across up to 5 public channels. Upstream failures return 502 and unknown ticker/index/channel 404, ` +
        `neither is settled; invalid parameters return 400 before payment. ` +
        `Alerts: GET /alerts/news?q=oil,OPEC&since=ID_OR_ISO&match=any ($0.002) - new HIGH-importance items ` +
        `matching the keywords since an item id (as /news/since) or ISO time (default 24h): {triggered, count, items, next_since}; ` +
        `GET /alerts/fx?code=USD&min=75&max=95 ($0.0015) - official CBR rate vs a band: {triggered, rate, breach below_min|above_max|null, date}; ` +
        `GET /digest/daily?limit=7 ($0.005) - CBR key rate, USD/EUR/CNY, Rosstat fuel (null with a note if Rosstat is slow) and top high news of 24h. ` +
        `Web, crypto & local AI: GET /search/web?q=QUERY&limit=5 ($0.005) - web search results (title, url, snippet); ` +
        `GET /page/text?url=URL&max_chars=15000 ($0.006) - clean markdown/text extraction from a public URL (SSRF-protected); ` +
        `GET /crypto/price?symbol=BTC&currency=usd ($0.001) - live crypto spot price + 24h change; ` +
        `GET /crypto/whales?token=BTC&limit=10 ($0.005) - largest recent spot trades, BTC mempool txs & ERC-20 holder stats; ` +
        `GET /crypto/funding?symbol=BTC ($0.003) - perp funding rate, annualized yield, mark price & open interest; ` +
        `GET /ai/summarize?text=TEXT&sentences=3 ($0.004) - fast local extractive summary & keywords (no external LLM). ` +
        `Prediction markets, stocks, SEC, crypto analytics, AI safety, weather: GET /predict/markets?q=fed+rate&venue=all ($0.005) - Polymarket/Kalshi events with implied probabilities; ` +
        `GET /stocks/quote?symbol=AAPL ($0.005) and GET /stocks/history?symbol=AAPL&range=1mo ($0.005) - Yahoo Finance quote and OHLCV candles; ` +
        `GET /sec/filings?ticker=AAPL&form=8-K ($0.005) - latest SEC EDGAR filings with links; ` +
        `GET /crypto/derivatives?symbol=BTC ($0.004) - OKX open interest, long/short ratio, liquidations, funding history; ` +
        `GET /crypto/sentiment ($0.002) - Fear & Greed index and trending coins; GET /crypto/dex?q=PEPE ($0.003) - DexScreener pairs; ` +
        `GET /ai/prompt-injection?text=TEXT ($0.003) - local rule-based injection check; GET /weather?city=Moscow&days=3 ($0.002) - Open-Meteo current weather and forecast. ` +
        `New: GET /crypto/prices?symbols=BTC,ETH,SOL ($0.004) and GET /stocks/quotes?symbols=AAPL,MSFT,NVDA ($0.01) - up to 10 symbols per call; ` +
        `GET /market/brief ($0.015) - crypto + US stocks/indices + macro + prediction markets + top news; ` +
        `GET /token/due-diligence?token=ETH ($0.015) - price, DEX liquidity, whales, funding, derivatives, sentiment, news; ` +
        `GET /ru/brief ($0.008) - Russian-market specialty: CBR key rate and FX, MOEX indices and movers, Rosstat fuel, translated MarketTwits Russia news. ` +
        `Free previews: GET /preview?path=/crypto/price or GET <paid route>?preview=1 returns a small sample marked preview:true without payment (rate-limited). ` +
        `Payments are settled only after a successful 2xx response; 400/404/502/timeouts are never charged. ` +
        `Free: GET / (service index with the full price list), GET /news/sample (one truncated item), GET /health, GET /stats (paid-call aggregates, no payer addresses), GET /preview.`,
      contact: { email: "whale2003@proton.me" },
    },
    servers: [{ url: server }],
    paths: {
      ...paidPaths,
      "/": {
        get: {
          operationId: "getServiceIndex", summary: "Service index (free): description, payTo, links and the price list of all paid endpoints", tags: ["meta"], security: [],
          responses: { 200: { description: "Service index", content: { "application/json": { schema: {
            type: "object", properties: {
              service: { type: "string" }, description: { type: "string" }, payTo: { type: ["string", "null"] }, links: { type: "object" },
              paid_endpoints: { type: "integer" },
              prices: { type: "array", items: { type: "object", properties: {
                method: { type: "string" }, path: { type: "string" }, price_usd: { type: "string" }, description: { type: "string" } } } },
            },
          } } } } },
        },
      },
      "/news/sample": {
        get: {
          operationId: "getNewsSample", summary: "Free sample: newest item with truncated text", tags: ["news"], security: [],
          responses: { 200: { description: "Sample item", content: { "application/json": { schema: {
            type: "object", properties: { description: { type: "string" },
              item: { oneOf: [{ $ref: "#/components/schemas/NewsItem" }, { type: "null" }] } },
          } } } } },
        },
      },
      "/stats": {
        get: {
          operationId: "getPaidCallStats", summary: "Paid-call aggregates (free, not a paid resource)", tags: ["meta"], security: [],
          description: "Aggregates of settled paid calls and the 402 payment funnel (unpaid challenges, payment attempts, verify/settle failures, settled calls, conversion rate) since process start and over the last 24h. No payer addresses or IPs.",
          responses: { 200: { description: "Aggregates" } },
        },
      },
      "/preview": {
        get: {
          operationId: "getRoutePreview", summary: "Free preview sample of a paid route", tags: ["meta"], security: [],
          description: "Returns a small sample of a paid route marked preview:true, without payment. Also available as GET <paid route>?preview=1. Served from the last successful paid response or a stored example; never calls upstreams. Rate-limited.",
          parameters: [{ name: "path", in: "query", required: true, description: "Paid route path, e.g. /crypto/price", schema: { type: "string" } }],
          responses: { 200: { description: "Preview sample" }, 400: { description: "Missing path" }, 404: { description: "Unknown path" }, 429: { description: "Rate limited" } },
        },
      },
      "/health": {
        get: {
          operationId: "getHealth", summary: "Service status (free)", tags: ["meta"], security: [],
          responses: { 200: { description: "Status", content: { "application/json": { schema: {
            type: "object", properties: {
              ok: { type: "boolean" }, mode: { type: "string" }, network: { type: "string" }, facilitator: { type: "string" },
              price: { type: "string" }, items: { type: "integer" }, newest_id: { type: ["integer", "null"] },
              proxy_configured: { type: "boolean", description: "Whether a marketplace proxy is configured (no details exposed)" },
            },
          } } } } },
        },
      },
    },
    components: { schemas: { NewsItem: NEWS_ITEM_SCHEMA } },
  };
  res.set("Access-Control-Allow-Origin", "*").set("Cache-Control", "public, max-age=300").json(doc);
});
app.options("/openapi.json", (_req, res) => {
  res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Allow-Headers": "*" }).sendStatus(204);
});

// ---------- free service index: GET / (price list generated from PAID_ROUTES, never paid) ----------
const X402SCAN_URL = "https://www.x402scan.com/server/f96fbc84-8538-414c-a847-bcc948103f8d";
const REPO_URL = "https://github.com/Croomee/x402-markettwits-news";
const MCP_PACKAGE = "x402-markettwits-mcp";
const priceUsd = (p) => String(p).replace(/^\$/, "").trim();
function buildIndex() {
  return {
    service: "x402-markettwits-news",
    description: "Pay-per-call market intelligence API for AI agents. Unique data: real-time English translations of MarketTwits Russian-language market news, " +
      "Russian market feeds (Bank of Russia CBR FX & key rate, Moscow Exchange MOEX, Rosstat fuel), public Telegram market channel search, and premium research reports " +
      "(/premium/token-report, /premium/company-report, /premium/news-signals, /premium/macro-weekly, /premium/russia-report). " +
      "Also includes crypto prices/funding/whales/derivatives/DEX, US stocks & SEC EDGAR filings, Polymarket/Kalshi prediction markets, combo briefs, and web search/extraction. " +
      "Paid per call via x402 in USDC on Base (eip155:8453).",
    mode: MODE,
    payment: { protocol: "x402", version: 2, scheme: "exact", asset: "USDC", network: NETWORK, payTo: PAY_TO || null },
    payTo: PAY_TO || null,
    links: {
      openapi: "/openapi.json",
      sample: "/news/sample",
      health: "/health", stats: "/stats", preview: "/preview?path=/crypto/price",
      x402scan: X402SCAN_URL,
      mcp: { package: MCP_PACKAGE, npm: `https://www.npmjs.com/package/${MCP_PACKAGE}`, install: `npx -y ${MCP_PACKAGE}`,
        remote: "/mcp", remote_url: `${PUBLIC_URL || DEFAULT_PUBLIC_URL}/mcp`, remote_transport: "streamable-http (POST /mcp, JSON-RPC 2.0)" },
      repo: REPO_URL,
    },
    paid_endpoints: DISCOVERY_ROUTES.length,
    prices: DISCOVERY_ROUTES.map((r) => ({ method: "GET", path: r.path, price_usd: priceUsd(routePrice(r)), description: r.summary })),
  };
}
app.get("/", (_req, res) => res.set("Access-Control-Allow-Origin", "*").json(buildIndex()));

app.post("/ingest", express.json({ limit: "2mb" }), (req, res) => {
  if (!INGEST_TOKEN) return res.status(404).json({ error: "ingest disabled" });
  if (!tokenOk(req.get("authorization"))) return res.status(401).json({ error: "unauthorized" });
  const list = Array.isArray(req.body) ? req.body : [req.body];
  if (list.length > 1000) return res.status(413).json({ error: "too many items (max 1000)" });
  readNews();
  const added = [], errors = [];
  let duplicates = 0;
  for (const raw of list) {
    try {
      const it = normalize(raw);
      if (store.has(it.id)) { duplicates++; continue; }
      store.set(it.id, it); added.push(it);
    } catch (e) { errors.push(e.message); }
  }
  if (added.length) { persist(added); trim(); }
  res.status(errors.length && !added.length && !duplicates ? 400 : 200)
    .json({ added: added.length, duplicates, errors, total: store.size });
});

// /news/search: reject invalid q BEFORE payment. Missing q without a payment attached still gets the 402
// challenge so discovery probes (x402scan) can read it; with a payment attached it is rejected (never charged).
function parseQ(raw) {
  if (typeof raw !== "string") return null;
  const q = raw.trim();
  return q.length >= 1 && q.length <= 100 && /[^#\s]/.test(q) ? q : null;
}
const hasPayment = (req) => Boolean(req.get("payment-signature") || req.get("x-payment"));
function preCheckQ(req, res, next) {
  const present = req.query.q !== undefined;
  if (parseQ(req.query.q) === null && (present || hasPayment(req))) {
    return res.status(400).json({ error: "q is required (1-100 characters)" });
  }
  next();
}
app.get("/news/search", preCheckQ);
// New analytics routes: same q pattern; non-numeric hours/limit -> 400 before payment.
const HOURS_ALERT = { def: 24, min: 1, max: 168 }, HOURS_TOPICS = { def: 6, min: 1, max: 72 }, LIMIT_SUMMARY = { def: 10, min: 1, max: 50 };
const numCheck = (name, opts) => (req, res, next) =>
  parseNumParam(req.query[name], opts) === null ? res.status(400).json({ error: `${name} must be a number` }) : next();
app.get("/news/alerts/check", numCheck("hours", HOURS_ALERT), preCheckQ);
app.get("/news/summary", numCheck("limit", LIMIT_SUMMARY), preCheckQ);
app.get("/news/top-topics", numCheck("hours", HOURS_TOPICS));
const HOURS_RECENT = { def: 12, min: 1, max: 168 }, HOURS_ALERT_NEW = { def: 6, min: 1, max: 168 };
app.get("/news/summary/recent", numCheck("hours", HOURS_RECENT), preCheckQ);
app.get("/news/alerts/new", numCheck("hours", HOURS_ALERT_NEW), preCheckQ);
app.get("/news/topics/trending", numCheck("hours", HOURS_TOPICS));
// News v3 validators (before payment).
const HOURS_MOVERS = { def: 6, min: 1, max: 72 }, HOURS_DAY = { def: 24, min: 1, max: 168 }, HOURS_DIGEST = { def: 24, min: 1, max: 48 };
const SINCE_LIMIT = { def: 50, min: 1, max: 100 }, MIN_PCT = { def: 0, min: 0, max: 100 };
const IMPORTANCES = new Set(["all", "high", "medium", "low"]);
const floatCheck = (name, opts) => (req, res, next) =>
  parseFloatParam(req.query[name], opts) === null ? res.status(400).json({ error: `${name} must be a non-negative number` }) : next();
const optQCheck = (req, res, next) => (req.query.q !== undefined && parseQ(req.query.q) === null ? res.status(400).json({ error: "q must be 1-100 characters" }) : next());
app.get("/news/since", numCheck("limit", SINCE_LIMIT), (req, res, next) => {
  if (req.query.id === undefined && !hasPayment(req)) return next();
  return parseCursorId(req.query.id) === null ? res.status(400).json({ error: "id is required: the last item id you have (non-negative integer, 0 = from the start)" }) : next();
});
app.get("/news/movers", numCheck("hours", HOURS_MOVERS), floatCheck("min_pct", MIN_PCT));
app.get("/news/country", numCheck("hours", HOURS_DAY), (req, res, next) => {
  if (req.query.importance !== undefined && !IMPORTANCES.has(String(req.query.importance).toLowerCase())) return res.status(400).json({ error: "importance must be all, high, medium or low" });
  if (req.query.code === undefined && !hasPayment(req)) return next();
  return normalizeCountryCode(req.query.code) === null ? res.status(400).json({ error: "code is required: a 2-letter country code (e.g. US, RU, CN, UA, GB, EU)" }) : next();
});
app.get("/news/data-surprises", numCheck("hours", HOURS_DAY), optQCheck);
app.get("/news/sentiment", numCheck("hours", HOURS_DAY), preCheckQ);
app.get("/news/digest", numCheck("hours", HOURS_DIGEST));
// ---------- RU data + Telegram: one table drives pre-payment validation, the paid handlers and the admin probe ----------
const MONTHS_OPT = { def: 24, min: 1, max: 120 }, MOVERS_LIMIT = { def: 10, min: 1, max: 50 }, MIN_VALUE = { def: 5e6, min: 0, max: 1e12 };
const WEEKS_OPT = { def: 4, min: 0, max: 52 }, TG_LIMIT = { def: 20, min: 1, max: 50 };
const isNum = (q, k, o) => parseNumParam(q[k], o) !== null;
const DATA_OPS = {
  "/ru/fx": { op: "ru-fx", required: [],
    validate: (q) => (q.date !== undefined && parseIsoDate(q.date) === null ? "date must be YYYY-MM-DD between 1992-07-01 and tomorrow"
      : q.codes !== undefined && parseCodes(q.codes) === null ? "codes must be a comma list of 3-letter currency codes (max 30), e.g. USD,EUR" : null),
    run: (q) => getFx({ date: q.date === undefined ? null : parseIsoDate(q.date), codes: q.codes === undefined ? null : parseCodes(q.codes) }) },
  "/ru/key-rate": { op: "ru-key-rate", required: [], validate: (q) => (isNum(q, "months", MONTHS_OPT) ? null : "months must be a number"),
    run: (q) => getKeyRate({ months: parseNumParam(q.months, MONTHS_OPT) }) },
  "/moex/quote": { op: "moex-quote", required: ["ticker"],
    validate: (q) => (parseTicker(q.ticker) === null ? "ticker is required: a MOEX ticker such as SBER (1-12 letters/digits)" : null),
    run: (q) => getQuote(parseTicker(q.ticker)) },
  "/moex/index": { op: "moex-index", required: [],
    validate: (q) => (q.code !== undefined && parseIndexCodes(q.code) === null ? "code must be up to 5 comma-separated index codes (e.g. IMOEX,RTSI) or list" : null),
    run: (q) => getIndex(q.code === undefined ? ["IMOEX"] : parseIndexCodes(q.code)) },
  "/moex/movers": { op: "moex-movers", required: [],
    validate: (q) => (!isNum(q, "limit", MOVERS_LIMIT) ? "limit must be a number" : parseFloatParam(q.min_value, MIN_VALUE) === null ? "min_value must be a non-negative number (RUB)" : null),
    run: (q) => getMovers({ limit: parseNumParam(q.limit, MOVERS_LIMIT), minValue: parseFloatParam(q.min_value, MIN_VALUE) }) },
  "/ru/fuel": { op: "ru-fuel", required: [], validate: (q) => (isNum(q, "weeks", WEEKS_OPT) ? null : "weeks must be a number (0-52)"),
    run: (q) => getFuel({ weeks: parseNumParam(q.weeks, WEEKS_OPT) }) },
  "/tg/channel/latest": { op: "tg-latest", required: ["channel"],
    validate: (q) => (normalizeChannel(q.channel) === null ? "channel is required: a public channel username (5-32 letters/digits/_), e.g. markettwits"
      : !isNum(q, "limit", TG_LIMIT) ? "limit must be a number" : null),
    run: (q) => channelLatest(normalizeChannel(q.channel), { limit: parseNumParam(q.limit, TG_LIMIT) }) },
  "/tg/search": { op: "tg-search", required: ["q", "channels"],
    validate: (q) => (parseQ(q.q) === null ? "q is required (1-100 characters)"
      : parseChannelList(q.channels) === null ? "channels is required: 1-5 comma-separated public channel usernames" : !isNum(q, "limit", TG_LIMIT) ? "limit must be a number" : null),
    run: (q) => channelSearch(parseQ(q.q), parseChannelList(q.channels), { limit: parseNumParam(q.limit, TG_LIMIT) }) },
};
// Validate only what is present; required params may be absent when no payment is attached (-> 402 challenge).
function dataValidate(spec, q, { allowMissing }) {
  const missing = spec.required.filter((k) => q[k] === undefined);
  if (missing.length && !allowMissing) return spec.validate(q);
  const filled = { ...q }; // stand-ins for absent required params so validate() checks the others
  for (const k of missing) filled[k] = { ticker: "SBER", channel: "markettwits", q: "x", channels: "markettwits" }[k];
  return spec.validate(filled);
}
async function runDataOp(spec, q) {
  const err = dataValidate(spec, q, { allowMissing: false });
  if (err) return [400, { error: err }];
  try { return [200, await spec.run(q)]; } catch (e) {
    if (e.status === 404) return [404, { error: "not_found", detail: e.detail || e.message }];
    console.error(`[data] ${spec.op} failed:`, e.detail || e.message, JSON.stringify(e.attempts || []));
    return [502, { error: "upstream_unavailable", detail: e.detail || e.message, ...(e.attempts?.length ? { attempts: e.attempts } : {}) }];
  }
}
for (const [path, spec] of Object.entries(DATA_OPS)) app.get(path, (req, res, next) => {
  const err = dataValidate(spec, req.query, { allowMissing: !hasPayment(req) });
  return err ? res.status(400).json({ error: err }) : next();
});
// /product/info: invalid/foreign url -> 400 before payment; missing url without payment -> 402 (x402scan probes).
app.get("/product/info", (req, res, next) => {
  const present = req.query.url !== undefined;
  if (!present && !hasPayment(req)) return next();
  const p = parseProductUrl(req.query.url);
  if (p.error) return res.status(400).json({ error: p.error });
  next();
});
// /product/compare|monitor|history: invalid input -> 400 before payment; nothing given and no payment -> 402 (x402scan probes).
const anyPresent = (req, keys) => keys.some((k) => req.query[k] !== undefined);
app.get("/product/compare", (req, res, next) => {
  if (!anyPresent(req, ["urls", "url"]) && !hasPayment(req)) return next();
  const c = parseCompareInput(req.query, parseProductUrl);
  return c.error ? res.status(400).json({ error: c.error }) : next();
});
app.get("/product/monitor", (req, res, next) => {
  if (!anyPresent(req, ["url", "target_price"]) && !hasPayment(req)) return next();
  const e = monitorInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/product/history", (req, res, next) => {
  if (!anyPresent(req, ["url"]) && !hasPayment(req)) return next();
  const p = parseProductUrl(req.query.url);
  return p.error ? res.status(400).json({ error: p.error }) : next();
});
// /alerts/* and /digest/daily: invalid input -> 400 before payment; nothing given and no payment -> 402 (x402scan probes).
const DIGEST_LIMIT = { def: 7, min: 1, max: 20 };
function newsAlertInputError(q) {
  if (parseKeywords(q.q) === null) return "q is required: 1-10 keywords separated by commas or spaces (1-100 characters)";
  if (parseSince(q.since) === null) return "since must be a news item id (non-negative integer, as in /news/since) or an ISO 8601 time, e.g. 2026-10-21T00:00:00Z";
  if (parseMatch(q.match) === null) return "match must be any or all";
  return null;
}
app.get("/alerts/price", (req, res, next) => {
  if (!anyPresent(req, ["url", "target_price"]) && !hasPayment(req)) return next();
  const e = monitorInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/alerts/news", (req, res, next) => {
  if (!anyPresent(req, ["q", "since", "match"]) && !hasPayment(req)) return next();
  const e = newsAlertInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/alerts/fx", (req, res, next) => {
  if (!anyPresent(req, ["code", "min", "max"]) && !hasPayment(req)) return next();
  const e = fxAlertInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/digest/daily", numCheck("limit", DIGEST_LIMIT));
// /search/web, /page/text, /crypto/*, /ai/summarize: invalid input -> 400 before payment; nothing given and no payment -> 402 (x402scan probes).
app.get("/search/web", (req, res, next) => {
  if (!anyPresent(req, ["q", "limit"]) && !hasPayment(req)) return next();
  const e = searchWebInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/page/text", (req, res, next) => {
  if (!anyPresent(req, ["url", "max_chars"]) && !hasPayment(req)) return next();
  const e = pageTextInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/crypto/price", (req, res, next) => {
  if (!anyPresent(req, ["symbol", "currency"]) && !hasPayment(req)) return next();
  const e = cryptoPriceInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/crypto/whales", (req, res, next) => {
  if (!anyPresent(req, ["token", "limit"]) && !hasPayment(req)) return next();
  const e = cryptoWhalesInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/crypto/funding", (req, res, next) => {
  if (!anyPresent(req, ["symbol"]) && !hasPayment(req)) return next();
  const e = cryptoFundingInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/ai/summarize", (req, res, next) => {
  if (!anyPresent(req, ["text", "sentences"]) && !hasPayment(req)) return next();
  const e = summarizeInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
// 9 more paid routes (prediction markets, stocks, SEC, derivatives, sentiment, DEX, prompt injection, weather)
app.get("/predict/markets", (req, res, next) => {
  if (!anyPresent(req, ["q", "venue", "limit"]) && !hasPayment(req)) return next();
  const e = predictMarketsInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/stocks/quote", (req, res, next) => {
  if (!anyPresent(req, ["symbol"]) && !hasPayment(req)) return next();
  const e = stockSymbolInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/stocks/history", (req, res, next) => {
  if (!anyPresent(req, ["symbol", "range", "interval"]) && !hasPayment(req)) return next();
  const e = stockHistoryInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/sec/filings", (req, res, next) => {
  if (!anyPresent(req, ["ticker", "form", "limit"]) && !hasPayment(req)) return next();
  const e = secFilingsInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/crypto/derivatives", (req, res, next) => {
  if (!anyPresent(req, ["symbol"]) && !hasPayment(req)) return next();
  const e = cryptoDerivativesInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/crypto/dex", (req, res, next) => {
  if (!anyPresent(req, ["q", "chain", "limit"]) && !hasPayment(req)) return next();
  const e = cryptoDexInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/ai/prompt-injection", (req, res, next) => {
  if (!anyPresent(req, ["text"]) && !hasPayment(req)) return next();
  const e = promptInjectionInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/weather", (req, res, next) => {
  if (!anyPresent(req, ["city", "days"]) && !hasPayment(req)) return next();
  const e = weatherInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
// combo briefs: invalid symbol -> 400 before payment; missing symbol without payment -> 402 (discovery probes).
app.get("/crypto/brief", (req, res, next) => {
  if (!anyPresent(req, ["symbol"]) && !hasPayment(req)) return next();
  const e = cryptoBriefInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/stock/brief", (req, res, next) => {
  if (!anyPresent(req, ["symbol"]) && !hasPayment(req)) return next();
  const e = stockBriefInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
// /macro/brief: invalid hours -> 400 before payment; no params without payment -> 402 (discovery probes).
app.get("/macro/brief", (req, res, next) => {
  const e = macroBriefInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
// new combo briefs: invalid optional params -> 400 before payment; no params without payment -> 402 (discovery probes).
app.get("/polymarket/brief", (req, res, next) => {
  const e = polymarketBriefInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/defi/brief", (req, res, next) => {
  const e = defiBriefInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/crypto/sentiment", (req, res, next) => {
  const e = cryptoSentimentInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/admin/proxy-check", async (req, res) => {
  if (!INGEST_TOKEN) return res.status(404).json({ error: "disabled" });
  if (!tokenOk(req.get("authorization"))) return res.status(401).json({ error: "unauthorized" });
  res.json(await proxyDiagnostics());
});
// Temporary diagnostic (free, INGEST_TOKEN bearer, not in OpenAPI): same fetch logic, cache bypassed.
app.get("/admin/product-probe", async (req, res) => {
  if (!INGEST_TOKEN) return res.status(404).json({ error: "disabled" });
  if (!tokenOk(req.get("authorization"))) return res.status(401).json({ error: "unauthorized" });
  const t = Date.now(), op = String(req.query.op || "info");
  const dataSpec = Object.values(DATA_OPS).find((d) => d.op === op);
  if (dataSpec) { const [status, body] = await runDataOp(dataSpec, req.query); return res.json({ ok: status === 200, op, status, ms: Date.now() - t, body }); }
  if (op.startsWith("news-") && NEWS_OPS[op.slice(5)]) { const [status, body] = NEWS_OPS[op.slice(5)](req.query); return res.json({ ok: status === 200, op, status, ms: Date.now() - t, body }); }
  if (op.startsWith("alerts-") && ALERT_OPS[op.slice(7)]) { const [status, body] = await ALERT_OPS[op.slice(7)](req.query); return res.json({ ok: status === 200, op, status, ms: Date.now() - t, body }); }
  if (op.startsWith("extra-") && EXTRA_OPS[op.slice(6)]) { const [status, body] = await EXTRA_OPS[op.slice(6)](req.query); return res.json({ ok: status === 200, op, status, ms: Date.now() - t, body }); }
  if (PRODUCT_OPS[op]) { const [status, body] = await PRODUCT_OPS[op](req.query); return res.json({ ok: status === 200, op, status, ms: Date.now() - t, body }); }
  const p = parseProductUrl(req.query.url);
  if (p.error) return res.status(400).json({ error: p.error });
  try { const result = await fetchProduct(p, { noCache: true }); res.json({ ok: true, ms: Date.now() - t, result }); }
  catch (e) { res.json({ ok: false, ms: Date.now() - t, error: e.detail || e.message, attempts: e.attempts || [] }); }
});

// ---------- day pass (see pass.mjs) ----------
const passSecret = resolvePassSecret(process.env);
if (passSecret.warning) console.warn("[day-pass] " + passSecret.warning);
const passMaxCalls = Number(process.env.PASS_MAX_CALLS) > 0 ? Math.floor(Number(process.env.PASS_MAX_CALLS)) : 1000;
const passManager = createPassManager({ secret: passSecret.secret, maxCalls: passMaxCalls });

// ---------- free preview (never paid): GET /preview?path=/route or GET <paid route>?preview=1 ----------
const previewStore = createPreviewStore();
const previewLimit = createRateLimiter({ limit: Number(process.env.PREVIEW_RATE_LIMIT || 60), windowMs: 60_000 });
const PAID_PATHS = new Set(PAID_ROUTES.map((r) => r.path));
const ROUTES_BY_PATH = new Map(PAID_ROUTES.map((r) => [r.path, r]));
function sendPreview(req, res, routePath) {
  const rl = previewLimit(req.ip || "unknown");
  res.set("Access-Control-Allow-Origin", "*").set("Cache-Control", "public, max-age=30").set("X-RateLimit-Remaining", String(rl.remaining));
  if (!rl.ok) return res.set("Retry-After", String(rl.retryAfter)).status(429).json({ error: "rate_limited", detail: "preview limit reached, retry later", preview: true });
  const p = String(routePath || "").split("?")[0].replace(/\/+$/, "") || "";
  const norm = p.startsWith("/") ? p : "/" + p;
  if (!routePath) return res.status(400).json({ error: "path is required, e.g. /preview?path=/crypto/price", preview: true, paid_paths: DISCOVERY_ROUTES.map((r) => r.path) });
  const [status, body] = buildPreview(norm, { routesByPath: ROUTES_BY_PATH, store: previewStore, priceOf: routePrice, hidden: HIDDEN_FROM_DISCOVERY });
  return res.status(status).json(body);
}
app.get("/preview", (req, res) => sendPreview(req, res, typeof req.query.path === "string" ? req.query.path.trim() : ""));
app.use((req, res, next) => {
  if (isPreviewRequest(req) && PAID_PATHS.has(req.path)) return sendPreview(req, res, req.path);
  next();
});

// ---------- free public paid-call aggregates (no payer addresses) ----------
const paidAnalytics = createPaidAnalytics({ file: path.resolve(HERE, process.env.PAID_STATS_FILE || "data/paid-calls.jsonl") });
paidAnalytics.load();
app.get("/stats", (_req, res) => res.set("Access-Control-Allow-Origin", "*").set("Cache-Control", "no-store").json({ ...paidAnalytics.stats(), passes: passManager.statsSnapshot() }));
// new batch + combo routes: invalid input -> 400 before payment; nothing given and no payment -> 402 (discovery probes).
app.get("/crypto/prices", (req, res, next) => {
  if (!anyPresent(req, ["symbols", "symbol", "currency"]) && !hasPayment(req)) return next();
  const p = parseSymbols(req.query, { kind: "crypto" });
  return p.error ? res.status(400).json({ error: p.error }) : next();
});
app.get("/stocks/quotes", (req, res, next) => {
  if (!anyPresent(req, ["symbols", "symbol"]) && !hasPayment(req)) return next();
  const p = parseSymbols(req.query, { kind: "stocks" });
  return p.error ? res.status(400).json({ error: p.error }) : next();
});
app.get("/market/brief", (req, res, next) => { const e = marketBriefInputError(req.query); return e ? res.status(400).json({ error: e }) : next(); });
app.get("/token/due-diligence", (req, res, next) => {
  if (!anyPresent(req, ["token", "chain"]) && !hasPayment(req)) return next();
  if (typeof req.query.token !== "string" || !req.query.token.trim()) return res.status(400).json({ error: "token is required (symbol like BTC, ETH, PEPE or ERC-20 address 0x...)" });
  const e = tokenDueDiligenceInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/ru/brief", (req, res, next) => { const e = ruBriefInputError(req.query); return e ? res.status(400).json({ error: e }) : next(); });
app.get("/premium/token-report", (req, res, next) => {
  if (!anyPresent(req, ["token", "chain"]) && !hasPayment(req)) return next();
  if (typeof req.query.token !== "string" || !req.query.token.trim()) return res.status(400).json({ error: "token is required (symbol like BTC, ETH, PEPE or ERC-20 address 0x...)" });
  const e = tokenReportInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/premium/company-report", (req, res, next) => {
  if (!anyPresent(req, ["ticker", "symbol"]) && !hasPayment(req)) return next();
  const e = companyReportInputError(req.query);
  return e ? res.status(400).json({ error: e }) : next();
});
app.get("/premium/news-signals", (req, res, next) => { const e = newsSignalsInputError(req.query); return e ? res.status(400).json({ error: e }) : next(); });
app.get("/premium/macro-weekly", (req, res, next) => { const e = macroWeeklyInputError(req.query); return e ? res.status(400).json({ error: e }) : next(); });
app.get("/premium/russia-report", (req, res, next) => { const e = russiaReportInputError(req.query); return e ? res.status(400).json({ error: e }) : next(); });
// optional ?since= cursor on the window alert routes
const alertSinceCheck = (req, res, next) => (req.query.since !== undefined && parseSince(req.query.since) === null
  ? res.status(400).json({ error: "since must be a news item id (non-negative integer) or an ISO 8601 time" }) : next());
app.get("/news/alerts/check", alertSinceCheck);
app.get("/news/alerts/new", alertSinceCheck);
if (MODE === "paid") {
  // CDP: @coinbase/x402 createFacilitatorConfig -> { url, createAuthHeaders } (per-request CDP JWTs)
  const facilitator = new HTTPFacilitatorClient(
    USE_CDP ? createFacilitatorConfig(CDP_API_KEY_ID, CDP_API_KEY_SECRET) : { url: FACILITATOR_URL });
  const resourceServer = new x402ResourceServer(facilitator).register(NETWORK, new ExactEvmScheme())
    .registerExtension(bazaarResourceServerExtension)
    .onAfterSettle(async (ctx) => {
      // Runs only after a successful settlement, which the x402 middleware performs only after the handler answered < 400.
      if (ctx?.result && ctx.result.success === false) return;
      const rec = settledRecordFrom(ctx, (route) => { const r = ROUTES_BY_PATH.get(route); return r ? routePrice(r) : PRICE; });
      paidAnalytics.record(rec);
      if (ctx?.transportContext?.response?.locals) ctx.transportContext.response.locals._x402Settled = true;
      const buf = ctx?.transportContext?.responseBody;
      if (buf && buf.length && buf.length < 400_000) { try { previewStore.capture(rec.route, JSON.parse(Buffer.from(buf).toString("utf8"))); } catch { /* not JSON */ } }
    })
    .onVerifyFailure(async (ctx) => {
      const route = routeFromHookCtx(ctx);
      if (route && ROUTES_BY_PATH.has(route)) {
        if (ctx?.transportContext?.response?.locals) ctx.transportContext.response.locals._x402Failed = true;
        paidAnalytics.recordFunnel({ route, event: "failed" });
      }
    })
    .onSettleFailure(async (ctx) => {
      const route = routeFromHookCtx(ctx);
      if (route && ROUTES_BY_PATH.has(route)) {
        if (ctx?.transportContext?.response?.locals) ctx.transportContext.response.locals._x402Failed = true;
        paidAnalytics.recordFunnel({ route, event: "failed" });
      }
    });
  const routes = {};
  for (const r of PAID_ROUTES) {
    routes[`GET ${r.path}`] = {
      accepts: [{ scheme: "exact", price: routePrice(r), network: NETWORK, payTo: PAY_TO, maxTimeoutSeconds: 60 }],
      description: r.description,
      mimeType: "application/json",
      // Bazaar discovery metadata in the 402 challenge (input/output schema for x402scan / facilitator catalogs)
      extensions: {
        ...declareDiscoveryExtension({
          input: r.example,
          inputSchema: { properties: r.params, required: r.required },
          output: r.outputSchema
            ? { example: r.outputExample, schema: NOFMT(r.outputSchema) }
            : { example: { count: 1, items: [EXAMPLE_ITEM] }, schema: LIST_OUTPUT_SCHEMA(NEWS_ITEM_SCHEMA_NOFMT) },
        }),
      },
    };
  }
  // Day pass: a valid bearer token skips the x402 payment for covered paid routes (expired/invalid -> 401, tier -> 403, limit -> 429).
  app.use(passManager.middleware({
    isPaidPath: (p) => PAID_PATHS.has(p),
    isPreview: isPreviewRequest,
    onUse: ({ route }) => paidAnalytics.recordFunnel({ route, event: "pass_use" }),
  }));
  // 402 funnel tracker: counts unpaid 402 challenges, payment attempts, and pre-verify payment failures on paid routes (no IPs or payer addresses).
  app.use((req, res, next) => {
    if (req.method !== "GET" || !ROUTES_BY_PATH.has(req.path) || isPreviewRequest(req)) return next();
    const route = req.path;
    const paidHeader = hasPayment(req);
    let trafficSource = null;
    try { trafficSource = paidAnalytics.traffic.describe(req); } catch { /* analytics must not fail the request */ }
    const trackTraffic = () => {
      try {
        if (trafficSource) paidAnalytics.traffic.record({ route, identity: trafficSource, payment: paidHeader, query: Object.keys(req.query || {}).length > 0 });
      } catch { /* analytics must not fail the request */ }
    };
    if (paidHeader) {
      paidAnalytics.recordFunnel({ route, event: "attempt" });
      trackTraffic();
    }
    res.on("finish", () => {
      if (!paidHeader && res.statusCode === 402) {
        paidAnalytics.recordFunnel({ route, event: "challenge" });
        trackTraffic();
      } else if (paidHeader && res.statusCode === 402 && !res.locals._x402Failed && !res.locals._x402Settled) {
        paidAnalytics.recordFunnel({ route, event: "failed" });
      }
    });
    return next();
  });
  const x402Paywall = paymentMiddleware(routes, resourceServer);
  app.use((req, res, next) => (req.passAuth ? next() : x402Paywall(req, res, next)));
} else {
  app.use((_req, res, next) => { res.set("X-Dev-Mode", "unpaid"); next(); });
}

// Short TTL cache of successful upstream JSON for hot routes (payment is verified above on every call).
const responseCache = createTtlCache({ maxEntries: 500 });
const cached = (routePath, handler) => withResponseCache(responseCache, CACHE_TTL_MS[routePath], handler);

function parseLimit(v) {
  let limit = parseInt(v ?? "20", 10);
  if (!Number.isFinite(limit) || limit < 1) limit = 20;
  return Math.min(limit, 50);
}
const sendItems = (res, items) => res.json({ count: items.length, items: items.map(publicItem) });

// Day pass purchase: the token is issued only after the x402 payment was verified; it is settled only if this handler answers < 400.
for (const passPath of ["/pass/day", "/pass/day-pro"]) {
  app.get(passPath, (req, res) => {
    res.set("Cache-Control", "no-store");
    if (MODE !== "paid") return res.json({ pass: tierForPassPath(passPath), token: null, note: "DEV_MODE: payments are disabled, so no pass is issued." });
    res.json(passManager.purchaseResponse(tierForPassPath(passPath), req));
  });
}

app.get("/news/latest", (req, res) => sendItems(res, readNews().slice(0, parseLimit(req.query.limit))));

app.get("/news/important", (req, res) =>
  sendItems(res, readNews().filter((i) => i.importance === "high").slice(0, parseLimit(req.query.limit))));

app.get("/news/search", (req, res) => {
  const q = parseQ(req.query.q);
  if (q === null) return res.status(400).json({ error: "q is required (1-100 characters)" }); // no settlement on 4xx
  const terms = parseTerms(q);
  if (!terms.length) return res.status(400).json({ error: "q must contain at least one word" });
  const limit = parseLimit(req.query.limit);
  const out = [];
  for (const it of readNews()) {
    if (matchesTerms(it.text_en, terms)) { out.push(it); if (out.length >= limit) break; }
  }
  sendItems(res, out);
});

// Shared q handling for the analytics routes (400s here are never settled by the x402 middleware).
function qTerms(req, res) {
  const q = parseQ(req.query.q);
  if (q === null) { res.status(400).json({ error: "q is required (1-100 characters)" }); return null; }
  const terms = parseTerms(q);
  if (!terms.length) { res.status(400).json({ error: "q must contain at least one word" }); return null; }
  return { q, terms };
}
const shortItem = ({ id, published_at, importance, source_url }) => ({ id, published_at, importance, source_url });

app.get("/news/alerts/check", (req, res) => {
  const m = qTerms(req, res); if (!m) return;
  const hours = parseNumParam(req.query.hours, HOURS_ALERT);
  if (hours === null) return res.status(400).json({ error: "hours must be a number" });
  const sinceMs = Date.now() - hours * 3600e3;
  const cursor = req.query.since !== undefined ? parseSince(req.query.since) : null;
  if (req.query.since !== undefined && cursor === null) return res.status(400).json({ error: "since must be a news item id (non-negative integer) or an ISO 8601 time" });
  const all = readNews();
  const newer = (it) => !cursor ? ts(it) >= sinceMs : cursor.mode === "id" ? Number(it.id) > cursor.id : ts(it) > cursor.ms;
  const hits = all.filter((it) => newer(it) && matchesTerms(it.text_en, m.terms)); // newest first
  const newestId = all.length ? Math.max(...all.map((it) => Number(it.id))) : null;
  res.json({ query: m.q, hours, count: hits.length, since: isoSec(sinceMs),
    ...(cursor ? { cursor: cursor.mode === "id" ? { mode: "id", id: cursor.id } : { mode: "time", time: cursor.iso } } : {}),
    latest_id: hits[0]?.id ?? null, latest_published_at: hits[0]?.published_at ?? null, next_since: newestId === null ? null : String(newestId),
    items: hits.slice(0, 5).map(({ id, published_at, importance, text_en, source_url }) => ({ id, published_at, importance, text_en, source_url })) });
});

app.get("/news/summary", (req, res) => {
  const m = qTerms(req, res); if (!m) return;
  const limit = parseNumParam(req.query.limit, LIMIT_SUMMARY);
  if (limit === null) return res.status(400).json({ error: "limit must be a number" });
  const hits = [];
  for (const it of readNews()) { if (matchesTerms(it.text_en, m.terms)) { hits.push(it); if (hits.length >= limit) break; } }
  res.json({ query: m.q, count: hits.length, summary: buildSummary(m.q, hits), items: hits.map(shortItem) });
});

app.get("/news/top-topics", (req, res) => {
  const hours = parseNumParam(req.query.hours, HOURS_TOPICS);
  if (hours === null) return res.status(400).json({ error: "hours must be a number" });
  const sinceMs = Date.now() - hours * 3600e3;
  const high = readNews().filter((it) => it.importance === "high");
  let items = high.filter((it) => ts(it) >= sinceMs);
  const fallback = items.length === 0;
  if (fallback) items = high.slice(0, 20);
  res.json({ hours, items_considered: items.length, topics: topTopics(items, 5), fallback,
    ...(fallback ? { note: `No high-importance items in the last ${hours}h; used the last ${items.length} high-importance items instead.` } : {}) });
});


app.get("/news/summary/recent", (req, res) => {
  const m = qTerms(req, res); if (!m) return;
  const hours = parseNumParam(req.query.hours, HOURS_RECENT);
  if (hours === null) return res.status(400).json({ error: "hours must be a number" });
  res.json(recentSummary(readNews(), m.q, hours));
});

app.get("/news/alerts/new", (req, res) => {
  const m = qTerms(req, res); if (!m) return;
  const hours = parseNumParam(req.query.hours, HOURS_ALERT_NEW);
  if (hours === null) return res.status(400).json({ error: "hours must be a number" });
  const cursor = req.query.since !== undefined ? parseSince(req.query.since) : null;
  if (req.query.since !== undefined && cursor === null) return res.status(400).json({ error: "since must be a news item id (non-negative integer) or an ISO 8601 time" });
  const all = readNews();
  const out = alertsNew(all, m.q, hours);
  const newestId = all.length ? Math.max(...all.map((it) => Number(it.id))) : null;
  if (cursor) {
    const terms = m.terms;
    const hits = all.filter((it) => it.importance === "high" && (cursor.mode === "id" ? Number(it.id) > cursor.id : ts(it) > cursor.ms) && matchesTerms(it.text_en, terms));
    const l = hits[0];
    Object.assign(out, { since: cursor.mode === "id" ? String(cursor.id) : cursor.iso, cursor: cursor.mode === "id" ? { mode: "id", id: cursor.id } : { mode: "time", time: cursor.iso },
      has_new: hits.length > 0, count: hits.length,
      latest: l ? { id: l.id, published_at: l.published_at, text_en: l.text_en, source_url: l.source_url } : null });
  }
  out.next_since = newestId === null ? null : String(newestId);
  res.json(out);
});

app.get("/news/topics/trending", (req, res) => {
  const hours = parseNumParam(req.query.hours, HOURS_TOPICS);
  if (hours === null) return res.status(400).json({ error: "hours must be a number" });
  res.json(trending(readNews(), hours));
});


// ---------- news v3 handlers (400s here are never settled) ----------
const NEWS_OPS = {
  since(q) {
    const id = parseCursorId(q.id), limit = parseNumParam(q.limit, SINCE_LIMIT);
    if (id === null) return [400, { error: "id is required: the last item id you have (non-negative integer, 0 = from the start)" }];
    if (limit === null) return [400, { error: "limit must be a number" }];
    const r = newsSince(readNews(), id, limit);
    return [200, { ...r, items: r.items.map(publicItem) }];
  },
  movers(q) {
    const hours = parseNumParam(q.hours, HOURS_MOVERS), minPct = parseFloatParam(q.min_pct, MIN_PCT);
    if (hours === null) return [400, { error: "hours must be a number" }];
    if (minPct === null) return [400, { error: "min_pct must be a non-negative number" }];
    return [200, movers(readNews(), hours, minPct)];
  },
  country(q) {
    const code = normalizeCountryCode(q.code), hours = parseNumParam(q.hours, HOURS_DAY), imp = String(q.importance ?? "all").toLowerCase();
    if (code === null) return [400, { error: "code is required: a 2-letter country code (e.g. US, RU, CN, UA, GB, EU)" }];
    if (hours === null) return [400, { error: "hours must be a number" }];
    if (!IMPORTANCES.has(imp)) return [400, { error: "importance must be all, high, medium or low" }];
    return [200, countryNews(readNews(), code, hours, imp)];
  },
  "data-surprises"(q) {
    const hours = parseNumParam(q.hours, HOURS_DAY);
    if (hours === null) return [400, { error: "hours must be a number" }];
    let query = null;
    if (q.q !== undefined) { query = parseQ(q.q); if (query === null || !parseTerms(query).length) return [400, { error: "q must be 1-100 characters" }]; }
    return [200, dataSurprises(readNews(), hours, query)];
  },
  sentiment(q) {
    const query = parseQ(q.q), hours = parseNumParam(q.hours, HOURS_DAY);
    if (query === null || !parseTerms(query).length) return [400, { error: "q is required (1-100 characters)" }];
    if (hours === null) return [400, { error: "hours must be a number" }];
    return [200, sentiment(readNews(), query, hours)];
  },
  digest(q) {
    const hours = parseNumParam(q.hours, HOURS_DIGEST);
    if (hours === null) return [400, { error: "hours must be a number" }];
    return [200, digest(readNews(), hours)];
  },
};
for (const op of Object.keys(NEWS_OPS)) app.get(`/news/${op}`, (req, res) => { const [status, body] = NEWS_OPS[op](req.query); res.status(status).json(body); });

for (const [path, spec] of Object.entries(DATA_OPS)) app.get(path, async (req, res) => { const [status, body] = await runDataOp(spec, req.query); res.status(status).json(body); });

app.get("/product/info", async (req, res) => {
  const p = parseProductUrl(req.query.url);
  if (p.error) return res.status(400).json({ error: p.error });
  try {
    res.json(await fetchProduct(p));
  } catch (e) {
    // >= 400 -> the x402 middleware cancels settlement: the buyer is not charged.
    res.status(502).json({ error: "upstream_unavailable", detail: e instanceof UpstreamError ? e.detail : String(e.message || e) });
  }
});

// ---------- /product/compare, /product/monitor, /product/history (also reachable via /admin/product-probe?op=...) ----------
function monitorInputError(q) {
  const p = parseProductUrl(q.url);
  if (p.error) return p.error;
  if (parseTargetPrice(q.target_price) === null) return "target_price is required: a positive number in RUB (e.g. 1500)";
  return null;
}
async function fetchOne(p) {
  try { return { p, value: await fetchProduct(p) }; }
  catch (e) { return { p, error: e instanceof UpstreamError ? e.detail : String(e.message || e), hint: e.hint || null }; }
}
async function mapLimit(list, n, fn) { // the VPS parser renders one page at a time; 2 in flight keeps its queue short
  const out = new Array(list.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) { const k = i++; out[k] = await fn(list[k]); } }));
  return out;
}
const PRODUCT_OPS = {
  async compare(q) {
    const c = parseCompareInput(q, parseProductUrl);
    if (c.error) return [400, { error: c.error }];
    const out = compareProducts(await mapLimit(c.products, 2, fetchOne));
    if (out.succeeded < 2) return [502, { error: "upstream_unavailable", detail: `only ${out.succeeded} of ${out.count} products returned a price (need 2)`, items: out.items }];
    return [200, out];
  },
  async monitor(q) {
    const e = monitorInputError(q);
    if (e) return [400, { error: e }];
    const p = parseProductUrl(q.url), r = await fetchOne(p);
    const out = monitorResult({ value: r.value, hint: r.hint, target: parseTargetPrice(q.target_price) });
    return out ? [200, out] : [502, { error: "upstream_unavailable", detail: r.error }];
  },
  async history(q) {
    const p = parseProductUrl(q.url);
    if (p.error) return [400, { error: p.error }];
    const [weekly, live] = await Promise.all([
      p.source === "wildberries" ? fetchWbPriceHistory(p.product_id).catch(() => null) : Promise.resolve(null), fetchOne(p)]);
    const h = buildHistory({ p, weekly: weekly || [], observed: getObservations(p.source, p.product_id), live: live.value || null });
    if (!h) return [502, { error: "upstream_unavailable", detail: live.error || "no price available" }];
    if (!h.title && live.hint?.title) h.title = live.hint.title;
    if (!live.value && live.hint?.in_stock === false) h.note = [h.note, "The product is currently out of stock."].filter(Boolean).join(" ");
    return [200, h];
  },
};
for (const op of ["compare", "monitor", "history"]) {
  app.get(`/product/${op}`, async (req, res) => { const [status, body] = await PRODUCT_OPS[op](req.query); res.status(status).json(body); }); // >=400 never settled
}

// ---------- /alerts/price, /alerts/news, /alerts/fx, /digest/daily (also via /admin/product-probe?op=alerts-<name>) ----------
// Every 4xx/5xx below is returned before settlement (the x402 middleware settles only on < 400).
const ALERT_OPS = {
  async price(q) {
    const e = monitorInputError(q);
    if (e) return [400, { error: e }];
    const p = parseProductUrl(q.url), r = await fetchOne(p);
    const out = priceAlert(monitorResult({ value: r.value, hint: r.hint, target: parseTargetPrice(q.target_price) }), p.source);
    if (out) return [200, out];
    return [502, { error: "upstream_unavailable", detail: r.error, marketplace: p.source,
      ...(p.source === "ozon" ? { note: "Ozon is currently blocked by its anti-bot; only Wildberries works. The payment was not settled." } : {}) }];
  },
  news(q) {
    const e = newsAlertInputError(q);
    if (e) return [400, { error: e }];
    return [200, newsAlert(readNews(), { keywords: parseKeywords(q.q), match: parseMatch(q.match), since: parseSince(q.since) })];
  },
  async fx(q) {
    const e = fxAlertInputError(q);
    if (e) return [400, { error: e }];
    const code = parseCurrency(q.code);
    let fx;
    try { fx = await getFx({ codes: [code] }); } catch (err) {
      console.error("[alerts] fx failed:", err.detail || err.message);
      return [502, { error: "upstream_unavailable", detail: err.detail || err.message }];
    }
    const out = fxAlert(fx, code, parseBound(q.min), parseBound(q.max));
    return out ? [200, out] : [404, { error: "not_found", detail: `the CBR does not quote ${code} (see /ru/fx for the list)` }];
  },
  async digest(q) {
    const limit = parseNumParam(q.limit, DIGEST_LIMIT);
    if (limit === null) return [400, { error: "limit must be a number" }];
    const [keyRate, fx, fuel] = await Promise.all([
      settleWithin(getKeyRate({ months: 12 }), 15000, "cbr.ru key rate"),
      settleWithin(getFx({ codes: DIGEST_FX }), 15000, "cbr.ru FX"),
      settleWithin(getFuel({ weeks: 0 }), 8000, "rosstat.gov.ru fuel"), // keeps loading in the background and fills the 6 h cache
    ]);
    const out = dailyDigest({ keyRate, fx, fuel, items: readNews(), limit });
    if (!out) return [502, { error: "upstream_unavailable", detail: `key rate: ${keyRate.error}; fx: ${fx.error}` }];
    return [200, out];
  },
};
app.get("/alerts/price", async (req, res) => { const [status, body] = await ALERT_OPS.price(req.query); res.status(status).json(body); });
app.get("/alerts/news", async (req, res) => { const [status, body] = await ALERT_OPS.news(req.query); res.status(status).json(body); });
app.get("/alerts/fx", async (req, res) => { const [status, body] = await ALERT_OPS.fx(req.query); res.status(status).json(body); });
app.get("/digest/daily", async (req, res) => { const [status, body] = await ALERT_OPS.digest(req.query); res.status(status).json(body); });

// ---------- /search/web, /page/text, /crypto/price, /crypto/whales, /crypto/funding, /ai/summarize ----------
async function runExtra(errFn, fn, q, label) {
  const e = errFn(q);
  if (e) return [400, { error: e }];
  try { return [200, await fn(q)]; } catch (err) {
    if (err.statusCode === 400) return [400, { error: err.message }];
    if (err.name === "NotFoundError" || err.status === 404) return [404, { error: "not_found", detail: err.detail || err.message }];
    console.error(`[extra] ${label} failed:`, err.detail || err.message);
    return [502, { error: "upstream_unavailable", detail: err.detail || err.message }];
  }
}
const EXTRA_OPS = {
  "search-web": (q) => runExtra(searchWebInputError, webSearchData, q, "search-web"),
  "page-text": (q) => runExtra(pageTextInputError, pageTextData, q, "page-text"),
  "crypto-price": (q) => runExtra(cryptoPriceInputError, cryptoPriceData, q, "crypto-price"),
  "crypto-whales": (q) => runExtra(cryptoWhalesInputError, cryptoWhalesData, q, "crypto-whales"),
  "crypto-funding": (q) => runExtra(cryptoFundingInputError, cryptoFundingData, q, "crypto-funding"),
  "ai-summarize": (q) => runExtra(summarizeInputError, summarizeLocal, q, "ai-summarize"),
  "predict-markets": (q) => runExtra(predictMarketsInputError, predictMarketsData, q, "predict-markets"),
  "stocks-quote": (q) => runExtra(stockSymbolInputError, stockQuoteData, q, "stocks-quote"),
  "stocks-history": (q) => runExtra(stockHistoryInputError, stockHistoryData, q, "stocks-history"),
  "sec-filings": (q) => runExtra(secFilingsInputError, secFilingsData, q, "sec-filings"),
  "crypto-derivatives": (q) => runExtra(cryptoDerivativesInputError, cryptoDerivativesData, q, "crypto-derivatives"),
  "crypto-sentiment": (q) => runExtra(cryptoSentimentInputError, cryptoSentimentData, q, "crypto-sentiment"),
  "crypto-dex": (q) => runExtra(cryptoDexInputError, cryptoDexData, q, "crypto-dex"),
  "ai-prompt-injection": (q) => runExtra(promptInjectionInputError, promptInjectionData, q, "ai-prompt-injection"),
  weather: (q) => runExtra(weatherInputError, weatherData, q, "weather"),
};
app.get("/search/web", async (req, res) => { const [status, body] = await EXTRA_OPS["search-web"](req.query); res.status(status).json(body); });
app.get("/page/text", async (req, res) => { const [status, body] = await EXTRA_OPS["page-text"](req.query); res.status(status).json(body); });
app.get("/crypto/price", cached("/crypto/price", async (req, res) => { const [status, body] = await EXTRA_OPS["crypto-price"](req.query); res.status(status).json(body); }));
app.get("/crypto/whales", cached("/crypto/whales", async (req, res) => { const [status, body] = await EXTRA_OPS["crypto-whales"](req.query); res.status(status).json(body); }));
app.get("/crypto/funding", cached("/crypto/funding", async (req, res) => { const [status, body] = await EXTRA_OPS["crypto-funding"](req.query); res.status(status).json(body); }));
app.get("/ai/summarize", async (req, res) => { const [status, body] = await EXTRA_OPS["ai-summarize"](req.query); res.status(status).json(body); });
app.get("/predict/markets", cached("/predict/markets", async (req, res) => { const [status, body] = await EXTRA_OPS["predict-markets"](req.query); res.status(status).json(body); }));
app.get("/stocks/quote", cached("/stocks/quote", async (req, res) => { const [status, body] = await EXTRA_OPS["stocks-quote"](req.query); res.status(status).json(body); }));
app.get("/stocks/history", async (req, res) => { const [status, body] = await EXTRA_OPS["stocks-history"](req.query); res.status(status).json(body); });
app.get("/sec/filings", cached("/sec/filings", async (req, res) => { const [status, body] = await EXTRA_OPS["sec-filings"](req.query); res.status(status).json(body); }));
app.get("/crypto/derivatives", cached("/crypto/derivatives", async (req, res) => { const [status, body] = await EXTRA_OPS["crypto-derivatives"](req.query); res.status(status).json(body); }));
app.get("/crypto/sentiment", cached("/crypto/sentiment", async (req, res) => { const [status, body] = await EXTRA_OPS["crypto-sentiment"](req.query); res.status(status).json(body); }));
app.get("/crypto/dex", cached("/crypto/dex", async (req, res) => { const [status, body] = await EXTRA_OPS["crypto-dex"](req.query); res.status(status).json(body); }));
app.get("/ai/prompt-injection", async (req, res) => { const [status, body] = await EXTRA_OPS["ai-prompt-injection"](req.query); res.status(status).json(body); });
app.get("/weather", cached("/weather", async (req, res) => { const [status, body] = await EXTRA_OPS["weather"](req.query); res.status(status).json(body); }));
app.get("/crypto/brief", cached("/crypto/brief", async (req, res) => { const e = cryptoBriefInputError(req.query); if (e) return res.status(400).json({ error: e }); const [status, body] = await cryptoBrief(req.query); res.status(status).json(body); }));
app.get("/stock/brief", cached("/stock/brief", async (req, res) => { const e = stockBriefInputError(req.query); if (e) return res.status(400).json({ error: e }); const [status, body] = await stockBrief(req.query, readNews); res.status(status).json(body); }));
app.get("/macro/brief", cached("/macro/brief", async (req, res) => { const e = macroBriefInputError(req.query); if (e) return res.status(400).json({ error: e }); const [status, body] = await macroBrief(req.query, readNews); res.status(status).json(body); }));
app.get("/polymarket/brief", cached("/polymarket/brief", async (req, res) => { const e = polymarketBriefInputError(req.query); if (e) return res.status(400).json({ error: e }); const [status, body] = await polymarketBrief(req.query, readNews); res.status(status).json(body); }));
app.get("/crypto/prices", cached("/crypto/prices", async (req, res) => { const [status, body] = await cryptoPrices(req.query); res.status(status).json(body); }));
app.get("/stocks/quotes", cached("/stocks/quotes", async (req, res) => { const [status, body] = await stockQuotes(req.query); res.status(status).json(body); }));
app.get("/market/brief", cached("/market/brief", async (req, res) => { const e = marketBriefInputError(req.query); if (e) return res.status(400).json({ error: e }); const [status, body] = await marketBrief(req.query, readNews); res.status(status).json(body); }));
app.get("/token/due-diligence", cached("/token/due-diligence", async (req, res) => {
  if (typeof req.query.token !== "string" || !req.query.token.trim()) return res.status(400).json({ error: "token is required (symbol like BTC, ETH, PEPE or ERC-20 address 0x...)" });
  const e = tokenDueDiligenceInputError(req.query); if (e) return res.status(400).json({ error: e });
  const [status, body] = await tokenDueDiligence(req.query, readNews); res.status(status).json(body); }));
app.get("/ru/brief", cached("/ru/brief", async (req, res) => { const e = ruBriefInputError(req.query); if (e) return res.status(400).json({ error: e }); const [status, body] = await ruBrief(req.query, readNews); res.status(status).json(body); }));
app.get("/defi/brief", cached("/defi/brief", async (req, res) => { const e = defiBriefInputError(req.query); if (e) return res.status(400).json({ error: e }); const [status, body] = await defiBrief(req.query); res.status(status).json(body); }));
app.get("/premium/token-report", cached("/premium/token-report", async (req, res) => {
  if (typeof req.query.token !== "string" || !req.query.token.trim()) return res.status(400).json({ error: "token is required (symbol like BTC, ETH, PEPE or ERC-20 address 0x...)" });
  const e = tokenReportInputError(req.query); if (e) return res.status(400).json({ error: e });
  const [status, body] = await premiumTokenReport(req.query, readNews); res.status(status).json(body);
}));
app.get("/premium/company-report", cached("/premium/company-report", async (req, res) => {
  const e = companyReportInputError(req.query); if (e) return res.status(400).json({ error: e });
  const [status, body] = await premiumCompanyReport(req.query, readNews); res.status(status).json(body);
}));
app.get("/premium/news-signals", cached("/premium/news-signals", async (req, res) => {
  const e = newsSignalsInputError(req.query); if (e) return res.status(400).json({ error: e });
  const [status, body] = premiumNewsSignals(req.query, readNews); res.status(status).json(body);
}));
app.get("/premium/macro-weekly", cached("/premium/macro-weekly", async (req, res) => {
  const e = macroWeeklyInputError(req.query); if (e) return res.status(400).json({ error: e });
  const [status, body] = await premiumMacroWeekly(req.query, readNews); res.status(status).json(body);
}));
app.get("/premium/russia-report", cached("/premium/russia-report", async (req, res) => {
  const e = russiaReportInputError(req.query); if (e) return res.status(400).json({ error: e });
  const [status, body] = await premiumRussiaReport(req.query, readNews); res.status(status).json(body);
}));

// ---------- remote MCP (Streamable HTTP, JSON-RPC 2.0), free: payment happens on the forwarded paid route ----------
let openapiCache = { at: 0, spec: null };
async function localOpenApi() {
  if (openapiCache.spec && Date.now() - openapiCache.at < 60_000) return openapiCache.spec;
  const r = await fetch(`http://127.0.0.1:${serverPort()}/openapi.json`, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`openapi.json HTTP ${r.status}`);
  openapiCache = { at: Date.now(), spec: await r.json() };
  return openapiCache.spec;
}
let httpServer = null;
const serverPort = () => httpServer?.address()?.port || PORT;
const publicBase = (req) => PUBLIC_URL || (req.host ? `${req.protocol}://${req.host}` : DEFAULT_PUBLIC_URL);
const MCP_CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID, PAYMENT-SIGNATURE, X-PAYMENT, X-Pass",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE" };
app.options("/mcp", (_req, res) => res.set(MCP_CORS).sendStatus(204));
app.get("/mcp", async (req, res) => {
  let toolCount = null;
  try { toolCount = specToRemoteTools(await localOpenApi()).length; } catch { toolCount = DISCOVERY_ROUTES.length; }
  res.set(MCP_CORS).set("Cache-Control", "public, max-age=300").json(discoveryCard({ publicUrl: publicBase(req), toolCount }));
});
app.delete("/mcp", (_req, res) => res.set(MCP_CORS).sendStatus(405)); // stateless: no sessions to terminate
app.post("/mcp", express.json({ limit: "1mb", type: ["application/json", "application/*+json"] }), async (req, res) => {
  res.set(MCP_CORS);
  const ctx = {
    getSpec: localOpenApi,
    localBase: `http://127.0.0.1:${serverPort()}`,
    publicUrl: publicBase(req),
    fetchImpl: paidAnalytics.traffic.mcpFetch(req),
    paymentHeaders: { "payment-signature": req.get("payment-signature"), "x-payment": req.get("x-payment"), authorization: req.get("authorization"), "x-pass": req.get("x-pass") },
  };
  const body = req.body;
  if (Array.isArray(body)) { // JSON-RPC batch
    if (!body.length) return res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: empty batch" } });
    const out = [];
    for (const m of body) { const r = await handleRpc(m, ctx); if (r.body) out.push(r.body); for (const [k, v] of Object.entries(r.headers || {})) res.set(k, v); }
    return out.length ? res.status(200).json(out) : res.status(202).end();
  }
  const r = await handleRpc(body, ctx);
  for (const [k, v] of Object.entries(r.headers || {})) res.set(k, v);
  return r.body ? res.status(r.status).json(r.body) : res.status(r.status).end();
});
// Malformed JSON body on /mcp -> JSON-RPC parse error
app.use("/mcp", (err, _req, res, next) => {
  if (err && (err.type === "entity.parse.failed" || err.type === "entity.too.large")) {
    return res.set(MCP_CORS).status(err.type === "entity.too.large" ? 413 : 400).json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  next(err);
});


app.get('/agents.json', async (req, res) => {
  try {
    const filePath = path.join(__dirname, 'agents.json');
    const data = await readFile(filePath, 'utf8');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(data);
  } catch (err) {
    res.status(404).send('agents.json not found');
  }
});

app.get('/llms.txt', async (req, res) => {
  try {
    const filePath = path.join(__dirname, 'llms.txt');
    const data = await readFile(filePath, 'utf8');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(data);
  } catch (err) {
    res.status(404).send('llms.txt not found');
  }
});

app.get('/recipes', async (req, res) => {
  try {
    const filePath = path.join(__dirname, 'docs', 'recipes.md');
    const data = await readFile(filePath, 'utf8');
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.send(data);
  } catch (err) {
    res.status(404).send('recipes not found');
  }
});

app.get('/.well-known/x402apis.txt', (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send('36U9CD5lHEGwwi2GBfMnBGO6sV8bjl8l');
});

autoloader.start();
httpServer = app.listen(PORT, HOST, () => console.log(`proxy=${describeProxy(proxyConfig())} x402-news listening on ${HOST}:${PORT} mode=${MODE} network=${NETWORK} facilitator=${FACILITATOR_TYPE} price=${PRICE} payTo=${PAY_TO || "-"} ingest=${INGEST_TOKEN ? "on" : "off"} parser=${parserConfigured() ? "on" : "off"} file=${NEWS_FILE}`));
