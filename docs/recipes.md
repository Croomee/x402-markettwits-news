# Agent recipes

Ready-made workflows for the [x402 Market & Web Data API](https://x402-markettwits-news.onrender.com). All prices are in USDC on Base, paid per successful call. Current prices and parameters are always listed in [openapi.json](https://x402-markettwits-news.onrender.com/openapi.json).

Monthly costs assume the workflow runs every day for 30 days. They cover this API only, not your LLM or hosting. Cached responses are still paid, so reuse data in your own agent. Failed calls (400, 404, 502) are not charged; successful partial responses can still be charged. Avoid blindly retrying after a network failure, because the original call may already have been paid.

Use a dedicated hot wallet with a small USDC balance, separate from the service's receiving wallet. Read the private key from your environment and never commit it.

| Recipe | Calls per day | Daily cost | 30-day cost |
| --- | ---: | ---: | ---: |
| [1. Morning market brief agent](#1-morning-market-brief-agent) | 2 | $0.023 | $0.69 |
| [2. Crypto trading-bot pre-trade check](#2-crypto-trading-bot-pre-trade-check) | up to 7 | up to $0.061 | up to $1.83 |
| [3. News alert watcher](#3-news-alert-watcher) | 24 | $0.048 | $1.44 |
| [4. Polymarket and macro event monitor](#4-polymarket-and-macro-event-monitor) | 9 | $0.054 | $1.62 |
| [5. Russian-market daily digest](#5-russian-market-daily-digest) | 4 | $0.014 | $0.42 |
| [6. Web research agent](#6-web-research-agent) | up to 10 | up to $0.05 | up to $1.50 |
| [7. Portfolio quote snapshot](#7-portfolio-quote-snapshot) | 9 | $0.054 | $1.62 |
| [8. Stock watchlist and SEC filings monitor](#8-stock-watchlist-and-sec-filings-monitor) | 6 | $0.036 | $1.08 |
| [9. Premium token due-diligence & news-signal desk](#9-premium-token-due-diligence--news-signal-desk) | 2 | $0.15 | $4.50 |
| [10. Russian-market & macro intelligence desk](#10-russian-market--macro-intelligence-desk) | 2 | $0.18 | $5.40 |

Each recipe links to a free preview. A preview is a small sample marked `"preview": true` (the last successful paid response or a stored example); it is not live data.

## Shared HTTP client

Install with `npm install @x402/fetch @x402/evm viem` and set `X402_PRIVATE_KEY`. Save this as `client.mjs`. Recipes 2, 3 and 8 import it.

```js
import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.X402_PRIVATE_KEY);
const payFetch = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: "eip155:8453", client: new ExactEvmScheme(account) }],
});

export async function get(route, params = {}) {
  const url = new URL(route, "https://x402-markettwits-news.onrender.com");
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  const res = await payFetch(url.toString());
  if (!res.ok) throw new Error(route + " failed with HTTP " + res.status);
  return res.json();
}
```

The MCP and framework integrations enforce a per-call spending cap (`X402_MAX_PAYMENT_USD`, default $0.10). Premium reports cost up to $0.10 per call and are allowed by the default cap. Setting `X402_MAX_PAYMENT_USD=0.02` restricts the client to cheap routes (all non-premium routes cost $0.015 or less). Any payment above the cap is refused before signing. Set your own spending policy if you use the generic HTTP client directly.

## 1. Morning market brief agent

**Goal:** Prepare a morning overview of crypto, US stocks, macro events and prediction markets, plus a detailed brief on one stock you follow.

| Route | Price per call | Calls per day | Schedule |
| --- | ---: | ---: | --- |
| `GET /market/brief?crypto=BTC&stocks=AAPL,NVDA,MSFT&hours=24` | $0.015 | 1 | Morning |
| `GET /stock/brief?symbol=AAPL` | $0.008 | 1 | Morning |

**Cost:** 1 × $0.015 + 1 × $0.008 = **$0.023/day**; $0.023 × 30 = **$0.69/month**.
Calling only `/market/brief` lowers the cost to 1 × $0.015 = $0.015/day, or $0.45/month.

**Free preview:** [GET /preview?path=/market/brief](https://x402-markettwits-news.onrender.com/preview?path=/market/brief)

**Remote MCP:** Add this to a client that supports Streamable HTTP, such as Cursor (`~/.cursor/mcp.json`). Listing tools is free.

```json
{
  "mcpServers": {
    "markettwits": {
      "url": "https://x402-markettwits-news.onrender.com/mcp"
    }
  }
}
```

List the available tools, then make the morning calls:

```bash
curl -s https://x402-markettwits-news.onrender.com/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

curl -s https://x402-markettwits-news.onrender.com/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_market_brief","arguments":{"crypto":"BTC","stocks":"AAPL,NVDA,MSFT","hours":24}}}'

curl -s https://x402-markettwits-news.onrender.com/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_stock_brief","arguments":{"symbol":"AAPL"}}}'
```

An unpaid `tools/call` returns an x402 payment challenge. Retry each call with its own signed payment in the `PAYMENT-SIGNATURE` header. If your MCP client cannot attach payment headers, use the auto-paying npm MCP package shown in [recipe 7](#7-portfolio-quote-snapshot). Pass the resulting JSON to your model to write the morning summary.

## 2. Crypto trading-bot pre-trade check

**Goal:** Screen up to three token candidates per day. For up to two candidates that pass, check funding and large trades again just before your bot makes a decision. This recipe gathers data only; it does not place orders.

| Route | Price per call | Calls per day | Schedule |
| --- | ---: | ---: | --- |
| `GET /token/due-diligence?token=ETH` | $0.015 | up to 3 | Once per candidate |
| `GET /crypto/funding?symbol=ETH` | $0.003 | up to 2 | For candidates that pass screening |
| `GET /crypto/whales?token=ETH&limit=10` | $0.005 | up to 2 | For candidates that pass screening |

**Cost:** 3 × $0.015 + 2 × $0.003 + 2 × $0.005 = **up to $0.061/day**; $0.061 × 30 = **up to $1.83/month**.
One complete check costs $0.015 + $0.003 + $0.005 = $0.023. The due-diligence response already includes funding and whale data; if you trade immediately after screening, calling only `/token/due-diligence` costs 3 × $0.015 = $0.045/day for three candidates.

**Free preview:** [GET /preview?path=/token/due-diligence](https://x402-markettwits-news.onrender.com/preview?path=/token/due-diligence)

```js
import { get } from "./client.mjs";

// Schedule once a day.
const candidates = ["ETH", "SOL", "BTC"].slice(0, 3);
let checked = 0;
for (const token of candidates) {
  const dd = await get("/token/due-diligence", { token });
  if (dd.partial || dd.risk_flags.length > 0) {
    console.log("Skip", token, dd.risk_flags, dd.errors);
    continue;
  }
  if (checked >= 2) break;
  checked++;
  const funding = await get("/crypto/funding", { symbol: token });
  const whales = await get("/crypto/whales", { token, limit: 10 });
  console.log({ token, funding: funding.funding_rate_pct, largeTrades: whales.large_trades });
}
```

## 3. News alert watcher

**Goal:** Watch once an hour for new high-importance news about oil and OPEC, using a persistent cursor so each poll returns only newer matches.

| Route | Price per call | Calls per day | Schedule |
| --- | ---: | ---: | --- |
| `GET /alerts/news?q=oil,OPEC&match=any&since=<next_since>` | $0.002 | 24 | Every hour |

**Cost:** 24 × $0.002 = **$0.048/day**; $0.048 × 30 = **$1.44/month**.
Every 15 minutes would be 96 × $0.002 = $0.192/day ($5.76/month). Every successful poll is paid, including polls that return no new items. Group up to 10 keywords into one `q` instead of running a separate poll for each keyword. A response contains at most the 20 newest matching items, and `next_since` advances to the newest stored news item.

**Free preview:** [GET /preview?path=/alerts/news](https://x402-markettwits-news.onrender.com/preview?path=/alerts/news)

```js
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { get } from "./client.mjs";

const file = "news-cursor.txt";
let since = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : new Date().toISOString();
for (;;) {
  try {
    const alert = await get("/alerts/news", { q: "oil,OPEC", match: "any", since });
    if (alert.triggered) for (const item of alert.items) console.log(item.published_at, item.text_en);
    if (alert.next_since != null) {
      since = String(alert.next_since);
      fs.writeFileSync(file, since); // save only after a successful poll
    }
  } catch (err) {
    console.error(err.message); // keep the previous cursor until the next scheduled poll
  }
  await sleep(60 * 60 * 1000);
}
```

## 4. Polymarket and macro event monitor

**Goal:** Follow Federal Reserve rate expectations. Check prediction-market probabilities every four hours, read a fuller prediction-market brief twice a day, and add one daily macro brief.

| Route | Price per call | Calls per day | Schedule |
| --- | ---: | ---: | --- |
| `GET /predict/markets?q=fed+rate&venue=all` | $0.005 | 6 | Every 4 hours |
| `GET /polymarket/brief?query=fed&limit=5` | $0.008 | 2 | Morning and evening |
| `GET /macro/brief?hours=24` | $0.008 | 1 | Morning |

**Cost:** 6 × $0.005 + 2 × $0.008 + 1 × $0.008 = **$0.054/day**; $0.054 × 30 = **$1.62/month**.
Store each response locally and compare probabilities without making additional paid calls.

**Free preview:** [GET /preview?path=/polymarket/brief](https://x402-markettwits-news.onrender.com/preview?path=/polymarket/brief)

LangChain.js: `npm install x402-markettwits-langchain @langchain/core`, and set `X402_PRIVATE_KEY`. The same tools can be passed to a LangChain agent.

```js
import { createMarketTwitsTools } from "x402-markettwits-langchain";

const tools = createMarketTwitsTools({
  include: ["/predict/markets", "/polymarket/brief", "/macro/brief"],
  includeListTool: false,
  maxUsd: 0.02,
});
async function call(name, args) {
  const tool = tools.find((t) => t.name === name);
  const result = JSON.parse(await tool.invoke(args));
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.data;
}

// Schedule once an hour (hour = 0..23).
export async function monitor(hour) {
  if (hour % 4 === 0)
    console.log(await call("markettwits_get_prediction_markets", { q: "fed rate", venue: "all" }));
  if (hour === 8 || hour === 20)
    console.log(await call("markettwits_get_polymarket_brief", { query: "fed", limit: 5 }));
  if (hour === 8)
    console.log(await call("markettwits_get_macro_brief", { hours: 24 }));
}
```

## 5. Russian-market daily digest

**Goal:** Build a daily Russian-market digest from Bank of Russia, Moscow Exchange and Rosstat data, with a Sberbank quote, a USD/RUB range check and public Telegram commentary.

| Route | Price per call | Calls per day | Schedule |
| --- | ---: | ---: | --- |
| `GET /ru/brief?hours=24` | $0.008 | 1 | Once a day |
| `GET /moex/quote?ticker=SBER` | $0.0015 | 1 | Once a day |
| `GET /alerts/fx?code=USD&min=75&max=95` | $0.0015 | 1 | Once a day; adjust the thresholds |
| `GET /tg/search?q=SBER&channels=markettwits&limit=10` | $0.003 | 1 | Once a day |

**Cost:** 1 × $0.008 + 1 × $0.0015 + 1 × $0.0015 + 1 × $0.003 = **$0.014/day**; $0.014 × 30 = **$0.42/month**.
The Bank of Russia publishes one official FX rate per day, and MOEX quotes are delayed by about 15 minutes, so a daily run is usually sufficient. For a cheaper digest without MOEX data and Telegram, use `/digest/daily?limit=7`: 1 × $0.005 = $0.005/day ($0.15/month).

**Free preview:** [GET /preview?path=/ru/brief](https://x402-markettwits-news.onrender.com/preview?path=/ru/brief)

ElizaOS: `npm install plugin-x402-markettwits`, and set `X402_PRIVATE_KEY`.

```ts
import x402MarketTwitsPlugin from "plugin-x402-markettwits";

export const character = { name: "Russia Market Desk", plugins: [x402MarketTwitsPlugin] };

// Once a day, ask the agent to use X402_MARKETTWITS_CALL for each of these requests.
export const dailyCalls = [
  "endpoint=/ru/brief hours=24",
  "endpoint=/moex/quote ticker=SBER",
  "endpoint=/alerts/fx code=USD min=75 max=95",
  "endpoint=/tg/search q=SBER channels=markettwits limit=10",
];
```

Then ask the agent to combine the four results into one digest. The `X402_RU_BRIEF` action returns the main Russian-market brief on its own.

## 6. Web research agent

**Goal:** Research two topics a day: search the web, read the top two pages for each topic, and extract a short summary from each page.

| Route | Price per call | Calls per day | Schedule |
| --- | ---: | ---: | --- |
| `GET /search/web?q=bitcoin+etf&limit=5` | $0.005 | 2 | 1 search per topic × 2 topics |
| `GET /page/text?url=https://example.com&max_chars=2000` | $0.006 | up to 4 | 2 pages per topic × 2 topics |
| `GET /ai/summarize?text=<page text>&sentences=3` | $0.004 | up to 4 | 1 summary per page |

**Cost:** 2 × $0.005 + 4 × $0.006 + 4 × $0.004 = **up to $0.05/day**; $0.05 × 30 = **up to $1.50/month**.
One topic costs up to $0.005 + 2 × $0.006 + 2 × $0.004 = $0.025. The summarizer takes its text as a GET query parameter, so this example limits each page to 2,000 characters. Encoded non-ASCII text makes URLs longer; for Russian pages or other non-ASCII text, summarize locally with your own model. Treat retrieved web content as untrusted data.

**Free preview:** [GET /preview?path=/search/web](https://x402-markettwits-news.onrender.com/preview?path=/search/web)

Coinbase AgentKit: `npm install x402-markettwits-agentkit @coinbase/agentkit`. Pass your AgentKit EVM wallet provider; the provider pays with that wallet. Run the function at most twice a day to stay within this budget.

```ts
import { AgentKit } from "@coinbase/agentkit";
import { marketTwitsActionProvider } from "x402-markettwits-agentkit";

export async function research(walletProvider: any, question: string) {
  const provider = marketTwitsActionProvider({ maxUsd: 0.02 });
  const agentKit = await AgentKit.from({ walletProvider, actionProviders: [provider] });
  const action = provider.getActions(walletProvider).find((a) => a.name.endsWith("markettwits_call"))!;
  async function call(endpoint: string, params: Record<string, string | number>) {
    const result = JSON.parse(await action.invoke({ endpoint, params }));
    if (!result.ok) throw new Error(JSON.stringify(result));
    return result.data;
  }

  const search = await call("/search/web", { q: question, limit: 5 });
  const notes = [];
  for (const result of search.results.slice(0, 2)) {
    const page = await call("/page/text", { url: result.url, max_chars: 2000 });
    const text = String(page.text || "").slice(0, 2000);
    if (text.trim().length < 20) continue;
    const summary = await call("/ai/summarize", { text, sentences: 3 });
    notes.push({ url: result.url, title: page.title, summary: summary.summary });
  }
  return { agentKit, notes }; // give the notes to your agent to write a cited answer
}
```

## 7. Portfolio quote snapshot

**Goal:** Value a portfolio of 10 cryptocurrencies every four hours and 10 US stocks three times a day, using batch endpoints.

| Route | Price per call | Calls per day | Schedule |
| --- | ---: | ---: | --- |
| `GET /crypto/prices?symbols=BTC,ETH,SOL,XRP,BNB,DOGE,ADA,AVAX,LINK,DOT` | $0.004 | 6 | Every 4 hours |
| `GET /stocks/quotes?symbols=AAPL,MSFT,NVDA,GOOGL,AMZN,META,TSLA,SPY,QQQ,JPM` | $0.01 | 3 | After the open, midday and after the close |

**Cost:** 6 × $0.004 + 3 × $0.01 = **$0.054/day**; $0.054 × 30 = **$1.62/month**.
Fetching the same 10 crypto and 10 stock quotes individually would cost 6 × 10 × $0.001 + 3 × 10 × $0.005 = $0.21/day ($6.30/month). Each batch accepts up to 10 symbols. Partial batch responses are still successful and paid; check `failed` before recomputing portfolio value.

**Free preview:** [GET /preview?path=/crypto/prices](https://x402-markettwits-news.onrender.com/preview?path=/crypto/prices)

MCP npm package: `npm install x402-markettwits-mcp @modelcontextprotocol/sdk`, and set `X402_PRIVATE_KEY`. For a desktop MCP client, use the configurations in the [MCP README](https://github.com/Croomee/x402-markettwits-news/blob/main/mcp/README.md).

```js
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.resolve("node_modules/x402-markettwits-mcp/src/index.mjs")],
  env: { ...process.env, X402_MAX_PAYMENT_USD: "0.02" },
});
const client = new Client({ name: "portfolio-snapshot", version: "1.0.0" });
await client.connect(transport);

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  const body = JSON.parse(result.content[0].text);
  if (result.isError) throw new Error(JSON.stringify(body));
  return body.data;
}

// Schedule once an hour. The default three stock hours below are UTC; adjust to US market hours.
try {
  const hour = new Date().getUTCHours();
  if (hour % 4 === 0)
    console.log(await call("get_crypto_prices", { symbols: "BTC,ETH,SOL,XRP,BNB,DOGE,ADA,AVAX,LINK,DOT" }));
  if ([15, 18, 21].includes(hour))
    console.log(await call("get_stock_quotes", { symbols: "AAPL,MSFT,NVDA,GOOGL,AMZN,META,TSLA,SPY,QQQ,JPM" }));
} finally {
  await client.close();
}
```

## 8. Stock watchlist and SEC filings monitor

**Goal:** Track two US companies with a full stock brief each morning and two checks for new 8-K filings later in the day.

| Route | Price per call | Calls per day | Schedule |
| --- | ---: | ---: | --- |
| `GET /stock/brief?symbol=NVDA` | $0.008 | 2 | 2 tickers, once each morning |
| `GET /sec/filings?ticker=NVDA&form=8-K&limit=5` | $0.005 | 4 | 2 tickers, twice later in the day |

**Cost:** 2 × $0.008 + 4 × $0.005 = **$0.036/day**; $0.036 × 30 = **$1.08/month**.

**Free preview:** [GET /preview?path=/stock/brief](https://x402-markettwits-news.onrender.com/preview?path=/stock/brief)

```js
import fs from "node:fs";
import { get } from "./client.mjs";

const tickers = ["NVDA", "AAPL"];

export async function morning() {
  for (const symbol of tickers) console.log(await get("/stock/brief", { symbol }));
}

// Run twice a day. The first run reports all filings it receives.
export async function checkFilings() {
  const file = "seen-filings.json";
  const seen = new Set(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : []);
  for (const ticker of tickers) {
    const data = await get("/sec/filings", { ticker, form: "8-K", limit: 5 });
    for (const filing of data.filings) {
      const key = ticker + ":" + filing.accession_number;
      if (!seen.has(key)) {
        console.log("New filing", ticker, filing.filing_url);
        seen.add(key);
      }
    }
    fs.writeFileSync(file, JSON.stringify([...seen]));
  }
}
```

## 9. Premium token due-diligence & news-signal desk

**Goal:** Run a daily MarketTwits heuristic news-signal scan across major macro/crypto assets, then pull a deep token report with risk flags on the most active token.

| Route | Price per call | Calls per day | Schedule |
| --- | ---: | ---: | --- |
| `GET /premium/news-signals?hours=24&assets=BTC,ETH,SOL,OIL,FED` | $0.05 | 1 | Once each morning |
| `GET /premium/token-report?token=ETH` | $0.10 | 1 | Once each morning for the top-momentum token |

**Cost:** $0.05 + $0.10 = **$0.15/day**; $0.15 × 30 = **$4.50/month**.

**Free preview:** [GET /preview?path=/premium/token-report](https://x402-markettwits-news.onrender.com/preview?path=/premium/token-report)

```js
import { get } from "./client.mjs";

const signals = await get("/premium/news-signals", { hours: 24, assets: "BTC,ETH,SOL,OIL,FED" });
const topCrypto = signals.signals.find((s) => ["BTC", "ETH", "SOL"].includes(s.asset)) || { asset: "ETH" };
const report = await get("/premium/token-report", { token: topCrypto.asset });
console.log(report.summary.headline, report.risk_flags);
```

## 10. Russian-market & macro intelligence desk

**Goal:** Pull a complete daily Russian-market + Telegram intelligence report alongside a rolling 7-day global macro report.

| Route | Price per call | Calls per day | Schedule |
| --- | ---: | ---: | --- |
| `GET /premium/russia-report?hours=24` | $0.08 | 1 | Once each morning after MOEX open |
| `GET /premium/macro-weekly?days=7` | $0.10 | 1 | Once each morning for a rolling 7-day macro view |

**Cost:** $0.08 + $0.10 = **$0.18/day**; $0.18 × 30 = **$5.40/month**.

**Free preview:** [GET /preview?path=/premium/russia-report](https://x402-markettwits-news.onrender.com/preview?path=/premium/russia-report)

```js
import { get } from "./client.mjs";

const [ru, macro] = await Promise.all([
  get("/premium/russia-report", { hours: 24 }),
  get("/premium/macro-weekly", { days: 7 }),
]);
console.log(ru.summary.headline);
console.log(macro.summary.headline);
```

## Day pass: when a pass beats per-call payment

Instead of paying every call, buy a pass once and send its token on later calls:

| Pass | Price | Covers | Validity | Calls |
| --- | ---: | --- | --- | ---: |
| `GET /pass/day` | $0.50 | all paid routes except `/premium/*` | 24 h | up to 1000 |
| `GET /pass/day-pro` | $2.00 | all paid routes including `/premium/*` | 24 h | up to 1000 |

The paid response contains `token`. Then call routes with `Authorization: Bearer <token>` or `X-Pass: <token>`. Expired or invalid tokens return 401, a `day` pass on `/premium/*` returns 403, and a pass that used all 1000 calls returns 429; in those cases buy a new pass or pay per call.

**When a pass is cheaper.** Compare the pass price with your per-call spend in 24 hours:

| Your usage in 24 h | Per-call cost | Better option |
| --- | ---: | --- |
| Recipe 3 news alert watcher, 24 calls at $0.002 | $0.048 | per call |
| Polling `/news/latest` ($0.0015) every 5 minutes, 288 calls | $0.432 | per call (close) |
| Polling `/news/latest` every minute, 1440 calls (pass covers 1000) | $2.16 | `/pass/day` $0.50 |
| 200 calls averaging $0.005 (news, prices, alerts) | $1.00 | `/pass/day` $0.50 |
| 30 premium reports at $0.05-$0.10 | $1.50-$3.00 | `/pass/day-pro` $2.00 if spend exceeds $2.00 |

Rule of thumb: `/pass/day` pays off above about $0.50 of non-premium calls per day, for example more than ~330 calls of `/news/latest` or ~100 calls of $0.005 routes. `/pass/day-pro` pays off above $2.00 per day including premium reports. Recipes 1-8 cost less than $0.07 per day, so they stay cheaper per call.

```js
// 1. Buy the pass once with your x402 client (get() pays the 402 automatically).
import { get } from "./client.mjs";
const pass = await get("/pass/day");

// 2. Use the token for the next 24 h. Plain fetch is enough; no payment is made.
const base = "https://x402-markettwits-news.onrender.com";
const res = await fetch(base + "/news/latest?limit=20", { headers: { authorization: "Bearer " + pass.token } });
console.log(res.status, res.headers.get("x-pass-remaining"));
```

The MCP server `x402-markettwits-mcp` reuses the token automatically after `buy_day_pass` / `buy_day_pro_pass` (or from `X402_PASS_TOKEN`).
