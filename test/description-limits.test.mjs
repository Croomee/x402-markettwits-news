// CDP facilitator rejects payment payloads when resource.description exceeds 500 characters.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import net from "node:net";
import http from "node:http";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HIDDEN = ["/product/info", "/product/compare", "/product/monitor", "/alerts/price"];
const LIMIT = 450; // safety margin below CDP's 500-character limit

test("every paid route returns a 402 resource description of at most 450 characters", async (t) => {
  const fac = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url.endsWith("/supported")) return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  const port = await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "x402-desc-"));
  const child = spawn(process.execPath, ["server.mjs"], { cwd: ROOT, stdio: "ignore",
    env: { PATH: process.env.PATH, HOST: "127.0.0.1", PORT: String(port), NEWS_AUTOLOAD: "0",
      NEWS_FILE: path.join(tmp, "news.jsonl"), PAID_STATS_FILE: path.join(tmp, "paid-calls.jsonl"),
      PAY_TO_ADDRESS: "0x000000000000000000000000000000000000dEaD", X402_NETWORK: "eip155:8453",
      FACILITATOR_URL: "http://127.0.0.1:" + fac.address().port + "/facilitator" } });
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
  assert.ok(ready, "server did not start");

  const spec = await (await fetch(base + "/openapi.json")).json();
  const snapshot = JSON.parse(fs.readFileSync(path.join(ROOT, "mcp/openapi.snapshot.json"), "utf8"));
  const paid = [];
  for (const [p, ops] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(ops)) {
      if (op && typeof op === "object" && op.responses?.["402"]) paid.push({ p, method, op });
    }
  }
  assert.equal(paid.length, 59);
  for (const h of HIDDEN) assert.equal(spec.paths[h], undefined, h + " must stay hidden");

  const check = async (p, method, u) => {
    const r = await fetch(base + u, { method: method.toUpperCase() });
    await r.arrayBuffer();
    assert.equal(r.status, 402, u);
    const h = r.headers.get("payment-required");
    assert.ok(h, u + " payment-required header");
    const ch = JSON.parse(Buffer.from(h, "base64").toString("utf8"));
    const d = ch.resource?.description;
    assert.equal(typeof d, "string", p);
    assert.ok(d.length > 0, p + " description is empty");
    assert.ok(d.length <= LIMIT, `${p}: resource.description is ${d.length} characters (limit ${LIMIT}; CDP rejects over 500)`);
    return d;
  };

  for (const { p, method, op } of paid) {
    const q = new URLSearchParams();
    for (const par of op.parameters || []) {
      if (par.in !== "query" || !par.required) continue;
      const v = par.example ?? par.schema?.example ?? par.schema?.default ?? par.schema?.enum?.[0];
      if (v !== undefined) q.set(par.name, String(v));
    }
    const d = await check(p, method, p + (q.size ? "?" + q.toString() : ""));
    assert.equal(op.description, d, p + " OpenAPI description");
    assert.equal(snapshot.paths[p]?.[method]?.description, d, p + " MCP snapshot description");
  }
  for (const p of HIDDEN) await check(p, "get", p);
  assert.equal((await (await fetch(base + "/stats")).json()).since_start.paid_calls, 0);
});
