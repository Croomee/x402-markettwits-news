# x402-markettwits-langchain

LangChain.js tools for the [x402 MarketTwits API](https://x402-markettwits-news.onrender.com): 57 pay-per-call endpoints (crypto prices, funding, whales, DEX, Polymarket/Kalshi, US stocks, SEC filings, MarketTwits news, MOEX/CBR data, web search, page text) including the combo briefs `/crypto/brief`, `/stock/brief`, `/macro/brief`, `/polymarket/brief`, `/defi/brief`, `/market/brief`, `/ru/brief`.

> **Every paid call costs $0.001–$0.10 in USDC on Base** (x402 v2, exact scheme), paid automatically from the wallet in `X402_PRIVATE_KEY`. Only successful responses are charged; 400/404/502 are free.

## Quickstart

```bash
npm install x402-markettwits-langchain @langchain/core
export X402_PRIVATE_KEY=0x...   # Base wallet holding USDC
```

```ts
import { createMarketTwitsTools } from "x402-markettwits-langchain";
const tools = createMarketTwitsTools(); // 58 tools: free catalog + 57 paid routes
// pass `tools` to createAgent({ model, tools }) or bindTools(tools)
```

## Tools

- `markettwits_list_endpoints` (free): catalog with prices and parameters, combo briefs first.
- `markettwits_get_crypto_brief`, `markettwits_get_stock_brief`, `markettwits_get_macro_brief`, `markettwits_get_polymarket_brief`, `markettwits_get_defi_brief`, `markettwits_get_ru_market_brief` ($0.008), `markettwits_get_market_brief` ($0.015): combo briefs.
- `markettwits_get_premium_*` ($0.05–$0.10): premium reports on tokens, companies, news signals, weekly macro and the Russian market.
- One tool per other paid route, e.g. `markettwits_get_crypto_price` ($0.001), `markettwits_get_stock_quote`, `markettwits_get_sec_filings`, `markettwits_search_web`, `markettwits_get_moex_quote`.

Options: `createMarketTwitsTools({ privateKey, signer, maxUsd, baseUrl, include: ["/brief"], includeListTool, prefix })`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `X402_PRIVATE_KEY` | – | Payer private key of a Base wallet holding USDC |
| `X402_PRIVATE_KEY_FILE` | – | File containing the payer key |
| `X402_MAX_PAYMENT_USD` | `0.10` | Refuse to pay more than this per call |
| `X402_BASE_URL` | production URL | API base URL |
| `X402_NETWORK` | `eip155:8453` | Base mainnet |

Premium reports cost up to $0.10 per call and are allowed by the default cap. Setting `X402_MAX_PAYMENT_USD=0.02` restricts the client to cheap routes (all non-premium routes cost $0.015 or less). Any payment above the cap is refused before signing.

Each tool returns a JSON string `{ ok, endpoint, data, payment }` (with the settlement transaction) or `{ ok: false, error, message }`.

Python version: [`../python`](../python) (same package name on PyPI).

```bash
npm install && npm test   # mocked 402 -> pay -> 200 tests; no real payments
```

MIT License.
