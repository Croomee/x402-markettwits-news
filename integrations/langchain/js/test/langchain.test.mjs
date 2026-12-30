// LangChain.js tools tested against a mocked API (real 402 challenge captured from prod). Payments are signed locally
// with a throwaway key and never sent anywhere; no USDC is spent.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { encodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createMarketTwitsTools } from "../dist/index.js";

const SNAPSHOT = JSON.parse(fs.readFileSync(new URL("../src/shared/openapi.snapshot.json", import.meta.url), "utf8"));
const PAID = Object.values(SNAPSHOT.paths).filter((p) => p.get && p.get["x-payment-info"]).length;

const CHALLENGE = JSON.parse(fs.readFileSync(new URL("./fixtures/challenge-ru-fx.json", import.meta.url), "utf8"));
const TX = "0x" + "cd".repeat(32);
const KEY = generatePrivateKey();
const PAYER = privateKeyToAccount(KEY).address;
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function mockApi({ amount = "8000", paidStatus = 200 } = {}) {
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
    if (paidStatus !== 200) return json(paidStatus, { error: "upstream failed" });
    return json(200, { symbol: u.searchParams.get("symbol"), limit: u.searchParams.get("limit") }, {
      "payment-response": encodePaymentResponseHeader({ success: true, transaction: TX, network: "eip155:8453", payer: payload.payload.authorization.from }),
    });
  };
  return { fetchImpl, seen };
}
const find = (tools, name) => tools.find((t) => t.name === name);

test("builds one tool per paid route plus the free catalog tool, combo briefs first", () => {
  const tools = createMarketTwitsTools({ env: {} });
  assert.equal(tools.length, PAID + 1);
  assert.deepEqual(tools.slice(0, 8).map((t) => t.name), ["markettwits_list_endpoints", ...["markettwits_get_crypto_brief", "markettwits_get_stock_brief", "markettwits_get_macro_brief", "markettwits_get_polymarket_brief", "markettwits_get_defi_brief", "markettwits_get_market_brief", "markettwits_get_ru_market_brief"]]);
  const only = createMarketTwitsTools({ env: {}, include: ["/brief"], includeListTool: false });
  assert.equal(only.length, 7);
});

test("402 -> pay -> 200 through a LangChain tool call", async () => {
  const { fetchImpl, seen } = mockApi();
  const tools = createMarketTwitsTools({ privateKey: KEY, fetchImpl, env: {} });
  const out = JSON.parse(await find(tools, "markettwits_get_crypto_brief").invoke({ symbol: "BTC" }));
  assert.equal(out.ok, true);
  assert.equal(out.data.symbol, "BTC");
  assert.equal(out.payment.transaction, TX);
  assert.equal(out.payment.payer.toLowerCase(), PAYER.toLowerCase());
  assert.deepEqual(seen.calls.map((c) => c.paid), [false, true]);
  assert.equal(seen.calls[0].path, "/crypto/brief");
});

test("numeric params are coerced and forwarded", async () => {
  const { fetchImpl, seen } = mockApi({ amount: "1500" });
  const tools = createMarketTwitsTools({ privateKey: KEY, fetchImpl, env: {} });
  const out = JSON.parse(await find(tools, "markettwits_get_latest_news").invoke({ limit: 3 }));
  assert.equal(out.ok, true);
  assert.equal(seen.calls[1].query, "?limit=3");
});

test("no key: reports payment_required without paying", async () => {
  const { fetchImpl, seen } = mockApi();
  const tools = createMarketTwitsTools({ fetchImpl, env: {} });
  const out = JSON.parse(await find(tools, "markettwits_get_stock_brief").invoke({ symbol: "AAPL" }));
  assert.equal(out.error, "payment_required");
  assert.equal(seen.calls.length, 1);
});

test("upstream error after payment is reported as not charged", async () => {
  const { fetchImpl } = mockApi({ paidStatus: 502 });
  const tools = createMarketTwitsTools({ privateKey: KEY, fetchImpl, env: {} });
  const out = JSON.parse(await find(tools, "markettwits_get_polymarket_brief").invoke({}));
  assert.equal(out.ok, false);
  assert.equal(out.error, "upstream_unavailable");
});

test("default cap allows premium calls up to $0.10 and honors X402_MAX_PAYMENT_USD", async () => {
  for (const [amount, settings, ok] of [
    ["50000", {}, true], ["100000", {}, true], ["100001", {}, false],
    ["15000", { X402_MAX_PAYMENT_USD: "0.02" }, true],
    ["50000", { X402_MAX_PAYMENT_USD: "0.02" }, false],
  ]) {
    const { fetchImpl, seen } = mockApi({ amount });
    const tools = createMarketTwitsTools({ privateKey: KEY, fetchImpl, env: settings });
    const out = JSON.parse(await find(tools, "markettwits_get_crypto_brief").invoke({ symbol: "BTC" }));
    if (ok) { assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(seen.calls.length, 2); }
    else { assert.equal(out.error, "price_above_cap"); assert.equal(seen.calls.length, 1); }
  }
});
