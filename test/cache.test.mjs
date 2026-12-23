// In-memory TTL response cache: expiry, max-size LRU eviction, key stability, errors not cached, X-Cache header.
import test from "node:test";
import assert from "node:assert/strict";
import { createTtlCache, cacheKey, withResponseCache, CACHE_TTL_MS } from "../cache.mjs";

test("TTL expiry", () => {
  let t = 1000;
  const c = createTtlCache({ now: () => t });
  c.set("a", { v: 1 }, 15_000);
  assert.deepEqual(c.get("a"), { v: 1 });
  t = 15_999;
  assert.deepEqual(c.get("a"), { v: 1 });
  t = 16_000;
  assert.equal(c.get("a"), undefined);
  assert.equal(c.size, 0);
});

test("max-size eviction drops least recently used", () => {
  const c = createTtlCache({ maxEntries: 3 });
  c.set("a", 1, 1000); c.set("b", 2, 1000); c.set("c", 3, 1000);
  assert.equal(c.get("a"), 1); // a becomes most recently used
  c.set("d", 4, 1000);
  assert.equal(c.size, 3);
  assert.equal(c.get("b"), undefined);
  assert.equal(c.get("a"), 1);
  assert.equal(c.get("c"), 3);
  assert.equal(c.get("d"), 4);
});

test("cacheKey ignores query order", () => {
  assert.equal(cacheKey("/crypto/price", { symbol: "BTC", currency: "usd" }), cacheKey("/crypto/price", { currency: "usd", symbol: "BTC" }));
  assert.notEqual(cacheKey("/crypto/price", { symbol: "BTC" }), cacheKey("/crypto/price", { symbol: "ETH" }));
});

test("route TTLs", () => {
  for (const p of ["/crypto/price", "/crypto/funding", "/crypto/derivatives", "/crypto/dex", "/crypto/brief", "/stocks/quote"]) assert.equal(CACHE_TTL_MS[p], 15_000, p);
  for (const p of ["/crypto/whales", "/crypto/sentiment", "/predict/markets", "/stock/brief", "/macro/brief"]) assert.equal(CACHE_TTL_MS[p], 30_000, p);
  for (const p of ["/sec/filings", "/weather"]) assert.equal(CACHE_TTL_MS[p], 60_000, p);
});

function fakeRes() {
  const res = { statusCode: 200, headers: {}, headersSent: false, body: undefined,
    set(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; this.headersSent = true; return this; } };
  return res;
}

test("withResponseCache: MISS then HIT, errors not cached, cached copy is isolated", async () => {
  const c = createTtlCache();
  let calls = 0, fail = false;
  const handler = async (req, res) => { calls++; if (fail) return res.status(502).json({ error: "upstream_unavailable" }); res.json({ n: calls, q: req.query }); };
  const h = withResponseCache(c, 10_000, handler);

  let res = fakeRes();
  await h({ path: "/x", query: { s: "BTC" } }, res);
  assert.equal(res.headers["x-cache"], "MISS");
  assert.equal(calls, 1);

  res = fakeRes();
  await h({ path: "/x", query: { s: "BTC" } }, res);
  assert.equal(res.headers["x-cache"], "HIT");
  assert.equal(calls, 1);
  assert.equal(res.body.n, 1);
  res.body.n = 999; // mutating a served body must not change the cache
  res = fakeRes();
  await h({ path: "/x", query: { s: "BTC" } }, res);
  assert.equal(res.body.n, 1);

  fail = true;
  for (let i = 0; i < 2; i++) {
    res = fakeRes();
    await h({ path: "/x", query: { s: "ERR" } }, res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.headers["x-cache"], undefined);
  }
  assert.equal(calls, 3);
  assert.equal(c.get(cacheKey("/x", { s: "ERR" })), undefined);
});
