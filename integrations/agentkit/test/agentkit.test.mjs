// AgentKit provider tests against a mocked API (real 402 challenge captured from prod). Payments are signed locally
// with throwaway keys and never sent anywhere; no USDC is spent.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { encodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { EvmWalletProvider } from "@coinbase/agentkit";
import { marketTwitsActionProvider } from "../dist/index.js";

const SNAPSHOT = JSON.parse(fs.readFileSync(new URL("../src/shared/openapi.snapshot.json", import.meta.url), "utf8"));
const PAID = Object.values(SNAPSHOT.paths).filter((p) => p.get && p.get["x-payment-info"]).length;

// AgentKit's @CreateAction decorator fires a telemetry request and leaves rejections unhandled; ignore those in tests.
// Answer AgentKit's telemetry POST locally so tests never depend on (or contact) Coinbase analytics.
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => (String(url).includes("cca-lite.coinbase.com") ? new Response("{}", { status: 200 }) : realFetch(url, init));
process.on("unhandledRejection", (e) => { if (!String(e?.message || e).includes("HTTP error")) { console.error(e); process.exitCode = 1; } });

const CHALLENGE = JSON.parse(fs.readFileSync(new URL("./fixtures/challenge-ru-fx.json", import.meta.url), "utf8"));
const TX = "0x" + "ab".repeat(32);
const KEY = generatePrivateKey();
const PAYER = privateKeyToAccount(KEY).address;
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function mockApi({ amount = "8000", afterPay = null } = {}) {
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
    if (afterPay) return afterPay(payload, u);
    return json(200, { symbol: u.searchParams.get("symbol"), price: { price: 87000 } }, {
      "payment-response": encodePaymentResponseHeader({ success: true, transaction: TX, network: "eip155:8453", payer: payload.payload.authorization.from }),
    });
  };
  return { fetchImpl, seen };
}

const W = { getName: () => "test", getAddress: () => "0x0", getNetwork: () => ({ networkId: "base-mainnet", protocolFamily: "evm" }) };
const byName = (actions, n) => actions.find((a) => a.name === n || a.name.endsWith(`_${n}`));

test("exposes list/call plus one action per paid route, combo briefs first", () => {
  const p = marketTwitsActionProvider({ env: {}, fetchImpl: async () => { throw new Error("no network"); } });
  const actions = p.getActions(W);
  assert.equal(actions.length, PAID + 2);
  assert.deepEqual(actions.slice(2, 9).map((a) => a.name), ["markettwits_get_crypto_brief", "markettwits_get_stock_brief", "markettwits_get_macro_brief", "markettwits_get_polymarket_brief", "markettwits_get_defi_brief", "markettwits_get_market_brief", "markettwits_get_ru_market_brief"]);
  assert.match(byName(actions, "markettwits_get_crypto_brief").description, /COMBO BRIEF/);
  assert.equal(p.supportsNetwork({ protocolFamily: "evm" }), true);
});

test("402 -> pay with X402_PRIVATE_KEY -> 200", async () => {
  const { fetchImpl, seen } = mockApi();
  const p = marketTwitsActionProvider({ privateKey: KEY, fetchImpl, env: {} });
  const a = byName(p.getActions(W), "markettwits_get_crypto_brief");
  const out = JSON.parse(await a.invoke({ symbol: "BTC" }));
  assert.equal(out.ok, true);
  assert.equal(out.endpoint, "/crypto/brief");
  assert.equal(out.data.symbol, "BTC");
  assert.equal(out.payment.transaction, TX);
  assert.equal(out.payment.payer.toLowerCase(), PAYER.toLowerCase());
  assert.equal(out.payment.price_usd, 0.008);
  assert.deepEqual(seen.calls.map((c) => c.paid), [false, true]);
});

test("pays with the AgentKit EVM wallet provider when present", async () => {
  const { fetchImpl } = mockApi();
  const acct = privateKeyToAccount(generatePrivateKey());
  class FakeWallet extends EvmWalletProvider {
    getAddress() { return acct.address; }
    signTypedData(td) { return acct.signTypedData(td); }
    getName() { return "fake"; }
    getNetwork() { return { protocolFamily: "evm", networkId: "base-mainnet" }; }
  }
  const wallet = Object.create(FakeWallet.prototype);
  const p = marketTwitsActionProvider({ fetchImpl, env: {} }); // no X402_PRIVATE_KEY
  const a = byName(p.getActions(wallet), "markettwits_get_defi_brief");
  const out = JSON.parse(await a.invoke({}));
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.payment.payer.toLowerCase(), acct.address.toLowerCase());
});

test("no key: 402 is reported, nothing is paid", async () => {
  const { fetchImpl, seen } = mockApi();
  const p = marketTwitsActionProvider({ fetchImpl, env: {} });
  const out = JSON.parse(await byName(p.getActions(W), "markettwits_call").invoke({ endpoint: "/crypto/price", params: { symbol: "ETH" } }));
  assert.equal(out.ok, false);
  assert.equal(out.error, "payment_required");
  assert.equal(seen.calls.length, 1);
});

test("price above cap is not paid", async () => {
  const { fetchImpl, seen } = mockApi({ amount: "50000" });
  const p = marketTwitsActionProvider({ privateKey: KEY, fetchImpl, env: {}, maxUsd: 0.02 });
  const out = JSON.parse(await byName(p.getActions(W), "markettwits_get_macro_brief").invoke({}));
  assert.equal(out.error, "price_above_cap");
  assert.equal(seen.calls.length, 1);
});

test("list endpoints is free and highlights combo briefs", async () => {
  const p = marketTwitsActionProvider({ env: {}, fetchImpl: async () => { throw new Error("must not fetch"); } });
  const out = JSON.parse(await byName(p.getActions(W), "markettwits_list_endpoints").invoke({}));
  assert.equal(out.count, PAID);
  assert.match(out.catalog, /^Combo briefs/);
});

test("default cap allows premium calls up to $0.10 and honors X402_MAX_PAYMENT_USD", async () => {
  for (const [amount, settings, ok] of [
    ["50000", {}, true], ["100000", {}, true], ["100001", {}, false],
    ["15000", { X402_MAX_PAYMENT_USD: "0.02" }, true],
    ["50000", { X402_MAX_PAYMENT_USD: "0.02" }, false],
  ]) {
    const { fetchImpl, seen } = mockApi({ amount });
    const p = marketTwitsActionProvider({ privateKey: KEY, fetchImpl, env: settings });
    const out = JSON.parse(await byName(p.getActions(W), "markettwits_get_macro_brief").invoke({}));
    if (ok) { assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(seen.calls.length, 2); }
    else { assert.equal(out.error, "price_above_cap"); assert.equal(seen.calls.length, 1); }
  }
});
