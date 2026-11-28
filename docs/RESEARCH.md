# Stack research (2026-11-29)

Findings from docs-researcher. "Unverified" items must be re-checked live before building on them.

## Recommended libraries (each approved before adding)
| Area | Choice | Version | License | Why |
|---|---|---|---|---|
| Desktop shell | Tauri | 2.13 | MIT/Apache | Native multi-window, Rust backend |
| Layout persistence | tauri-plugin-store | 2.5.1 | MIT/Apache | Official JSON store |
| API keys | `keyring` crate | 4.2 | MIT/Apache | OS keychain; keys never reach the webview. Stronghold rejected: heavy build, needs a password. Check 4.x backend features |
| Docking | dockview | 8.10 | MIT | Zero deps; split/tabs/maximize/drag/serialize/floating/popout |
| Price charts | lightweight-charts | 5.3 | Apache-2.0 | Requires TradingView attribution (NOTICE + logo/link). v5 API: `chart.addSeries(CandlestickSeries)` |
| Other charts | echarts | 6.1 | Apache-2.0 | Heatmap, correlation matrix, yield curve; canvas, tree-shakable |
| Store/SQL | duckdb (bundled) | 1.x | MIT | Parquet built in. Cold build 5-15 min |
| Local API | axum (ws) | 0.8 | MIT | Paths use `/{id}`. Bind 127.0.0.1 + token |
| HTTP | reqwest | 0.13 | MIT/Apache | Set TLS features explicitly (rustls); verify 0.13 feature names |
| WebSocket client | tokio-tungstenite | 0.30 | MIT | rustls roots feature for wss |
| Rate limiting | governor | 0.10 | MIT | One limiter per host |
| Python SDK | hatchling + httpx, pandas, websockets; optional polars+pyarrow | - | - | src layout needs `packages=["src/hyperbloom"]` |

## Tauri gotchas
- Pop-out: create `WebviewWindow` from a Rust command (JS creation is async; sync commands can deadlock on Windows). Unique label per window, route via query string. Capabilities: `"windows": ["main","panel-*"]`, `core:webview:allow-create-webview-window`, `core:window:allow-create`.
- dockview's built-in popout uses `window.open`; in Tauri prefer our own WebviewWindow pop-out + event sync. Test early.
- Cross-window events: `emit`/`emitTo`/`listen`; high-rate ticks via Rust `app.emit` or Channels.

## Free data sources
- **Yahoo (unofficial, no SLA)**: `query1.finance.yahoo.com/v8/finance/chart/{sym}` works without crumb (browser UA). `v7/quote` reportedly broke Jan 2026; `v10/quoteSummary` and `v7/options` need cookie (fc.yahoo.com) + crumb (`/v1/test/getcrumb`). Expect 429s; cache hard. Reference: yahoo-finance2.
- **SEC EDGAR**: `data.sec.gov/api/xbrl/companyfacts/CIK##########.json`, `data.sec.gov/submissions/CIK##########.json`. Descriptive User-Agent with contact required (user-configured, not hardcoded); max 10 req/s.
- **US Treasury**: XML feed `home.treasury.gov/resource-center/data-chart-center/interest-rates/pages/xml?data=daily_treasury_yield_curve&field_tdr_date_value=<year|all>`; CSV variant exists (verify URL).
- **Crypto**: Binance main hosts geo-block the US (HTTP 451). Use `data-api.binance.vision` / `wss://data-stream.binance.vision` (verify), fallback binance.us. Coinbase `wss://ws-feed.exchange.coinbase.com` public ticker/level2_batch/matches. Make base URLs configurable.
- **Free keys**: Finnhub (60/min; news, earnings calendar, WS trades ~50 symbols), FRED (~120/min), Alpaca (IEX only; 200/min; WS 30 symbols).

## Quant research summary
- Quants mostly hit Bloomberg via Python wrappers (xbbg) using `bdp`/`bdh`/`bdib`; mirroring those call shapes eases migration.
- Pain points: opaque per-terminal download limits, data can't leave the PC, painful SDK install, wrapper churn.
- Wanted: point-in-time data, provenance, Parquet + DuckDB/Polars local stores, reproducibility.
