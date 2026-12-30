# x402 MarketTwits for LangChain (Python)

LangChain tools for the [x402 MarketTwits API](https://x402-markettwits-news.onrender.com): 57 pay-per-call endpoints (crypto, prediction markets, US stocks, SEC filings, MarketTwits news, MOEX/CBR data, web search) including the combo briefs `/crypto/brief`, `/stock/brief`, `/macro/brief`, `/polymarket/brief`, `/defi/brief`, `/market/brief`, `/ru/brief`.

> **Every paid call costs $0.001–$0.10 in USDC on Base** (x402 v2, exact scheme), paid automatically from the wallet in `X402_PRIVATE_KEY`. Only successful responses are charged.

## Quickstart

Requires Python 3.10 or newer.

```bash
pip install x402-markettwits-langchain
```

Set the payer key in your own environment before making paid calls. Use a separate wallet holding only a small amount of USDC on Base.

Linux and macOS:

```bash
export X402_PRIVATE_KEY=0x...   # Base wallet holding USDC
```

Windows PowerShell:

```powershell
$env:X402_PRIVATE_KEY = "0x..."   # Base wallet holding USDC
```

`markettwits_list_endpoints` lists all endpoints, prices and parameters for free and does not require a key.

```python
from x402_markettwits_langchain import create_markettwits_tools
tools = create_markettwits_tools()  # free catalog tool + 57 paid routes, combo briefs first
# agent = create_agent(model, tools)
```

The tool list is created offline from the bundled OpenAPI snapshot. Options: `create_markettwits_tools(client=None, include=["/brief"], include_list_tool=True, prefix="markettwits_")`, or client options `private_key`, `max_usd`, `base_url`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `X402_PRIVATE_KEY` | – | Payer private key of a Base wallet holding USDC |
| `X402_PRIVATE_KEY_FILE` | – | File containing the payer key |
| `X402_MAX_PAYMENT_USD` | `0.10` | Refuse to pay more than this per call |
| `X402_BASE_URL` | production URL | API base URL |
| `X402_NETWORK` | `eip155:8453` | Base mainnet |

Premium reports cost up to $0.10 per call and are allowed by the default cap. Setting `X402_MAX_PAYMENT_USD=0.02` restricts the client to cheap routes (all non-premium routes cost $0.015 or less). Any payment above the cap is refused before signing.

## Development

```bash
cd integrations/langchain/python
PYTHONPATH=src python -m pytest -q tests   # mocked 402 -> pay -> 200 tests; no real payments
```

## Links

- [API](https://x402-markettwits-news.onrender.com)
- [OpenAPI specification](https://x402-markettwits-news.onrender.com/openapi.json)
- [Source code](https://github.com/Croomee/x402-markettwits-news/tree/main/integrations/langchain/python)

## License

MIT License.
