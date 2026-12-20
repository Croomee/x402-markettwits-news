// Server-side MarketTwits loader: refills the news store from the public web preview
// https://t.me/s/markettwits on startup (backfill) and on a timer (new posts), translating Russian posts to English.
//
// The old loader was an agent routine on the box that translated posts itself and pushed them via POST /ingest.
// That routine stopped on 2026-11-28, and Render's free plan wipes data/news.jsonl on every restart/redeploy,
// so the store stayed empty. This module makes the server refill itself.
//
// Translation: free Google Translate endpoint (clients5.google.com, client=dict-chrome-ex; batched, no key),
// with translate.googleapis.com (client=gtx) as a fallback. Machine translation: lower quality than the old
// hand/LLM translations. Cyrillic hashtags are mapped to the English hashtags used in the archive.
//
// Env:
//   NEWS_AUTOLOAD=0                 disable (default: enabled)
//   NEWS_AUTOLOAD_INTERVAL_SEC=300  refresh interval (min 60)
//   NEWS_AUTOLOAD_TARGET=300        items to backfill on startup (max 500)
//   NEWS_AUTOLOAD_CHANNEL=markettwits
import { upstream } from "./upstream.mjs";
import { parseTgPage } from "./tg.mjs";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CYR = /[\u0400-\u04FF]/;

// Russian hashtag -> English hashtag, derived from the archived translated items (same id, RU page vs stored EN).
export const HASHTAG_MAP = {
  "санкции": "sanctions", "крипто": "crypto", "биржи": "exchanges", "россия": "Russia", "беларусь": "Belarus", "европа": "Europe",
  "украина": "Ukraine", "молдавия": "Moldova", "экономика": "economy", "сша": "USA", "отчетность": "earnings", "отчётность": "earnings",
  "трамп": "Trump", "нефть": "oil", "иран": "Iran", "данные": "data", "арктика": "Arctic", "геополитика": "geopolitics", "нато": "NATO",
  "акции": "stocks", "ормуз": "Hormuz", "прогноз": "forecast", "увольнения": "layoffs", "китай": "China", "макро": "macro",
  "казахстан": "Kazakhstan", "ии": "AI", "сп": "Nord_Stream", "газ": "gas", "топливо": "fuel", "торговля": "trade", "рынки": "markets",
  "резервы": "reserves", "серебро": "silver", "чипирование": "chipping", "дкп": "monetarypolicy", "атэс": "APEC", "хак": "hack",
  "правительство": "government", "смп": "NSR", "инфляция": "inflation", "налоги": "taxes", "обзор": "review", "торги": "trading",
  "авто": "auto", "венесуэла": "Venezuela", "франция": "France", "рейтинг": "rating", "календарь": "calendar", "германия": "Germany",
  "выборы": "elections", "золото": "gold", "банки": "banks", "бюджет": "budget", "дивиденды": "dividends", "дивиденд": "dividend",
  "недвижимость": "realestate", "ставки": "rates", "цб": "centralbank", "офз": "OFZ", "рубль": "RUB", "валюта": "fx", "индия": "India",
  "япония": "Japan", "турция": "Turkey", "израиль": "Israel", "великобритания": "UK", "азия": "Asia", "война": "war", "пошлины": "tariffs",
  "регулирование": "regulation", "стейблкоины": "stablecoins", "майнинг": "mining", "аналитика": "analytics", "итоги": "review",
};

// Sponsored posts: explicit ad markers, or promo calls to action (seen on t.me/markettwits: channel promos, bank offers, webinars, courses).
const AD_RE = /(?:^|\s)#(?:реклама|промо|promo|ad)(?=\s|$)|\berid\b|на правах рекламы|рекламодател|партн[её]рский материал|подпис(?:аться|ывайтесь|ывайся)|принять участие|регистрируйтесь|регистрация по ссылке|(?:подробн(?:ее|ости|ые условия)|условия)\s*[—:-]?\s*по ссылке|промокод|розыгрыш/i;

export function isAd(text) { return AD_RE.test(text); }

// Heuristic importance (the old labels were assigned editorially): Telegram "❗️" breaking marker -> high.
export function guessImportance(text) {
  return /❗/.test(text.slice(0, 60)) ? "high" : "medium";
}

// Protect hashtags from translation: Cyrillic ones via HASHTAG_MAP (unknown -> translated separately), others kept as is.
export function protectHashtags(text) {
  const tags = [];
  const masked = text.replace(/#([\p{L}\p{N}_]+)/gu, (_, tag) => { tags.push(tag); return `ZZTAG${tags.length - 1}ZZ`; });
  return { masked, tags };
}
export function restoreHashtags(text, tags, translatedTags = {}) {
  return text.replace(/ZZTAG\s?(\d+)\s?ZZ/gi, (m, n) => {
    const tag = tags[Number(n)];
    if (tag === undefined) return m;
    if (!CYR.test(tag)) return "#" + tag;
    const mapped = HASHTAG_MAP[tag.toLowerCase()] || translatedTags[tag];
    return "#" + (mapped || tag);
  }).replace(/ZZTAG\s?\d+\s?ZZ/gi, "");
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = 12000) {
  return fetch(url, { ...opts, headers: { "User-Agent": UA, ...(opts.headers || {}) }, signal: AbortSignal.timeout(timeoutMs) });
}

// Translate an array of strings RU->EN (order preserved). Throws if all providers fail.
export async function translateBatch(texts, { fetchFn = fetchWithTimeout } = {}) {
  if (!texts.length) return [];
  const errors = [];
  try {
    const params = new URLSearchParams();
    for (const t of texts) params.append("q", t);
    const r = await fetchFn("https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=en", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: params.toString() });
    if (r.ok) {
      const j = await r.json();
      const out = Array.isArray(j) ? j.map((x) => (Array.isArray(x) ? x[0] : x)) : null;
      if (out && out.length === texts.length && out.every((x) => typeof x === "string")) return out;
      errors.push("dict-chrome-ex: unexpected response shape");
    } else errors.push(`dict-chrome-ex: HTTP ${r.status}`);
  } catch (e) { errors.push(`dict-chrome-ex: ${e.message}`); }
  // Fallback: gtx, one request per text (small concurrency)
  try {
    const out = new Array(texts.length);
    let next = 0;
    const worker = async () => {
      while (next < texts.length) {
        const i = next++;
        const r = await fetchFn("https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=" + encodeURIComponent(texts[i]));
        if (!r.ok) throw new Error(`gtx: HTTP ${r.status}`);
        const j = await r.json();
        out[i] = (j?.[0] || []).map((s) => s?.[0] || "").join("");
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return out;
  } catch (e) { errors.push(e.message); }
  throw new Error("translation failed: " + errors.join("; "));
}

export async function translatePosts(texts, opts = {}) {
  const prepared = texts.map((t) => protectHashtags(t));
  // Unknown Cyrillic hashtags: translate the tag word itself (underscores -> spaces)
  const unknown = [...new Set(prepared.flatMap((p) => p.tags.filter((t) => CYR.test(t) && !HASHTAG_MAP[t.toLowerCase()])))];
  const translatedTags = {};
  const inputs = [...prepared.map((p) => p.masked), ...unknown.map((t) => t.replace(/_/g, " "))];
  const out = await translateBatch(inputs, opts);
  unknown.forEach((t, i) => {
    const w = String(out[prepared.length + i] || "").trim().replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_|_$/g, "");
    if (w && !CYR.test(w)) translatedTags[t] = w;
  });
  return prepared.map((p, i) => restoreHashtags(String(out[i] || ""), p.tags, translatedTags).trim());
}

async function fetchPage(channel, before) {
  const url = `https://t.me/s/${channel}${before ? "?before=" + before : ""}`;
  const r = await upstream(url, { label: "t.me", manual: true, timeoutMs: 10000 });
  if (r.status >= 300) throw new Error(`t.me HTTP ${r.status}`);
  return parseTgPage(r.buf.toString("utf8"), channel);
}

export function createNewsAutoloader({ addItems, hasId, count, env = process.env, log = console.log, deps = {} } = {}) {
  const off = /^(0|false|no|off)$/i.test(String(env.NEWS_AUTOLOAD ?? "").trim());
  const channel = String(env.NEWS_AUTOLOAD_CHANNEL || "markettwits").trim();
  const intervalMs = Math.max(60, Number(env.NEWS_AUTOLOAD_INTERVAL_SEC) || 300) * 1000;
  const target = Math.min(500, Math.max(20, Number(env.NEWS_AUTOLOAD_TARGET) || 300));
  const getPage = deps.fetchPage || fetchPage;
  const translate = deps.translatePosts || translatePosts;
  const state = { enabled: !off, channel, running: false, last_run_at: null, last_success_at: null, last_error: null,
    last_added: 0, runs: 0, backfill_done: false, pending_translation: 0 };
  const failed = new Map(); // id -> message (translation failed earlier; retried next run)
  let timer = null;

  async function collect({ backfill }) {
    const pages = [];
    let before = null;
    const maxPages = backfill ? 40 : 3;
    const seen = new Set();
    for (let p = 0; p < maxPages; p++) {
      const page = await getPage(channel, before);
      const msgs = page.messages.filter((m) => m.channel === channel && !seen.has(m.id));
      for (const m of msgs) seen.add(m.id);
      pages.push(...msgs);
      if (!backfill) {
        // refresh: stop when the page is entirely known
        if (msgs.every((m) => hasId(m.id) || !m.text)) break;
      } else if (pages.length >= target + 40) break;
      if (!page.before || (before && page.before >= before)) break;
      before = page.before;
      await sleep(250);
    }
    return pages;
  }

  async function run({ backfill = false } = {}) {
    if (off || state.running) return;
    state.running = true;
    state.runs++;
    state.last_run_at = new Date().toISOString();
    try {
      const msgs = await collect({ backfill });
      const candidates = msgs
        .filter((m) => m.text && m.text.trim() && m.date && !isAd(m.text) && !hasId(m.id))
        .sort((a, b) => b.id - a.id);
      for (const [id, m] of failed) if (!hasId(id) && !candidates.some((c) => c.id === id)) candidates.push(m);
      let added = 0, translatedOk = 0, translateErrors = 0;
      for (let i = 0; i < candidates.length; i += 20) {
        const chunk = candidates.slice(i, i + 20);
        const needTr = chunk.filter((m) => CYR.test(m.text));
        const trMap = new Map();
        if (needTr.length) {
          try {
            const out = await translate(needTr.map((m) => m.text));
            needTr.forEach((m, k) => { if (out[k] && out[k].trim()) trMap.set(m.id, out[k].trim()); });
          } catch (e) {
            translateErrors++;
            state.last_error = String(e.message).slice(0, 200);
          }
        }
        const items = [];
        for (const m of chunk) {
          const text_en = CYR.test(m.text) ? trMap.get(m.id) : m.text.trim();
          if (!text_en) { failed.set(m.id, m); continue; }
          failed.delete(m.id);
          translatedOk++;
          items.push({ id: m.id, source_url: `https://t.me/${channel}/${m.id}`, published_at: m.date,
            importance: guessImportance(m.text), text_en, posted_to_x: false, buffer_post_id: null });
        }
        if (items.length) added += addItems(items);
        await sleep(400);
      }
      // keep failed map bounded
      if (failed.size > 200) for (const id of [...failed.keys()].sort((a, b) => a - b).slice(0, failed.size - 200)) failed.delete(id);
      state.pending_translation = failed.size;
      state.last_added = added;
      if (!translateErrors) { state.last_error = null; state.last_success_at = new Date().toISOString(); }
      if (backfill) state.backfill_done = true;
      log(`[autoload] ${backfill ? "backfill" : "refresh"}: pages_msgs=${msgs.length} candidates=${candidates.length} added=${added} store=${count()} pending=${failed.size}${state.last_error ? " err=" + state.last_error : ""}`);
    } catch (e) {
      state.last_error = String(e.detail || e.message).slice(0, 200);
      log(`[autoload] ${backfill ? "backfill" : "refresh"} failed: ${state.last_error}`);
    } finally {
      state.running = false;
    }
  }

  function start() {
    if (off) { log("[autoload] disabled (NEWS_AUTOLOAD=0)"); return; }
    const loop = async () => {
      await run({ backfill: !state.backfill_done });
      timer = setTimeout(loop, state.backfill_done ? intervalMs : 60_000);
      timer.unref?.();
    };
    timer = setTimeout(loop, 1500);
    timer.unref?.();
    log(`[autoload] enabled channel=${channel} interval=${intervalMs / 1000}s target=${target}`);
  }
  function stop() { if (timer) clearTimeout(timer); }
  return { start, stop, run, status: () => ({ ...state }) };
}
