---
name: market-news-brief
description: Build a concise market news brief (macro, central banks, energy, equities, crypto, geopolitics) from real-time English translations of MarketTwits news plus prices and prediction markets, paid per call via x402 or with a 24 h day pass. Use when the user asks for a morning brief, market summary, or "what happened in the markets".
license: MIT
---

# Market news brief

Produces a short, sourced market brief for AI agents.

## Steps

1. `GET /market/brief` ($0.015): cross-asset snapshot of the whole market.
2. `GET /news/digest?hours=24` ($0.005): sectioned MarketTwits briefing (central_banks, macro, energy, equities, crypto, geopolitics).
3. `GET /macro/brief?hours=24` ($0.008): macro digest, Fed/rates prediction markets, CBR USD/EUR/CNY, crypto sentiment.
4. Optional: `GET /news/important?limit=10` ($0.0015) for market-moving headlines only; `GET /news/data-surprises?hours=24` ($0.003) for releases vs expectations.
5. Write the brief: 5-8 bullets grouped by section, each with the headline and its `source_url`. Mark heuristic fields (sentiment, signals) as heuristic, not financial advice.

Per-call cost: about $0.028-$0.033 per brief.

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
