// Revenue upgrades: analytics, free previews, no settlement on failure, batch routes, new combos, alert cursors.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { createPaidAnalytics, settledRecordFrom } from "../paid-analytics.mjs";
import { parseSymbols, cryptoPrices, stockQuotes } from "../batches.mjs";
import { marketBrief, marketBriefInputError, tokenDueDiligence, tokenDueDiligenceInputError, ruBrief, ruBriefInputError } from "../briefs.mjs";
import { buildPreview, createPreviewStore, shrink } from "../preview.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAY_TO = "0x000000000000000000000000000000000000dEaD";
const fail = (msg) => async () => { throw new Error(msg); };
const ok = (v) => async () => v;

test("analytics aggregates counts, revenue, unique payers, no addresses in output", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "x402-stats-"));
  const file = path.join(dir, "paid-calls.jsonl");
  let t = Date.parse("2026-12-29T00:00:00Z");
  const a = createPaidAnalytics({ file, now: () => t });
  a.record({ route: "/crypto/price", price_usd: 0.001, payer: "0xAAA", tx: "0x1", cache: "miss" });
  a.record({ route: "/crypto/price", price_usd: 0.001, payer: "0xaaa", tx: "0x2", cache: "hit" });
  a.record({ route: "/market/brief", price_usd: 0.015, payer: "0xBBB", tx: "0x3", cache: "none" });
  t += 25 * 3600e3;
  a.record({ route: "/ru/brief", price_usd: 0.008, payer: "0xCCC", tx: "0x4", cache: "miss" });
  const s = a.stats();
  assert.equal(s.since_start.paid_calls, 4);
  assert.equal(s.since_start.usdc_total, 0.025);
  assert.equal(s.since_start.unique_payers, 3);
  assert.equal(s.since_start.routes[0].route, "/crypto/price");
  assert.equal(s.since_start.routes[0].paid_calls, 2);
  assert.equal(s.last_24h.paid_calls, 1);
  assert.equal(s.last_24h.routes[0].route, "/ru/brief");
  const json = JSON.stringify(s);
  assert.ok(!/0xaaa|0xbbb|0xccc/i.test(json), "no payer addresses");
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 4);
  // reload keeps last 24h only
  const b = createPaidAnalytics({ file, now: () => t });
  assert.equal(b.load(), 1);
  assert.equal(b.stats().last_24h.paid_calls, 1);
  assert.equal(b.stats().since_start.paid_calls, 0);
});

test("settledRecordFrom reads route, amount, payer, tx and cache header", () => {
  const rec = settledRecordFrom({
    result: { success: true, amount: "8000", payer: "0xAbC", transaction: "0xdead" },
    transportContext: { request: { path: "/crypto/brief" }, responseHeaders: { "x-cache": "HIT" } },
  });
  assert.deepEqual(rec, { route: "/crypto/brief", price_usd: 0.008, payer: "0xAbC", tx: "0xdead", cache: "hit" });
});

test("batch parsing and partial success", async () => {
  assert.equal(parseSymbols({ symbols: "btc, eth,BTC" }, { kind: "crypto" }).symbols.join(","), "BTC,ETH");
  assert.ok(parseSymbols({}, { kind: "crypto" }).error);
  assert.ok(parseSymbols({ symbols: Array.from({ length: 11 }, (_, i) => "A" + i).join(",") }, { kind: "stocks" }).error);
  assert.ok(parseSymbols({ symbols: "AAPL,$BAD" }, { kind: "stocks" }).error);
  let [st, b] = await cryptoPrices({ symbols: "BTC,ETH,NOPE" }, { price: async ({ symbol }) => { if (symbol === "NOPE") throw new Error("not found"); return { symbol, price: 1 }; } });
  assert.equal(st, 200);
  assert.equal(b.count, 2);
  assert.deepEqual(b.failed, ["NOPE"]);
  assert.equal(b.partial, true);
  [st, b] = await cryptoPrices({ symbols: "NOPE" }, { price: fail("down") });
  assert.equal(st, 502);
  [st, b] = await stockQuotes({ symbols: "AAPL,MSFT" }, { quote: async ({ symbol }) => ({ symbol, price: 10 }) });
  assert.equal(st, 200);
  assert.equal(b.count, 2);
  assert.equal(b.partial, false);
});

test("new combos: validation, partial success and failure rules", async () => {
  assert.equal(marketBriefInputError({}), null);
  assert.ok(marketBriefInputError({ crypto: "bad symbol!" }));
  assert.ok(marketBriefInputError({ stocks: "A,B,C,D,E,F,G,H,I,J,K" }));
  assert.equal(tokenDueDiligenceInputError({ token: "ETH" }), null);
  assert.ok(tokenDueDiligenceInputError({ token: "bad token!" }));
  assert.equal(ruBriefInputError({ hours: "24" }), null);
  assert.ok(ruBriefInputError({ hours: "abc" }));

  const news = () => [{ id: 5, published_at: new Date().toISOString(), importance: "high", source_url: "u", text_en: "Russia central bank holds key rate" }];
  let [st, b] = await marketBrief({}, news, {
    crypto: ok([200, { symbol: "BTC" }]), stocks: ok([200, { count: 1 }]), macro: ok([200, {}]), prediction: ok([200, {}]),
  });
  assert.equal(st, 200);
  assert.equal(b.partial, false);
  [st, b] = await marketBrief({}, news, { crypto: fail("x"), stocks: fail("x"), macro: fail("x"), prediction: ok([200, {}]) });
  assert.equal(st, 502); // only prediction + news = 2 < 3

  [st, b] = await tokenDueDiligence({ token: "ETH" }, news, {
    price: ok({ price: 1 }), dex: ok({ pairs: [{ liquidity_usd: 1000 }] }), whales: ok({}), funding: fail("f"), derivatives: fail("d"), sentiment: fail("s"),
  });
  assert.equal(st, 200);
  assert.equal(b.partial, true);
  assert.ok(b.risk_flags.some((f) => /liquidity/.test(f)));
  [st, b] = await tokenDueDiligence({ token: "ETH" }, news, { price: fail("x"), dex: fail("x"), whales: fail("x"), funding: fail("x"), derivatives: ok({}), sentiment: ok({}) });
  assert.equal(st, 502);

  [st, b] = await ruBrief({}, news, { keyRate: ok({ rate: 16 }), fx: ok({}), index: fail("m"), movers: fail("m"), fuel: fail("r") });
  assert.equal(st, 200);
  assert.equal(b.news.count, 1);
  [st, b] = await ruBrief({}, news, { keyRate: fail("x"), fx: fail("x"), index: fail("x"), movers: fail("x"), fuel: fail("x") });
  assert.equal(st, 502);
});

test("preview builder marks preview and shrinks arrays", () => {
  const store = createPreviewStore();
  const routes = new Map([["/crypto/price", { path: "/crypto/price", price: "$0.001", outputExample: { symbol: "BTC", price: 1, list: [1, 2, 3, 4, 5] } }]]);
  let [st, b] = buildPreview("/crypto/price", { routesByPath: routes, store, priceOf: (r) => r.price });
  assert.equal(st, 200);
  assert.equal(b.preview, true);
  assert.equal(b.sample_source, "stored_example");
  assert.equal(b.sample.list.length, 3);
  store.capture("/crypto/price", { symbol: "ETH", price: 2 });
  [st, b] = buildPreview("/crypto/price", { routesByPath: routes, store, priceOf: (r) => r.price });
  assert.equal(b.sample_source, "last_paid_response");
  assert.equal(b.sample.symbol, "ETH");
  assert.equal(buildPreview("/nope", { routesByPath: routes, store, priceOf: (r) => r.price })[0], 404);
  assert.deepEqual(shrink([1, 2, 3, 4]), [1, 2, 3]);
});

async function startServer(env) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "x402-rev-"));
  const child = spawn(process.execPath, ["server.mjs"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOST: "127.0.0.1", PORT: String(port), NEWS_AUTOLOAD: "0", NEWS_FILE: path.join(tmp, "news.jsonl"),
      PAID_STATS_FILE: path.join(tmp, "paid-calls.jsonl"), ...env } });
  const base = "http://127.0.0.1:" + port;
  for (let i = 0; i < 80; i++) {
    try { await fetch(base + "/health"); return { base, child, tmp }; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  child.kill();
  throw new Error("server did not start");
}

test("free previews, stats and new routes over HTTP (paid mode, mock facilitator)", async (t) => {
  const calls = { verify: 0, settle: 0 };
  const fac = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url.endsWith("/supported")) return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
      if (req.url.endsWith("/verify")) { calls.verify++; return res.end(JSON.stringify({ isValid: true, payer: "0x1111111111111111111111111111111111111111" })); }
      if (req.url.endsWith("/settle")) { calls.settle++; return res.end(JSON.stringify({ success: true, transaction: "0xabc", network: "eip155:8453", payer: "0x1111111111111111111111111111111111111111" })); }
      res.statusCode = 404; res.end("{}");
    });
  });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  const { base, child } = await startServer({ PAY_TO_ADDRESS: PAY_TO, X402_NETWORK: "eip155:8453", FACILITATOR_URL: "http://127.0.0.1:" + fac.address().port + "/facilitator" });
  t.after(() => { child.kill(); fac.close(); });

  // unpaid new routes -> 402 with expected prices
  const expect = { "/crypto/prices?symbols=BTC,ETH": "4000", "/stocks/quotes?symbols=AAPL,MSFT": "10000", "/market/brief": "15000", "/token/due-diligence?token=ETH": "15000", "/ru/brief": "8000",
    "/crypto/price?symbol=BTC": "1000", "/stocks/quote?symbol=AAPL": "5000" };
  const challenges = {};
  for (const [u, amt] of Object.entries(expect)) {
    const r = await fetch(base + u);
    assert.equal(r.status, 402, u);
    const ch = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString("utf8"));
    assert.equal(ch.accepts[0].amount, amt, u);
    assert.ok(ch.extensions?.bazaar, u + " bazaar");
    challenges[u] = ch;
  }
  const bz = challenges["/market/brief"].extensions.bazaar;
  const outSchema = bz.outputSchema || bz.schema?.properties?.output || bz.info?.output;
  assert.ok(JSON.stringify(bz).includes("output"), "bazaar output metadata present");

  for (const u of ["/crypto/prices?symbols=" + Array.from({ length: 11 }, (_, i) => "C" + i).join(","), "/stocks/quotes?symbols=AAPL,$X", "/market/brief?hours=abc", "/token/due-diligence?token=bad%20token", "/ru/brief?hours=zz"]) {
    assert.equal((await fetch(base + u)).status, 400, u);
  }

  // previews are free
  for (const u of ["/preview?path=/crypto/price", "/crypto/price?preview=1", "/preview?path=/market/brief", "/ru/brief?preview=true", "/preview?path=/news/latest"]) {
    const r = await fetch(base + u);
    assert.equal(r.status, 200, u);
    const b = await r.json();
    assert.equal(b.preview, true, u);
    assert.ok(b.sample, u);
    assert.equal(r.headers.get("payment-required"), null);
  }
  assert.equal((await fetch(base + "/preview")).status, 400);
  assert.equal((await fetch(base + "/preview?path=/not-a-route")).status, 404);

  const stats = await (await fetch(base + "/stats")).json();
  assert.equal(stats.since_start.paid_calls, 0);

  const spec = await (await fetch(base + "/openapi.json")).json();
  const paid = Object.values(spec.paths).filter((v) => v.get?.["x-payment-info"]).length;
  assert.equal(paid, 57);
  assert.ok(spec.paths["/stats"] && !spec.paths["/stats"].get["x-payment-info"]);
  assert.ok(spec.paths["/preview"] && !spec.paths["/preview"].get["x-payment-info"]);
  for (const h of ["/product/info", "/product/compare", "/product/monitor", "/alerts/price"]) assert.equal(spec.paths[h], undefined, h);
  for (const [p, v] of Object.entries(spec.paths)) {
    if (!v.get?.["x-payment-info"]) continue;
    const sch = v.get.responses?.["200"]?.content?.["application/json"]?.schema;
    assert.ok(sch, p + " has output schema");
  }

  // Paid call with a fake but well-formed payload: facilitator mock verifies it.
  const ch = challenges["/news/latest"] || JSON.parse(Buffer.from((await fetch(base + "/news/latest")).headers.get("payment-required"), "base64").toString());
  const accepted = ch.accepts[0];
  const payload = { x402Version: 2, resource: ch.resource, accepted, payload: { signature: "0x" + "11".repeat(65),
    authorization: { from: "0x1111111111111111111111111111111111111111", to: PAY_TO, value: accepted.amount, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 600), nonce: "0x" + "22".repeat(32) } } };
  const header = Buffer.from(JSON.stringify(payload)).toString("base64");

  const okRes = await fetch(base + "/news/latest?limit=1", { headers: { "payment-signature": header } });
  const okText = await okRes.text();
  assert.equal(okRes.status, 200, okText.slice(0, 300) + " verify=" + calls.verify);
  assert.equal(calls.settle, 1, "settled after success");
  const st1 = await (await fetch(base + "/stats")).json();
  assert.equal(st1.since_start.paid_calls, 1);
  assert.equal(st1.since_start.routes[0].route, "/news/latest");
  assert.equal(st1.since_start.unique_payers, 1);
  assert.ok(!JSON.stringify(st1).toLowerCase().includes("0x1111"));

  // preview now serves the captured paid response
  const pv = await (await fetch(base + "/preview?path=/news/latest")).json();
  assert.equal(pv.sample_source, "last_paid_response");

  // failure: paid request with invalid params returns 400 and is not settled
  const bad = await fetch(base + "/news/search?q=", { headers: { "payment-signature": header } });
  assert.equal(bad.status, 400);
  assert.equal(calls.settle, 1, "400 not settled");

  // upstream failure: /weather with an invalid city? Use a route that 404s. /moex/quote unknown ticker may call upstream.
  // Force 502 by requesting page text of an unresolvable host if it returns 502.
  const before = calls.settle;
  const up = await fetch(base + "/page/text?url=" + encodeURIComponent("https://nonexistent.invalid/"), { headers: { "payment-signature": header } });
  assert.ok(up.status >= 400, "upstream failure status " + up.status);
  assert.equal(calls.settle, before, "failure not settled");
  const st2 = await (await fetch(base + "/stats")).json();
  assert.equal(st2.since_start.paid_calls, 1);
});

test("alert cursor: optional since adds next_since without changing default shape otherwise", async (t) => {
  const { base, child, tmp } = await startServer({ DEV_MODE: "1" });
  t.after(() => child.kill());
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(tmp, "news.jsonl"), [
    { id: 10, source_url: "https://t.me/markettwits/10", published_at: now, importance: "high", text_en: "Oil rises on OPEC cut" },
    { id: 11, source_url: "https://t.me/markettwits/11", published_at: now, importance: "high", text_en: "Oil falls" },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n");
  const a = await (await fetch(base + "/news/alerts/check?q=oil")).json();
  assert.equal(a.count, 2);
  assert.equal(a.next_since, "11");
  const b = await (await fetch(base + "/news/alerts/check?q=oil&since=10")).json();
  assert.equal(b.count, 1);
  assert.equal(b.items[0].id, 11);
  const c = await (await fetch(base + "/news/alerts/new?q=oil&since=11")).json();
  assert.equal(c.has_new, false);
  assert.equal(c.next_since, "11");
  assert.equal((await fetch(base + "/news/alerts/new?q=oil&since=nonsense!")).status, 400);
});
