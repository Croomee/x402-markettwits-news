// /polymarket/brief and /defi/brief combo routes: validation, partial failures, 402 challenge, discovery, cache.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { polymarketBrief, polymarketBriefInputError, defiBrief, defiBriefInputError, newsForPrediction, normalizeChain } from "../briefs.mjs";
import { CACHE_TTL_MS } from "../cache.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAY_TO = "0x000000000000000000000000000000000000dEaD";
const fail = (msg) => async () => { throw new Error(msg); };
const ok = (v) => async () => v;

test("new brief input validation and defaults", () => {
  assert.equal(polymarketBriefInputError({}), null);
  assert.equal(polymarketBriefInputError({ query: "fed", limit: "7" }), null);
  assert.equal(polymarketBriefInputError({ limit: "" }), null);
  assert.ok(polymarketBriefInputError({ limit: "abc" }));
  assert.ok(polymarketBriefInputError({ query: "x".repeat(101) }));
  assert.equal(defiBriefInputError({}), null);
  assert.equal(defiBriefInputError({ chain: "Base", token: "ETH" }), null);
  assert.equal(defiBriefInputError({ token: "0x4200000000000000000000000000000000000006" }), null);
  assert.ok(defiBriefInputError({ chain: "<script>" }));
  assert.equal(defiBriefInputError({ token: "" }), null); // empty token -> default ETH
  assert.equal(normalizeChain("sol"), "Solana");
  assert.equal(normalizeChain("ethereum"), "Ethereum");
  assert.equal(normalizeChain(undefined), "");
});

test("polymarketBrief: all ok, defaults, partial, failure rules", async () => {
  const news = [{ id: 1, published_at: "2026-12-22T00:00:00Z", importance: "high", source_url: "u", text_en: "Fed officials signal patience" },
    { id: 2, text_en: "Oil rises" }];
  const seen = [];
  const fns = {
    polymarket: async (query, limit) => { seen.push(["pm", query, limit]); return { source: "Polymarket", events: [{ title: "Fed decision in January?" }] }; },
    kalshi: async (query, limit) => { seen.push(["k", query, limit]); return { source: "Kalshi", events: [] }; },
  };
  let [st, b] = await polymarketBrief({ query: " fed " }, () => news, fns);
  assert.equal(st, 200);
  assert.equal(b.query, "fed");
  assert.equal(b.limit, 5);
  assert.deepEqual(seen, [["pm", "fed", 5], ["k", "fed", 5]]);
  assert.deepEqual(b.sources_ok, ["polymarket", "kalshi", "news"]);
  assert.equal(b.degraded, false);
  assert.equal(b.news.count, 1);
  assert.equal(b.news.items[0].id, 1);
  assert.deepEqual(b.source_status, { polymarket: "ok", kalshi: "ok", news: "ok" });

  [st, b] = await polymarketBrief({ limit: "50" }, () => news, fns);
  assert.equal(b.limit, 10);
  assert.equal(b.query, null);

  // Polymarket fails, Kalshi + news ok -> 200 degraded
  [st, b] = await polymarketBrief({}, () => news, { ...fns, polymarket: fail("gamma down") });
  assert.equal(st, 200);
  assert.equal(b.polymarket, null);
  assert.equal(b.errors.polymarket, "gamma down");
  assert.equal(b.degraded, true);
  assert.deepEqual(b.sources_ok, ["kalshi", "news"]);

  // Polymarket ok, others fail -> 200 (core source)
  [st, b] = await polymarketBrief({}, () => { throw new Error("store broken"); }, { ...fns, kalshi: fail("kalshi down") });
  assert.equal(st, 200);
  assert.equal(b.news, null);
  assert.equal(b.source_status.news, "error");

  // Polymarket fails and Kalshi fails -> only news -> 502
  [st, b] = await polymarketBrief({}, () => news, { polymarket: fail("g"), kalshi: fail("k") });
  assert.equal(st, 502);
  assert.equal(b.error, "upstream_unavailable");
});

test("newsForPrediction falls back from all-words to any-word, and to market titles", () => {
  const items = [{ id: 1, text_en: "Fed cuts rates" }, { id: 2, text_en: "Bitcoin ETF inflows" }];
  assert.deepEqual(newsForPrediction(items, "fed rates").items.map((i) => i.id), [1]);
  const any = newsForPrediction(items, "bitcoin fed");
  assert.equal(any.count, 2);
  assert.ok(any.mode.endsWith("_any_word"));
  const top = newsForPrediction(items, "", ["What price will Bitcoin hit in 2026?"]);
  assert.deepEqual(top.items.map((i) => i.id), [2]);
});

test("defiBrief: defaults, chain/token passing, partial, <2 ok -> 502", async () => {
  const seen = {};
  const fns = {
    tvl: async (chain) => { seen.chain = chain; return { chain, tvl_usd: 1 }; },
    dex: async (q) => { seen.dex = q; return { pairs: [] }; },
    funding: async (q) => { seen.funding = q; return { funding_rate_pct: 0.01 }; },
    sentiment: ok({ fear_greed: { value: 40 } }),
  };
  let [st, b] = await defiBrief({}, fns);
  assert.equal(st, 200);
  assert.equal(b.chain, "Base");
  assert.equal(b.token, "ETH");
  assert.deepEqual(seen.dex, { q: "ETH", chain: "base", limit: "8" });
  assert.deepEqual(seen.funding, { symbol: "ETH" });
  assert.deepEqual(b.sources_ok, ["tvl", "dexPairs", "market"]);
  assert.equal(b.degraded, false);

  [st, b] = await defiBrief({ chain: "solana", token: "sol" }, { ...fns, tvl: fail("llama down"), funding: fail("okx down") });
  assert.equal(st, 200);
  assert.equal(b.chain, "Solana");
  assert.equal(seen.dex.chain, "solana");
  assert.equal(b.tvl, null);
  assert.equal(b.market.funding, null);
  assert.deepEqual(b.sources_ok, ["dexPairs", "market"]);
  assert.equal(b.partial, true);

  // token address: funding skipped, sentiment keeps market ok
  [st, b] = await defiBrief({ token: "0x4200000000000000000000000000000000000006" }, fns);
  assert.equal(st, 200);
  assert.equal(b.market.funding, null);

  [st, b] = await defiBrief({}, { tvl: fail("l"), dex: fail("d"), funding: fail("f"), sentiment: fail("s") });
  assert.equal(st, 502);
  assert.equal(b.error, "upstream_unavailable");
  assert.ok(b.errors.market);

  [st, b] = await defiBrief({}, { ...fns, dex: fail("d"), funding: fail("f"), sentiment: fail("s") });
  assert.equal(st, 502);
});

test("new briefs cached for 30 s", () => {
  assert.equal(CACHE_TTL_MS["/polymarket/brief"], 30_000);
  assert.equal(CACHE_TTL_MS["/defi/brief"], 30_000);
});

async function startServer(env) {
  const port = 40000 + Math.floor(Math.random() * 20000);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "x402-briefs5-"));
  const child = spawn(process.execPath, ["server.mjs"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOST: "127.0.0.1", PORT: String(port), NEWS_AUTOLOAD: "0", NEWS_FILE: path.join(tmp, "news.jsonl"), ...env } });
  const base = "http://127.0.0.1:" + port;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + "/health")).ok) return { base, child }; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error("server did not start");
}

test("new briefs over HTTP: 402 with 8000, 400 on bad params, discovery lists 47 routes incl. both", async (t) => {
  const fac = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url.endsWith("/supported")) return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
    res.statusCode = 404; res.end("{}");
  });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  const { base, child } = await startServer({ PAY_TO_ADDRESS: PAY_TO, X402_NETWORK: "eip155:8453", FACILITATOR_URL: "http://127.0.0.1:" + fac.address().port + "/facilitator" });
  t.after(() => { child.kill(); fac.close(); });

  for (const u of ["/polymarket/brief", "/polymarket/brief?query=fed&limit=5", "/defi/brief", "/defi/brief?chain=Base&token=ETH"]) {
    const r = await fetch(base + u);
    assert.equal(r.status, 402, u);
    const ch = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString("utf8"));
    assert.equal(ch.accepts[0].amount, "8000", u);
    assert.equal(ch.accepts[0].payTo, PAY_TO);
    assert.ok(ch.extensions?.bazaar, u + " bazaar extension");
    assert.ok(ch.resource.description.length < 500, u + " description length " + ch.resource.description.length);
  }
  for (const u of ["/polymarket/brief?limit=abc", "/polymarket/brief?query=" + "x".repeat(101), "/defi/brief?chain=%3C%3E"]) {
    assert.equal((await fetch(base + u)).status, 400, u);
  }
  assert.equal((await fetch(base + "/defi/brief?chain=%3C%3E", { headers: { "payment-signature": "e30=" } })).status, 400);

  const spec = await (await fetch(base + "/openapi.json")).json();
  const paid = Object.values(spec.paths).filter((v) => v.get?.["x-payment-info"]).length;
  assert.equal(paid, 47);
  for (const p of ["/polymarket/brief", "/defi/brief"]) {
    const op = spec.paths[p]?.get;
    assert.ok(op?.["x-payment-info"], p + " in openapi");
    assert.equal(op["x-payment-info"].price.amount, "0.008");
    assert.ok(op.responses["400"] && op.responses["502"], p + " documents 400/502");
  }
  for (const h of ["/product/info", "/product/compare", "/product/monitor", "/alerts/price"]) assert.equal(spec.paths[h], undefined, h);
  const agents = await (await fetch(base + "/agents.json")).json();
  assert.equal(agents.paid_endpoints, 47);
  const llms = await (await fetch(base + "/llms.txt")).text();
  assert.ok(llms.includes("/polymarket/brief") && llms.includes("/defi/brief"));
  const idx = await (await fetch(base + "/")).json();
  assert.equal(idx.paid_endpoints, 47);
  assert.ok(idx.prices.some((e) => e.path === "/polymarket/brief" && e.price_usd === "0.008"));
  assert.ok(idx.prices.some((e) => e.path === "/defi/brief" && e.price_usd === "0.008"));

  const r = await fetch(base + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  const tools = (await r.json()).result.tools;
  assert.equal(tools.length, 47);
  assert.ok(tools.some((x) => x.name === "get_polymarket_brief"));
  assert.ok(tools.some((x) => x.name === "get_defi_brief"));
});

test("new briefs in dev mode: live upstreams, X-Cache MISS then HIT", async (t) => {
  if (process.env.SKIP_LIVE) return t.skip("SKIP_LIVE");
  const { base, child } = await startServer({ DEV_MODE: "1" });
  t.after(() => child.kill());
  for (const u of ["/polymarket/brief?limit=3", "/polymarket/brief?query=bitcoin&limit=3", "/defi/brief", "/defi/brief?chain=Solana&token=SOL"]) {
    const r1 = await fetch(base + u);
    const b = await r1.json();
    console.log(u, r1.status, JSON.stringify({ ok: b.sources_ok, errors: b.errors, pm: b.polymarket?.count, k: b.kalshi?.count, news: b.news?.count, tvl: b.tvl?.tvl_usd, pairs: b.dexPairs?.count }));
    assert.equal(r1.status, 200, u + " " + JSON.stringify(b.errors));
    assert.equal(r1.headers.get("x-cache"), "MISS", u);
    const r2 = await fetch(base + u);
    assert.equal(r2.headers.get("x-cache"), "HIT", u);
  }
});
