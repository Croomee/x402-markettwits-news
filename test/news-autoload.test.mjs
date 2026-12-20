import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { isAd, guessImportance, protectHashtags, restoreHashtags, translateBatch, translatePosts, createNewsAutoloader } from "../news-autoload.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("ad filter catches sponsored posts but not news mentioning advertising", () => {
  assert.equal(isAd("Стоит почитать и подписаться, ведь это коснется каждого!"), true);
  assert.equal(isAd("принять участие"), true);
  assert.equal(isAd("Список курортов и подробные условия — по ссылке."), true);
  assert.equal(isAd("Реклама. erid: 2Vtzqx"), true);
  assert.equal(isAd("За первое полугодие объем рекламы в VK вырос почти наполовину — Forbes"), false);
  assert.equal(isAd("❗️США - CPI = 0.3%"), false);
});

test("importance heuristic and hashtag protection/mapping", () => {
  assert.equal(guessImportance("❗️🇺🇸#экономика\nСША - CPI"), "high");
  assert.equal(guessImportance("✴️#BTC #крипто\nBitcoin"), "medium");
  const { masked, tags } = protectHashtags("⚠️🇷🇺#акции #россия #SBER\nIMOEX падает");
  assert.deepEqual(tags, ["акции", "россия", "SBER"]);
  assert.doesNotMatch(masked, /#/);
  assert.equal(restoreHashtags("⚠️🇷🇺ZZTAG0ZZ ZZTAG1ZZ ZZTAG2ZZ\nIMOEX falls", tags), "⚠️🇷🇺#stocks #Russia #SBER\nIMOEX falls");
  assert.equal(restoreHashtags("x ZZTAG0ZZ", ["новыйтег"], { "новыйтег": "newtag" }), "x #newtag");
});

test("translateBatch parses dict-chrome-ex arrays and falls back to gtx", async () => {
  const ok = await translateBatch(["привет", "мир"], { fetchFn: async () => new Response(JSON.stringify([["hello", "ru"], "world"]), { status: 200 }) });
  assert.deepEqual(ok, ["hello", "world"]);
  const fb = await translateBatch(["привет"], { fetchFn: async (url) => url.includes("clients5")
    ? new Response("limited", { status: 429 })
    : new Response(JSON.stringify([[["hello", "привет"]]]), { status: 200 }) });
  assert.deepEqual(fb, ["hello"]);
  await assert.rejects(() => translateBatch(["привет"], { fetchFn: async () => new Response("x", { status: 500 }) }), /translation failed/);
});

test("translatePosts restores English hashtags from the archive map", async () => {
  const out = await translatePosts(["🛢#нефть #иран\nЦены на нефть растут"], { fetchFn: async (url, opts) => {
    const qs = new URLSearchParams(opts.body);
    return new Response(JSON.stringify(qs.getAll("q").map((q) => [q.replace("Цены на нефть растут", "Oil prices are rising"), "ru"])), { status: 200 });
  } });
  assert.equal(out[0], "🛢#oil #Iran\nOil prices are rising");
});

function fakePages() {
  const mk = (id, text) => ({ id, channel: "markettwits", date: new Date(Date.UTC(2026, 11, 20, 10, 0, id % 60)).toISOString(), text });
  return {
    null: { before: 100, messages: [mk(100, "Первый пост"), mk(101, "❗️Второй пост"), mk(102, ""), mk(103, "Реклама курса. принять участие")] },
    100: { before: null, messages: [mk(98, "Старый пост"), mk(99, "English only post")] },
  };
}

test("autoloader backfill adds translated items, skips ads/empty, dedupes, survives failures", async () => {
  const pages = fakePages();
  const store = new Map();
  store.set(99, { id: 99 });
  const added = [];
  const loader = createNewsAutoloader({
    env: {}, log: () => {},
    addItems: (list) => { let n = 0; for (const it of list) if (!store.has(it.id)) { store.set(it.id, it); added.push(it); n++; } return n; },
    hasId: (id) => store.has(id), count: () => store.size,
    deps: {
      fetchPage: async (_ch, before) => pages[String(before)],
      translatePosts: async (texts) => texts.map((t) => "EN:" + t),
    },
  });
  await loader.run({ backfill: true });
  assert.deepEqual(added.map((a) => a.id).sort((a, b) => a - b), [98, 100, 101]);
  assert.equal(added.find((a) => a.id === 101).importance, "high");
  assert.equal(added.find((a) => a.id === 98).text_en, "EN:Старый пост");
  assert.equal(added.find((a) => a.id === 98).source_url, "https://t.me/markettwits/98");
  assert.equal(loader.status().backfill_done, true);

  // refresh with a failing Telegram fetch: no throw, error recorded
  const bad = createNewsAutoloader({ env: {}, log: () => {}, addItems: () => 0, hasId: () => false, count: () => 0,
    deps: { fetchPage: async () => { throw new Error("t.me down"); }, translatePosts: async (t) => t } });
  await bad.run({ backfill: false });
  assert.match(bad.status().last_error, /t.me down/);

  // translation failure: items stay pending, nothing stored untranslated
  const st2 = new Map();
  const tf = createNewsAutoloader({ env: {}, log: () => {}, addItems: (l) => { l.forEach((x) => st2.set(x.id, x)); return l.length; },
    hasId: (id) => st2.has(id), count: () => st2.size,
    deps: { fetchPage: async (_c, b) => pages[String(b)], translatePosts: async () => { throw new Error("translate failed: 429"); } } });
  await tf.run({ backfill: true });
  assert.equal(st2.size, 1, "only the English-only post is stored");
  assert.ok(st2.has(99));
  assert.equal(tf.status().pending_translation, 3);
});

test("NEWS_AUTOLOAD=0 disables the loader", () => {
  const l = createNewsAutoloader({ env: { NEWS_AUTOLOAD: "0" }, log: () => {}, addItems: () => 0, hasId: () => false, count: () => 0 });
  assert.equal(l.status().enabled, false);
});

test("server: autoload merges with POST /ingest, dedupes by id, respects the 500 cap", async (t) => {
  const pages = fakePages();
  void pages;
  const port = 40000 + Math.floor(Math.random() * 20000);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "x402-autoload-"));
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOST: "127.0.0.1", PORT: String(port), DEV_MODE: "1", INGEST_TOKEN: "t0k", NEWS_AUTOLOAD: "0", NEWS_FILE: path.join(tmp, "news.jsonl") },
  });
  t.after(() => child.kill());
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${base}/health`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }
  const h0 = await (await fetch(`${base}/health`)).json();
  assert.equal(h0.autoload.enabled, false);
  const items = Array.from({ length: 520 }, (_, i) => ({ id: 1000 + i, published_at: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(), importance: "medium", text_en: "item " + i }));
  const r = await fetch(`${base}/ingest`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer t0k" }, body: JSON.stringify(items) });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.added, 520);
  assert.equal(j.total, 500);
  const dup = await (await fetch(`${base}/ingest`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer t0k" }, body: JSON.stringify(items.slice(-5)) })).json();
  assert.equal(dup.duplicates, 5);
  const h = await (await fetch(`${base}/health`)).json();
  assert.equal(h.items, 500);
  assert.equal(h.newest_id, 1519);
});
