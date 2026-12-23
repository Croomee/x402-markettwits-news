// /macro/brief (combo) and the remote MCP endpoint POST/GET /mcp, plus X-Cache on hot routes.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { macroBrief, macroBriefInputError } from "../briefs.mjs";
import { specToRemoteTools } from "../remote-mcp.mjs";
import { specToTools } from "../mcp/src/tools.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAY_TO = "0x000000000000000000000000000000000000dEaD";
const fail = (msg) => async () => { throw new Error(msg); };
const ok = (v) => async () => v;

test("macroBrief hours validation", () => {
  assert.equal(macroBriefInputError({}), null);
  assert.equal(macroBriefInputError({ hours: "48" }), null);
  assert.ok(macroBriefInputError({ hours: "abc" }));
  assert.ok(macroBriefInputError({ hours: "-1" }));
});

test("macroBrief: all ok, partial, <2 ok -> 502, digest never fails", async () => {
  const news = [{ id: 1, published_at: new Date().toISOString(), importance: "high", source_url: "u", text_en: "Fed holds rates" }];
  const pm = ok({ events: [{ venue: "polymarket", id: "1", title: "Fed decision" }], sources: ["Polymarket"] });
  const all = { predict: pm, fx: ok({ rates: [{ code: "USD" }] }), sentiment: ok({ fear_greed: { value: 10 } }) };
  let [st, b] = await macroBrief({ hours: "12" }, () => news, all);
  assert.equal(st, 200);
  assert.deepEqual(Object.keys(b), ["fetchedAt", "hours", "newsDigest", "predictionMarkets", "fx", "cryptoSentiment", "sources_ok", "partial", "errors"]);
  assert.equal(b.hours, 12);
  assert.equal(b.partial, false);
  assert.equal(b.predictionMarkets.count, 1);
  assert.ok(b.newsDigest.sections.central_banks.count >= 1);

  [st, b] = await macroBrief({}, () => { throw new Error("store broken"); }, { ...all, fx: fail("cbr down") });
  assert.equal(st, 200);
  assert.equal(b.hours, 24);
  assert.equal(b.newsDigest.count, 0);
  assert.equal(b.fx, null);
  assert.equal(b.errors.fx, "cbr down");
  assert.equal(b.partial, true);

  [st, b] = await macroBrief({}, () => news, { predict: fail("pm down"), fx: fail("cbr down"), sentiment: fail("fg down") });
  // digest alone: only 1 ok -> 502

  [st, b] = await macroBrief({}, () => news, { predict: fail("pm down"), fx: fail("cbr down"), sentiment: fail("fg down"),
    digest: () => { throw new Error("digest bug"); } });
  // digest errors are swallowed (never fails), so still 1 ok -> 502
  assert.equal(st, 502);
  assert.equal(b.error, "upstream_unavailable");
});

test("remote tool names match the stdio MCP package", () => {
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, "mcp/openapi.snapshot.json"), "utf8"));
  const remote = specToRemoteTools(spec).map((t) => t.name);
  const stdio = specToTools(spec).map((t) => t.name);
  assert.deepEqual(remote, stdio);
});

async function startServer(env) {
  const port = 40000 + Math.floor(Math.random() * 20000);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "x402-macro-"));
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
const rpc = (base, msg, headers = {}) => fetch(base + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(msg) });

test("/macro/brief and /mcp over HTTP (paid mode, mock facilitator)", async (t) => {
  const fac = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url.endsWith("/supported")) return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
    res.statusCode = 404; res.end("{}");
  });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  const { base, child } = await startServer({ PAY_TO_ADDRESS: PAY_TO, X402_NETWORK: "eip155:8453", FACILITATOR_URL: "http://127.0.0.1:" + fac.address().port + "/facilitator" });
  t.after(() => { child.kill(); fac.close(); });

  // /macro/brief discovery + validation
  for (const u of ["/macro/brief", "/macro/brief?hours=24"]) {
    const r = await fetch(base + u);
    assert.equal(r.status, 402, u);
    const ch = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString("utf8"));
    assert.equal(ch.accepts[0].amount, "8000", u);
    assert.equal(ch.accepts[0].payTo, PAY_TO);
    assert.ok(ch.extensions?.bazaar, "bazaar extension");
    assert.doesNotMatch(JSON.stringify(ch), /ignore (all|previous)/i);
  }
  assert.equal((await fetch(base + "/macro/brief?hours=abc")).status, 400);
  assert.equal((await fetch(base + "/macro/brief?hours=soon", { headers: { "payment-signature": "e30=" } })).status, 400);
  const spec = await (await fetch(base + "/openapi.json")).json();
  const paid = Object.values(spec.paths).filter((v) => v.get?.["x-payment-info"]).length;
  assert.equal(paid, 45);
  assert.equal(spec.paths["/macro/brief"].get["x-payment-info"].price.amount, "0.008");
  const agents = await (await fetch(base + "/agents.json")).json();
  assert.equal(agents.paid_endpoints, 45);
  assert.ok(agents.endpoints.some((e) => e.path === "/macro/brief"));
  assert.ok(agents.mcp.remote_url.endsWith("/mcp"));
  assert.ok((await (await fetch(base + "/llms.txt")).text()).includes("/macro/brief"));
  const idx = await (await fetch(base + "/")).json();
  assert.equal(idx.paid_endpoints, 45);
  assert.ok(idx.prices.some((e) => e.path === "/macro/brief" && e.price_usd === "0.008"));
  assert.ok(idx.links.mcp.remote_url.endsWith("/mcp"));

  // GET /mcp discovery card
  const card = await (await fetch(base + "/mcp")).json();
  assert.equal(card.tools, 45);
  assert.ok(card.endpoint.endsWith("/mcp"));
  assert.equal(card.transport, "streamable-http");

  // initialize
  let r = await rpc(base, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  assert.equal(r.status, 200);
  let j = await r.json();
  assert.equal(j.result.protocolVersion, "2024-11-05");
  assert.deepEqual(j.result.serverInfo, { name: "x402-markettwits-mcp", version: "0.2.0" });
  assert.ok(j.result.capabilities.tools);
  r = await rpc(base, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
  assert.equal((await r.json()).result.protocolVersion, "2025-03-26");

  // notification -> 202
  r = await rpc(base, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(r.status, 202);
  r = await rpc(base, { jsonrpc: "2.0", id: 3, method: "ping" });
  assert.deepEqual((await r.json()).result, {});

  // tools/list
  r = await rpc(base, { jsonrpc: "2.0", id: 4, method: "tools/list" });
  j = await r.json();
  const tools = j.result.tools;
  assert.equal(tools.length, 45);
  assert.ok(tools.some((x) => x.name === "get_macro_brief"));
  const cb = tools.find((x) => x.name === "get_crypto_brief");
  assert.equal(cb.inputSchema.type, "object");
  assert.deepEqual(cb.inputSchema.required, ["symbol"]);
  assert.ok(!tools.some((x) => x.name.includes("product_info")));

  // tools/call unpaid -> isError with payment guidance
  r = await rpc(base, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_macro_brief", arguments: { hours: 24 } } });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.result.isError, true);
  const info = JSON.parse(j.result.content[0].text);
  assert.equal(info.error, "payment_required");
  assert.equal(info.price_usd, 0.008);
  assert.equal(info.payTo, PAY_TO);
  assert.equal(info.paymentRequired.accepts[0].amount, "8000");
  assert.ok(info.how_to_pay.join(" ").includes("npx -y x402-markettwits-mcp"));
  assert.ok(info.how_to_pay.join(" ").includes("PAYMENT-SIGNATURE"));

  r = await rpc(base, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "get_crypto_price", arguments: { symbol: "BTC" } } });
  info2: {
    const i = JSON.parse((await r.json()).result.content[0].text);
    assert.equal(i.paymentRequired.accepts[0].amount, "1000");
  }

  // invalid payment header is still unpaid
  r = await rpc(base, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "get_crypto_sentiment", arguments: {} } }, { "payment-signature": "e30=" });
  j = await r.json();
  assert.equal(j.result.isError, true);

  // unknown tool / method, bad JSON
  r = await rpc(base, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "nope" } });
  assert.equal((await r.json()).error.code, -32602);
  r = await rpc(base, { jsonrpc: "2.0", id: 9, method: "resources/list" });
  assert.equal((await r.json()).error.code, -32601);
  r = await fetch(base + "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{bad" });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, -32700);
});

test("X-Cache MISS then HIT on a hot route (unpaid dev server)", async (t) => {
  const { base, child } = await startServer({ DEV_MODE: "1" });
  t.after(() => child.kill());
  const r1 = await fetch(base + "/crypto/sentiment");
  const r2 = await fetch(base + "/crypto/sentiment");
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("x-cache"), "MISS");
  assert.equal(r2.headers.get("x-cache"), "HIT");
  assert.deepEqual(await r1.json(), await r2.json());
  const bad = await fetch(base + "/stocks/quote?symbol=");
  assert.notEqual(bad.status, 200);
  assert.equal(bad.headers.get("x-cache"), null);
  const uncached = await fetch(base + "/news/latest");
  assert.equal(uncached.headers.get("x-cache"), null);
});
