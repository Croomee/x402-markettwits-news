import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  clearWebCryptoCache,
  searchWebInputError, parseBingRss, parseDdgHtml, webSearchData,
  isPrivateOrReservedIp, validatePublicUrlSyntax, pageTextInputError, htmlToMarkdown, pageTextData,
  cryptoPriceInputError, cryptoPriceData,
  cryptoWhalesInputError, cryptoWhalesData,
  cryptoFundingInputError, cryptoFundingData,
  summarizeInputError, summarizeLocal,
} from "../web-crypto-ai.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("SSRF IP & URL syntax checks block loopback, RFC1918, link-local, metadata, IPv6 private, non-http", () => {
  const blockedIps = [
    "127.0.0.1", "127.255.0.1", "0.0.0.0", "10.0.0.1", "172.16.0.1", "172.31.255.255",
    "192.168.1.1", "169.254.169.254", "100.64.0.1", "198.18.0.1", "224.0.0.1",
    "::1", "::", "fc00::1", "fd12::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254",
  ];
  for (const ip of blockedIps) {
    assert.equal(isPrivateOrReservedIp(ip), true, `expected blocked: ${ip}`);
  }
  for (const ip of ["93.184.216.34", "1.1.1.1", "8.8.8.8", "2606:2800:220:1:248:1893:25c8:1946"]) {
    assert.equal(isPrivateOrReservedIp(ip), false, `expected public: ${ip}`);
  }

  const badUrls = [
    "", "not-a-url", "file:///etc/passwd", "ftp://example.com/a", "javascript:alert(1)",
    "http://localhost/admin", "http://sub.localhost:8080/", "http://foo.local/",
    "http://metadata.google.internal/computeMetadata/v1/", "http://127.0.0.1:4021/health",
    "http://169.254.169.254/latest/meta-data/", "http://10.0.0.1/", "http://192.168.0.1/",
    "http://[::1]/", "http://user:pass@example.com/", "http://intranet/",
  ];
  for (const u of badUrls) {
    assert.ok(validatePublicUrlSyntax(u).error, `expected rejected URL: ${u}`);
  }
  assert.equal(validatePublicUrlSyntax("https://example.com/path?a=1").error, undefined);
});

test("pageTextData blocks DNS resolving to private IP and blocks redirects to metadata IP", async () => {
  clearWebCryptoCache();
  await assert.rejects(
    () => pageTextData(
      { url: "https://rebind.example.com/secret" },
      { lookupFn: async () => [{ address: "127.0.0.1", family: 4 }] }
    ),
    (e) => e.statusCode === 400 && /blocked private\/reserved IP/.test(e.message)
  );

  // Redirect from public host -> 169.254.169.254 must be blocked before fetching metadata
  let fetchCalls = 0;
  await assert.rejects(
    () => pageTextData(
      { url: "https://public.example.com/redir" },
      {
        lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchFn: async () => {
          fetchCalls++;
          return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
        },
      }
    ),
    (e) => e.statusCode === 400 && /private, loopback, or reserved IP/.test(e.message)
  );
  assert.equal(fetchCalls, 1);

  // Happy path HTML extraction
  const res = await pageTextData(
    { url: "https://good.example.com/post", max_chars: "500" },
    {
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchFn: async () => new Response(
        `<html><head><title>Test Post</title><meta name="description" content="Summary line"></head><body><script>evil()</script><main><h1>Hello World</h1><p>First paragraph with <a href="https://x.com">a link</a>.</p></main></body></html>`,
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
      ),
    }
  );
  assert.equal(res.title, "Test Post");
  assert.equal(res.description, "Summary line");
  assert.match(res.text, /# Hello World/);
  assert.match(res.text, /\[a link\]\(https:\/\/x\.com\)/);
  assert.doesNotMatch(res.text, /evil/);
});

test("search/web parses Bing RSS, DDG HTML, and falls back to Wikipedia", async () => {
  clearWebCryptoCache();
  assert.ok(searchWebInputError({ q: "" }));
  assert.ok(searchWebInputError({ q: "btc", limit: "0" }));
  assert.equal(searchWebInputError({ q: "btc", limit: "5" }), null);

  const rss = `<rss><channel><item><title>BTC &amp; ETH</title><link>https://example.com/1</link><description>Crypto &lt;b&gt;news&lt;/b&gt;</description></item></channel></rss>`;
  const parsed = parseBingRss(rss, 5);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].title, "BTC & ETH");
  assert.equal(parsed[0].url, "https://example.com/1");

  const ddg = `<div class="result results_links"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fdoc">Doc Title</a><a class="result__snippet">Short snippet</a></div>`;
  const ddgParsed = parseDdgHtml(ddg, 5);
  assert.equal(ddgParsed.length, 1);
  assert.equal(ddgParsed[0].url, "https://example.org/doc");

  // Fallback chain: Bing fails -> DDG fails -> Wikipedia succeeds
  const out = await webSearchData({ q: "ethereum", limit: "2" }, {
    fetcher: async (url) => {
      if (url.includes("wikipedia.org")) {
        return { ok: true, status: 200, text: JSON.stringify({ query: { search: [{ title: "Ethereum", snippet: "Smart <span>contract</span> platform" }] } }) };
      }
      return { ok: false, status: 503, text: "" };
    },
  });
  assert.equal(out.count, 1);
  assert.match(out.source, /Wikipedia/);
  assert.equal(out.results[0].title, "Ethereum");
});

test("crypto/price falls back from CoinGecko 429 to OKX spot ticker", async () => {
  clearWebCryptoCache();
  assert.ok(cryptoPriceInputError({ symbol: "" }));
  assert.ok(cryptoPriceInputError({ symbol: "BTC", currency: "invalid" }));
  assert.equal(cryptoPriceInputError({ symbol: "BTC", currency: "usd" }), null);

  const out = await cryptoPriceData({ symbol: "BTC" }, {
    fetcher: async (url) => {
      if (url.includes("coingecko.com")) return { ok: false, status: 429, text: "{}" };
      if (url.includes("okx.com")) {
        return { ok: true, status: 200, text: JSON.stringify({ code: "0", data: [{ last: "50000", open24h: "48000", high24h: "51000", low24h: "47500", volCcy24h: "123456789" }] }) };
      }
      return { ok: false, status: 500, text: "" };
    },
  });
  assert.equal(out.symbol, "BTC");
  assert.equal(out.price, 50000);
  assert.equal(out.change_24h_pct, 4.1667);
  assert.match(out.source, /OKX/);
});

test("crypto/whales returns real large trades + BTC mempool txs without mocking", async () => {
  clearWebCryptoCache();
  assert.ok(cryptoWhalesInputError({ token: "" }));
  assert.ok(cryptoWhalesInputError({ token: "BTC", limit: "50" }));
  assert.equal(cryptoWhalesInputError({ token: "BTC", limit: "5" }), null);

  const out = await cryptoWhalesData({ token: "BTC", limit: "2" }, {
    fetcher: async (url) => {
      if (url.includes("okx.com")) {
        return { ok: true, status: 200, text: JSON.stringify({ code: "0", data: [
          { tradeId: "1", px: "50000", sz: "2", side: "buy", ts: "1797782662000" },
          { tradeId: "2", px: "50000", sz: "0.5", side: "sell", ts: "1797782661000" },
        ] }) };
      }
      if (url.includes("mempool.space")) {
        return { ok: true, status: 200, text: JSON.stringify([{ txid: "abc", value: 150000000, fee: 500, vsize: 220 }]) };
      }
      return { ok: false, status: 404, text: "" };
    },
  });
  assert.equal(out.large_trades.length, 2);
  assert.equal(out.large_trades[0].usd_value, 100000);
  assert.equal(out.whale_flow.buy_volume_usd, 100000);
  assert.equal(out.whale_flow.sell_volume_usd, 25000);
  assert.equal(out.mempool_txs.length, 1);
  assert.equal(out.mempool_txs[0].btc_value, 1.5);
});

test("crypto/funding returns OKX funding rate & falls back to Kraken Futures", async () => {
  clearWebCryptoCache();
  assert.ok(cryptoFundingInputError({ symbol: "" }));
  assert.equal(cryptoFundingInputError({ symbol: "ETH" }), null);

  const out = await cryptoFundingData({ symbol: "ETH" }, {
    fetcher: async (url) => {
      if (url.includes("okx.com")) return { ok: false, status: 503, text: "" };
      if (url.includes("futures.kraken.com")) {
        return { ok: true, status: 200, text: JSON.stringify({ tickers: [{ symbol: "PF_ETHUSD", fundingRate: 0.0001, markPrice: 3000, openInterest: 5000 }] }) };
      }
      return { ok: false, status: 500, text: "" };
    },
  });
  assert.equal(out.exchange, "Kraken Futures");
  assert.equal(out.funding_rate, 0.0001);
  assert.equal(out.mark_price, 3000);
  assert.equal(out.open_interest_usd, 15000000);
});

test("ai/summarize performs deterministic local extractive summary in EN and RU", () => {
  assert.ok(summarizeInputError({ text: "too short" }));
  assert.ok(summarizeInputError({ text: "This sentence is long enough to pass validation.", sentences: "0" }));
  assert.equal(summarizeInputError({ text: "This sentence is long enough to pass validation.", sentences: "2" }), null);

  const en = summarizeLocal({
    text: "Bitcoin spot ETFs attracted record institutional inflows this week. Pension funds and asset managers increased crypto allocations significantly. Meanwhile, regional weather forecasts remained mild across Europe. Analysts expect sustained institutional Bitcoin ETF demand through the quarter.",
    sentences: "2",
  });
  assert.equal(en.returned_sentences, 2);
  assert.equal(en.original_sentences, 4);
  assert.equal(en.method, "local_extractive_tf");
  assert.ok(en.keywords.includes("bitcoin") || en.keywords.includes("institutional"));
  assert.ok(en.summary_chars < en.original_chars);

  const ru = summarizeLocal({
    text: "Центральный банк сохранил ключевую ставку на прежнем уровне на заседании в пятницу. Инфляционные ожидания населения и бизнеса остаются повышенными. Погода в Москве была солнечной. Регулятор отметил, что решение по ключевой ставке будет зависеть от динамики инфляции.",
    sentences: "2",
  });
  assert.equal(ru.returned_sentences, 2);
  assert.ok(ru.summary.length > 30);
});

test("DEV_MODE=1 server serves 200 OK for /ai/summarize and 400 on bad input", async (t) => {
  const port = 40000 + Math.floor(Math.random() * 20000);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "x402-dev-"));
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOST: "127.0.0.1", PORT: String(port), DEV_MODE: "1", NEWS_AUTOLOAD: "0", NEWS_FILE: path.join(tmp, "news.jsonl") },
  });
  t.after(() => child.kill());
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  const rBad = await fetch(`${base}/page/text?url=http://169.254.169.254/latest/meta-data/`);
  assert.equal(rBad.status, 400);

  const rSum = await fetch(`${base}/ai/summarize?sentences=2&text=${encodeURIComponent("Bitcoin ETFs saw massive inflows today. Institutional investors drove volumes higher. Markets closed near highs.")}`);
  assert.equal(rSum.status, 200);
  const body = await rSum.json();
  assert.equal(body.returned_sentences, 2);
  assert.equal(body.method, "local_extractive_tf");
});
