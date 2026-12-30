// Free agent recipes: served without payment, and documented prices and totals match the paid API.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("recipes are free in paid mode and document current prices", async (t) => {
  const calls = { verify: 0, settle: 0 };
  const fac = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url.endsWith("/supported")) return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
      if (req.url.endsWith("/verify")) calls.verify++;
      if (req.url.endsWith("/settle")) calls.settle++;
      res.statusCode = 500;
      res.end("{}");
    });
  });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "x402-recipes-"));
  const child = spawn(process.execPath, ["server.mjs"], { cwd: ROOT, stdio: "ignore",
    env: { PATH: process.env.PATH, HOST: "127.0.0.1", PORT: String(port), NEWS_AUTOLOAD: "0", NEWS_FILE: path.join(tmp, "news.jsonl"),
      PAID_STATS_FILE: path.join(tmp, "paid-calls.jsonl"), PAY_TO_ADDRESS: "0x000000000000000000000000000000000000dEaD",
      X402_NETWORK: "eip155:8453", FACILITATOR_URL: "http://127.0.0.1:" + fac.address().port + "/facilitator" } });
  t.after(() => { child.kill(); fac.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const base = "http://127.0.0.1:" + port;
  let started = false;
  for (let i = 0; i < 80; i++) {
    try { await fetch(base + "/health"); started = true; break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  assert.ok(started, "server started");

  const doc = fs.readFileSync(path.join(ROOT, "docs", "recipes.md"), "utf8");
  const res = await fetch(base + "/recipes");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^text\/markdown;\s*charset=utf-8/i);
  assert.equal(res.headers.get("payment-required"), null);
  assert.equal(await res.text(), doc);
  assert.deepEqual(calls, { verify: 0, settle: 0 });
  assert.equal((await fetch(base + "/market/brief")).status, 402, "paid routes still require payment");

  const spec = await (await fetch(base + "/openapi.json")).json();
  const paid = Object.fromEntries(Object.entries(spec.paths).filter(([, v]) => v.get?.["x-payment-info"]));
  assert.equal(spec.paths["/recipes"], undefined);
  const agents = await (await fetch(base + "/agents.json")).json();
  assert.equal(agents.endpoints.some((e) => e.path === "/recipes"), false);
  assert.ok(agents.free_endpoints.some((e) => e.path === "/recipes"));
  assert.equal(agents.recipes.url, "https://x402-markettwits-news.onrender.com/recipes");
  assert.ok((await (await fetch(base + "/llms.txt")).text()).includes("## Recipes"));
  assert.ok(fs.readFileSync(path.join(ROOT, "README.md"), "utf8").includes("docs/recipes.md"));

  const usd = (s) => Math.round(Number(s.replace(/[^0-9.]/g, "")) * 1e6);
  const sections = doc.split(/^## /m).filter((s) => /^\d+\. /.test(s));
  assert.ok(sections.length >= 6 && sections.length <= 10);
  const summary = doc.split("\n").filter((l) => /^\| \[\d+\./.test(l)).map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));
  assert.equal(summary.length, sections.length);

  for (const [i, section] of sections.entries()) {
    let daily = 0, count = 0;
    for (const m of section.matchAll(/^\| \x60GET (\/[^ ?\x60]+)(\?[^\x60]*)?\x60 \| (\$[\d.]+) \| (?:up to )?(\d+) \|/gm)) {
      const route = m[1];
      assert.ok(paid[route], route + " is a paid route");
      const price = usd(paid[route].get["x-payment-info"].price.amount);
      assert.equal(usd(m[3]), price, route + " documented price");
      const params = new Set((paid[route].get.parameters || []).map((p) => p.name));
      for (const key of new URLSearchParams((m[2] || "").slice(1)).keys()) assert.ok(params.has(key), route + " parameter " + key);
      daily += price * Number(m[4]);
      count += Number(m[4]);
    }
    assert.ok(daily > 0, section.split("\n")[0]);
    const cost = section.match(/\*\*Cost:\*\* .*?\*\*(?:up to )?(\$[\d.]+)\/day\*\*; .*?\*\*(?:up to )?(\$[\d.]+)\/month\*\*/);
    assert.ok(cost, "cost calculation in " + section.split("\n")[0]);
    assert.equal(usd(cost[1]), daily, section.split("\n")[0] + " daily");
    assert.equal(usd(cost[2]), daily * 30, section.split("\n")[0] + " monthly");
    assert.equal(Number(summary[i][1].replace("up to ", "")), count);
    assert.equal(usd(summary[i][2]), daily);
    assert.equal(usd(summary[i][3]), daily * 30);

    const preview = section.match(/\]\(https:\/\/x402-markettwits-news\.onrender\.com\/preview\?path=(\/[^)\s]+)\)/);
    assert.ok(preview, "preview link");
    const p = await fetch(base + "/preview?path=" + preview[1]);
    assert.equal(p.status, 200, preview[1]);
    assert.equal((await p.json()).preview, true);
  }
});
