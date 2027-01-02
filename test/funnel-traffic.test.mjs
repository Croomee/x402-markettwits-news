import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTrafficAnalytics, normalizeUserAgent, normalizeReferer } from "../funnel-traffic.mjs";
import { createPaidAnalytics } from "../paid-analytics.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function req(ip, ua, extra = {}) {
  return { ip, headers: { ...(ua === undefined ? {} : { "user-agent": ua }), ...extra }, socket: { remoteAddress: ip } };
}
function add(a, r, route = "/news/latest", payment = false, query = false) {
  a.record({ route, identity: a.describe(r), payment, query });
}

test("traffic: user agents and referers are normalized and truncated", () => {
  assert.equal(normalizeUserAgent("  Axios/1.7.2   custom "), "axios/* custom");
  assert.equal(normalizeUserAgent("python-httpx/0.28.1"), "python-httpx/*");
  assert.equal(normalizeUserAgent(undefined), "(none)");
  assert.equal(normalizeUserAgent("x".repeat(200)).length, 80);
  assert.equal(normalizeUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"), "browser/chrome (windows)");
  assert.match(normalizeUserAgent("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"), /^googlebot/);
  assert.equal(normalizeReferer("https://user:secret@x402scan.com/server/abc?token=secret#x"), "x402scan.com");
  assert.equal(normalizeReferer(undefined), "(none)");
  assert.ok(!normalizeUserAgent("scanner 192.0.2.10 2001:db8::1 me@example.com").includes("192.0.2.10"));
  assert.ok(!normalizeUserAgent("scanner 192.0.2.10 2001:db8::1 me@example.com").includes("2001:db8::1"));
});

test("traffic: aggregates routes, payment headers, distinct clients and rolling expiration", () => {
  let t = Date.now();
  const a = createTrafficAnalytics({ now: () => t, onRender: true });
  const first = req("10.0.0.1", "x402scan/1.0", { "cf-connecting-ip": "192.0.2.10", referer: "https://x402scan.com/list?secret=1" });
  add(a, first);
  add(a, req("10.0.0.2", "x402scan/2.0", { "cf-connecting-ip": "192.0.2.10" }), "/crypto/price", false, true);
  add(a, req("10.0.0.3", "langchain/1.0", { "cf-connecting-ip": "192.0.2.11" }), "/crypto/price", true, true);

  const identity = a.describe(first);
  assert.ok(identity.client);
  assert.notEqual(identity.client, "192.0.2.10");
  const other = createTrafficAnalytics({ onRender: true });
  assert.notEqual(other.describe(first).client, identity.client, "salt differs between processes");

  let s = a.stats().since_start;
  assert.equal(s.requests, 3);
  assert.equal(s.with_payment_header, 1);
  assert.equal(s.without_payment_header, 2);
  assert.equal(s.distinct_clients, 2);
  assert.equal(s.top_user_agents[0].user_agent, "x402scan/*");
  assert.equal(s.top_user_agents[0].count, 2);
  assert.equal(s.top_user_agents[0].distinct_routes, 2);
  assert.deepEqual(s.top_routes[0], { route: "/crypto/price", count: 2, with_payment_header: 1, without_payment_header: 1, with_query: 2 });
  assert.deepEqual(s.top_client_request_counts, [2, 1]);
  const json = JSON.stringify(a.stats());
  for (const secret of ["192.0.2.10", "192.0.2.11", identity.client, "secret"]) assert.equal(json.includes(secret), false);

  t += 23 * 3600e3;
  add(a, req("192.0.2.12", "curl/8.0"));
  t += 2 * 3600e3;
  const later = a.stats();
  assert.equal(later.since_start.requests, 4);
  assert.equal(later.last_24h.requests, 1);
  assert.equal(later.last_24h.distinct_clients, 1);
  assert.equal(later.last_24h.with_payment_header, 0);
  assert.deepEqual(later.last_24h.top_user_agents.map((u) => u.user_agent), ["curl/*"]);
});

test("traffic: memory is bounded", () => {
  const a = createTrafficAnalytics({ maxEvents: 250, maxClients: 5, onRender: false });
  for (let i = 0; i < 300; i++) {
    add(a, req("192.0.2." + ((i % 200) + 1), "client-" + i, { referer: "https://ref" + i + ".example.com/" }), "/route-" + i);
  }
  const s = a.stats();
  assert.equal(s.since_start.requests, 300);
  assert.equal(s.since_start.distinct_clients, 5);
  assert.equal(s.since_start.clients_capped, true);
  assert.equal(s.since_start.top_user_agents.length, 100);
  assert.equal(s.since_start.overflow.user_agents, 100);
  assert.equal(s.last_24h.requests, 250);
  assert.equal(s.last_24h.dropped_events, 50);
});

test("traffic: internal MCP attribution stores no raw IP and ignores unknown ids", async () => {
  const a = createTrafficAnalytics({ onRender: true });
  const original = req("10.0.0.1", "Claude-User/1.0", { "cf-connecting-ip": "192.0.2.20" });
  let savedId;
  const f = a.mcpFetch(original, async (_url, options) => {
    savedId = options.headers["x-internal-traffic-id"];
    assert.ok(!JSON.stringify(options).includes("192.0.2.20"));
    const d = a.describe(req("127.0.0.1", "x402-markettwits-remote-mcp", { "x-internal-traffic-id": savedId }));
    assert.equal(d.ua, "claude-user/*");
    assert.equal(d.mcp, true);
    assert.equal(d.client, a.describe(original).client);
  });
  await f("http://127.0.0.1/news/latest", { headers: {} });
  const spoof = a.describe(req("192.0.2.21", "curl/8", { "x-internal-traffic-id": savedId }));
  assert.equal(spoof.ua, "curl/*");
  assert.equal(spoof.mcp, false);
});

test("traffic: existing funnel fields remain and traffic details are not persisted", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "x402-traffic-"));
  try {
    const file = path.join(tmp, "paid.jsonl");
    const p = createPaidAnalytics({ file });
    p.recordFunnel({ route: "/news/latest", event: "challenge" });
    add(p.traffic, req("192.0.2.30", "Glama/1.0"));
    const f = p.stats().last_24h.funnel;
    for (const k of ["challenges", "attempts", "settled", "failed", "conversion", "routes"]) assert.ok(k in f);
    assert.equal(f.challenges, 1);
    assert.equal(f.traffic.requests, 1);
    const disk = fs.readFileSync(file, "utf8");
    assert.ok(!disk.includes("glama") && !disk.includes("192.0.2.30"));
    const restarted = createPaidAnalytics({ file });
    restarted.load();
    assert.equal(restarted.stats().last_24h.funnel.challenges, 1);
    assert.equal(restarted.stats().last_24h.funnel.traffic.requests, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("HTTP: /stats exposes traffic breakdown and remote MCP preserves caller attribution", async (t) => {
  const fac = http.createServer((r, res) => {
    r.resume();
    r.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (r.url.endsWith("/supported")) return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
      if (r.url.endsWith("/verify")) return res.end(JSON.stringify({ isValid: false, invalidReason: "invalid_signature" }));
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  const port = await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "x402-traffic-http-"));
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT, stdio: "ignore",
    env: {
      PATH: process.env.PATH, HOST: "127.0.0.1", PORT: String(port), NEWS_AUTOLOAD: "0", RENDER: "true",
      NEWS_FILE: path.join(tmp, "news.jsonl"), PAID_STATS_FILE: path.join(tmp, "paid.jsonl"),
      PAY_TO_ADDRESS: "0x000000000000000000000000000000000000dEaD", X402_NETWORK: "eip155:8453",
      FACILITATOR_URL: "http://127.0.0.1:" + fac.address().port + "/facilitator",
    },
  });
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
    try { await (await fetch(base + "/health")).text(); ready = true; break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  assert.ok(ready);

  const call = async (url, headers) => {
    const r = await fetch(base + url, { headers });
    await r.text();
    return r.status;
  };
  const getStats = async () => (await fetch(base + "/stats")).json();
  assert.equal(await call("/news/latest", { "user-agent": "x402scan/1.0", "cf-connecting-ip": "192.0.2.1", referer: "https://x402scan.com/a?token=private" }), 402);
  assert.equal(await call("/news/latest?limit=2", { "user-agent": "x402scan/1.1", "cf-connecting-ip": "192.0.2.1" }), 402);
  assert.equal(await call("/preview?path=/news/latest", { "user-agent": "ignored" }), 200);
  assert.equal(await call("/news/latest", { "user-agent": "axios/1.7", "cf-connecting-ip": "192.0.2.2", "payment-signature": Buffer.from("bad").toString("base64") }), 402);
  assert.equal(await call("/news/latest", { "user-agent": "axios/1.7", "cf-connecting-ip": "192.0.2.2", "x-payment": "bad" }), 402);

  const mcp = async (body) => {
    const r = await fetch(base + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": "Claude-User/1.0", "cf-connecting-ip": "192.0.2.3" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
    });
    return r.json();
  };
  const listed = await mcp({ method: "tools/list" });
  const tool = listed.result.tools.find((x) => x.name === "get_news_latest") || listed.result.tools.find((x) => /GET \/news\/latest /.test(x.description));
  assert.ok(tool, "latest news tool exists");
  await mcp({ method: "tools/call", params: { name: tool.name, arguments: {} } });

  let s;
  for (let i = 0; i < 20; i++) {
    s = await getStats();
    if (s.since_start.funnel.traffic.requests >= 5) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const f = s.since_start.funnel;
  assert.equal(f.challenges, 3);
  assert.equal(f.attempts, 2);
  assert.equal(f.traffic.requests, 5);
  assert.equal(f.traffic.with_payment_header, 2);
  assert.equal(f.traffic.without_payment_header, 3);
  assert.equal(f.traffic.distinct_clients, 3);
  assert.deepEqual(f.traffic.top_routes[0], { route: "/news/latest", count: 5, with_payment_header: 2, without_payment_header: 3, with_query: 1 });
  const claude = f.traffic.top_user_agents.find((u) => u.user_agent === "claude-user/*");
  assert.equal(claude.count, 1);
  assert.equal(claude.mcp_requests, 1);
  assert.deepEqual(s.last_24h.funnel.traffic.top_referers, [{ referer: "(none)", count: 4 }, { referer: "x402scan.com", count: 1 }]);
  const serialized = JSON.stringify(s);
  for (const ip of ["192.0.2.1", "192.0.2.2", "192.0.2.3"]) assert.ok(!serialized.includes(ip));
});
