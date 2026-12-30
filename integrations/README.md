# Agent framework integrations

Ready-to-use integrations for the x402 MarketTwits API. Every paid call costs $0.001–$0.10 in USDC on Base. The default per-call spending cap (`X402_MAX_PAYMENT_USD`) is $0.10. Premium reports cost up to $0.10 per call and are allowed by the default cap. Setting `X402_MAX_PAYMENT_USD=0.02` restricts the client to cheap routes (all non-premium routes cost $0.015 or less). Any payment above the cap is refused before signing.

| Folder | Package | Framework |
| --- | --- | --- |
| `agentkit/` | `x402-markettwits-agentkit` | Coinbase AgentKit action provider (pays with the AgentKit EVM wallet or `X402_PRIVATE_KEY`) |
| `langchain/js/` | `x402-markettwits-langchain` | LangChain.js tools |
| `langchain/python/` | `x402-markettwits-langchain` (PyPI) | LangChain Python tools |
| `elizaos/` | `plugin-x402-markettwits` | ElizaOS plugin (1.x and 2.x) |

`shared/` holds the x402 client and OpenAPI tool builder copied from `mcp/`, plus `sync.mjs`, which copies them into each JS package (`node integrations/shared/sync.mjs`, `--check` to verify). Run it after updating `mcp/openapi.snapshot.json`.
