# Use the API from Claude and ChatGPT

This guide shows how to call the [x402 Market & Web Data API](https://x402-markettwits-news.onrender.com) from Claude and ChatGPT. Paid routes cost USDC on Base through x402, so the assistant needs a wallet that can pay x402 requests, or our own MCP server with a wallet key configured locally.

## Option 1: Coinbase Wallet MCP (Claude and ChatGPT, no private key in the client)

Coinbase's former "Payments MCP" (Agentic Wallet) is being replaced by **Wallet MCP**. Coinbase says Payments MCP and the `awal` CLI are being retired, with a withdrawal deadline of January 15, 2027. Use Wallet MCP for new setups.

Source: [Wallet MCP documentation](https://docs.cdp.coinbase.com/payments-mcp/welcome), section "Migrate from Payments MCP".

### Connect Wallet MCP

Follow the official steps in ["Connect your agent"](https://docs.cdp.coinbase.com/payments-mcp/welcome). Server URL: `https://wallet-mcp.coinbase.com/?src=cdp-docs`.

**Claude (Claude.ai and Claude Desktop / iOS / Android apps)**

1. Open Customize → Connectors → Add custom connector.
2. Name: `Wallet MCP`. Remote MCP server URL: `https://wallet-mcp.coinbase.com/?src=cdp-docs`.
3. Click Add, then Connect, and approve the connection in Coinbase Wallet.

**ChatGPT**

1. Open Settings → Connectors. Enable Developer Mode if prompted (under Advanced).
2. Click Create. Name: `Wallet MCP`. MCP Server URL: `https://wallet-mcp.coinbase.com/?src=cdp-docs`. Authentication: `OAuth`.
3. Accept the risk warning, click Create, and approve the connection in Coinbase Wallet.

**Claude Code**

```
claude mcp add --transport http wallet-mcp "https://wallet-mcp.coinbase.com/?src=cdp-docs"
```

Coinbase also publishes a `wallet-mcp` skill (`npx skills add coinbase/agents --skill wallet-mcp -a claude-code`).

### Pay for our API

According to the ["Pay for APIs with x402"](https://docs.cdp.coinbase.com/payments-mcp/welcome) section:

- `search_x402_services` searches Bazaar listings (Base by default). Search for "MarketTwits" to find this API once the routes are indexed.
- `probe_x402_response` inspects an endpoint's HTTP status, x402 version and payment offers without paying.
- `initiate_x402_request` starts the paid request. In approval mode it returns an approval link and a `requestId`; after you approve in Coinbase Wallet, `complete_x402_request` finishes the paid request. In eligible agent-wallet mode the payment is made inline within your saved spending limit.
- Our routes use the `exact` scheme, USDC on Base, which Wallet MCP supports for v2 exact payments.

Example prompts:

```
Probe https://x402-markettwits-news.onrender.com/news/latest?limit=5 and tell me the price and payment scheme.
```

```
Call https://x402-markettwits-news.onrender.com/ru/brief using exact payment on Base and pay no more than 0.01 USDC.
```

The wallet connected to Wallet MCP must hold USDC on Base.

### Day pass with Wallet MCP

`GET /pass/day` ($0.50) returns a bearer token valid for 24 h on all paid routes except `/premium/*`; `GET /pass/day-pro` ($2.00) also covers `/premium/*`. Both allow up to 1000 calls. Later calls send `Authorization: Bearer <token>` or `X-Pass: <token>` instead of paying. The Wallet MCP docs say an x402 request can include "supported body or headers", but they do not document which headers are accepted, so reusing a pass token through Wallet MCP may not work. If custom headers are not available, pay per call, or use our MCP server below, which reuses the pass automatically.

## Option 2: our MCP server `x402-markettwits-mcp`

The npm package [x402-markettwits-mcp](https://www.npmjs.com/package/x402-markettwits-mcp) exposes every paid route as an MCP tool and pays per call from a local wallet key (`X402_PRIVATE_KEY`). It works in local MCP clients such as Claude Desktop and Claude Code. ChatGPT connectors use remote servers, so for ChatGPT use Option 1 or the remote endpoint.

Claude Desktop config (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "x402-markettwits": {
      "command": "npx",
      "args": ["-y", "x402-markettwits-mcp"],
      "env": { "X402_PRIVATE_KEY": "0x...", "X402_MAX_PAYMENT_USD": "0.10" }
    }
  }
}
```

Day pass: call the `buy_day_pass` or `buy_day_pro_pass` tool once. The server keeps the returned token and sends it on later tool calls instead of paying per call. If the pass expires, reaches its call limit, or is a `day` pass used on a `/premium/*` route, the server falls back to per-call payment. To reuse a token bought elsewhere, set `X402_PASS_TOKEN`. Buying a pass requires raising `X402_MAX_PAYMENT_USD` to at least `0.50` (day) or `2` (day-pro); the default cap is $0.10.

Use a dedicated wallet with a small USDC balance and keep the key in the client config, never in chat.

## Option 3: remote MCP endpoint

`POST https://x402-markettwits-news.onrender.com/mcp` (Streamable HTTP, JSON-RPC 2.0). `tools/list` is free. `tools/call` forwards the request to the paid route, passing through `PAYMENT-SIGNATURE` / `X-PAYMENT` and, for day passes, `Authorization: Bearer <token>` / `X-Pass`. A client that cannot attach those headers gets the 402 challenge back.

## Agent skills

The [`skills/`](https://github.com/Croomee/x402-markettwits-news/tree/main/skills) folder contains Agent Skills (`market-news-brief`, `crypto-token-due-diligence`, `russia-market-monitor`) in the [Agent Skills format](https://agentskills.io/specification). Copy a skill folder into your agent's skills directory, for example `~/.claude/skills/` for Claude Code.
