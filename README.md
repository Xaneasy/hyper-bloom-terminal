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

## Notes
- Built with Tauri 2, React and TypeScript. Charts by [TradingView Lightweight Charts](https://www.tradingview.com/lightweight-charts/) (once added).
- Not affiliated with Bloomberg L.P.
