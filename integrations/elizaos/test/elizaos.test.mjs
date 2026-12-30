// ElizaOS plugin tests against a mocked API (real 402 challenge captured from prod). Payments are signed locally
// with a throwaway key and never sent anywhere; no USDC is spent.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { encodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import plugin, { _setFetchForTests, parseKeyValues, briefActions } from "../dist/index.js";

const CHALLENGE = JSON.parse(fs.readFileSync(new URL("./fixtures/challenge-ru-fx.json", import.meta.url), "utf8"));
const TX = "0x" + "ef".repeat(32);
const KEY = generatePrivateKey();
const PAYER = privateKeyToAccount(KEY).address;
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function mockApi({ amount = "8000" } = {}) {
  const seen = { calls: [] };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url), h = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    seen.calls.push({ path: u.pathname, query: u.search, paid: Boolean(h["payment-signature"]) });
    if (!h["payment-signature"]) {
      const ch = structuredClone(CHALLENGE);
      ch.resource.url = url; ch.accepts[0].amount = amount;
      return json(402, {}, { "payment-required": encodePaymentRequiredHeader(ch) });
    }
    const payload = decodePaymentSignatureHeader(h["payment-signature"]);
    return json(200, { symbol: u.searchParams.get("symbol"), ok: true }, {
      "payment-response": encodePaymentResponseHeader({ success: true, transaction: TX, network: "eip155:8453", payer: payload.payload.authorization.from }),
    });
  };
  return { fetchImpl, seen };
}
const runtime = (settings = {}) => ({ getSetting: (k) => settings[k] ?? null });
const action = (name) => plugin.actions.find((a) => a.name === name);
const savedKey = process.env.X402_PRIVATE_KEY;
delete process.env.X402_PRIVATE_KEY;
test.after(() => { if (savedKey !== undefined) process.env.X402_PRIVATE_KEY = savedKey; });

test("plugin shape: list, call, 5 combo briefs, catalog provider", async () => {
  assert.equal(plugin.name, "plugin-x402-markettwits");
  assert.deepEqual(plugin.actions.map((a) => a.name), ["X402_MARKETTWITS_LIST", "X402_MARKETTWITS_CALL", "X402_CRYPTO_BRIEF", "X402_STOCK_BRIEF", "X402_MACRO_BRIEF", "X402_POLYMARKET_BRIEF", "X402_DEFI_BRIEF", "X402_MARKET_BRIEF", "X402_RU_BRIEF"]);
  assert.equal(briefActions.length, 7);
  const core = await import("@elizaos/core");
  if (typeof core.validatePlugin === "function") {
    const v = core.validatePlugin(plugin);
    assert.equal(v.isValid ?? v.valid ?? true, true, JSON.stringify(v.errors));
  }
  const cat = await plugin.providers[0].get(runtime(), { content: { text: "" } }, {});
  assert.match(cat.text, /\/defi\/brief/);
});

test("combo brief action: 402 -> pay -> 200 with structured parameters (ElizaOS 2.x)", async () => {
  const { fetchImpl, seen } = mockApi();
  _setFetchForTests(fetchImpl);
  const res = await action("X402_CRYPTO_BRIEF").handler(runtime({ X402_PRIVATE_KEY: KEY }), { content: { text: "crypto brief for BTC" } }, {}, { parameters: { symbol: "BTC" } });
  assert.equal(res.success, true, res.text);
  assert.equal(res.data.data.symbol, "BTC");
  assert.equal(res.data.payment.transaction, TX);
  assert.equal(res.data.payment.payer.toLowerCase(), PAYER.toLowerCase());
  assert.deepEqual(seen.calls.map((c) => c.paid), [false, true]);
});

test("generic call parses key=value from message text (ElizaOS 1.x)", async () => {
  const { fetchImpl, seen } = mockApi();
  _setFetchForTests(fetchImpl);
  const res = await action("X402_MARKETTWITS_CALL").handler(runtime({ X402_PRIVATE_KEY: KEY }), { content: { text: "please call endpoint=/stock/brief symbol=AAPL" } }, {}, undefined);
  assert.equal(res.success, true, res.text);
  assert.equal(seen.calls[0].path, "/stock/brief");
  assert.equal(seen.calls[0].query, "?symbol=AAPL");
  assert.deepEqual(parseKeyValues('endpoint="/defi/brief" chain: base'), { endpoint: "/defi/brief", chain: "base" });
});

test("no key: payment_required, nothing paid", async () => {
  const { fetchImpl, seen } = mockApi();
  _setFetchForTests(fetchImpl);
  const res = await action("X402_DEFI_BRIEF").handler(runtime(), { content: { text: "defi brief" } }, {}, {});
  assert.equal(res.success, false);
  assert.equal(res.data.error, "payment_required");
  assert.equal(seen.calls.length, 1);
});

test("missing required parameter fails before any request", async () => {
  const { fetchImpl, seen } = mockApi();
  _setFetchForTests(fetchImpl);
  const res = await action("X402_STOCK_BRIEF").handler(runtime({ X402_PRIVATE_KEY: KEY }), { content: { text: "stock brief" } }, {}, {});
  assert.equal(res.success, false);
  assert.match(res.text, /symbol/);
  assert.equal(seen.calls.length, 0);
});

test("default cap allows premium calls up to $0.10 and honors X402_MAX_PAYMENT_USD", async () => {
  const savedCap = process.env.X402_MAX_PAYMENT_USD;
  for (const [amount, settings, ok] of [
    ["50000", {}, true], ["100000", {}, true], ["100001", {}, false],
    ["15000", { X402_MAX_PAYMENT_USD: "0.02" }, true],
    ["50000", { X402_MAX_PAYMENT_USD: "0.02" }, false],
  ]) {
    delete process.env.X402_MAX_PAYMENT_USD;
    const { fetchImpl, seen } = mockApi({ amount });
    _setFetchForTests(fetchImpl);
    let res;
    try {
      res = await action("X402_CRYPTO_BRIEF").handler(runtime({ X402_PRIVATE_KEY: KEY, ...settings }), { content: { text: "crypto brief" } }, {}, { parameters: { symbol: "BTC" } });
    } finally {
      if (savedCap !== undefined) process.env.X402_MAX_PAYMENT_USD = savedCap;
    }
    if (ok) { assert.equal(res.success, true, res.text); assert.equal(seen.calls.length, 2); }
    else { assert.equal(res.data.error, "price_above_cap"); assert.equal(seen.calls.length, 1); }
  }
});
