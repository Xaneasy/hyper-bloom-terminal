# Hyper Bloom Terminal (HBT)

A modern market terminal: a clean, practical dashboard for retail traders, a fully customizable
multi-monitor tiled workspace, and first-class data access for quants (Python SDK, local API,
Parquet/DuckDB store). Real data from free sources only — panels without a data source say so.

> Status: early development. See `PLAN.md` for milestones.

## Setup
Requirements: Node 20+, Rust (stable), Xcode Command Line Tools (macOS).

```sh
npm install
```

## Commands
| What | Command |
|---|---|
| Run the desktop app (dev) | `npm run tauri dev` |
| Frontend tests | `npm test` |
| Type-check | `npm run typecheck` |
| Rust tests | `cd src-tauri && cargo test` |
| Rust lint | `cd src-tauri && cargo clippy -- -D warnings` |
| Production build | `npm run tauri build` |
| Full gate (TS, Rust, Python) | `./scripts/check.sh` |
| SDK tests | `sdk/python/.venv.nosync/bin/python -m pytest sdk/python` (add `-m live` with the app running) |

## Python SDK and local API
While HBT runs it serves a local API on `127.0.0.1:8765` (change with `"api_port"` in
`settings.json` in the app data dir). Each launch writes a fresh token to `api.json` there
(owner-only permissions); the SDK reads it, so no setup is needed.

```sh
python3 -m venv sdk/python/.venv.nosync
sdk/python/.venv.nosync/bin/pip install -e "sdk/python[polars]"
```

```python
import hyperbloom as hbt

hbt.bdp(["AAPL", "MSFT"], ["PX_LAST", "CHG_PCT_1D"])          # like xbbg; "AAPL US Equity" works too
hbt.bdh("AAPL", "PX_LAST", "2026-01-02", "2026-06-30")
hbt.bdib("AAPL", "2026-11-27", interval="5m")
hbt.sql("select symbol, count(*) from bars group by 1")        # read-only DuckDB SQL on the cache
```

Every data panel's ⋯ menu has "Copy as Python" (the SDK call that reproduces it) and CSV /
Parquet / JSON export. Routes and shapes: `docs/CONTRACTS.md` → Local API. More in
`sdk/python/README.md`.

## Notes
- Built with Tauri 2, React and TypeScript. Charts by [TradingView Lightweight Charts](https://www.tradingview.com/lightweight-charts/) (once added).
- Not affiliated with Bloomberg L.P.
