// /crypto/brief and /stock/brief: validation, 402 challenge, discovery metadata, handler output shape (mocked sub-sources).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { cryptoBrief, stockBrief, cryptoBriefInputError, stockBriefInputError, newsForSymbol } from "../briefs.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAY_TO = "0x000000000000000000000000000000000000dEaD";
const fail = (msg) => async () => { throw new Error(msg); };
const ok = (v) => async () => v;

test("brief input validation", () => {
  assert.equal(cryptoBriefInputError({ symbol: "BTC" }), null);
  assert.equal(cryptoBriefInputError({ symbol: "BTC-USDT-SWAP" }), null);
  assert.ok(cryptoBriefInputError({}));
  assert.ok(cryptoBriefInputError({ symbol: "BTC USD" }));
  assert.equal(stockBriefInputError({ symbol: "AAPL" }), null);
  assert.equal(stockBriefInputError({ symbol: "BRK-B" }), null);
  assert.ok(stockBriefInputError({}));
  assert.ok(stockBriefInputError({ symbol: "<>" }));
});

test("cryptoBrief: all ok, partial ok, <2 ok -> 502", async () => {
  const all = { price: ok({ price: 1 }), funding: ok({ f: 1 }), derivatives: ok({ d: 1 }), whales: ok({ w: 1 }), sentiment: ok({ s: 1 }) };
  let [st, b] = await cryptoBrief({ symbol: "btc" }, all);
  assert.equal(st, 200);
  assert.deepEqual(Object.keys(b), ["symbol", "fetchedAt", "price", "funding", "derivatives", "whales", "sentiment", "sources_ok", "partial", "errors"]);
  assert.equal(b.symbol, "BTC");
  assert.equal(b.partial, false);
  assert.deepEqual(b.errors, {});

  [st, b] = await cryptoBrief({ symbol: "ETH" }, { ...all, funding: fail("funding down"), whales: fail("whales down"), sentiment: fail("fg down") });
  assert.equal(st, 200);
  assert.equal(b.funding, null);
  assert.equal(b.errors.funding, "funding down");
  assert.deepEqual(b.sources_ok, ["price", "derivatives"]);
  assert.equal(b.partial, true);

  [st, b] = await cryptoBrief({ symbol: "ETH" }, { price: ok({ price: 1 }), funding: fail("x"), derivatives: fail("x"), whales: fail("x"), sentiment: fail("x") });
  assert.equal(st, 502);
  assert.equal(b.error, "upstream_unavailable");
});

test("cryptoBrief passes limit 5 to whales", async () => {
  let seen;
  await cryptoBrief({ symbol: "SOL" }, { price: ok({}), funding: ok({}), derivatives: ok({}), sentiment: ok({}), whales: async (q) => { seen = q; return {}; } });
  assert.deepEqual(seen, { token: "SOL", limit: "5" });
});

test("stockBrief: quote or SEC ok -> 200; both fail -> 502; news never fails", async () => {
  const news = [{ id: 1, published_at: "2026-12-22T00:00:00Z", importance: "high", source_url: "u", text_en: "#AAPL: Apple raises guidance" },
    { id: 2, text_en: "Pineapple prices rise" }];
  let [st, b] = await stockBrief({ symbol: "aapl" }, () => news, { quote: ok({ name: "Apple Inc.", price: 250 }), sec: ok({ company: "Apple Inc.", filings: [] }) });
  assert.equal(st, 200);
  assert.deepEqual(Object.keys(b), ["symbol", "fetchedAt", "quote", "secFilings", "news", "sources_ok", "partial", "errors"]);
  assert.equal(b.symbol, "AAPL");
  assert.equal(b.news.count, 1);
  assert.equal(b.news.items[0].id, 1);

  [st, b] = await stockBrief({ symbol: "AAPL" }, () => { throw new Error("store broken"); }, { quote: fail("yahoo down"), sec: ok({ company: "Apple Inc." }) });
  assert.equal(st, 200);
  assert.equal(b.quote, null);
  assert.equal(b.errors.quote, "yahoo down");
  assert.equal(b.news.count, 0);

  [st, b] = await stockBrief({ symbol: "AAPL" }, () => news, { quote: fail("q"), sec: fail("s") });
  assert.equal(st, 502);
  assert.equal(b.error, "upstream_unavailable");
  assert.equal(b.news.count, 1);
});

test("newsForSymbol matches ticker and company word, not substrings", () => {
  const items = [{ id: 1, text_en: "$TSLA jumps" }, { id: 2, text_en: "Tesla deliveries" }, { id: 3, text_en: "teslaa" }];
  assert.deepEqual(newsForSymbol(items, "TSLA", ["Tesla, Inc."]).items.map((i) => i.id), [1, 2]);
});

async function startServer(env) {
  const port = 40000 + Math.floor(Math.random() * 20000);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "x402-briefs-"));
  const child = spawn(process.execPath, ["server.mjs"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOST: "127.0.0.1", PORT: String(port), NEWS_AUTOLOAD: "0", NEWS_FILE: path.join(tmp, "news.jsonl"), ...env } });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/health`)).ok) return { base, child }; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error("server did not start");
}

test("briefs over HTTP: 402 with 8000, 400 on bad symbol, discovery lists both briefs", async (t) => {
  const fac = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url.endsWith("/supported")) return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
    res.statusCode = 404; res.end("{}");
  });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  const { base, child } = await startServer({ PAY_TO_ADDRESS: PAY_TO, X402_NETWORK: "eip155:8453", FACILITATOR_URL: `http://127.0.0.1:${fac.address().port}/facilitator` });
  t.after(() => { child.kill(); fac.close(); });

  for (const p of ["/crypto/brief", "/stock/brief"]) {
    for (const u of [p, `${p}?symbol=${p === "/crypto/brief" ? "BTC" : "AAPL"}`]) {
      const r = await fetch(base + u);
      assert.equal(r.status, 402, u);
      const ch = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString("utf8"));
      assert.equal(ch.accepts[0].amount, "8000", u);
      assert.equal(ch.accepts[0].payTo, PAY_TO);
      assert.ok(ch.extensions?.bazaar, u + " bazaar extension");
      assert.ok(ch.resource.description.length < 700, u);
    }
    assert.equal((await fetch(`${base}${p}?symbol=`)).status, 400, p);
    assert.equal((await fetch(base + p, { headers: { "payment-signature": "e30=" } })).status, 400, p + " missing symbol with payment");
  }
  assert.equal((await fetch(`${base}/crypto/brief?symbol=BTC%20x`)).status, 400);
  assert.equal((await fetch(`${base}/stock/brief?symbol=%3C%3E`)).status, 400);

  const spec = await (await fetch(`${base}/openapi.json`)).json();
  for (const p of ["/crypto/brief", "/stock/brief"]) {
    const op = spec.paths[p]?.get;
    assert.ok(op?.["x-payment-info"], p + " in openapi");
    assert.equal(op["x-payment-info"].price.amount, "0.008");
    assert.ok(op.responses["400"] && op.responses["502"], p + " documents 400/502");
  }
  for (const h of ["/product/info", "/product/compare", "/product/monitor", "/alerts/price"]) assert.equal(spec.paths[h], undefined, h);
  const agents = await (await fetch(`${base}/agents.json`)).json();
  for (const p of ["/crypto/brief", "/stock/brief"]) assert.ok(agents.endpoints.some((e) => e.path === p), p + " in agents.json");
  assert.equal(agents.endpoints.length, agents.paid_endpoints);
  const llms = await (await fetch(`${base}/llms.txt`)).text();
  assert.ok(llms.includes("/crypto/brief") && llms.includes("/stock/brief"));
  const idx = await (await fetch(`${base}/`)).json();
  assert.ok(idx.prices.some((e) => e.path === "/crypto/brief" && e.price_usd === "0.008"));
  assert.ok(idx.prices.some((e) => e.path === "/stock/brief" && e.price_usd === "0.008"));
  // hidden routes still answer 402 to direct callers
  for (const h of ["/product/info", "/alerts/price"]) assert.equal((await fetch(base + h)).status, 402, h);
});
