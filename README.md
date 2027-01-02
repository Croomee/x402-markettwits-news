# x402-markettwits-news

x402-paid market intelligence API for AI agents (59 paid endpoints, USDC on Base). **Unique data you rarely find elsewhere:** real-time English translations of MarketTwits (`t.me/markettwits`) Russian-language market news, Russian market feeds (Bank of Russia CBR FX & key rate, Moscow Exchange MOEX quotes/indices/movers, Rosstat fuel prices), public Telegram market channel search, and **5 premium research reports** (`/premium/token-report`, `/premium/company-report`, `/premium/news-signals`, `/premium/macro-weekly`, `/premium/russia-report`). Also includes crypto prices/funding/whales/derivatives/DEX, US stocks & SEC EDGAR filings, Polymarket/Kalshi prediction markets, combo briefs, web search/extraction, AI text tools and weather.
Built with Express and the official x402 v2 packages (`@x402/express`, `@x402/core`, `@x402/evm`).

## Listed on

[![x402apis status](https://x402apis.com/badge/provider/x402-markettwits-news.onrender.com.svg)](https://x402apis.com/providers/x402-markettwits-news.onrender.com) [![Croomee/x402-markettwits-news MCP server](https://glama.ai/mcp/servers/Croomee/x402-markettwits-news/badges/score.svg)](https://glama.ai/mcp/servers/Croomee/x402-markettwits-news) [![Croomee/x402-markettwits-news MCP connector](https://glama.ai/mcp/connectors/io.github.Croomee/x402-markettwits-mcp/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.Croomee/x402-markettwits-mcp)

- [x402apis](https://x402apis.com/providers/x402-markettwits-news.onrender.com) · [Glama](https://glama.ai/mcp/servers/Croomee/x402-markettwits-news) ([remote connector](https://glama.ai/mcp/connectors/io.github.Croomee/x402-markettwits-mcp)) · [x402scan](https://www.x402scan.com/server/f96fbc84-8538-414c-a847-bcc948103f8d) · [Official MCP Registry](https://registry.modelcontextprotocol.io/?q=io.github.Croomee%2Fx402-markettwits-mcp) (`io.github.Croomee/x402-markettwits-mcp`)

On [Glama](https://glama.ai/mcp/servers/Croomee/x402-markettwits-news), you can browse the server's tools and check its quality score, or test the server online using [MCP Inspector](https://glama.ai/mcp/inspector).

## Recipes

Ready-made agent workflows with exact routes, call frequency, cost estimates and code examples are in [docs/recipes.md](docs/recipes.md) (also free at [GET /recipes](https://x402-markettwits-news.onrender.com/recipes)). Costs cover API calls only; a month is 30 days.

| Recipe | Daily cost | 30-day cost |
| --- | ---: | ---: |
| [Morning market brief agent](docs/recipes.md#1-morning-market-brief-agent) | $0.023 | $0.69 |
| [Crypto trading-bot pre-trade check](docs/recipes.md#2-crypto-trading-bot-pre-trade-check) | up to $0.061 | up to $1.83 |
| [News alert watcher](docs/recipes.md#3-news-alert-watcher) | $0.048 | $1.44 |
| [Polymarket and macro event monitor](docs/recipes.md#4-polymarket-and-macro-event-monitor) | $0.054 | $1.62 |
| [Russian-market daily digest](docs/recipes.md#5-russian-market-daily-digest) | $0.014 | $0.42 |
| [Web research agent](docs/recipes.md#6-web-research-agent) | up to $0.05 | up to $1.50 |
| [Portfolio quote snapshot](docs/recipes.md#7-portfolio-quote-snapshot) | $0.054 | $1.62 |
| [Stock watchlist and SEC filings monitor](docs/recipes.md#8-stock-watchlist-and-sec-filings-monitor) | $0.036 | $1.08 |
| [Premium token due-diligence & news-signal desk](docs/recipes.md#9-premium-token-due-diligence--news-signal-desk) | $0.15 | $4.50 |
| [Russian-market & macro intelligence desk](docs/recipes.md#10-russian-market--macro-intelligence-desk) | $0.18 | $5.40 |

## Day pass

One x402 payment buys a bearer token that replaces per-call payments for 24 hours:

| Route | Price | Covers | Validity | Calls |
|---|---:|---|---|---:|
| `GET /pass/day` | $0.50 | all paid routes except `/premium/*` | 24 h | up to 1000 |
| `GET /pass/day-pro` | $2.00 | all paid routes including `/premium/*` | 24 h | up to 1000 |

The purchase response contains `token`. Send it on later calls as `Authorization: Bearer <token>` or `X-Pass: <token>`; the response then has `X-Pass-Tier`, `X-Pass-Remaining` and `X-Pass-Expires` headers and no payment is taken. Passes cannot buy another pass. Errors are JSON: 401 `pass_expired` / `pass_invalid`, 403 `pass_tier_insufficient` (a `day` pass on `/premium/*`) or `pass_not_applicable`, 429 `pass_limit_reached`. Tokens are HMAC-signed and stateless; the per-token call counter is kept in memory and resets on a restart. Set `PASS_SECRET` (see Configuration). `GET /stats` reports pass usage under `passes` and `funnel.pass_calls`. When a pass beats per-call payment: see [docs/recipes.md](docs/recipes.md#day-pass-when-a-pass-beats-per-call-payment).

## Agent skills and Claude / ChatGPT

- [skills/](skills/): Agent Skills (`market-news-brief`, `crypto-token-due-diligence`, `russia-market-monitor`), MIT licensed.
- [docs/claude-chatgpt.md](docs/claude-chatgpt.md): using the API from Claude and ChatGPT through Coinbase Wallet MCP, or with our MCP server.

## Endpoints
| Route | Access | Notes |
|---|---|---|
| `GET /health` | free | mode, network, facilitator (`cdp`/`x402.org`/`custom`), price, item count, newest id, ingest on/off |
| `GET /news/sample` | free | newest item, text truncated to 80 chars (discovery) |
| `GET /stats` | free | settled paid-call aggregates & 402 payment funnel (challenges, attempts, settled, failed, conversion); no payer addresses or IPs |
| `GET /premium/token-report?token=ETH` | **x402: $0.10 USDC** | deep token report: price, DEX liquidity, whales, funding, derivatives, sentiment, MarketTwits mentions, risk flags & heuristic summary |
| `GET /premium/company-report?ticker=AAPL` | **x402: $0.10 USDC** | deep US equity report: quote, 3-month return/volatility/drawdown stats, SEC EDGAR filings, MarketTwits news, prediction markets & risk flags |
| `GET /premium/news-signals?hours=24&assets=BTC,ETH` | **x402: $0.05 USDC** | unique MarketTwits per-asset heuristic signals: sentiment, importance, momentum vs previous window, data surprises & evidence |
| `GET /premium/macro-weekly?days=7` | **x402: $0.10 USDC** | 7-day macro report: MarketTwits central banks/energy/geopolitics digest, data surprises, Fed & recession prediction markets, CBR FX/key rate, crypto sentiment |
| `GET /premium/russia-report?hours=24` | **x402: $0.08 USDC** | specialty Russian market report: CBR FX & key rate, MOEX indices & movers, Rosstat fuel, translated MarketTwits RU news & public Telegram channel highlights |
| `GET /news/latest?limit=N` | **x402: $0.0015 USDC** | newest first, default 20, max 50 |
| `GET /news/important?limit=N` | **x402: $0.0015 USDC** | only `importance=high`, newest first |
| `GET /news/search?q=WORDS&limit=N` | **x402: $0.0015 USDC** | case-insensitive, all words must match, `#tag` = `tag`; `q` 1-100 chars. Invalid `q` → 400 before payment (missing `q` without a payment → 402 so discovery probes work); no match → 200 `items: []` |
| `GET /news/alerts/check?q=WORDS&hours=24` | **x402: $0.002 USDC** | keyword alert: count of matching items in the last N hours (1-168) + 5 most recent: `{query, hours, count, since, latest_id, latest_published_at, items}` |
| `GET /news/summary?q=WORDS&limit=10` | **x402: $0.004 USDC** | 3-5 sentence extractive English summary of the latest matching items (limit 1-50): `{query, count, summary, items}` |
| `GET /news/top-topics?hours=6` | **x402: $0.0025 USDC** | top 5 hashtags/keywords in high-importance items of the last N hours (1-72); falls back to the last 20 high items (`fallback: true`) |
| `GET /news/summary/recent?q=WORDS&hours=12` | **x402: $0.0035 USDC** | like `/news/summary` but over matching items from the last N hours (1-168, max 50 items): `{query, hours, since, count, high_count, summary, items}` |
| `GET /news/alerts/new?q=WORDS&hours=6` | **x402: $0.0025 USDC** | only HIGH-importance matches in the last N hours (1-168): `{query, hours, since, has_new, count, latest}` (`latest` null if none) |
| `GET /news/topics/trending?hours=6` | **x402: $0.002 USDC** | top 5 topics in high items of the last N hours (1-72) with `prev_count`, `change` (= count − count in the previous equal window) and `latest_id`/`latest_source_url`; same fallback as `/news/top-topics` (then compared with the 20 high items before) |
| `GET /news/since?id=LAST_ID&limit=50` | **x402: $0.001 USDC** | cursor polling: items with `id > LAST_ID` (0 = from the oldest stored), **oldest first**, up to `limit` (1-100, default 50): `{since_id, count, has_more, next_id, latest_id, items}`; pass `next_id` back as `id`. Bad `id`/`limit` → 400 before payment; no `id` and no payment → 402 |
| `GET /news/movers?hours=6&min_pct=2` | **x402: $0.0025 USDC** | top 10 gainers / losers parsed from `#TICKER [Name] = ±X%` lines (sign from ⬆️/⬇️ when missing, country from the flag; `m/m`, `y/y` data excluded) in the last N hours (1-72), newest mention per ticker, `|pct| >= min_pct` (0-100): `{hours, min_pct, since, tickers_found, gainers, losers}` |
| `GET /news/country?code=RU&hours=24&importance=all` | **x402: $0.002 USDC** | items of the last N hours (1-168) with the country's flag or keywords (14 countries have keyword lists, e.g. RU: Russia/Kremlin/Bank of Russia/MOEX; any ISO-2 code matches by flag; `UK` = `GB`; `EU`): `{code, flag, count, high_count, by_flag, share_of_window, top_topics, latest[10]}`; `importance` = all/high/medium/low |
| `GET /news/data-surprises?hours=24&q=CPI` | **x402: $0.003 USDC** | macro releases (`X = A (exp E / prev P)`) and earnings (`3Q REV. $A, EST. $E`) vs. expectations in the last N hours (1-168), optional `q`: `{count, above, below, items:[{kind, indicator, ticker?, actual, expected, previous, unit, surprise, surprise_pct, direction}]}` |
| `GET /news/sentiment?q=oil&hours=24` | **x402: $0.0025 USDC** | heuristic tone of items matching `q` (keyword + emoji lexicon, parsed `= ±X%` moves weigh double; **not a model**): `{count, bullish, bearish, neutral, score∈[-1,1], label, method:"heuristic", examples}`. `q` required (missing + no payment → 402, empty → 400) |
| `GET /news/digest?hours=24` | **x402: $0.005 USDC** | sectioned briefing of the last N hours (1-48): `sections.{central_banks, macro, energy, equities, crypto, geopolitics}` each `{count, high_count, items[≤5]}` (an item may be in several), `unclassified_count`, `top_topics` of high items |
| `GET /product/info?url=PRODUCT_URL` | **(hidden from discovery)** x402: $0.002 USDC** | Wildberries (`wildberries.ru`, `*.wildberries.ru`, `wb.ru` `/catalog/<id>/`) or Ozon (`*.ozon.ru` `/product/<slug>-<id>/`) product: `{source, url, product_id, title, price:{amount, currency:"RUB", original_amount?}, rating, reviews_count, availability, in_stock, fetched_at}`. Bad/foreign url → 400 before payment; marketplace blocked/failed → **502 `upstream_unavailable`, not settled**. 10-min cache per product, ~10 s timeout |
| `GET /product/compare?urls=U1,U2[,...]` | **(hidden from discovery)** x402: $0.003 USDC** | 2-5 product URLs (comma-separated `urls=` and/or repeated `url=`), fetched with the same chain as `/product/info` (2 in flight): `{count, succeeded, items:[{product_id, title, price, original_price, in_stock, rating, reviews_count, url, error?}], cheapest, most_expensive, price_diff:{abs, percent}, in_stock_count, all_in_stock, fetched_at}`. <2 / >5 / duplicate / any invalid URL → 400 before payment; nothing given and no payment → 402; per-item errors allowed, **502 (not settled) only if fewer than 2 items returned a price** |
| `GET /product/monitor?url=&target_price=RUB` | **(hidden from discovery)** x402: $0.0025 USDC** | `{below_target, current_price, original_price, target_price, diff_abs, diff_percent, in_stock, title, product, checked_at, note?}`; `below_target` = current ≤ target **and not out of stock**. `target_price` must be a positive number (else 400 before payment). Out of stock with no price → **200** with `below_target:false, current_price:null, in_stock:false` + note (a useful, billable answer); no product data at all → 502 (not settled) |
| `GET /product/history?url=` | **x402: $0.002 USDC** | Wildberries: weekly points from WB's public `basket-NN.wbbasket.ru/…/price-history.json` (`weekly_cdn`), prices observed by this service on earlier lookups (`observed`, **in-memory, reset on every restart/redeploy**) and the live price (`live`): `{current, points:[{date, price, source}], stats:{min,max,avg,count,from,to}, change_30d, history_limited, note?, sources}`. `history_limited:true` when only the current price exists. Ozon: live only (currently blocked). 502 only when there is no price at all |
| `GET /ru/fx?date=YYYY-MM-DD&codes=USD,EUR` | **x402: $0.001 USDC** | Bank of Russia official RUB rates (`cbr.ru/scripts/XML_daily.asp`): `{source, base:"RUB", date, previous_date, count, missing?, rates:[{code, name, nominal, value, per_unit, prev_per_unit, change, change_pct}]}`; `date` 1992-07-01..tomorrow (default latest set; CBR publishes the next day's rates in the afternoon), `codes` 1-30 ISO codes (default all). Cache 30 min (latest) / 7 days (past dates) |
| `GET /ru/key-rate?months=24` | **x402: $0.001 USDC** | Bank of Russia key rate (SOAP `DailyInfo.asmx` KeyRateXML, fallback the `/hd_base/KeyRate/` page): `{rate, as_of, effective_since, previous_rate, last_change_bp, changes:[{date, rate, prev_rate, change_bp}], min, max}` over the last `months` (1-120). Cache 3 h |
| `GET /moex/quote?ticker=SBER` | **x402: $0.0015 USDC** | MOEX ISS shares (TQBR preferred): `{ticker, board, short_name, isin, currency, lot_size, price, price_source:"last_trade"|"previous_close", last, prev_close, change, change_pct, open/high/low, bid/offer, volume, value_rub, market_cap_rub, update_time, delayed:true, delay_minutes:15}`. Unknown ticker → 404 (not settled). `ticker` required (missing + no payment → 402) |
| `GET /moex/index?code=IMOEX` | **x402: $0.0015 USDC** | MOEX indices: up to 5 comma-separated codes (default `IMOEX`; `IMOEX,RTSI,MOEXOG`, …): `{items:[{code, name, value, prev_close, change, change_pct, open, high, low, month/year_change_pct, annual_high/low, value_traded_rub, currency}]}`; `code=list` → all ~90 index codes and names |
| `GET /moex/movers?limit=10&min_value=5000000` | **x402: $0.002 USDC** | top gainers/losers on TQBR among shares that traded ≥ `min_value` RUB (liquidity filter); `mode:"live"` during the session, `mode:"previous_session"` (from ISS history) before the open/at weekends: `{mode, as_of, universe, advancers, decliners, gainers, losers}`. Delayed ~15 min |
| `GET /ru/fuel?weeks=4` | **x402: $0.0015 USDC** | Rosstat weekly average retail fuel prices, Russia: AI-92, AI-95, AI-98+, diesel, all petrol (`rosstat.gov.ru/storage/mediabank/nedel_sred_cen.xlsx`): `{as_of, prices:[{fuel, price, prev_price, change, change_pct, change_4w_pct, change_ytd_pct, history[weeks+1]}]}`. Updated weekly (Wednesdays, prices as of the Monday); cache 6 h, a stale copy is served up to 14 days if Rosstat is down |
| `GET /tg/channel/latest?channel=markettwits&limit=20` | **x402: $0.002 USDC** | newest posts of a **public** Telegram channel from its web preview `t.me/s/<channel>` (up to 4 pages): `{channel, title, subscribers, count, items:[{id, channel, date, text, views, link, media[], edited, forwarded_from?}]}` newest first, `limit` 1-50. Channel name `^[A-Za-z][A-Za-z0-9_]{3,31}$` (`@x`, `t.me/x` accepted); no such channel / no public preview → 404 (not settled) |
| `GET /tg/search?q=oil&channels=a,b` | **x402: $0.003 USDC** | Telegram's own in-channel search (`t.me/s/<ch>?q=`) across 1-5 public channels, merged newest first (`limit` 1-50, default 20): `{query, channels, count, per_channel:[{channel, count, error?}], items}`; per-channel errors allowed, 404 if all channels unknown, 502 if all failed. `q` 1-100 chars |
| `GET /alerts/price?url=PRODUCT_URL&target_price=RUB` | **(hidden from discovery)** x402: $0.0025 USDC** | price-drop alert (same live chain as `/product/monitor`): `{triggered, current_price, target_price, currency, diff_abs, diff_percent, in_stock, marketplace, product_id, url, title, note?, supported_marketplaces, checked_at}`; `triggered` = current ≤ target **and in stock**. **Wildberries works; Ozon URLs are accepted but currently blocked by Ozon's anti-bot → 502, not settled.** Bad url / target_price → 400 before payment |
| `GET /alerts/news?q=oil,OPEC&since=ID_OR_ISO&match=any` | **x402: $0.002 USDC** | new **high-importance** items matching 1-10 keywords (comma or space separated; `match=any` default, `all` = every keyword) newer than `since`: a news id (same cursor as `/news/since`: `id > since`) or an ISO 8601 time (published after it); default last 24 h. `{triggered, count, items[≤20]:{id, published_at, importance, headline, text_en, source_url, matched}, latest_id, next_since}`; pass `next_since` back on the next poll |
| `GET /alerts/fx?code=USD&min=75&max=95` | **x402: $0.0015 USDC** | official CBR rate (as `/ru/fx`, RUB per 1 unit) vs a band (`min` and/or `max`): `{triggered, code, rate, min, max, breach:"below_min"|"above_max"|null, distance, date, change_pct}`. Bad code / bounds / min>max → 400 before payment; code not quoted by CBR → 404, cbr.ru down → 502 (neither settled) |
| `GET /digest/daily?limit=7` | **x402: $0.005 USDC** | daily Russia market digest: `key_rate` (CBR), `fx` (USD/EUR/CNY with change), `fuel` (Rosstat weekly; 8 s budget, **null + note if Rosstat is slow**, call still succeeds), `news.top` (high-importance items of the last 24 h, `limit` 1-20) + `top_topics`, `partial`, `notes`. 502 (not settled) only if both key rate and FX fail |
| `GET /search/web?q=bitcoin+etf&limit=5` | **x402: $0.005 USDC** | web search results (`title`, `url`, `snippet`) via Bing Search RSS with DuckDuckGo HTML and Wikipedia Search fallbacks (`limit` 1-10, 5 min cache) |
| `GET /page/text?url=https://example.com` | **x402: $0.006 USDC** | extract clean main text / markdown (`title`, `description`, `text`, `word_count`, `truncated`) from a public http/https URL with SSRF protection (blocks localhost/private/metadata IPs including after DNS and redirects; 2 MB / 12 s cap) |
| `GET /crypto/price?symbol=BTC&currency=usd` | **x402: $0.001 USDC** | live crypto spot price, 24h change %, volume and market cap (CoinGecko primary, OKX & Kraken public fallbacks; 30 s cache) |
| `GET /crypto/whales?token=BTC&limit=10` | **x402: $0.005 USDC** | real public whale activity: largest recent OKX spot trades + buy/sell USD flow, BTC mempool txs (mempool.space), and Ethereum ERC-20 holder/transfer stats (Ethplorer) |
| `GET /crypto/funding?symbol=BTC` | **x402: $0.003 USDC** | perpetual swap funding rate, annualized yield %, next funding time, mark price & open interest (OKX primary, Kraken Futures fallback; 60 s cache) |
| `GET /ai/summarize?text=...&sentences=3` | **x402: $0.004 USDC** | fast local extractive summary & keywords (no external LLM; English & Russian; `sentences` 1-10) |
| `GET /predict/markets?q=fed+rate&venue=all` | **x402: $0.005 USDC** | prediction markets: event title, url, volume, close date and outcome prices (0-1 = implied probability) from Polymarket (gamma public-search) and Kalshi (series catalogue + open events); `venue` polymarket, kalshi or all (default all), `limit` 1-25; 60 s cache |
| `GET /stocks/quote?symbol=AAPL` | **x402: $0.005 USDC** | stock / ETF / index / FX quote: price, previous close, change, day high/low, volume, 52-week range (Yahoo Finance chart API, CNBC quote fallback; 60 s cache). Unknown symbol → 404 |
| `GET /stocks/history?symbol=AAPL&range=1mo` | **x402: $0.005 USDC** | OHLCV candles plus period change, high and low (Yahoo Finance chart API; stockanalysis.com fallback for US daily data); `range` 1d, 5d, 1mo, 3mo, 6mo, 1y, 2y, 5y; `interval` 1d, 1wk, 1mo; 5 min cache |
| `GET /sec/filings?ticker=AAPL&form=8-K` | **x402: $0.005 USDC** | latest SEC EDGAR filings for a ticker or CIK (data.sec.gov submissions): form, filing/report dates, accession number, items, document and index links; optional `form` filter (8-K, 10-K, 10-Q, 13F matches 13F-HR ...), `limit` 1-40; 10 min cache |
| `GET /crypto/derivatives?symbol=BTC` | **x402: $0.004 USDC** | OKX public derivatives data: swap open interest and 24h change, hourly OI history, long/short account ratio, recent filled liquidation orders, last 21 funding rates; Hyperliquid fallback (OI and funding only); 60 s cache |
| `GET /crypto/sentiment?limit=10` | **x402: $0.002 USDC** | crypto Fear & Greed index (alternative.me) with previous day, week ago and history, plus CoinGecko trending coins; `limit` 1-15; partial if one source fails; 5 min cache |
| `GET /crypto/dex?q=PEPE` | **x402: $0.003 USDC** | DEX pairs from DexScreener by token symbol/name, token address or pair address: chain, dex, price USD, liquidity, volume, price change, FDV, market cap; optional `chain`, `limit` 1-30; none → 404; 30 s cache |
| `GET /ai/prompt-injection?text=...` | **x402: $0.003 USDC** | local rule-based prompt-injection check (English & Russian, no external LLM): verdict safe / suspicious / malicious, score and matched signals with weights; heuristic, not a guarantee |
| `GET /weather?city=Moscow&days=3` | **x402: $0.002 USDC** | current weather and daily forecast for a city (Open-Meteo geocoding + forecast, MET Norway fallback); `days` 1-7 (default 3); unknown city → 404; 10 min cache |
| `GET /crypto/brief?symbol=BTC` | **x402: $0.008 USDC** | combo: spot price, funding rate, derivatives (open interest, long/short ratio, liquidations), top 5 whale trades and sentiment fetched in parallel: `{symbol, fetchedAt, price, funding, derivatives, whales, sentiment, sources_ok, partial, errors}`; a failed part is `null` and listed in `errors`; 200 if at least 2 of 5 parts succeed, else 502 (not settled) |
| `GET /stock/brief?symbol=AAPL` | **x402: $0.008 USDC** | combo: stock quote, 5 latest SEC EDGAR filings and up to 5 recent MarketTwits news items mentioning the ticker or company: `{symbol, fetchedAt, quote, secFilings, news, sources_ok, partial, errors}`; 200 if the quote or SEC filings succeed, else 502 (not settled); news never fails |
| `GET /macro/brief?hours=24` | **x402: $0.008 USDC** | combo: sectioned MarketTwits macro digest of the last N hours (central banks, macro data, energy, geopolitics), top Fed/rates and recession prediction markets (Polymarket/Kalshi), official CBR FX rates USD/EUR/CNY and crypto Fear & Greed + trending coins, fetched in parallel: `{fetchedAt, hours, newsDigest, predictionMarkets, fx, cryptoSentiment, sources_ok, partial, errors}`; `hours` 1-168 (default 24), non-numeric `hours` -> 400 before payment; 200 if at least 2 of 4 parts succeed, else 502 (not settled) |
| `GET /polymarket/brief?query=fed&limit=5` | **x402: $0.008 USDC** | combo: Polymarket events with outcome prices (implied probabilities), volume and liquidity (top events by 24h volume when `query` is omitted, otherwise matching `query`), matching Kalshi markets with yes probabilities and up to 5 related MarketTwits news items, fetched in parallel: `{fetchedAt, query, limit, polymarket, kalshi, news, sources, source_status, sources_ok, degraded, partial, errors}`; `query` optional (<=100 chars), `limit` 1-10 (default 5); 200 if Polymarket succeeds or at least 2 of 3 parts succeed, else 502 (not settled) |
| `GET /defi/brief?chain=Base&token=ETH` | **x402: $0.008 USDC** | combo: DeFiLlama chain TVL with rank, top protocols by TVL, chain DEX volume and stablecoin supply; top DEX pairs by liquidity for a token (DexScreener, GeckoTerminal fallback); perpetual funding for the token and crypto Fear & Greed + trending coins, fetched in parallel: `{fetchedAt, chain, token, tvl, dexPairs, market, sources, source_status, sources_ok, degraded, partial, errors}`; `chain` default Base, `token` default ETH; 200 if at least 2 of 3 parts (TVL, DEX pairs, funding/sentiment) succeed, else 502 (not settled) |
| `GET /admin/product-probe?url=` | `Authorization: Bearer <INGEST_TOKEN>` | diagnostic: same fetch logic without cache, returns result or the per-upstream errors; `&op=compare|monitor|history` or `&op=news-since|news-movers|news-country|news-data-surprises|news-sentiment|news-digest` or `&op=ru-fx|ru-key-rate|moex-quote|moex-index|moex-movers|ru-fuel|tg-latest|tg-search` or `&op=alerts-price|alerts-news|alerts-fx|alerts-digest` (+ that route's params) runs the paid logic without payment and returns `{ok, op, status, ms, body}`; not in OpenAPI |
| `GET /openapi.json` | free, CORS `*` | OpenAPI 3.1 discovery doc for x402scan / agentcash (network, price, payTo from live config) |
| `POST /ingest` | `Authorization: Bearer <INGEST_TOKEN>` | one item or an array; dedupe by id; 401 bad token; 404 if `INGEST_TOKEN` unset |

The six analytics routes have fixed prices (independent of `NEWS_PRICE`) and use the same `q` matching and
pre-payment validation as `/news/search`; a non-numeric `hours`/`limit` also returns 400 before payment.
The summary is deterministic (no LLM): a lead sentence (`N matching items since <time>; X high-importance.`)
plus the de-duplicated first sentence/headline of the matching items, high-importance first, then newest.
`/product/info` (in `product.mjs`): Wildberries tries the public card API `card.wb.ru/cards/v4|v2|v1/detail` (price in kopecks,
rating, feedbacks, stock), then the page JSON-LD, then the static CDN (`basket-NN.wbbasket.ru` card.json + feedbacks +
weekly `price-history.json`; then `price.as_of` is set, availability is `unknown`, prices older than 60 days are refused).
Ozon tries the page JSON-LD, then `composer-api.bx/page/json/v2`. Both marketplaces run anti-bot protection that often blocks
datacenter IPs; then the route answers 502. x402 v2 (`exact` on EVM = "authorization" flow) verifies the payment before the
handler and settles only if the handler's status is < 400, so a 4xx/5xx is never charged.
**RU data and Telegram routes** (`ru-data.mjs`, `tg.mjs`, `upstream.mjs`). Each upstream call goes direct first (8 s; Rosstat 15 s)
and, if that fails (network error, timeout or a non-2xx status), once more through `PROXY_URL` (disable with `DATA_PROXY_FALLBACK=0`); a host
that only worked through the proxy goes proxy-first for an hour. Responses are cached in memory (CBR 30 min/7 d, key rate 3 h,
MOEX 30-60 s, Rosstat 6 h, Telegram 2 min) with a stale copy served if the upstream is down; failures with no cached copy → 502
`upstream_unavailable` (not settled). rosstat.gov.ru uses the Russian Trusted Root CA, which is not in Node's trust store: the public
Root + Sub CA certificates are bundled in `ru-ca.mjs` and used only for Rosstat requests (verification stays on).
MOEX ISS data is public and delayed ~15 min; Telegram routes read only public web previews.
**Marketplace proxy (optional).** Wildberries/Ozon block datacenter IPs, so `/product/info` (and the admin probe) can go
through an HTTP(S)/SOCKS5 proxy in Russia. Only these marketplace fetches use it as the first path; the RU data / Telegram routes below use it only as a fallback.
`PROXY_URL` (e.g. `http://user:pass@1.2.3.4:3128`, also `https://`, `socks5://`) takes priority over
`PROXY_HOST`/`PROXY_PORT`/`PROXY_USER`/`PROXY_PASS`. `PROXY_SCOPE` (default `wb,ozon`) selects the marketplaces;
`PROXY_FALLBACK_DIRECT` (default `true`) retries directly when the proxy path fails (proxy phase ≤ 9 s, direct ≤ 6 s).
With the proxy the live paths are tried first (card.wb.ru; Ozon page/composer); the WB static CDN stays the last resort.
Responses carry `via: "proxy"|"direct"`; `/health` shows only `proxy_configured: true|false`; credentials and the proxy
host are masked in errors and never logged. Without a proxy the behaviour is unchanged (`via: "direct"`).
Proxy on a Russian VPS (Ubuntu/Debian, as root; squid with basic auth, CONNECT :443 only, systemd, ufw/iptables):
`curl -fsSL https://raw.githubusercontent.com/Croomee/x402-markettwits-news/main/scripts/beget-proxy-setup.sh | bash`
(`| bash -s -- 8080 --reset` for another port / new credentials). It prints `PROXY_URL=...`; set that on Render.

Logic lives in `news-logic.mjs`; `npm test` runs its unit tests.

Default network: **Base mainnet `eip155:8453`** (USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, resolved
automatically by `@x402/evm` from the `$` price), via the **Coinbase CDP facilitator**
(`https://api.cdp.coinbase.com/platform/v2/x402`, authenticated with `CDP_API_KEY_ID` / `CDP_API_KEY_SECRET` through
`createFacilitatorConfig()` from `@coinbase/x402`, which signs a per-request CDP JWT).

Facilitator selection: CDP keys set → CDP; otherwise `FACILITATOR_URL` (default `https://x402.org/facilitator`,
testnet only). On mainnet without CDP keys and with the x402.org facilitator the server refuses to start.
Testnet: `X402_NETWORK=eip155:84532` (Base Sepolia, USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`) without CDP keys.

### Item schema (also the JSONL line format)
```json
{"id":389638,"source_url":"https://t.me/markettwits/389638","published_at":"2026-10-20T12:20:00Z",
 "importance":"high","text_en":"...","posted_to_x":true,"buffer_post_id":"6ad7...","stored_at":"2026-10-20T12:23:03Z"}
```
`id`, `published_at`, `importance` (high|medium|low) and `text_en` are required; the rest is filled in.
The server keeps the newest 500 items in memory and appends new ones to `NEWS_FILE` (default `./data/news.jsonl`)
best-effort; on startup and whenever the file changes it is re-read.

### Server-side loading (autoload)
By default the server refills itself from the public preview `https://t.me/s/markettwits`: a backfill on startup
(about 300 posts) and a refresh every 5 minutes for new posts. Russian posts are translated to English with the free
Google Translate endpoint (no key; machine translation, so quality is below the earlier hand/LLM translations),
Cyrillic hashtags are mapped to the English hashtags used before, sponsored posts are skipped, and `importance` is
`high` when the post carries Telegram's ❗️ breaking marker, otherwise `medium`. Items are merged with `POST /ingest`
and deduped by id (an item already in the store is never overwritten); the 500-item cap applies. Failures of t.me or
the translator are logged and retried on the next run; they never crash the server. `/health` reports `autoload` status.

| Var | Default | |
|---|---|---|
| `NEWS_AUTOLOAD` | enabled | `0` disables server-side loading |
| `NEWS_AUTOLOAD_INTERVAL_SEC` | `300` | refresh interval (minimum 60) |
| `NEWS_AUTOLOAD_TARGET` | `300` | posts to backfill on startup (max 500) |
| `NEWS_AUTOLOAD_CHANNEL` | `markettwits` | public channel to load |

## Configuration (env)
| Var | Default | |
|---|---|---|
| `PAY_TO_ADDRESS` | — (required) | receiving wallet; server refuses to start without it unless `DEV_MODE=1` |
| `X402_NETWORK` | `eip155:8453` | Base mainnet; `eip155:84532` = Base Sepolia |
| `CDP_API_KEY_ID` | — | CDP facilitator (required on mainnet) |
| `CDP_API_KEY_SECRET` | — | CDP facilitator (required on mainnet) |
| `FACILITATOR_URL` | `https://x402.org/facilitator` | used only without CDP keys |
| `NEWS_PRICE` | `$0.0015` | price of `/news/latest`, `/news/important`, `/news/search` (was `PRICE`, renamed) |
| `INGEST_TOKEN` | — | enables `POST /ingest` |
| `PASS_SECRET` | — | HMAC key for day-pass tokens; if unset, a stable key is derived from `INGEST_TOKEN` / `CDP_API_KEY_SECRET` and a warning is logged |
| `PASS_MAX_CALLS` | `1000` | calls allowed per day pass |
| `PORT` / `HOST` | `4021` / `0.0.0.0` | Render sets `PORT` |
| `NEWS_FILE` | `data/news.jsonl` | |
| `PUBLIC_URL` | — | `servers[0].url` in `/openapi.json`; default = request proto/host |
| `PROXY_URL` | — | optional marketplace proxy for `/product/info` (http/https/socks5); or `PROXY_HOST`/`PROXY_PORT`/`PROXY_USER`/`PROXY_PASS` |
| `DATA_PROXY_FALLBACK` | `1` | `0` disables the `PROXY_URL` fallback for the RU data / Telegram routes |
| `PROXY_SCOPE` | `wb,ozon` | which marketplaces use the proxy |
| `PROXY_FALLBACK_DIRECT` | `true` | retry directly if the proxy path fails |
| `DEV_MODE` | — | `1` = run without payments (local only) |

## Headless-browser parser (WB / Ozon anti-bot)

Plain HTTP requests to Wildberries/Ozon are blocked even from Russian residential IPs (WB `wbaas` 403/498 token
challenge, Ozon `?__rr=1` / `abt` challenge). `parser/` is a small Playwright + Chromium service for a VPS that loads
the real page through the residential proxy, lets the site's own JavaScript pass the challenge, and then reads the
site's own JSON (WB `__internal/u-card/cards/v4/detail`; Ozon entrypoint-api / ld+json).

- `GET /parse?url=<WB or Ozon product URL>` (or `POST {"url": ...}`), header `Authorization: Bearer $PARSER_TOKEN`.
  200 → `{ok, source, product_id, url, title, price, old_price, currency, rating, reviews_count, in_stock, availability,
  brand, seller, data_source, fetched_at, ms, cached}`. 400 invalid url, 401 bad token, 404 product not found,
  502 `blocked` (anti-bot, e.g. Ozon captcha), 504 timeout, 503 queue full. `GET /health` (no auth).
- One shared browser/context: cookies and the WB token are reused (and saved to `STATE_DIR`), so after the first
  cold request (~10–20 s incl. challenge) WB items take well under a second. Concurrency 2, 25 s per request,
  10 min cache; images/fonts/media are not downloaded (saves residential-proxy traffic).
- Chromium cannot use a SOCKS5 proxy with a password, so a `socks5://` / `socks5h://` `PROXY_URL` is served through a
  built-in loopback HTTP-CONNECT bridge (`parser/bridge.mjs`). `http://USER:PASS@host:port` proxies are passed to
  Chromium directly.
- Memory: Chromium with a warm WB tab ≈ 500–800 MB. On < 1.5 GB RAM the setup script sets `CONCURRENCY=1` and
  `LOW_MEMORY=1` (fewer renderer processes, smaller JS heap); it adds a 2 GB swapfile when RAM < 2 GB and there is no
  swap. The unit has `MemoryMax=1200M` and restarts daily. The SOCKS bridge refuses Chromium's own Google background
  hosts (`BRIDGE_DENY`) so they don't consume proxy traffic.
- Setup script: logs every step to `/var/log/x402-parser-setup.log` and prints the failing step + log tail; `--debug`
  for `set -x`. Node 20 goes to `/usr/local` from the official tarball (nodejs.org → npmmirror.com), leaving an apt
  nodejs (e.g. Ubuntu 24.04's v18) untouched; NodeSource is only a fallback. npm falls back to registry.npmmirror.com,
  Chromium to npmmirror.com/mirrors/playwright, then the distro `chromium` package (Debian; not Ubuntu's snap).

Install / update on the VPS (root; re-run to update, keeps the token):

```bash
PROXY_URL='socks5h://USER:PASS@v2.proxyempire.io:5000' \
  bash <(curl -fsSL https://raw.githubusercontent.com/Croomee/x402-markettwits-news/main/scripts/beget-parser-setup.sh)
```

It prints `PARSER_URL` and `PARSER_TOKEN`; set both on Render. `/product/info` then calls the parser first
(timeout `PARSER_TIMEOUT_MS`, default 30 s), returns `via: "browser"`, and on any parser failure falls back to the
existing proxy/direct chain. 400-before-payment / 402 / settle-only-on-2xx are unchanged; a 502 is still never charged.
Security: the parser is protected only by the bearer token over plain HTTP (Render has no static egress IPs to
allow-list). Keep the token secret, rotate it with `--reset-token`, and put it behind HTTPS (e.g. Caddy) when possible.

## Remote MCP endpoint (`POST /mcp`)
The server also speaks MCP directly over Streamable HTTP at **https://x402-markettwits-news.onrender.com/mcp** (JSON-RPC 2.0, JSON responses, stateless):
- `GET /mcp` - free JSON discovery card (endpoint URL, methods, tool count, auto-paying client).
- `POST /mcp` with `{"jsonrpc":"2.0","id":1,"method":"tools/list"}` - `initialize`, `ping`, `tools/list` (59 tools, same names as the npm package) and `notifications/initialized` (202) are free.
- `tools/call` forwards to the matching paid GET route, passing through the `PAYMENT-SIGNATURE` (or `X-PAYMENT`) header of the POST. Paid 200 -> tool result with the JSON; unpaid 402 -> tool result with `isError: true` and the x402 `paymentRequired` challenge (price, payTo, network) plus instructions. Clients that cannot attach payment headers can use `npx -y x402-markettwits-mcp`, which pays automatically.

## Response cache (`X-Cache`)
Hot paid routes cache successful upstream JSON in memory for a few seconds: 15 s for `/crypto/price`, `/crypto/funding`, `/crypto/derivatives`, `/crypto/dex`, `/crypto/brief`, `/stocks/quote`; 30 s for `/crypto/whales`, `/crypto/sentiment`, `/predict/markets`, `/stock/brief`, `/macro/brief`, `/polymarket/brief`, `/defi/brief`; 60 s for `/sec/filings`, `/weather`. Responses carry `X-Cache: HIT` or `X-Cache: MISS`. Only the upstream data is cached: every call is still paid via x402 as usual, and errors (400/404/502) are never cached. Max 500 entries (LRU).

## MCP server (`mcp/`)
`mcp/` is a separate, publish-ready npm package: **`x402-markettwits-mcp`**. It is a stdio MCP server with one tool
per paid endpoint (59 listed; 4 Wildberries routes are hidden from discovery while the WB parser is offline); the tools are generated from the live `/openapi.json` at startup, falling back to a bundled
snapshot. Calls are auto-paid with `@x402/fetch` + `@x402/evm` from `X402_PRIVATE_KEY`, capped at
`X402_MAX_PAYMENT_USD` (default $0.10) per call. Premium reports cost up to $0.10 per call and are allowed by the default cap. Setting `X402_MAX_PAYMENT_USD=0.02` restricts the client to cheap routes (all non-premium routes cost $0.015 or less). Any payment above the cap is refused before signing. See [mcp/README.md](mcp/README.md). It is not part of the Render build
(the root `npm ci` ignores it).

## Paid monitor (`scripts/paid-monitor.mjs`)
Each run makes **one real paid call**, rotating hourly through cheap endpoints:
- `/ru/fx` $0.001
- `/ru/key-rate` $0.001
- `/news/since` $0.001
- `/moex/index` $0.0015
- `/tg/channel/latest` $0.002

It checks:
- HTTP 200
- `PAYMENT-RESPONSE` with `success` and a tx hash
- payTo is ours
- a sane body (it also alerts if the news store is empty)
- the tx receipt on Base
- the wallet's USDC balance

On failure it prints a JSON line and `ALERT …` on stderr, appends the line to `MONITOR_LOG`
(default `~/.x402-monitor/paid-monitor.jsonl`), exits 1 and sends a Telegram message when `TG_BOT_TOKEN` + `TG_CHAT_ID`
are set. It also sends a "recovered" message after a failure, and a low-balance warning at most once a day.
`--dry-run` pays nothing: it checks `/health` and the 402 challenge (amount, payTo, network, Bazaar) of every group.
Exit codes: 0 ok, 1 failure, 2 config error.

```bash
cd mcp && npm ci --omit=dev && cd ..          # the monitor uses the MCP package's x402 client
node scripts/paid-monitor.mjs --dry-run
X402_PRIVATE_KEY_FILE=~/.x402-monitor/key node scripts/paid-monitor.mjs [--group cbr-fx] [--no-telegram]
```

Hourly on a VPS (Beget) with a systemd timer (env file from `scripts/paid-monitor.env.example`, chmod 600):
```ini
# /etc/systemd/system/x402-monitor.service
[Unit]
Description=x402 paid monitor
After=network-online.target
[Service]
Type=oneshot
User=USER
EnvironmentFile=/etc/x402-monitor.env
ExecStart=/usr/bin/node /opt/x402-markettwits-news/scripts/paid-monitor.mjs

# /etc/systemd/system/x402-monitor.timer
[Unit]
Description=x402 paid monitor, hourly
[Timer]
OnCalendar=hourly
RandomizedDelaySec=120
Persistent=true
[Install]
WantedBy=timers.target
```
`systemctl daemon-reload && systemctl enable --now x402-monitor.timer`; logs: `journalctl -u x402-monitor`.
Or cron: `7 * * * * set -a; . /etc/x402-monitor.env; set +a; node /opt/x402-markettwits-news/scripts/paid-monitor.mjs >/dev/null 2>&1`.

Cost: one paid call an hour is about 720 calls a month, averaging $0.0013, so about $0.94 of USDC a month moves from the hot wallet to our own
payTo (net zero, but top up the hot wallet from payTo now and then). The real cost is the facilitator: the CDP x402 facilitator
gives 1,000 free settlements a month, then $0.001 each, so $0–$0.72 a month depending on real customer volume. Buyers pay no gas
(EIP-3009).

## Run locally
```bash
npm ci
cp .env.example .env   # fill in INGEST_TOKEN
node --env-file=.env server.mjs
curl -i localhost:4021/news/latest          # 402 + PAYMENT-REQUIRED header (base64 JSON)
curl -s -D- -o /dev/null localhost:4021/news/latest | grep -i payment-required | cut -d' ' -f2 | base64 -d
```

## Deploy on Render
1. Render dashboard → **New → Blueprint**, pick this GitHub repo (uses `render.yaml`),
   or **New → Web Service**: runtime Node, build `npm ci`, start `node server.mjs`, health check `/health`.
2. Set `PAY_TO_ADDRESS`, `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET` (prompted; `sync: false`). `INGEST_TOKEN` is auto-generated by the blueprint —
   copy it from the service's Environment tab.
3. After deploy: `curl https://<service>.onrender.com/health` → 200; `/news/latest` → 402.
4. Feeding data: on the machine that produces translations, put the service URL in `api_url.txt` and the token
   in `ingest_token.txt` (chmod 600) and run `push_to_api.sh` (POSTs the newest 50 items; server dedupes).

Notes: Render free instances sleep after ~15 min idle (first request is slow) and have an ephemeral disk —
the in-memory/file store is lost on restart/redeploy, and is refilled by the next push (newest 50).
For durable history use a paid instance with a persistent disk or an external DB.

## Paying client
Use `@x402/fetch` or `@x402/axios` with a Base wallet holding USDC (mainnet), or testnet USDC on Base Sepolia
(https://faucet.circle.com) when running with `X402_NETWORK=eip155:84532`.

## Discovery (x402scan)
`GET /openapi.json` follows the agentcash/x402scan discovery spec v1: `info.x-guidance`, `info.contact.email`,
and on the paid operation `responses.402` plus structured
`x-payment-info: {"price":{"mode":"fixed","currency":"USD","amount":"0.0015"},"protocols":[{"x402":{...}}]}`.
The runtime 402 challenge also carries the Bazaar extension (`extensions.bazaar`, input/output schema).
Check with: `npx @agentcash/discovery discover <origin> -v` and `npx @agentcash/discovery check <origin>/news/latest`.
Register at https://www.x402scan.com (Add Server → origin URL).

## Discovery notes
`/product/info`, `/product/compare`, `/product/monitor` and `/alerts/price` are temporarily hidden from discovery outputs (`/openapi.json`, `GET /`, `agents.json`, `llms.txt`, MCP tools) while the Wildberries parser VPS is offline and `card.wb.ru` answers 403. The routes themselves still work as before for direct callers. To re-enable, clear `HIDDEN_FROM_DISCOVERY` in `server.mjs`, restore their entries in `agents.json` / `llms.txt` and regenerate `mcp/openapi.snapshot.json`. `/product/history` stays listed (it uses WB's public weekly price CDN).

`.github/workflows/keep-warm.yml` pings `/health` every 10 minutes so the free Render instance stays awake.


## Free preview, stats and new paid routes

Free previews (no payment): `GET /preview?path=/crypto/price` or `GET /crypto/price?preview=1`. The response is marked `"preview": true` and contains a small sample: the last successful paid response captured for that route, or the stored example from the route definition. Previews never call upstreams and are rate-limited per IP (60/minute).

`GET /stats` is free and returns aggregates only (since process start and last 24h): settled paid calls, USDC total, per-route counts and revenue, unique payer count. Raw payer addresses are not returned. Records are kept in memory and appended best-effort to `data/paid-calls.jsonl` (ephemeral on Render).

Payments are verified before the handler runs and settled only after the handler finishes with a status below 400. A 4xx/5xx response, including upstream 502 and timeouts, cancels settlement, so the caller is not charged.

New paid routes:

| Route | Price |
| --- | --- |
| `GET /crypto/prices?symbols=BTC,ETH,SOL` (up to 10) | $0.004 |
| `GET /stocks/quotes?symbols=AAPL,MSFT,NVDA` (up to 10) | $0.01 |
| `GET /market/brief` | $0.015 |
| `GET /token/due-diligence?token=ETH` | $0.015 |
| `GET /ru/brief` | $0.008 |

Alert polling: `/alerts/news` returns `next_since`; pass it back as `since`. `/news/alerts/check` and `/news/alerts/new` accept optional `since` (item id or ISO time) and return `next_since`. `/news/since?id=` is the incremental feed cursor.

## Integrations

Ready-to-use agent framework packages live in [`integrations/`](integrations/README.md): `x402-markettwits-agentkit` (Coinbase AgentKit), `x402-markettwits-langchain` (LangChain.js and Python) and `plugin-x402-markettwits` (ElizaOS). They generate one tool per paid route from the OpenAPI snapshot and pay automatically in USDC on Base with `X402_PRIVATE_KEY` (AgentKit can also pay with the agent's EVM wallet).
