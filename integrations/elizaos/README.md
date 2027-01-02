# plugin-x402-markettwits

ElizaOS plugin for the [x402 MarketTwits API](https://x402-markettwits-news.onrender.com): 59 pay-per-call endpoints (crypto prices, funding, whales, DEX, Polymarket/Kalshi, US stocks, SEC filings, MarketTwits news, MOEX/CBR data, web search, page text) including the combo briefs `/crypto/brief`, `/stock/brief`, `/macro/brief`, `/polymarket/brief`, `/defi/brief`, `/market/brief`, `/ru/brief`. Works with ElizaOS 1.x and 2.x.

> **Every paid call costs $0.001–$0.10 in USDC on Base** (x402 v2, exact scheme), paid automatically from the wallet in `X402_PRIVATE_KEY`. Only successful responses are charged; 400/404/502 are free.

## Quickstart

```bash
npm install plugin-x402-markettwits
export X402_PRIVATE_KEY=0x...   # Base wallet holding USDC
```

```ts
import x402MarketTwitsPlugin from "plugin-x402-markettwits";
const character = { name: "Trader", plugins: [x402MarketTwitsPlugin] };
```

## Actions and provider

| Name | Cost | What it does |
| --- | --- | --- |
| `X402_MARKETTWITS_LIST` | free | Lists paid endpoints, prices and parameters |
| `X402_MARKETTWITS_CALL` | $0.001–$0.10 | Calls any endpoint: `endpoint=/news/latest limit=5` |
| `X402_CRYPTO_BRIEF`, `X402_STOCK_BRIEF`, `X402_MACRO_BRIEF`, `X402_POLYMARKET_BRIEF`, `X402_DEFI_BRIEF`, `X402_RU_BRIEF` | $0.008 | Combo briefs |
| `X402_MARKET_BRIEF` | $0.015 | Combo brief across crypto, stocks and news |
| provider `X402_MARKETTWITS_CATALOG` | free | Adds the endpoint catalog with prices to context |

Parameters are taken from ElizaOS 2.x structured action parameters, or from `key=value` pairs in the message text (ElizaOS 1.x).

| Variable | Default | Meaning |
| --- | --- | --- |
| `X402_PRIVATE_KEY` | – | Payer private key of a Base wallet holding USDC (character settings or env) |
| `X402_PRIVATE_KEY_FILE` | – | File containing the payer key |
| `X402_MAX_PAYMENT_USD` | `0.10` | Refuse to pay more than this per call |
| `X402_BASE_URL` | production URL | API base URL |
| `X402_NETWORK` | `eip155:8453` | Base mainnet |

Premium reports cost up to $0.10 per call and are allowed by the default cap. Setting `X402_MAX_PAYMENT_USD=0.02` restricts the client to cheap routes (all non-premium routes cost $0.015 or less). Any payment above the cap is refused before signing.

```bash
npm install && npm test   # mocked 402 -> pay -> 200 tests; no real payments
```

MIT License.
