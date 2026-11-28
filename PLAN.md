# Hyper Bloom Terminal (HBT)

## Status
Mode: interactive
Phase: plan
Current milestone: none (planning)
Branch: feat/v1-foundation
Last updated: 2026-11-29

## Scope
- Idea: A modern, practical alternative to the Bloomberg Terminal. Out of the box it is a clean
  dashboard for everyday retail traders; underneath it is a fully customizable tiled workspace
  (split, resize, tab, pop out to other monitors). It is built for quants too: every piece of data
  is easy to pull out through a Python SDK, a local API, and a local Parquet/DuckDB store.
  Features that need a backend we don't have (chat, broker execution, paid feeds) ship as clean
  plug-in interfaces with honest empty states.

- Core rule — no mock data, ever: a panel shows real data from a free source, or an explicit
  empty state that says what the panel is for and what provider/key it needs
  (e.g. "Not connected — Level 2 order book. Needs a depth-data provider."). Every value is tagged
  with source, fetch time and delayed/real-time.

- Must have:
  - **Shell & look**: dark graphite + brushed-silver theme built on design tokens; rigid tile grid
    of rounded "bubble" panels; modern command palette (Cmd/Ctrl+K) with plain-language search
    ("AAPL chart") and optional Bloomberg-style mnemonic aliases (DES, GP, FA…) for people
    switching over.
  - **Workspace engine**: split / resize / tab / maximize panels; drag panels between tiles;
    pop a panel or group out into its own native window (multi-monitor); link panels by
    color group so picking a ticker in one updates the others; save/load/named layouts;
    a sensible retail default layout on first launch.
  - **Data layer (Rust)**: pluggable provider trait; keyless providers on first launch
    (Yahoo Finance unofficial endpoints, SEC EDGAR, US Treasury yield data, crypto exchange
    WebSockets); optional free-key providers in Settings (Finnhub, Alpaca, FRED); keys stored
    in the OS keychain, never in files; rate limiting, retries, explicit error states.
  - **Panels (Bloomberg equivalents)**: Quote/Description (DES), Chart with indicators (GP),
    Watchlist/Monitor, Market overview / world indices (WEI), Movers (MOST), News (CN/TOP),
    Financial statements (FA, from EDGAR), Filings (CF), Insider trades (Form 4) and
    institutional holders (13F), Options chain (OMON), Screener (EQS), Earnings calendar,
    Economic calendar + series (ECO/FRED), Yield curve (GC), FX (WCRS), Commodities/futures,
    Crypto with live trades/order book, Heatmap (IMAP), Correlation matrix (CORR, computed
    locally), Portfolio (manual + CSV import, P&L), Price alerts (local, real), Notes.
  - **Plug-in-ready empty states**: Chat (IB), Broker execution (EMSX), equity Level 2,
    paid news wires, bonds/credit, ESG — each with a documented interface so a real service
    can be added later without UI changes.
  - **Quant layer**:
    - Local REST + WebSocket API on localhost (token-protected) exposing everything panels use.
    - Python SDK (`hyperbloom`, pip-installable) with Bloomberg-familiar calls `bdp` / `bdh` /
      `bdib` plus modern names, returning pandas or Polars DataFrames — porting an xbbg script
      is mostly an import change.
    - Local data store: everything fetched is cached as Parquet and queryable by SQL (DuckDB);
      provenance columns (source, fetched_at, as_of, delayed).
    - Every panel: export CSV / Parquet / JSON and "Copy as Python" (the SDK call that
      reproduces the panel).
- Out of scope (v1):
  - In-app scripting / backtesting (stretch milestone; quants can backtest via the SDK).
  - Real chat service, real order execution, paid data feeds (interfaces only).
  - Mock / simulated market data of any kind.
  - Mobile app, cloud sync, user accounts.
  - Survivorship-bias-free history (free sources don't have delisted coverage — documented, not hidden).
- Stack: Tauri 2 desktop app. Rust backend (providers, cache, DuckDB store, local API server).
  React + TypeScript + Vite frontend. Python SDK package (venv + hatchling; uv not installed).
  Library shortlist in docs/RESEARCH.md; each confirmed with the user before adding.
- Done when:
  1. A fresh install launches with no keys into the default retail layout, and every panel in
     it shows real data (or a clear, labelled empty state — never fake numbers).
  2. All panels listed above exist and either work on keyless/free-key data or show their
     documented empty state.
  3. You can split, resize, tab, maximize and rearrange panels, pop a panel into a second window,
     link panels by ticker group, and save/restore named layouts across restarts.
  4. Command palette opens any panel for any ticker by plain text or mnemonic.
  5. With HBT running, `pip install` of the SDK then `hbt.bdh("AAPL", "close", start, end)`
     returns a DataFrame matching the Chart panel; `bdp` and `bdib` work too; the WebSocket
     streams live crypto ticks.
  6. Every panel exports CSV/Parquet/JSON and offers "Copy as Python"; cached data is queryable
     with DuckDB SQL.
  7. Adding a Finnhub/FRED key in Settings visibly unlocks the panels that need it.
  8. Rust, TS and Python test suites, lint and builds pass; README covers setup, keys, SDK usage.
- Size: large (planner)
- Notes / risks:
  - Yahoo endpoints are unofficial: may rate-limit or change. Kept behind the provider trait so
    it can be swapped out.
  - Free US equity data is often delayed (~15 min) or single-venue (Alpaca IEX); the UI labels it.
  - Don't use Bloomberg's logo, colors or trademarks; "Bloomberg-equivalent" mnemonics are
    aliases only.
  - Repo lives on the iCloud-synced Desktop: build dirs use `*.nosync` names (see CLAUDE.md).

## Milestones
(to be written by planner)

## Checkpoints

## Autonomy (filled in during prep)

## Blockers

## Deferred
- In-app scripting / backtest panel — biggest effort, quants already do this in Python via the SDK.

## Log
- 2026-11-29 Scope approved. Scaffold rebuilt after iCloud evicted the first copy.
