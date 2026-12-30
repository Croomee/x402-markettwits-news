// Tests for the 5 premium routes (mocked sources), 402 funnel analytics, and live HTTP 402/preview/stats/MCP integration.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  tokenReportInputError, premiumTokenReport,
  companyReportInputError, computeHistoryStats, premiumCompanyReport,
  newsSignalsInputError, premiumNewsSignals,
  macroWeeklyInputError, premiumMacroWeekly,
  russiaReportInputError, premiumRussiaReport,
} from "../premium.mjs";
import { createPaidAnalytics } from "../paid-analytics.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const nowIso = (offsetHours = 0) => new Date(Date.now() - offsetHours * 3600e3).toISOString();
const SAMPLE_NEWS = [
  { id: 101, published_at: nowIso(2), importance: "high", source_url: "https://t.me/markettwits/101", text_en: "BTC surges +5.2% as spot ETF inflows accelerate; ETH rallies too" },
  { id: 102, published_at: nowIso(4), importance: "high", source_url: "https://t.me/markettwits/102", text_en: "US CPI actual 2.6% vs expected 2.8% (previous 2.9%); Fed cut odds rise" },
  { id: 103, published_at: nowIso(5), importance: "medium", source_url: "https://t.me/markettwits/103", text_en: "Apple AAPL launches new AI hardware; revenue outlook beats expectations" },
  { id: 104, published_at: nowIso(6), importance: "high", source_url: "https://t.me/markettwits/104", text_en: "🇷🇺 Bank of Russia keeps key rate at 16%; IMOEX climbs on SBER gains" },
  { id: 105, published_at: nowIso(30), importance: "medium", source_url: "https://t.me/markettwits/105", text_en: "BTC consolidates near support after previous rally" },
  { id: 106, published_at: nowIso(8), importance: "medium", source_url: "https://t.me/markettwits/106", text_en: "Brent oil drops -3.1% on OPEC supply talks and geopolitical easing" },
];

test("premiumTokenReport: full report, risk flags, partial failure (200) and upstream outage (502)", async () => {
  assert.equal(tokenReportInputError({ token: "ETH" }), null);
  assert.ok(tokenReportInputError({ token: "bad token!" }));

  const mockFns = {
    price: async () => ({ symbol: "ETH", price: 3400, change_24h_pct: -16.5 }),
    dex: async () => ({ pairs: [{ pair: "ETH/USDC", liquidity_usd: 30_000, volume_24h_usd: 150_000 }] }),
    whales: async () => ({ token: "ETH", count: 5, trades: [] }),
    funding: async () => ({ symbol: "ETH", funding_rate_pct: 0.08 }),
    derivatives: async () => ({ open_interest: { usd: 5e9 }, long_short_account_ratio: { ratio: 2.8 } }),
    sentiment: async () => ({ fear_greed: { value: 18 } }),
  };
  const [st, body] = await premiumTokenReport({ token: "ETH" }, () => SAMPLE_NEWS, mockFns);
  assert.equal(st, 200);
  assert.equal(body.symbol, "ETH");
  assert.equal(body.summary.heuristic, true);
  assert.match(body.summary.disclaimer, /not financial advice/i);
  assert.equal(body.summary.risk_level, "high");
  assert.ok(body.risk_flags.some((f) => f.code === "low_dex_liquidity"));
  assert.ok(body.risk_flags.some((f) => f.code === "extreme_funding"));
  assert.ok(body.risk_flags.some((f) => f.code === "high_24h_volatility"));
  assert.ok(body.risk_flags.some((f) => f.code === "crowded_positioning"));
  assert.equal(body.partial, false);
  assert.equal(body.sources_ok.length, 6);

  // Partial failure: 3 ok, 3 fail -> still 200
  const [stPartial, bPartial] = await premiumTokenReport({ token: "ETH" }, () => SAMPLE_NEWS, {
    ...mockFns,
    whales: async () => { throw new Error("whales down"); },
    funding: async () => { throw new Error("funding down"); },
    derivatives: async () => { throw new Error("deriv down"); },
  });
  assert.equal(stPartial, 200);
  assert.equal(bPartial.partial, true);
  assert.equal(bPartial.whales, null);
  assert.ok(bPartial.errors.whales);

  // Outage: only 2 ok -> 502 (not settled)
  const [st502] = await premiumTokenReport({ token: "ETH" }, () => SAMPLE_NEWS, {
    price: mockFns.price,
    dex: mockFns.dex,
    whales: async () => { throw new Error("down"); },
    funding: async () => { throw new Error("down"); },
    derivatives: async () => { throw new Error("down"); },
    sentiment: async () => { throw new Error("down"); },
  });
  assert.equal(st502, 502);
});

test("premiumCompanyReport: history stats, SEC filings, risk flags and 502 on outage", async () => {
  assert.equal(companyReportInputError({ ticker: "AAPL" }), null);
  assert.ok(companyReportInputError({}));

  const candles = Array.from({ length: 30 }, (_, i) => ({
    time: nowIso((30 - i) * 24),
    open: 200 + i,
    high: 205 + i,
    low: i === 20 ? 150 : 195 + i,
    close: i === 20 ? 155 : 200 + (i < 20 ? i * 2 : (i - 20) * 3),
  }));
  const stats = computeHistoryStats({ range: "3mo", interval: "1d", candles });
  assert.ok(stats.annualized_volatility_pct > 0);
  assert.ok(stats.max_drawdown_pct < -20);

  const [st, body] = await premiumCompanyReport({ ticker: "AAPL" }, () => SAMPLE_NEWS, {
    quote: async () => ({ symbol: "AAPL", name: "Apple Inc.", price: 245, change_pct: 6.2, currency: "USD" }),
    history: async () => ({ range: "3mo", interval: "1d", candles }),
    sec: async () => ({ company: "Apple Inc.", filings: [{ form: "8-K", filing_date: new Date().toISOString().slice(0, 10) }] }),
    predict: async () => ({ events: [] }),
  });
  assert.equal(st, 200);
  assert.equal(body.ticker, "AAPL");
  assert.equal(body.summary.heuristic, true);
  assert.ok(body.risk_flags.some((f) => f.code === "deep_drawdown"));
  assert.ok(body.risk_flags.some((f) => f.code === "sharp_daily_move"));
  assert.ok(body.risk_flags.some((f) => f.code === "recent_material_sec_filing"));
  assert.ok(body.news.count >= 1);

  const [st502] = await premiumCompanyReport({ ticker: "AAPL" }, () => SAMPLE_NEWS, {
    quote: async () => { throw new Error("down"); },
    history: async () => { throw new Error("down"); },
    sec: async () => { throw new Error("down"); },
    predict: async () => ({ events: [] }),
  });
  assert.equal(st502, 502);
});

test("premiumNewsSignals: MarketTwits per-asset heuristic signals, momentum & empty store 502", () => {
  assert.equal(newsSignalsInputError({ hours: "24", assets: "BTC,ETH,OIL" }), null);
  assert.ok(newsSignalsInputError({ hours: "999" }));
  assert.ok(newsSignalsInputError({ assets: "A,B,C,D,E,F,G,H,I,J,K" }));

  const [st, body] = premiumNewsSignals({ hours: "24", assets: "BTC,OIL,FED" }, () => SAMPLE_NEWS);
  assert.equal(st, 200);
  assert.equal(body.heuristic, true);
  assert.match(body.disclaimer, /not financial advice/i);
  assert.equal(body.signals.length, 3);
  const btc = body.signals.find((s) => s.asset === "BTC");
  assert.equal(btc.mentions, 1);
  assert.equal(btc.prev_window_mentions, 1);
  assert.equal(btc.momentum_ratio, 1);
  assert.equal(btc.evidence.length, 1);

  const [stEmpty] = premiumNewsSignals({ hours: "24" }, () => []);
  assert.equal(stEmpty, 502);
});

test("premiumMacroWeekly & premiumRussiaReport: mocked parallel composition and 502 threshold", async () => {
  assert.equal(macroWeeklyInputError({ days: "7" }), null);
  assert.ok(macroWeeklyInputError({ days: "30" }));
  assert.equal(russiaReportInputError({ hours: "24", channels: "markettwits,cbrstocks" }), null);
  assert.ok(russiaReportInputError({ hours: "0" }));

  const [mSt, mBody] = await premiumMacroWeekly({ days: "7" }, () => SAMPLE_NEWS, {
    predict: async ({ q }) => ({ query: q, events: [{ title: q }] }),
    fx: async () => ({ base: "RUB", rates: [{ code: "USD", rate: 82.1 }] }),
    keyRate: async () => ({ rate: 16 }),
    sentiment: async () => ({ fear_greed: { value: 22 } }),
  });
  assert.equal(mSt, 200);
  assert.equal(mBody.days, 7);
  assert.equal(mBody.summary.heuristic, true);
  assert.ok(mBody.risk_flags.some((f) => f.code === "risk_off_crypto_sentiment"));

  const [rSt, rBody] = await premiumRussiaReport({ hours: "24", channels: "markettwits" }, () => SAMPLE_NEWS, {
    keyRate: async () => ({ rate: 16 }),
    fx: async () => ({ base: "RUB", rates: [{ code: "USD", rate: 82.5, change_pct: 2.5 }] }),
    index: async () => ({ items: [{ code: "IMOEX", value: 2750, pct: -3.1 }] }),
    movers: async () => ({ gainers: [{ ticker: "SBER", pct: 2.0 }], losers: [] }),
    fuel: async () => ({ unit: "RUB/l", prices: [] }),
    tgLatest: async (ch) => ({ channel: ch, messages: [{ id: 1, date: nowIso(1), views: 5000, text: "MOEX market open" }] }),
  });
  assert.equal(rSt, 200);
  assert.equal(rBody.telegram.count, 1);
  assert.ok(rBody.risk_flags.some((f) => f.code === "moex_index_swing"));
  assert.ok(rBody.risk_flags.some((f) => f.code === "rub_fx_swing"));
});

test("createPaidAnalytics: 402 funnel counters, conversion, JSONL persistence and no PII", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "x402-funnel-"));
  const file = path.join(tmp, "paid.jsonl");
  try {
    let t = Date.now();
    const pa = createPaidAnalytics({ file, now: () => t });
    pa.recordFunnel({ route: "/premium/token-report", event: "challenge" });
    pa.recordFunnel({ route: "/premium/token-report", event: "challenge" });
    pa.recordFunnel({ route: "/premium/token-report", event: "attempt" });
    pa.recordFunnel({ route: "/premium/token-report", event: "failed" });
    pa.recordFunnel({ route: "/premium/token-report", event: "attempt" });
    pa.record({ route: "/premium/token-report", price_usd: 0.1, payer: "0xabc123", tx: "0xtx1", cache: "miss" });

    const s1 = pa.stats();
    assert.equal(s1.since_start.funnel.challenges, 2);
    assert.equal(s1.since_start.funnel.attempts, 2);
    assert.equal(s1.since_start.funnel.failed, 1);
    assert.equal(s1.since_start.funnel.settled, 1);
    assert.equal(s1.since_start.funnel.conversion, 0.5);
    assert.equal(s1.since_start.funnel.routes.length, 1);
    assert.equal(JSON.stringify(s1).includes("0xabc123"), false, "no payer address in stats");

    // Simulate restart: reload JSONL
    const pa2 = createPaidAnalytics({ file, now: () => t + 1000 });
    pa2.load();
    const s2 = pa2.stats();
    assert.equal(s2.since_start.funnel.challenges, 0);
    assert.equal(s2.last_24h.funnel.challenges, 2);
    assert.equal(s2.last_24h.funnel.attempts, 2);
    assert.equal(s2.last_24h.funnel.failed, 1);
    assert.equal(s2.last_24h.funnel.settled, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("HTTP paid mode: 5 premium routes return 402 with exact prices, previews work, /stats tracks 402 funnel, /mcp lists 57 tools", async (t) => {
  const fac = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url.endsWith("/supported")) {
        return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
      }
      if (req.url.endsWith("/verify")) {
        return res.end(JSON.stringify({ isValid: false, invalidReason: "invalid_signature" }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  const port = await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "x402-prem-http-"));
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT, stdio: "ignore",
    env: {
      PATH: process.env.PATH, HOST: "127.0.0.1", PORT: String(port), NEWS_AUTOLOAD: "0",
      NEWS_FILE: path.join(tmp, "news.jsonl"), PAID_STATS_FILE: path.join(tmp, "paid.jsonl"),
      PAY_TO_ADDRESS: "0x000000000000000000000000000000000000dEaD", X402_NETWORK: "eip155:8453",
      FACILITATOR_URL: "http://127.0.0.1:" + fac.address().port + "/facilitator",
    },
  });
  const exited = new Promise((r) => child.once("exit", r));
  t.after(async () => {
    child.kill();
    await exited;
    fac.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const base = "http://127.0.0.1:" + port;
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { await fetch(base + "/health"); ready = true; break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  assert.ok(ready, "server started");

  const expected = [
    ["/premium/token-report?token=ETH", "/premium/token-report", "100000"],
    ["/premium/company-report?ticker=AAPL", "/premium/company-report", "100000"],
    ["/premium/news-signals?hours=24&assets=BTC,ETH", "/premium/news-signals", "50000"],
    ["/premium/macro-weekly?days=7", "/premium/macro-weekly", "100000"],
    ["/premium/russia-report?hours=24", "/premium/russia-report", "80000"],
  ];

  // Free routes & previews must NOT be counted in funnel
  await fetch(base + "/");
  await fetch(base + "/health");
  await fetch(base + "/openapi.json");
  for (const [, route] of expected) {
    const p1 = await fetch(base + "/preview?path=" + encodeURIComponent(route));
    assert.equal(p1.status, 200, "preview " + route);
    assert.equal((await p1.json()).preview, true);
    const p2 = await fetch(base + route + "?preview=1");
    assert.equal(p2.status, 200, "inline preview " + route);
    assert.equal((await p2.json()).preview, true);
  }
  let stats = await (await fetch(base + "/stats")).json();
  assert.equal(stats.since_start.funnel.challenges, 0, "free & preview calls excluded from funnel");

  // Unpaid calls -> 402 with exact USDC micro-amounts & description <= 450
  for (const [url, route, amount] of expected) {
    const r = await fetch(base + url);
    assert.equal(r.status, 402, route);
    const ch = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString("utf8"));
    assert.equal(ch.accepts[0].amount, amount, route + " amount");
    assert.ok(ch.resource.description.length <= 450, route + " desc <= 450");
  }

  // Payment attempt with malformed header -> counted as attempt + failed
  const badPay = await fetch(base + "/premium/news-signals?hours=24", {
    headers: { "payment-signature": Buffer.from("not-valid-x402").toString("base64") },
  });
  assert.equal(badPay.status, 402);

  stats = await (await fetch(base + "/stats")).json();
  assert.equal(stats.since_start.funnel.challenges, 5);
  assert.equal(stats.since_start.funnel.attempts, 1);
  assert.equal(stats.since_start.funnel.failed, 1);
  assert.equal(stats.since_start.funnel.settled, 0);
  assert.equal(stats.since_start.funnel.conversion, 0);
  assert.equal(stats.last_24h.funnel.challenges, 5);

  // Remote MCP lists 57 tools including all 5 premium tools
  const mcpRes = await fetch(base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(mcpRes.status, 200);
  const tools = (await mcpRes.json()).result.tools;
  assert.equal(tools.length, 57);
  for (const name of ["get_premium_token_report", "get_premium_company_report", "get_premium_news_signals", "get_premium_macro_weekly", "get_premium_russia_report"]) {
    assert.ok(tools.some((x) => x.name === name), "MCP tool " + name);
  }
});
