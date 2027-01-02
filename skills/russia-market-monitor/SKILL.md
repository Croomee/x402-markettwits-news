---
name: russia-market-monitor
description: Monitor the Russian market with unique data - Bank of Russia (CBR) FX rates and key rate, Moscow Exchange (MOEX) quotes, indices and movers, Rosstat fuel prices, translated MarketTwits news and public Telegram market channels. Pays per call via x402 or uses a 24 h day pass. Use when the user asks about RUB, MOEX, IMOEX, the CBR key rate, or Russian market news.
license: MIT
---

# Russia market monitor

## Steps

1. `GET /ru/brief` ($0.008): Russian market (CBR, MOEX, Rosstat, translated MarketTwits) in one call.
2. `GET /ru/fx?codes=USD,EUR,CNY` ($0.001) and `GET /ru/key-rate` ($0.001): official CBR data.
3. `GET /moex/index?code=IMOEX` ($0.0015), `GET /moex/movers?limit=10` ($0.002), `GET /moex/quote?ticker=SBER` ($0.0015).
4. `GET /digest/daily` ($0.005) or `GET /news/country?code=RU&hours=24` ($0.002) for Russian market news.
5. `GET /tg/search?q=WORDS&channels=markettwits,cbrstocks` ($0.003) for public Telegram market channels.
6. Deeper daily report: `GET /premium/russia-report?hours=24` ($0.08), covered only by the `day-pro` pass.

For a polling monitor, use cursor parameters (`since`, `/news/since?id=`) to avoid paying for duplicates. A monitor that polls many times a day is a good fit for the day pass.

## Paying

Base URL: `https://x402-markettwits-news.onrender.com`

Every paid route answers an unpaid `GET` with HTTP 402 and a base64 `PAYMENT-REQUIRED` header (x402 v2, scheme `exact`, USDC on Base `eip155:8453`). Pay with an x402 client and retry. Failed calls (400, 404, 502) are not charged.

- Node: `npm install @x402/fetch @x402/evm viem`, then wrap `fetch` with `wrapFetchWithPaymentFromConfig` and `ExactEvmScheme` (see the shared client in https://github.com/Croomee/x402-markettwits-news/blob/main/docs/recipes.md).
- MCP: `npx -y x402-markettwits-mcp` with `X402_PRIVATE_KEY` set in the client config, or the remote endpoint `POST https://x402-markettwits-news.onrender.com/mcp`.
- Claude / ChatGPT: Coinbase Wallet MCP can pay x402 endpoints; see https://github.com/Croomee/x402-markettwits-news/blob/main/docs/claude-chatgpt.md.

Use a dedicated wallet with a small USDC balance. Never print or paste the private key.

## Day pass (cheaper for many calls)

| Pass | Price | Covers | Validity | Calls |
| --- | ---: | --- | --- | ---: |
| `GET /pass/day` | $0.50 | all paid routes except `/premium/*` | 24 h | up to 1000 |
| `GET /pass/day-pro` | $2.00 | all paid routes including `/premium/*` | 24 h | up to 1000 |

1. Pay `GET /pass/day` (or `/pass/day-pro`) once with x402. The JSON response contains `token`.
2. Send the token on later calls as `Authorization: Bearer <token>` or `X-Pass: <token>`. No x402 payment is needed; responses include `X-Pass-Remaining` and `X-Pass-Expires`.
3. Errors: 401 `pass_expired` / `pass_invalid`, 403 `pass_tier_insufficient` (a `day` pass on `/premium/*`), 429 `pass_limit_reached`. Then buy a new pass or pay per call.

Rule of thumb: the day pass beats per-call payment once you make more than about 100-250 basic calls in 24 h (basic routes cost $0.001-$0.015). The stdio MCP server buys nothing by itself, but after you call `buy_day_pass` / `buy_day_pro_pass` it reuses the token automatically; `X402_PASS_TOKEN` preloads an existing token. Buying a pass needs `X402_MAX_PAYMENT_USD` of at least 0.50 (day) or 2 (day-pro).

Free helpers: `GET /preview?path=/route` (sample), `GET /recipes`, `GET /openapi.json`, `GET /stats`.
