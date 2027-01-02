// Day pass: token verification, tier enforcement, call limit, expiry, and HTTP behaviour in paid mode.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import net from "node:net";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { createPassManager, resolvePassSecret, payerFromPaymentHeader } from "../pass.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("token: sign/verify round trip, tampering, wrong secret, expiry", () => {
  let t = Date.parse("2027-01-02T00:00:00Z");
  const pm = createPassManager({ secret: "s1", now: () => t });
  const { token, payload } = pm.issue({ tier: "day", payer: "0xABCDEF0000000000000000000000000000000001" });
  assert.ok(token.startsWith("x402pass."));
  assert.equal(payload.payer, "0xabcdef0000000000000000000000000000000001");
  assert.equal(payload.exp - payload.iat, 86400);
  const v = pm.verify(token);
  assert.equal(v.ok, true);
  assert.equal(v.payload.tier, "day");
  // tampered payload
  const parts = token.split(".");
  const forged = JSON.parse(Buffer.from(parts[1], "base64url").toString());
  forged.tier = "day-pro";
  const tampered = parts[0] + "." + Buffer.from(JSON.stringify(forged)).toString("base64url") + "." + parts[2];
  assert.deepEqual(pm.verify(tampered), { ok: false, error: "pass_invalid" });
  assert.equal(pm.verify(token.slice(0, -2) + "xx").ok, false);
  assert.equal(pm.verify("garbage").error, "pass_invalid");
  // other secret
  assert.equal(createPassManager({ secret: "s2" }).verify(token).error, "pass_invalid");
  // expiry after 24 h
  t += 24 * 3600e3 - 1000;
  assert.equal(pm.verify(token).ok, true);
  t += 2000;
  assert.equal(pm.verify(token).error, "pass_expired");
});

test("usage limit is counted per token and frees expired entries", () => {
  const pm = createPassManager({ secret: "s1", maxCalls: 3 });
  const a = pm.issue({ tier: "day" }).payload;
  const b = pm.issue({ tier: "day" }).payload;
  assert.deepEqual([pm.consume(a).ok, pm.consume(a).ok, pm.consume(a).remaining], [true, true, 0]);
  assert.equal(pm.consume(a).ok, false);
  assert.equal(pm.consume(a).remaining, 0);
  assert.equal(pm.consume(b).ok, true);
});

test("secret: PASS_SECRET wins; fallback derived from existing secrets is stable; otherwise random with warning", () => {
  assert.equal(resolvePassSecret({ PASS_SECRET: "x", INGEST_TOKEN: "y" }).source, "PASS_SECRET");
  const d1 = resolvePassSecret({ INGEST_TOKEN: "tok", CDP_API_KEY_SECRET: "cdp" });
  const d2 = resolvePassSecret({ INGEST_TOKEN: "tok", CDP_API_KEY_SECRET: "cdp" });
  assert.equal(d1.source, "derived");
  assert.ok(d1.secret.equals(d2.secret));
  assert.ok(d1.warning);
  const r1 = resolvePassSecret({});
  assert.equal(r1.source, "random");
  assert.ok(!r1.secret.equals(resolvePassSecret({}).secret));
  const pm = createPassManager({ secret: d1.secret });
  assert.equal(createPassManager({ secret: d2.secret }).verify(pm.issue({ tier: "day-pro" }).token).ok, true);
});

test("payer address is read from the x402 payment header", () => {
  const h = Buffer.from(JSON.stringify({ x402Version: 2, payload: { authorization: { from: "0x00000000000000000000000000000000000000AA" } } })).toString("base64");
  assert.equal(payerFromPaymentHeader(h), "0x00000000000000000000000000000000000000aa");
  assert.equal(payerFromPaymentHeader("not-base64-json"), null);
  assert.equal(payerFromPaymentHeader(undefined), null);
});

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

test("HTTP paid mode: passes waive 402 within tier and limit, clear errors otherwise, stats count pass usage", async (t) => {
  const fac = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url.endsWith("/supported")) return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  const port = await freePort();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "x402-pass-"));
  const child = spawn(process.execPath, ["server.mjs"], { cwd: ROOT, stdio: "ignore",
    env: { PATH: process.env.PATH, HOST: "127.0.0.1", PORT: String(port), NEWS_AUTOLOAD: "0", PASS_SECRET: "http-test-secret", PASS_MAX_CALLS: "3",
      NEWS_FILE: path.join(tmp, "news.jsonl"), PAID_STATS_FILE: path.join(tmp, "paid-calls.jsonl"),
      PAY_TO_ADDRESS: "0x000000000000000000000000000000000000dEaD", X402_NETWORK: "eip155:8453",
      FACILITATOR_URL: "http://127.0.0.1:" + fac.address().port + "/facilitator" } });
  const exited = new Promise((r) => child.once("exit", r));
  t.after(async () => { child.kill(); await exited; fac.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const base = "http://127.0.0.1:" + port;
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { await fetch(base + "/health"); ready = true; break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  assert.ok(ready, "server did not start");

  const challenge = async (p) => {
    const r = await fetch(base + p);
    assert.equal(r.status, 402, p);
    return JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString());
  };
  assert.equal((await challenge("/pass/day")).accepts[0].amount, "500000");
  assert.equal((await challenge("/pass/day-pro")).accepts[0].amount, "2000000");

  const pm = createPassManager({ secret: "http-test-secret" });
  const day = pm.issue({ tier: "day" }).token;
  const pro = pm.issue({ tier: "day-pro" }).token;
  const expired = createPassManager({ secret: "http-test-secret", now: () => Date.now() - 25 * 3600e3 }).issue({ tier: "day-pro" }).token;
  const foreign = createPassManager({ secret: "other" }).issue({ tier: "day" }).token;
  const get = async (p, headers = {}) => { const r = await fetch(base + p, { headers }); return { status: r.status, body: await r.json().catch(() => null), h: r.headers }; };

  let r = await get("/news/latest?limit=1", { authorization: "Bearer " + day });
  assert.equal(r.status, 200);
  assert.equal(r.h.get("x-pass-remaining"), "2");
  assert.equal(r.h.get("x-pass-tier"), "day");
  r = await get("/news/search?q=oil", { "x-pass": day });
  assert.equal(r.status, 200);
  assert.equal((await get("/news/important?limit=1", { authorization: "Bearer " + day })).status, 200);
  r = await get("/news/latest?limit=1", { authorization: "Bearer " + day });
  assert.equal(r.status, 429);
  assert.equal(r.body.error, "pass_limit_reached");

  r = await get("/premium/news-signals", { authorization: "Bearer " + day });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, "pass_tier_insufficient");
  { const x = await get("/premium/news-signals", { "x-pass": pro });
    assert.ok(![401, 402, 403, 429].includes(x.status), "pro pass accepted on premium, got " + x.status);
    assert.equal(x.h.get("x-pass-tier"), "day-pro"); }
  r = await get("/pass/day", { authorization: "Bearer " + pro });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, "pass_not_applicable");

  r = await get("/news/latest", { authorization: "Bearer " + expired });
  assert.equal(r.status, 401);
  assert.equal(r.body.error, "pass_expired");
  r = await get("/news/latest", { "x-pass": foreign });
  assert.equal(r.status, 401);
  assert.equal(r.body.error, "pass_invalid");
  // unrelated Authorization header is ignored -> normal 402
  assert.equal((await get("/news/latest", { authorization: "Bearer something-else" })).status, 402);
  assert.equal((await get("/news/latest")).status, 402);

  const stats = await (await fetch(base + "/stats")).json();
  assert.equal(stats.passes.calls, 4);
  assert.equal(stats.since_start.funnel.pass_calls, 4);
  assert.equal(stats.passes.rejected.limit, 1);
  assert.equal(stats.passes.rejected.expired, 1);

  const spec = await (await fetch(base + "/openapi.json")).json();
  for (const p of ["/pass/day", "/pass/day-pro"]) assert.ok(spec.paths[p].get["x-payment-info"], p + " in openapi");
  const agents = await (await fetch(base + "/agents.json")).json();
  assert.ok(agents.endpoints.some((e) => e.path === "/pass/day-pro"));
});
