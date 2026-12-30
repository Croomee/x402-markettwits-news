# x402-markettwits-agentkit

Coinbase AgentKit action provider for the [x402 MarketTwits API](https://x402-markettwits-news.onrender.com): 57 pay-per-call endpoints (crypto prices, funding, whales, DEX, Polymarket/Kalshi, US stocks, SEC filings, MarketTwits news, MOEX/CBR data, web search, page text) including the combo briefs `/crypto/brief`, `/stock/brief`, `/macro/brief`, `/polymarket/brief`, `/defi/brief`, `/market/brief`, `/ru/brief`.

> **Every paid call costs $0.001–$0.10 in USDC on Base** (x402 v2, exact scheme). Only successful responses are charged; 400/404/502 are free. Payments are signed by your AgentKit EVM wallet, or by the wallet in `X402_PRIVATE_KEY`.

## Quickstart

```bash
npm install x402-markettwits-agentkit @coinbase/agentkit
```

```ts
import { AgentKit } from "@coinbase/agentkit";
import { marketTwitsActionProvider } from "x402-markettwits-agentkit";

const agentKit = await AgentKit.from({ walletProvider, actionProviders: [marketTwitsActionProvider()] });
const tools = await getLangChainTools(agentKit); // or any AgentKit framework extension
```

If `walletProvider` is an EVM wallet on Base holding USDC, it pays. Otherwise set `X402_PRIVATE_KEY=0x...` (a Base wallet holding USDC).

## Actions

| Action | Cost | What it does |
| --- | --- | --- |
| `..._markettwits_list_endpoints` | free | Lists all paid endpoints, prices and parameters (optional `filter`) |
| `..._markettwits_call` | $0.001–$0.10 | Calls any endpoint by path: `{ endpoint: "/crypto/brief", params: { symbol: "BTC" } }` |
| `markettwits_get_crypto_brief`, `markettwits_get_stock_brief`, `markettwits_get_macro_brief`, `markettwits_get_polymarket_brief`, `markettwits_get_defi_brief`, `markettwits_get_ru_market_brief` | $0.008 | Combo briefs: several sources in one call |
| `markettwits_get_market_brief` | $0.015 | Combo brief across crypto, stocks and news |
| `markettwits_<operation>` for every other paid route | $0.001–$0.006 | One action per route, generated from the API's OpenAPI document |

AgentKit prefixes decorated action names with the provider class name (`MarketTwitsActionProvider_`).

## Options and environment

```ts
marketTwitsActionProvider({ useAgentWallet: true, maxUsd: 0.10, baseUrl, privateKey });
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `X402_PRIVATE_KEY` | – | Payer key (used when no AgentKit EVM wallet is available or `useAgentWallet: false`) |
| `X402_PRIVATE_KEY_FILE` | – | File containing the payer key |
| `X402_MAX_PAYMENT_USD` | `0.10` | Refuse to pay more than this per call |
| `X402_BASE_URL` | production URL | API base URL |
| `X402_NETWORK` | `eip155:8453` | Base mainnet (`eip155:84532` = Base Sepolia) |

Premium reports cost up to $0.10 per call and are allowed by the default cap. Setting `X402_MAX_PAYMENT_USD=0.02` restricts the client to cheap routes (all non-premium routes cost $0.015 or less). Any payment above the cap is refused before signing.

Actions are generated from a bundled snapshot of `/openapi.json`; pass `spec` to use another document. Results are JSON strings `{ ok, endpoint, data, payment }` with the settlement transaction, or `{ ok: false, error, message }`.

## Development

```bash
npm install
npm test   # builds and runs mocked tests (402 -> pay -> 200); no real payments
```

MIT License.
