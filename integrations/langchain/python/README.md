# x402-markettwits-langchain (Python)

LangChain tools for the [x402 MarketTwits API](https://x402-markettwits-news.onrender.com): 52 pay-per-call endpoints (crypto, prediction markets, US stocks, SEC filings, MarketTwits news, MOEX/CBR data, web search) including the combo briefs `/crypto/brief`, `/stock/brief`, `/macro/brief`, `/polymarket/brief`, `/defi/brief`, `/market/brief`, `/ru/brief`.

> **Every paid call costs $0.001–$0.015 in USDC on Base** (x402 v2, exact scheme), paid automatically from the wallet in `X402_PRIVATE_KEY`. Only successful responses are charged.

## Quickstart

```bash
pip install x402-markettwits-langchain
export X402_PRIVATE_KEY=0x...   # Base wallet holding USDC
```

```python
from x402_markettwits_langchain import create_markettwits_tools
tools = create_markettwits_tools()  # free catalog tool + 52 paid routes, combo briefs first
# agent = create_agent(model, tools)
```

Options: `create_markettwits_tools(client=None, include=["/brief"], include_list_tool=True, prefix="markettwits_")`, or client options `private_key`, `max_usd`, `base_url`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `X402_PRIVATE_KEY` | – | Payer private key of a Base wallet holding USDC |
| `X402_PRIVATE_KEY_FILE` | – | File containing the payer key |
| `X402_MAX_PAYMENT_USD` | `0.02` | Refuse to pay more than this per call |
| `X402_BASE_URL` | production URL | API base URL |
| `X402_NETWORK` | `eip155:8453` | Base mainnet |

```bash
PYTHONPATH=src python -m pytest -q tests   # mocked 402 -> pay -> 200 tests; no real payments
```

MIT License.
