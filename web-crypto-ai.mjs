// Free-API-backed handlers for:
//   GET /search/web?q=       ($0.005) — web search (Bing RSS -> DDG HTML -> Wikipedia fallback)
//   GET /page/text?url=      ($0.006) — main text/markdown extraction with strict SSRF protection
//   GET /crypto/price?symbol=($0.001) — live spot price + 24h change (CoinGecko -> OKX -> Kraken)
//   GET /crypto/whales?token=($0.005) — real large trades / mempool / ERC-20 holder stats (OKX, Mempool.space, Ethplorer)
//   GET /crypto/funding?symbol=($0.003) — perp funding rate, mark price & OI (OKX -> Kraken Futures)
//   GET /ai/summarize?text=  ($0.004) — pure local extractive summarizer (EN + RU, no external LLM)
import dns from "node:dns/promises";
import net from "node:net";
import { UpstreamError, NotFoundError } from "./upstream.mjs";

const UA = "Mozilla/5.0 (compatible; x402-markettwits-news/1.0; +https://x402-markettwits-news.onrender.com)";
const BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Lightweight in-memory TTL cache
const CACHE = new Map();
async function withCache(key, ttlMs, fn) {
  const now = Date.now();
  const hit = CACHE.get(key);
  if (hit && now < hit.exp) return { ...hit.val, cached: true };
  try {
    const val = await fn();
    CACHE.set(key, { val, exp: now + ttlMs });
    if (CACHE.size > 500) {
      const oldest = CACHE.keys().next().value;
      CACHE.delete(oldest);
    }
    return { ...val, cached: false };
  } catch (e) {
    if (hit && !(e instanceof NotFoundError)) return { ...hit.val, cached: true, stale: true };
    throw e;
  }
}

export function clearWebCryptoCache() { CACHE.clear(); }

async function fetchText(url, { timeoutMs = 10000, headers = {}, maxBytes = 1024 * 1024 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: ac.signal, redirect: "follow" });
    const buf = await readLimited(res, maxBytes);
    return { status: res.status, ok: res.ok, url: res.url, contentType: res.headers.get("content-type") || "", text: buf.toString("utf8") };
  } catch (e) {
    if (e.name === "AbortError") throw new UpstreamError(url, "timeout");
    throw e instanceof UpstreamError ? e : new UpstreamError(url, e.message);
  } finally {
    clearTimeout(timer);
  }
}

async function readLimited(res, maxBytes) {
  if (!res.body) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.length;
    if (total > maxBytes) {
      chunks.push(b.subarray(0, b.length - (total - maxBytes)));
      break;
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

function decodeEntities(s) {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ""; } })
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch { return ""; } });
}

function stripTags(s) {
  return decodeEntities(String(s || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function parseIntRange(raw, def, min, max, name) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return { value: def };
  const s = String(raw).trim();
  if (!/^-?\d+$/.test(s)) return { error: `${name} must be an integer between ${min} and ${max}` };
  const n = parseInt(s, 10);
  if (n < min || n > max) return { error: `${name} must be between ${min} and ${max}` };
  return { value: n };
}

// ============================================================================
// 1. GET /search/web?q=&limit=
// ============================================================================
export function searchWebInputError(q) {
  const query = typeof q.q === "string" ? q.q.trim() : "";
  if (!query || query.length > 200) return "q is required (1-200 characters)";
  const lim = parseIntRange(q.limit, 5, 1, 10, "limit");
  if (lim.error) return lim.error;
  return null;
}

export function parseBingRss(xml, limit = 5) {
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = re.exec(xml)) !== null && items.length < limit) {
    const block = m[1];
    const get = (tag) => {
      const tm = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
      return tm ? decodeEntities(tm[1]).trim() : "";
    };
    const title = stripTags(get("title"));
    const url = get("link");
    const snippet = stripTags(get("description"));
    const published = get("pubDate") || null;
    if (title && /^https?:\/\//i.test(url)) {
      items.push({ title, url, snippet, ...(published ? { published } : {}) });
    }
  }
  return items;
}

export function parseDdgHtml(html, limit = 5) {
  const items = [];
  const blocks = html.split(/class="result\s+results_links/i).slice(1);
  for (const b of blocks) {
    if (items.length >= limit) break;
    const a = b.match(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    let url = decodeEntities(a[1]);
    const uddg = url.match(/[?&]uddg=([^&]+)/);
    if (uddg) { try { url = decodeURIComponent(uddg[1]); } catch {} }
    if (!/^https?:\/\//i.test(url)) continue;
    const title = stripTags(a[2]);
    const sn = b.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i);
    const snippet = sn ? stripTags(sn[1]) : "";
    if (title) items.push({ title, url, snippet });
  }
  return items;
}

export async function webSearchData(q, { fetcher = fetchText } = {}) {
  const query = String(q.q).trim();
  const limit = parseIntRange(q.limit, 5, 1, 10, "limit").value;
  const cacheKey = `web:${query.toLowerCase()}:${limit}`;
  return withCache(cacheKey, 5 * 60_000, async () => {
    const errors = [];
    // Primary: Bing RSS
    try {
      const r = await fetcher(`https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss`, { timeoutMs: 8000 });
      if (r.ok) {
        const results = parseBingRss(r.text, limit);
        if (results.length > 0) {
          return { query, count: results.length, results, source: "Bing Search RSS (bing.com)", fetched_at: new Date().toISOString() };
        }
      } else { errors.push(`bing HTTP ${r.status}`); }
    } catch (e) { errors.push(`bing: ${e.detail || e.message}`); }

    // Fallback 1: DuckDuckGo HTML
    try {
      const r = await fetcher(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, { timeoutMs: 8000, headers: { "User-Agent": BROWSER_UA } });
      if (r.ok) {
        const results = parseDdgHtml(r.text, limit);
        if (results.length > 0) {
          return { query, count: results.length, results, source: "DuckDuckGo HTML (html.duckduckgo.com)", fetched_at: new Date().toISOString() };
        }
      } else { errors.push(`ddg HTTP ${r.status}`); }
    } catch (e) { errors.push(`ddg: ${e.detail || e.message}`); }

    // Fallback 2: Wikipedia Search API
    try {
      const r = await fetcher(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=${limit}&format=json`, { timeoutMs: 8000 });
      if (r.ok) {
        const j = JSON.parse(r.text);
        const hits = (j?.query?.search || []).slice(0, limit).map((h) => ({
          title: h.title,
          url: `https://en.wikipedia.org/wiki/${encodeURIComponent(String(h.title).replace(/ /g, "_"))}`,
          snippet: stripTags(h.snippet),
        }));
        return { query, count: hits.length, results: hits, source: "Wikipedia Search API (en.wikipedia.org, fallback)", fetched_at: new Date().toISOString() };
      }
      errors.push(`wikipedia HTTP ${r.status}`);
    } catch (e) { errors.push(`wikipedia: ${e.detail || e.message}`); }

    throw new UpstreamError("web-search", errors.join("; ") || "all search upstreams failed");
  });
}

// ============================================================================
// 2. GET /page/text?url=&max_chars=  (with strict SSRF protection)
// ============================================================================
const BLOCKED_HOSTS = new Set(["localhost", "localhost.localdomain", "metadata.google.internal", "metadata", "instance-data"]);

export function isPrivateOrReservedIp(ip) {
  const clean = String(ip || "").trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "").split("%")[0];
  const ver = net.isIP(clean);
  if (ver === 4) {
    const parts = clean.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b, c] = parts;
    if (a === 0) return true;                            // 0.0.0.0/8
    if (a === 10) return true;                           // 10.0.0.0/8 RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true;   // 100.64.0.0/10 CGNAT
    if (a === 127) return true;                          // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true;             // 169.254.0.0/16 link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;    // 172.16.0.0/12 RFC1918
    if (a === 192 && b === 0 && c === 0) return true;    // 192.0.0.0/24 IETF protocol
    if (a === 192 && b === 0 && c === 2) return true;    // 192.0.2.0/24 TEST-NET-1
    if (a === 192 && b === 168) return true;             // 192.168.0.0/16 RFC1918
    if (a === 198 && (b === 18 || b === 19)) return true;// 198.18.0.0/15 benchmark
    if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true;  // 203.0.113.0/24 TEST-NET-3
    if (a >= 224) return true;                           // multicast & reserved (224.0.0.0/4, 240.0.0.0/4, 255.255.255.255)
    return false;
  }
  if (ver === 6) {
    // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1 or ::ffff:7f00:1
    const v4Mapped = clean.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (v4Mapped) return isPrivateOrReservedIp(v4Mapped[1]);
    const v4MappedHex = clean.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (v4MappedHex) {
      const hi = parseInt(v4MappedHex[1], 16), lo = parseInt(v4MappedHex[2], 16);
      return isPrivateOrReservedIp(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
    }
    if (clean === "::" || clean === "::1" || clean === "0:0:0:0:0:0:0:1" || clean === "0:0:0:0:0:0:0:0") return true;
    const firstHextet = parseInt(clean.split(":")[0] || "0", 16);
    if (clean.startsWith("fc") || clean.startsWith("fd")) return true; // fc00::/7 ULA
    if ((firstHextet & 0xffc0) === 0xfe80) return true;                // fe80::/10 link-local
    if ((firstHextet & 0xffc0) === 0xfec0) return true;                // fec0::/10 deprecated site-local
    if (clean.startsWith("ff")) return true;                           // ff00::/8 multicast
    if (clean.startsWith("100::")) return true;                        // discard prefix
    if (clean.startsWith("2001:db8:")) return true;                    // documentation
    return false;
  }
  return true;
}

export function validatePublicUrlSyntax(rawUrl) {
  const s = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!s || s.length > 2048) return { error: "url is required (valid http/https URL, max 2048 chars)" };
  let u;
  try { u = new URL(s); } catch { return { error: "url must be a valid http or https URL" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { error: "url scheme must be http or https" };
  }
  if (u.username || u.password) return { error: "url must not contain credentials" };
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return { error: "url must include a valid hostname" };
  if (BLOCKED_HOSTS.has(host) || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) {
    return { error: "url host is not allowed (private or local address)" };
  }
  const bareHost = host.replace(/^\[/, "").replace(/\]$/, "");
  if (net.isIP(bareHost)) {
    if (isPrivateOrReservedIp(bareHost)) return { error: "url points to a private, loopback, or reserved IP address" };
  } else if (!host.includes(".")) {
    return { error: "url hostname must be a public domain name" };
  }
  return { url: u };
}

export function pageTextInputError(q) {
  const v = validatePublicUrlSyntax(q.url);
  if (v.error) return v.error;
  const mc = parseIntRange(q.max_chars, 15000, 200, 50000, "max_chars");
  if (mc.error) return mc.error;
  return null;
}

async function assertPublicHostDns(hostname, lookupFn = dns.lookup) {
  const bare = hostname.replace(/^\[/, "").replace(/\]$/, "");
  if (net.isIP(bare)) {
    if (isPrivateOrReservedIp(bare)) throw new Error("blocked private or reserved IP address");
    return [bare];
  }
  let addrs;
  try {
    addrs = await lookupFn(bare, { all: true, verbatim: true });
  } catch (e) {
    throw new UpstreamError(hostname, `DNS resolution failed: ${e.code || e.message}`);
  }
  if (!addrs || !addrs.length) throw new UpstreamError(hostname, "DNS returned no addresses");
  for (const a of addrs) {
    if (isPrivateOrReservedIp(a.address)) {
      throw new Error(`host resolves to blocked private/reserved IP (${a.address})`);
    }
  }
  return addrs.map((a) => a.address);
}

export function htmlToMarkdown(html) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripTags(titleMatch[1]) : null;
  const descMatch = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i)
    || html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i);
  const description = descMatch ? decodeEntities(descMatch[1]).trim() : null;

  // Prefer <article> or <main> if substantial, otherwise <body>
  let body = html;
  const mainMatch = html.match(/<main[^>]*>([\s\S]*?)<\/main>/i) || html.match(/<article[^>]*>([\s\S]*?)<\/article>/i);
  if (mainMatch && stripTags(mainMatch[1]).length >= 200) {
    body = mainMatch[1];
  } else {
    const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch) body = bodyMatch[1];
  }

  let s = body
    .replace(/<!--([\s\S]*?)-->/g, "")
    .replace(/<(script|style|noscript|svg|iframe|template|canvas|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, (_, t) => `\n\n# ${stripTags(t)}\n\n`)
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, (_, t) => `\n\n## ${stripTags(t)}\n\n`)
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, (_, t) => `\n\n### ${stripTags(t)}\n\n`)
    .replace(/<h[4-6][^>]*>([\s\S]*?)<\/h[4-6]>/gi, (_, t) => `\n\n#### ${stripTags(t)}\n\n`)
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, t) => { const x = stripTags(t); return x ? `\n- ${x}` : ""; })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|tr|blockquote|pre)>/gi, "\n\n")
    .replace(/<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => {
      const t = stripTags(text);
      return t && t !== href ? `[${t}](${href})` : t || href;
    })
    .replace(/<[^>]+>/g, " ");

  s = decodeEntities(s)
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, description, markdown: s };
}

export async function pageTextData(q, { lookupFn = dns.lookup, fetchFn = fetch } = {}) {
  const v = validatePublicUrlSyntax(q.url);
  if (v.error) throw Object.assign(new Error(v.error), { statusCode: 400 });
  const maxChars = parseIntRange(q.max_chars, 15000, 200, 50000, "max_chars").value;
  const cacheKey = `page:${v.url.href}:${maxChars}`;

  return withCache(cacheKey, 10 * 60_000, async () => {
    const MAX_REDIRECTS = 5;
    const MAX_BYTES = 2 * 1024 * 1024; // 2 MB cap
    let currentUrl = v.url;
    let res = null;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const syn = validatePublicUrlSyntax(currentUrl.href);
      if (syn.error) throw Object.assign(new Error(syn.error), { statusCode: 400 });
      try {
        await assertPublicHostDns(currentUrl.hostname, lookupFn);
      } catch (e) {
        if (e instanceof UpstreamError) throw e;
        throw Object.assign(new Error(e.message), { statusCode: 400 });
      }

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 12_000);
      try {
        res = await fetchFn(currentUrl.href, {
          method: "GET",
          redirect: "manual",
          signal: ac.signal,
          headers: { "User-Agent": BROWSER_UA, Accept: "text/html,application/xhtml+xml,text/plain,text/markdown,application/json;q=0.8,*/*;q=0.1" },
        });
      } catch (e) {
        throw new UpstreamError(currentUrl.href, e.name === "AbortError" ? "timeout (12s)" : e.message);
      } finally {
        clearTimeout(timer);
      }

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) throw new UpstreamError(currentUrl.href, `HTTP ${res.status} without Location`);
        if (hop === MAX_REDIRECTS) throw new UpstreamError(currentUrl.href, "too many redirects");
        try { currentUrl = new URL(loc, currentUrl); } catch { throw new UpstreamError(currentUrl.href, "invalid redirect Location"); }
        continue;
      }
      break;
    }

    if (res.status === 404) throw new NotFoundError(currentUrl.href, "page not found (HTTP 404)");
    if (!res.ok) throw new UpstreamError(currentUrl.href, `HTTP ${res.status}`);

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    const isTextual = !contentType || /text\/|html|xhtml|xml|json|markdown/.test(contentType);
    if (!isTextual) {
      throw Object.assign(new Error(`unsupported content-type: ${contentType.split(";")[0]}`), { statusCode: 400 });
    }

    const buf = await readLimited(res, MAX_BYTES);
    const raw = buf.toString("utf8");
    const isHtml = contentType.includes("html") || /<!doctype\s+html|<html\b/i.test(raw.slice(0, 500));

    let title = null, description = null, text = "";
    if (isHtml) {
      const parsed = htmlToMarkdown(raw);
      title = parsed.title;
      description = parsed.description;
      text = parsed.markdown;
    } else {
      text = raw.trim();
    }

    const fullChars = text.length;
    const truncated = fullChars > maxChars;
    const outText = truncated ? text.slice(0, maxChars).trimEnd() + "…" : text;
    const wordCount = outText ? outText.split(/\s+/).filter(Boolean).length : 0;

    return {
      url: v.url.href,
      final_url: currentUrl.href,
      title,
      description,
      content_type: contentType.split(";")[0] || "text/plain",
      text: outText,
      word_count: wordCount,
      char_count: outText.length,
      full_char_count: fullChars,
      truncated,
      fetched_at: new Date().toISOString(),
    };
  });
}

// ============================================================================
// 3. GET /crypto/price?symbol=&currency=
// ============================================================================
const COINGECKO_IDS = {
  BTC: "bitcoin", BITCOIN: "bitcoin", XBT: "bitcoin",
  ETH: "ethereum", ETHEREUM: "ethereum",
  SOL: "solana", SOLANA: "solana",
  USDT: "tether", USDC: "usd-coin", DAI: "dai",
  BNB: "binancecoin", XRP: "ripple", ADA: "cardano",
  DOGE: "dogecoin", TRX: "tron", TON: "the-open-network",
  AVAX: "avalanche-2", SHIB: "shiba-inu", DOT: "polkadot",
  LINK: "chainlink", BCH: "bitcoin-cash", LTC: "litecoin",
  UNI: "uniswap", NEAR: "near", SUI: "sui", APT: "aptos",
  PEPE: "pepe", ARB: "arbitrum", OP: "optimism",
  MATIC: "matic-network", POL: "matic-network", ATOM: "cosmos",
  XLM: "stellar", XMR: "monero", FIL: "filecoin",
  HBAR: "hedera-hashgraph", ICP: "internet-computer", VET: "vechain",
  AAVE: "aave", MKR: "maker", LDO: "lido-dao", CRV: "curve-dao-token",
  INJ: "injective-protocol", RUNE: "thorchain", FET: "fetch-ai",
  RENDER: "render-token", WIF: "dogwifcoin", BONK: "bonk",
  FLOKI: "floki", ENA: "ethena", ONDO: "ondo-finance",
  TAO: "bittensor", STX: "blockstack", SEI: "sei-network",
  TIA: "celestia", JUP: "jupiter-exchange-solana", PYTH: "pyth-network",
  WLD: "worldcoin-wld", AERO: "aerodrome-finance", BASE: "ethereum",
};
const VALID_CURRENCIES = new Set(["usd", "eur", "rub", "gbp", "btc", "eth"]);

export function cryptoPriceInputError(q) {
  const sym = typeof q.symbol === "string" ? q.symbol.trim() : "";
  if (!sym || !/^[A-Za-z0-9-]{1,32}$/.test(sym)) {
    return "symbol is required (1-32 alphanumeric chars, e.g. BTC, ETH, SOL, DOGE)";
  }
  if (q.currency !== undefined && String(q.currency).trim() !== "") {
    const cur = String(q.currency).trim().toLowerCase();
    if (!VALID_CURRENCIES.has(cur)) return `currency must be one of: ${[...VALID_CURRENCIES].join(", ")}`;
  }
  return null;
}

export async function cryptoPriceData(q, { fetcher = fetchText } = {}) {
  const rawSym = String(q.symbol).trim();
  const symUpper = rawSym.toUpperCase();
  const currency = (q.currency ? String(q.currency).trim().toLowerCase() : "usd") || "usd";
  const cacheKey = `cprice:${symUpper}:${currency}`;

  return withCache(cacheKey, 30_000, async () => {
    const errors = [];
    const cgId = COINGECKO_IDS[symUpper] || rawSym.toLowerCase();

    // Primary: CoinGecko free API
    try {
      const url = `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(cgId)}&vs_currencies=${currency}&include_24hr_change=true&include_24hr_vol=true&include_market_cap=true&include_last_updated_at=true`;
      const r = await fetcher(url, { timeoutMs: 8000 });
      if (r.ok) {
        const j = JSON.parse(r.text);
        const row = j[cgId];
        if (row && row[currency] !== undefined) {
          return {
            symbol: symUpper,
            coingecko_id: cgId,
            currency: currency.toUpperCase(),
            price: Number(row[currency]),
            change_24h_pct: row[`${currency}_24h_change`] != null ? Number(row[`${currency}_24h_change`].toFixed(4)) : null,
            volume_24h: row[`${currency}_24h_vol`] != null ? Number(row[`${currency}_24h_vol`].toFixed(2)) : null,
            market_cap: row[`${currency}_market_cap`] != null ? Number(row[`${currency}_market_cap`].toFixed(2)) : null,
            source: "CoinGecko (api.coingecko.com)",
            fetched_at: new Date().toISOString(),
          };
        }
      } else {
        errors.push(`coingecko HTTP ${r.status}`);
      }
    } catch (e) { errors.push(`coingecko: ${e.detail || e.message}`); }

    // Fallback 1: OKX public spot ticker (for USD/USDT)
    if (currency === "usd") {
      const okxSym = symUpper === "BITCOIN" || symUpper === "XBT" ? "BTC" : symUpper === "ETHEREUM" ? "ETH" : symUpper === "SOLANA" ? "SOL" : symUpper;
      try {
        const r = await fetcher(`https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(okxSym)}-USDT`, { timeoutMs: 8000 });
        if (r.ok) {
          const j = JSON.parse(r.text);
          const d = j?.data?.[0];
          if (d && d.last) {
            const last = Number(d.last);
            const open = Number(d.open24h);
            const changePct = open > 0 ? Number((((last - open) / open) * 100).toFixed(4)) : null;
            return {
              symbol: okxSym,
              coingecko_id: COINGECKO_IDS[okxSym] || null,
              currency: "USD",
              price: last,
              change_24h_pct: changePct,
              high_24h: d.high24h ? Number(d.high24h) : null,
              low_24h: d.low24h ? Number(d.low24h) : null,
              volume_24h: d.volCcy24h ? Number(Number(d.volCcy24h).toFixed(2)) : null,
              market_cap: null,
              source: "OKX Spot API (okx.com, USDT pair)",
              fetched_at: new Date().toISOString(),
            };
          }
          if (j?.code === "51001") errors.push("okx instrument not found");
        } else { errors.push(`okx HTTP ${r.status}`); }
      } catch (e) { errors.push(`okx: ${e.detail || e.message}`); }

      // Fallback 2: Kraken public spot ticker
      try {
        const kPair = okxSym === "BTC" ? "XBTUSD" : `${okxSym}USD`;
        const r = await fetcher(`https://api.kraken.com/0/public/Ticker?pair=${encodeURIComponent(kPair)}`, { timeoutMs: 8000 });
        if (r.ok) {
          const j = JSON.parse(r.text);
          const firstKey = j?.result && Object.keys(j.result)[0];
          if (firstKey) {
            const d = j.result[firstKey];
            const last = Number(d.c?.[0]);
            const open = Number(d.o);
            const volBase = Number(d.v?.[1] || 0);
            const changePct = open > 0 ? Number((((last - open) / open) * 100).toFixed(4)) : null;
            return {
              symbol: okxSym,
              coingecko_id: COINGECKO_IDS[okxSym] || null,
              currency: "USD",
              price: last,
              change_24h_pct: changePct,
              high_24h: d.h?.[1] ? Number(d.h[1]) : null,
              low_24h: d.l?.[1] ? Number(d.l[1]) : null,
              volume_24h: Number((volBase * last).toFixed(2)),
              market_cap: null,
              source: "Kraken Spot API (api.kraken.com)",
              fetched_at: new Date().toISOString(),
            };
          }
        } else { errors.push(`kraken HTTP ${r.status}`); }
      } catch (e) { errors.push(`kraken: ${e.detail || e.message}`); }
    }

    if (errors.every((e) => e.includes("not found")) || errors.length === 0) {
      throw new NotFoundError(symUpper, `symbol '${symUpper}' not found`);
    }
    throw new UpstreamError("crypto-price", errors.join("; "));
  });
}

// ============================================================================
// 4. GET /crypto/whales?token=&limit=
// ============================================================================
const ERC20_BY_SYMBOL = {
  USDT: "0xdac17f958d2ee523a2206206994597c13d831ec7",
  USDC: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  LINK: "0x514910771af9ca656af840dff83e8264ecf986ca",
  UNI: "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984",
  AAVE: "0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9",
  PEPE: "0x6982508145454ce325ddbe47a25d4ec3d2311933",
  SHIB: "0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce",
  LDO: "0x5a98fcbea516cf06857215779fd812ca3bef1b32",
  ARB: "0xb50721bcf8d664c30412cfbc6cf7a15145234ad1",
  WBTC: "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599",
  DAI: "0x6b175474e89094c44da98b954eedeac495271d0f",
  MKR: "0x9f8f72aa9304c8b593d555f12ef6589cc3a579a2",
  ENA: "0x57e114b691db790c35207b2e685d4a43181e6061",
  ONDO: "0xfaba6f8e4a5e8ab82f62fe7c39859fa577269be3",
};

export function cryptoWhalesInputError(q) {
  const tok = typeof q.token === "string" ? q.token.trim() : "";
  if (!tok || (!/^0x[a-fA-F0-9]{40}$/.test(tok) && !/^[A-Za-z0-9-]{1,20}$/.test(tok))) {
    return "token is required (symbol like BTC, ETH, SOL, PEPE or ERC-20 address 0x...)";
  }
  const lim = parseIntRange(q.limit, 10, 1, 20, "limit");
  if (lim.error) return lim.error;
  return null;
}

export async function cryptoWhalesData(q, { fetcher = fetchText } = {}) {
  const rawToken = String(q.token).trim();
  const limit = parseIntRange(q.limit, 10, 1, 20, "limit").value;
  const isAddress = /^0x[a-fA-F0-9]{40}$/.test(rawToken);
  const cacheKey = `whales:${rawToken.toLowerCase()}:${limit}`;

  return withCache(cacheKey, 30_000, async () => {
    const sources = [];
    const errors = [];
    let symbol = isAddress ? null : rawToken.toUpperCase();
    if (symbol === "BITCOIN" || symbol === "XBT") symbol = "BTC";
    if (symbol === "ETHEREUM") symbol = "ETH";
    if (symbol === "SOLANA") symbol = "SOL";

    const erc20Addr = isAddress ? rawToken.toLowerCase() : ERC20_BY_SYMBOL[symbol] || null;
    let tokenOnchain = null;

    // 1. ERC-20 on-chain stats via Ethplorer free API (when address or known ERC-20 symbol)
    if (erc20Addr) {
      try {
        const r = await fetcher(`https://api.ethplorer.io/getTokenInfo/${erc20Addr}?apiKey=freekey`, { timeoutMs: 8000 });
        if (r.ok) {
          const j = JSON.parse(r.text);
          if (!j.error && j.address) {
            if (!symbol && j.symbol) symbol = String(j.symbol).toUpperCase();
            tokenOnchain = {
              chain: "ethereum",
              address: j.address,
              name: j.name || null,
              symbol: j.symbol || symbol,
              holders_count: j.holdersCount ?? null,
              transfers_count: j.transfersCount ?? null,
              txs_count: j.txsCount ?? null,
              price_usd: j.price && typeof j.price === "object" ? Number(j.price.rate) : null,
              market_cap_usd: j.price && typeof j.price === "object" && j.price.marketCapUsd ? Number(j.price.marketCapUsd.toFixed(2)) : null,
              volume_24h_usd: j.price && typeof j.price === "object" && j.price.volume24h ? Number(j.price.volume24h.toFixed(2)) : null,
            };
            sources.push("Ethplorer (api.ethplorer.io)");
          } else if (isAddress && j.error?.code === 150) {
            throw new NotFoundError(rawToken, `ERC-20 contract '${rawToken}' not found`);
          }
        } else { errors.push(`ethplorer HTTP ${r.status}`); }
      } catch (e) {
        if (e instanceof NotFoundError) throw e;
        errors.push(`ethplorer: ${e.detail || e.message}`);
      }
    }

    // 2. Recent large exchange trades (OKX live spot trades, up to 500 trades)
    let largeTrades = [];
    let whaleFlow = null;
    if (symbol && symbol !== "USDT") {
      try {
        const r = await fetcher(`https://www.okx.com/api/v5/market/trades?instId=${encodeURIComponent(symbol)}-USDT&limit=500`, { timeoutMs: 8000 });
        if (r.ok) {
          const j = JSON.parse(r.text);
          const rows = Array.isArray(j?.data) ? j.data : [];
          if (rows.length > 0) {
            let buyUsd = 0, sellUsd = 0;
            const enriched = rows.map((t) => {
              const px = Number(t.px), sz = Number(t.sz), usd = px * sz;
              if (t.side === "buy") buyUsd += usd; else sellUsd += usd;
              return {
                trade_id: t.tradeId,
                side: t.side,
                price: px,
                size: sz,
                usd_value: Number(usd.toFixed(2)),
                timestamp: new Date(Number(t.ts)).toISOString(),
              };
            });
            enriched.sort((a, b) => b.usd_value - a.usd_value);
            largeTrades = enriched.slice(0, limit);
            const totalUsd = buyUsd + sellUsd;
            whaleFlow = {
              sampled_trades: rows.length,
              total_volume_usd: Number(totalUsd.toFixed(2)),
              buy_volume_usd: Number(buyUsd.toFixed(2)),
              sell_volume_usd: Number(sellUsd.toFixed(2)),
              net_flow_usd: Number((buyUsd - sellUsd).toFixed(2)),
              buy_share_pct: totalUsd > 0 ? Number(((buyUsd / totalUsd) * 100).toFixed(2)) : null,
              largest_trade_usd: largeTrades[0]?.usd_value ?? 0,
            };
            sources.push(`OKX Spot Trades (okx.com, ${symbol}-USDT)`);
          }
        } else { errors.push(`okx trades HTTP ${r.status}`); }
      } catch (e) { errors.push(`okx trades: ${e.detail || e.message}`); }
    }

    // 3. For BTC: also include recent largest unconfirmed on-chain mempool transactions from mempool.space
    let mempoolTxs = null;
    if (symbol === "BTC") {
      try {
        const r = await fetcher("https://mempool.space/api/mempool/recent", { timeoutMs: 8000 });
        if (r.ok) {
          const rows = JSON.parse(r.text);
          if (Array.isArray(rows)) {
            const refPrice = largeTrades[0]?.price || null;
            mempoolTxs = rows
              .map((tx) => {
                const btc = Number((tx.value / 1e8).toFixed(6));
                return {
                  txid: tx.txid,
                  btc_value: btc,
                  ...(refPrice ? { est_usd_value: Number((btc * refPrice).toFixed(2)) } : {}),
                  fee_sats: tx.fee,
                  vsize: tx.vsize,
                };
              })
              .sort((a, b) => b.btc_value - a.btc_value)
              .slice(0, limit);
            sources.push("Mempool.space (mempool.space/api/mempool/recent)");
          }
        }
      } catch (e) { errors.push(`mempool: ${e.detail || e.message}`); }
    }

    if (!tokenOnchain && largeTrades.length === 0 && !mempoolTxs) {
      if (!isAddress && !ERC20_BY_SYMBOL[symbol]) {
        throw new NotFoundError(rawToken, `no whale/trade data found for token '${rawToken}'`);
      }
      throw new UpstreamError("crypto-whales", errors.join("; ") || "no public whale data available");
    }

    const parts = [];
    if (largeTrades.length) parts.push(`top ${largeTrades.length} largest recent spot trades on OKX (${symbol}-USDT)`);
    if (mempoolTxs) parts.push(`largest recent unconfirmed BTC mempool transactions`);
    if (tokenOnchain) parts.push(`Ethereum ERC-20 holder/transfer counts from Ethplorer`);

    return {
      token: rawToken,
      symbol: symbol || null,
      data_type: [largeTrades.length ? "large_spot_trades" : null, mempoolTxs ? "btc_mempool_txs" : null, tokenOnchain ? "erc20_onchain_stats" : null].filter(Boolean).join("+"),
      note: `Real public market/on-chain data: ${parts.join("; ")}.`,
      whale_flow: whaleFlow,
      large_trades: largeTrades,
      ...(mempoolTxs ? { mempool_txs: mempoolTxs } : {}),
      ...(tokenOnchain ? { onchain_token_info: tokenOnchain } : {}),
      sources,
      fetched_at: new Date().toISOString(),
    };
  });
}

// ============================================================================
// 5. GET /crypto/funding?symbol=
// ============================================================================
export function cryptoFundingInputError(q) {
  const sym = typeof q.symbol === "string" ? q.symbol.trim() : "";
  if (!sym || !/^[A-Za-z0-9]{1,15}$/.test(sym)) {
    return "symbol is required (1-15 alphanumeric chars, e.g. BTC, ETH, SOL, DOGE)";
  }
  return null;
}

export async function cryptoFundingData(q, { fetcher = fetchText } = {}) {
  let sym = String(q.symbol).trim().toUpperCase();
  if (sym === "BITCOIN" || sym === "XBT") sym = "BTC";
  if (sym === "ETHEREUM") sym = "ETH";
  if (sym === "SOLANA") sym = "SOL";
  const cacheKey = `funding:${sym}`;

  return withCache(cacheKey, 60_000, async () => {
    const errors = [];
    const instId = `${sym}-USDT-SWAP`;

    // Primary: OKX Perpetual Swap (funding-rate + mark-price + open-interest)
    try {
      const [frRes, mpRes, oiRes] = await Promise.all([
        fetcher(`https://www.okx.com/api/v5/public/funding-rate?instId=${encodeURIComponent(instId)}`, { timeoutMs: 8000 }),
        fetcher(`https://www.okx.com/api/v5/public/mark-price?instType=SWAP&instId=${encodeURIComponent(instId)}`, { timeoutMs: 8000 }).catch(() => null),
        fetcher(`https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId=${encodeURIComponent(instId)}`, { timeoutMs: 8000 }).catch(() => null),
      ]);
      if (frRes.ok) {
        const fj = JSON.parse(frRes.text);
        const fd = fj?.data?.[0];
        if (fd && fd.fundingRate !== undefined) {
          const rate = Number(fd.fundingRate);
          const nextRate = fd.nextFundingRate ? Number(fd.nextFundingRate) : null;
          const mp = mpRes?.ok ? JSON.parse(mpRes.text)?.data?.[0] : null;
          const oi = oiRes?.ok ? JSON.parse(oiRes.text)?.data?.[0] : null;
          return {
            symbol: sym,
            exchange: "OKX",
            instrument: instId,
            funding_rate: rate,
            funding_rate_pct: Number((rate * 100).toFixed(6)),
            annualized_rate_pct: Number((rate * 3 * 365 * 100).toFixed(2)),
            funding_interval_hours: 8,
            next_funding_rate: nextRate,
            next_funding_time: fd.fundingTime ? new Date(Number(fd.fundingTime)).toISOString() : null,
            mark_price: mp?.markPx ? Number(mp.markPx) : null,
            open_interest_usd: oi?.oiUsd ? Number(Number(oi.oiUsd).toFixed(2)) : null,
            open_interest_base: oi?.oiCcy ? Number(Number(oi.oiCcy).toFixed(4)) : null,
            source: "OKX Public Derivatives API (okx.com)",
            fetched_at: new Date().toISOString(),
          };
        }
        if (fj?.code === "51001") errors.push("okx swap not found");
      } else { errors.push(`okx HTTP ${frRes.status}`); }
    } catch (e) { errors.push(`okx: ${e.detail || e.message}`); }

    // Fallback: Kraken Futures public tickers
    try {
      const r = await fetcher("https://futures.kraken.com/derivatives/api/v3/tickers", { timeoutMs: 8000 });
      if (r.ok) {
        const j = JSON.parse(r.text);
        const kSym = sym === "BTC" ? "XBT" : sym;
        const match = (j?.tickers || []).find((t) => t.symbol === `PF_${kSym}USD` || t.symbol === `PI_${kSym}USD`);
        if (match && match.fundingRate !== undefined) {
          const rate = Number(match.fundingRate);
          return {
            symbol: sym,
            exchange: "Kraken Futures",
            instrument: match.symbol,
            funding_rate: rate,
            funding_rate_pct: Number((rate * 100).toFixed(6)),
            annualized_rate_pct: Number((rate * 24 * 365 * 100).toFixed(2)),
            funding_interval_hours: 1,
            next_funding_rate: match.fundingRatePrediction != null ? Number(match.fundingRatePrediction) : null,
            next_funding_time: null,
            mark_price: match.markPrice != null ? Number(match.markPrice) : null,
            open_interest_usd: match.openInterest != null && match.markPrice != null ? Number((Number(match.openInterest) * Number(match.markPrice)).toFixed(2)) : null,
            open_interest_base: match.openInterest != null ? Number(match.openInterest) : null,
            source: "Kraken Futures API (futures.kraken.com)",
            fetched_at: new Date().toISOString(),
          };
        }
        errors.push("kraken futures instrument not found");
      } else { errors.push(`kraken futures HTTP ${r.status}`); }
    } catch (e) { errors.push(`kraken futures: ${e.detail || e.message}`); }

    if (errors.every((e) => e.includes("not found"))) {
      throw new NotFoundError(sym, `perpetual swap for '${sym}' not found on OKX or Kraken Futures`);
    }
    throw new UpstreamError("crypto-funding", errors.join("; "));
  });
}

// ============================================================================
// 6. GET /ai/summarize?text=&sentences=  (pure local extractive summarizer)
// ============================================================================
const STOPWORDS = new Set([
  // English
  "a","an","and","are","as","at","be","been","being","by","for","from","has","have","had","he","her","his",
  "i","in","is","it","its","may","more","most","no","not","of","on","or","our","out","over","she","so","some",
  "such","than","that","the","their","them","then","there","these","they","this","to","up","was","we","were",
  "what","when","where","which","who","will","with","would","you","your","can","could","should","into","about",
  "after","before","between","both","but","during","each","few","if","just","like","many","much","must","new",
  "now","only","other","own","same","still","through","under","very","while","also","because","been","did","do",
  "does","done","get","got","how","made","make","one","two","said","say","says","see","use","used","using",
  // Russian
  "и","в","во","не","что","он","на","я","с","со","как","а","то","все","она","так","его","но","да","ты","к",
  "у","же","вы","за","бы","по","только","ее","мне","было","вот","от","меня","еще","нет","о","из","ему","теперь",
  "когда","даже","ну","вдруг","ли","если","уже","или","ни","быть","был","него","до","вас","нибудь","опять","уж",
  "вам","ведь","там","потом","себя","ничего","ей","может","они","тут","где","есть","надо","ней","для","мы","тебя",
  "их","чем","была","сам","чтоб","без","будто","чего","раз","тоже","себе","под","будет","ж","тогда","кто","этот",
  "того","потому","этого","какой","совсем","ним","здесь","этом","один","почти","мой","тем","чтобы","нее","сейчас",
  "были","куда","зачем","всех","никогда","можно","при","наконец","два","об","другой","хоть","после","над","больше",
  "тот","через","эти","нас","про","всего","них","какая","много","разве","три","эту","моя","впрочем","хорошо","свою",
  "этой","перед","иногда","лучше","чуть","том","нельзя","такой","им","более","всегда","конечно","всю","между","это",
]);

export function summarizeInputError(q) {
  const text = typeof q.text === "string" ? q.text.trim() : "";
  if (text.length < 20 || text.length > 50000) {
    return "text is required (20-50000 characters)";
  }
  const sent = parseIntRange(q.sentences, 3, 1, 10, "sentences");
  if (sent.error) return sent.error;
  return null;
}

export function splitSentences(text) {
  const cleaned = String(text || "").replace(/\r\n/g, "\n").trim();
  const paras = cleaned.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const out = [];
  for (const p of paras) {
    // Protect common abbreviations and decimal numbers before splitting
    const protectedText = p
      .replace(/\b(Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|Inc|Ltd|Corp|Co|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec|U\.S|U\.K|E\.U)\./gi, "$1<DOT>")
      .replace(/(\d)\.(\d)/g, "$1<DOT>$2");
    const parts = protectedText.split(/(?<=[.!?…])\s+/);
    for (const part of parts) {
      const restored = part.replace(/<DOT>/g, ".").replace(/\s+/g, " ").trim();
      if (restored) out.push(restored);
    }
  }
  return out;
}

function tokenizeWords(s) {
  const matches = String(s || "").toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || [];
  return matches.filter((w) => !STOPWORDS.has(w) && !/^\d+$/.test(w));
}

export function summarizeLocal(q) {
  const text = String(q.text).trim();
  const maxSentences = parseIntRange(q.sentences, 3, 1, 10, "sentences").value;
  const sentences = splitSentences(text);

  const freq = new Map();
  const sentTokens = sentences.map((s) => {
    const toks = tokenizeWords(s);
    for (const t of toks) freq.set(t, (freq.get(t) || 0) + 1);
    return toks;
  });

  const maxFreq = Math.max(1, ...freq.values());
  const keywords = [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([word]) => word);

  const scored = sentences.map((s, idx) => {
    const toks = sentTokens[idx];
    if (!toks.length) return { idx, s, score: 0 };
    const unique = new Set(toks);
    let tfSum = 0;
    for (const w of unique) tfSum += (freq.get(w) || 0) / maxFreq;
    // Normalize by sqrt(token count) so very long run-on sentences don't dominate unfairly
    const baseScore = tfSum / Math.sqrt(toks.length);
    // Slight lead-position bias (first sentence +20%, second +10%)
    const posBoost = idx === 0 ? 1.2 : idx === 1 ? 1.1 : 1.0;
    // Penalize ultra-short fragments (< 4 words)
    const lenFactor = toks.length < 4 ? 0.6 : 1.0;
    return { idx, s, score: baseScore * posBoost * lenFactor };
  });

  const k = Math.min(maxSentences, sentences.length);
  const chosen = scored
    .slice()
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .sort((a, b) => a.idx - b.idx)
    .map((x) => x.s);

  const summary = chosen.join(" ");
  return {
    summary,
    sentences: chosen,
    keywords,
    original_sentences: sentences.length,
    returned_sentences: chosen.length,
    original_chars: text.length,
    summary_chars: summary.length,
    compression_ratio: Number((summary.length / text.length).toFixed(3)),
    method: "local_extractive_tf",
  };
}
