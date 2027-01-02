# x402-markettwits-mcp

MCP server (stdio) for the pay-per-call **x402-markettwits-news** market intelligence API. **Unique data:** real-time
English translations of MarketTwits Russian-language market news, Russian market feeds (Bank of Russia CBR FX & key
rate, Moscow Exchange MOEX quotes/indices/movers, Rosstat fuel), public Telegram market channel search, and 5 premium
research reports (`/premium/token-report`, `/premium/company-report`, `/premium/news-signals`, `/premium/macro-weekly`,
`/premium/russia-report`). Also includes crypto prices/funding/whales/derivatives/DEX, US stocks & SEC EDGAR filings,
Polymarket/Kalshi prediction markets, combo briefs, web search/extraction, AI text tools and weather.

Every listed API endpoint is one MCP tool (59 tools). Each call costs a fixed **$0.001–$0.10 in USDC on Base**, paid
automatically through [x402](https://x402.org) from a wallet you configure. Only successful responses are charged;
invalid parameters (400), not found (404) and upstream failures (502) are free.

## Listed on

[![x402apis status](https://x402apis.com/badge/provider/x402-markettwits-news.onrender.com.svg)](https://x402apis.com/providers/x402-markettwits-news.onrender.com) [![Croomee/x402-markettwits-news MCP server](https://glama.ai/mcp/servers/Croomee/x402-markettwits-news/badges/score.svg)](https://glama.ai/mcp/servers/Croomee/x402-markettwits-news) [![Croomee/x402-markettwits-news MCP connector](https://glama.ai/mcp/connectors/io.github.Croomee/x402-markettwits-mcp/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.Croomee/x402-markettwits-mcp)

- [x402apis](https://x402apis.com/providers/x402-markettwits-news.onrender.com) · [Glama](https://glama.ai/mcp/servers/Croomee/x402-markettwits-news) ([remote connector](https://glama.ai/mcp/connectors/io.github.Croomee/x402-markettwits-mcp)) · [x402scan](https://www.x402scan.com/server/f96fbc84-8538-414c-a847-bcc948103f8d) · [Official MCP Registry](https://registry.modelcontextprotocol.io/?q=io.github.Croomee%2Fx402-markettwits-mcp) (`io.github.Croomee/x402-markettwits-mcp`)

On [Glama](https://glama.ai/mcp/servers/Croomee/x402-markettwits-news), you can browse the server's tools and check its quality score, or test the server online using [MCP Inspector](https://glama.ai/mcp/inspector).

## Requirements
- Node.js 20+
- a **dedicated hot wallet** on Base with a few USDC (no ETH needed: payments are gasless EIP-3009 authorizations
  settled by the facilitator). $3 is enough for 30 premium calls or hundreds to thousands of cheaper calls. Never use your main wallet's key.

## Configuration
| Env | Default | |
|---|---|---|
| `X402_PRIVATE_KEY` | — | 0x-prefixed private key of the hot wallet (or `X402_PRIVATE_KEY_FILE` = path to a file holding it). Without it, tools return a `payment_required` error with the price |
| `X402_MAX_PAYMENT_USD` | `0.10` | per-call cap: a 402 asking for more is refused before signing |
| `X402_BASE_URL` | `https://x402-markettwits-news.onrender.com` | API base URL |
| `X402_TOOLS_SOURCE` | `auto` | `auto` = tools from the live `/openapi.json` (new endpoints appear automatically), falling back to the bundled snapshot; `bundled` / `live` force one |
| `X402_NETWORK` | `eip155:8453` | `eip155:84532` (Base Sepolia) for a testnet deployment |

Premium reports cost up to $0.10 per call and are allowed by the default cap. Setting `X402_MAX_PAYMENT_USD=0.02` restricts the client to cheap routes (all non-premium routes cost $0.015 or less). Any payment above the cap is refused before signing.

## Claude Desktop
`claude_desktop_config.json` (Settings → Developer → Edit Config):
```json
{
  "mcpServers": {
    "markettwits": {
      "command": "npx",
      "args": ["-y", "x402-markettwits-mcp"],
      "env": { "X402_PRIVATE_KEY": "0x...", "X402_MAX_PAYMENT_USD": "0.10" }
    }
  }
}
```

## Cursor
`~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project):
```json
{
  "mcpServers": {
    "markettwits": {
      "command": "npx",
      "args": ["-y", "x402-markettwits-mcp"],
      "env": { "X402_PRIVATE_KEY": "0x..." }
    }
  }
}
```

## Claude Code
```bash
claude mcp add markettwits --env X402_PRIVATE_KEY=0x... -- npx -y x402-markettwits-mcp
```

## Docker
```bash
docker build -t x402-markettwits-mcp .
docker run -i --rm -e X402_PRIVATE_KEY x402-markettwits-mcp
```


## Day pass

`GET /pass/day` ($0.50) and `GET /pass/day-pro` ($2.00) are exposed as the tools `buy_day_pass` and `buy_day_pro_pass`. After one of them is paid, the server keeps the returned token in memory and sends it as `Authorization: Bearer <token>` on later tool calls instead of paying per call. The `day` pass covers all routes except `/premium/*` for 24 h (up to 1000 calls); `day-pro` also covers `/premium/*`. If the pass expires, reaches its limit, or does not cover a premium route, the server falls back to per-call payment. Set `X402_PASS_TOKEN` to reuse a token bought elsewhere. Buying a pass needs `X402_MAX_PAYMENT_USD` of at least `0.50` (day) or `2` (day-pro).
## Tools
| Tool | Endpoint | Price |
|---|---|---|
| `get_latest_news` / `get_important_news` / `search_news` | `/news/latest`, `/news/important`, `/news/search` | $0.0015 |
| `get_news_since` | `/news/since` (cursor polling) | $0.001 |
| `check_news_alert` / `check_new_high_alert` | `/news/alerts/check`, `/news/alerts/new` | $0.002 / $0.0025 |
| `summarize_news` / `summarize_recent_news` | `/news/summary`, `/news/summary/recent` | $0.004 / $0.0035 |
| `get_top_topics` / `get_trending_topics` | `/news/top-topics`, `/news/topics/trending` | $0.0025 / $0.002 |
| `get_news_movers` / `get_country_news` | `/news/movers`, `/news/country` | $0.0025 / $0.002 |
| `get_data_surprises` / `get_news_sentiment` / `get_news_digest` | `/news/data-surprises`, `/news/sentiment`, `/news/digest` | $0.003 / $0.0025 / $0.005 |
| `get_cbr_fx_rates` / `get_cbr_key_rate` | `/ru/fx`, `/ru/key-rate` | $0.001 |
| `get_moex_quote` / `get_moex_index` / `get_moex_movers` | `/moex/quote`, `/moex/index`, `/moex/movers` (delayed ~15 min) | $0.0015 / $0.0015 / $0.002 |
| `get_ru_fuel_prices` | `/ru/fuel` (Rosstat weekly) | $0.0015 |
| `get_telegram_channel_latest` / `search_telegram_channels` | `/tg/channel/latest`, `/tg/search` | $0.002 / $0.003 |
| `get_product_price_history` | `/product/history` (Wildberries weekly price history) | $0.002 |
| `check_news_keyword_alert` | `/alerts/news` (new high-importance news by keywords since an id/time) | $0.002 |
| `check_fx_rate_alert` | `/alerts/fx` (CBR rate outside a min/max band) | $0.0015 |
| `get_daily_ru_market_digest` | `/digest/daily` (key rate, USD/EUR/CNY, fuel, top news) | $0.005 |
| `search_web` / `extract_page_text` | `/search/web`, `/page/text` (web search & SSRF-safe text extraction) | $0.005 / $0.006 |
| `get_crypto_price` / `get_crypto_whales` / `get_crypto_funding` | `/crypto/price`, `/crypto/whales`, `/crypto/funding` | $0.001 / $0.005 / $0.003 |
| `summarize_text` | `/ai/summarize` (local extractive summary & keywords) | $0.004 |
| `get_prediction_markets` | `/predict/markets` (Polymarket / Kalshi events with implied probabilities) | $0.005 |
| `get_stock_quote` / `get_stock_history` | `/stocks/quote`, `/stocks/history` (Yahoo Finance quote & candles) | $0.005 / $0.005 |
| `get_sec_filings` | `/sec/filings` (latest SEC EDGAR filings with links) | $0.005 |
| `get_crypto_derivatives` | `/crypto/derivatives` (open interest, long/short, liquidations, funding history) | $0.004 |
| `get_crypto_sentiment` | `/crypto/sentiment` (Fear & Greed index, trending coins) | $0.002 |
| `get_crypto_dex_pairs` | `/crypto/dex` (DexScreener pairs: price, liquidity, volume, chain) | $0.003 |
| `check_prompt_injection` | `/ai/prompt-injection` (local rule-based check) | $0.003 |
| `get_weather` | `/weather` (Open-Meteo current weather & forecast) | $0.002 |
| `get_crypto_brief` | `/crypto/brief` (price + funding + derivatives + whales + sentiment in one call) | $0.008 |
| `get_stock_brief` | `/stock/brief` (quote + latest SEC filings + recent MarketTwits news in one call) | $0.008 |
| `get_premium_token_report` | `/premium/token-report` (deep token report: price, DEX liquidity, whales, funding, sentiment, news and risks) | $0.10 |
| `get_premium_company_report` | `/premium/company-report` (deep US equity report: quote, history, SEC filings, news and risks) | $0.10 |
| `get_premium_news_signals` | `/premium/news-signals` (heuristic per-asset signals from MarketTwits news) | $0.05 |
| `get_premium_macro_weekly` | `/premium/macro-weekly` (weekly macro report: central banks, data surprises, prediction markets and sentiment) | $0.10 |
| `get_premium_russia_report` | `/premium/russia-report` (Russian market report: CBR, MOEX, fuel, Russian news and Telegram) | $0.08 |

Each tool returns JSON: `{ ok: true, endpoint, data, payment: { price_usd, transaction, payer, ... } }`, or
`{ ok: false, error, ... }` with `isError: true`. The error codes are:
- `payment_required`: no key
- `price_above_cap`
- `invalid_params`: 400
- `not_found`: 404
- `upstream_unavailable`: 502
- `payment_rejected`: e.g. insufficient USDC
- `config_error`
- `network_error`

## Development
```bash
npm ci
npm test       # tools/list over MCP + mocked 402 flow (no real payments)
npm run gen    # refresh openapi.snapshot.json from the live API
```

The Wildberries tools `get_product_info`, `compare_products`, `monitor_product_price` and `check_price_alert` are temporarily hidden while the Wildberries parser is offline.
