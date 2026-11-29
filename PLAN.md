# Hyper Bloom Terminal (HBT)

## Status
Mode: unattended
Phase: build
Current milestone: M3 — Command palette, Settings + keys, Watchlist, plug-in empty states
Branch: feat/v1-foundation
Last updated: 2026-11-30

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
Conventions: every milestone gated by `scripts/check.sh` (typecheck, lint, vitest, cargo fmt/clippy
--all-targets -D warnings/test, + pytest from M4). Live-endpoint tests are `#[ignore]`/`-m live`,
run via `scripts/live_smoke.sh`. Fixtures = real recorded responses in `src-tauri/tests/fixtures/<provider>/`
and `sdk/python/tests/fixtures/`; `scripts/check_no_mock.sh` fails if app code references fixtures.
Each milestone ends with one **wiring** task (never parallel) that owns the shared files:
`src-tauri/src/lib.rs`, `src-tauri/src/request.rs`, provider registration, `src/panels/index.ts`,
`src/App.tsx`, `src/workspace/defaultLayout.ts`. Feature tasks stay in their own folders.
Stable contracts (M1/M2): `Envelope<T>{data, provenance}`, `Capability` enum, `Provider` trait +
registry, one `DataRequest` enum shared by IPC `query` and API `/v1/query`, `DataService`
(request → cache → provider → store), frontend `PanelDef` registry.

### M1: Core contracts + first live panel (M) — done when: `npm run tauri dev` opens a themed window with a Quote panel showing AAPL's real Yahoo price + provenance badge; check.sh green; registry tests pass — [done]
- Contract shapes: docs/CONTRACTS.md (written before T1.2/T1.6 so both sides match)
- [x] T1.1 Tooling: eslint (flat, typescript-eslint, react-hooks), prettier, `npm run lint`, vitest.config.ts, scripts/check.sh, scripts/check_no_mock.sh — files: package.json, eslint.config.js, .prettierrc, vitest.config.ts, scripts/* — (parallel: yes w/ T1.2, T1.6)
- [x] T1.2 Rust contracts: HbtError (thiserror → {kind,message,retryable}), Provenance{source,fetched_at,as_of,delay,cache_hit}, Envelope<T>, Bar/Quote/Interval, Capability, Provider trait, registry (capability+priority, key gating), DataRequest{Quote,Bars}, net::HttpClient stub; tests — files: src-tauri/Cargo.toml, src-tauri/src/{error.rs,request.rs}, src-tauri/src/model/*, src-tauri/src/providers/{mod.rs,registry.rs}, src-tauri/src/net/mod.rs — (parallel: yes w/ T1.1, T1.6)
- [x] T1.3 Net layer: reqwest rustls, governor per host, backoff+jitter on 429/5xx, Retry-After, configurable UA; tests — files: src-tauri/src/net/{mod.rs,retry.rs} — (parallel: yes w/ T1.4, after T1.2)
- [x] T1.4 Yahoo v8 chart provider: pure parse_chart → Bars + meta → Quote (with delay); configurable base URL; record fixtures (AAPL 1d/5m, 1y/1d, invalid); tests — files: src-tauri/src/providers/yahoo/{mod.rs,chart.rs}, src-tauri/tests/fixtures/yahoo/*, scripts/record_fixtures.sh — (parallel: yes w/ T1.3)
- [x] T1.5 DataService + `query`/`list_capabilities` commands; remove greet; strict CSP — files: src-tauri/src/service.rs, src-tauri/src/commands/*, src-tauri/src/lib.rs, src-tauri/tauri.conf.json — (parallel: no)
- [x] T1.6 Frontend foundation: design tokens (graphite + brushed silver), global CSS, typed ipc.ts, types.ts, Bubble/PanelHeader/ProvenanceBadge/EmptyState/ErrorState — files: src/theme/*, src/lib/{ipc.ts,types.ts}, src/components/* — (parallel: yes)
- [x] T1.7 PanelDef registry {id,title,mnemonics,category,requiredCapabilities,emptyState,component,defaultParams,linkable,toRequest,toPython} + Quote (DES) panel in App; tests — files: src/panels/{registry.ts,index.ts}, src/panels/quote/*, src/App.tsx, src/panels/__tests__/* — (parallel: no, after T1.6)

### M2: Workspace engine, store, Chart, pop-out (L) — done when: dockview holds Quote + Chart with split/resize/tab/maximize/drag; two named layouts survive restart; red link group drives both; a panel pops out to a second native window and stays linked; repeat bars fetch served from DuckDB (cache-hit badge); export writes CSV/Parquet/JSON — [done]
- [x] T2.1 Store: DuckDB in app data, migrations, bars/quotes tables w/ provenance cols, TTL per capability, Appender upserts, range reads, export via COPY TO; tempfile tests — files: src-tauri/src/store/{mod.rs,schema.rs,cache.rs,export.rs}, src-tauri/Cargo.toml — (parallel: yes)
- [x] T2.2 Cache into DataService + `export_data` command (dialog plugin) — files: src-tauri/src/service.rs, src-tauri/src/commands/export.rs — (parallel: no, after T2.1)
- [x] T2.3 Workspace (dockview): Workspace, PanelHost, versioned layoutSchema {version,dockview,popouts} + migrate, defaultLayout, dockview.css on tokens; tests — files: src/workspace/* — (parallel: yes)
- [x] T2.4 Layout persistence (plugin-store): named layouts + debounced autosave behind an adapter, LayoutMenu; tests — files: src/workspace/{layoutStore.ts,LayoutMenu.tsx}, tests, package.json — (parallel: no, after T2.3)
- [x] T2.5 Link groups: zustand linkStore (red/green/blue/yellow), LinkChip; Rust LinkHub + `set_link_symbol` emitting `hbt://link-changed`; tests — files: src/state/*, src/components/LinkChip.tsx, src-tauri/src/windows/{mod.rs,link.rs} — (parallel: yes)
- [x] T2.6 Chart (GP): lightweight-charts v5 candles + volume, range/interval, indicators (SMA/EMA/RSI/Bollinger) as tested pure fns; TradingView attribution + NOTICE — files: src/panels/chart/*, NOTICE — (parallel: yes)
- [x] T2.7 Pop-out: async Rust `open_panel_window` → WebviewWindow `panel-<uuid>`, `?mode=popout&state=`, close event; capabilities `panel-*`; PopoutRoot; findings in RESEARCH.md — files: src-tauri/src/windows/popout.rs, src-tauri/capabilities/default.json, src/workspace/popout.ts, src/PopoutRoot.tsx, src/main.tsx, docs/RESEARCH.md — (parallel: yes)
- [x] T2.8 Wiring — files: lib.rs, panels/index.ts, App.tsx, defaultLayout.ts, workspace/{GroupActions,Workspace,popoutSession}.ts(x) — (parallel: no)

### M3: Command palette, Settings + keys, Watchlist, plug-in empty states (M) — done when: Cmd/Ctrl+K "AAPL chart", "AAPL GP", "AAPL US Equity DES" open the right linked panel; a Finnhub key saved in Settings appears in Keychain and no command returns it (test); key add/remove updates empty states live; EDGAR contact persists; Watchlist shows real quotes; 6 plug-in panels show documented empty states — [in progress]
- [x] T3.1 Palette parser (tickers incl. "AAPL US Equity", keywords, mnemonics, `<GO>`), ranked actions; table tests — files: src/palette/parse.ts, tests — (parallel: yes)
- [x] T3.2 Palette UI (cmdk), hotkey, recents, actions — files: src/palette/*, package.json — (parallel: no, after T3.1)
- [x] T3.3 SecretStore trait (keyring + in-memory), settings (plugin-store), set/delete_api_key, key_status (bools), get/update_settings, `hbt://capabilities-changed`; tests — files: src-tauri/src/{secrets.rs,settings.rs}, src-tauri/src/commands/settings.rs, Cargo.toml — (parallel: yes)
- [x] T3.4 Settings panel — files: src/panels/settings/* — (parallel: yes)
- [x] T3.5 Plug-in traits (Chat, Execution, Depth, NewsWire, Credit, ESG) + 6 empty-state panels + docs/PLUGINS.md — files: src-tauri/src/plugins/*, src/panels/plugins/*, docs/PLUGINS.md — (parallel: yes)
- [x] T3.6 Watchlist (persisted, link on click, batched quotes under limiter) — files: src/panels/watchlist/*, src-tauri/src/providers/yahoo/quotes.rs — (parallel: yes)
- [x] T3.7 Wiring (Quotes variant, palette mount, default layout) — (parallel: no)

### M4: Local API + Python SDK (L) — done when: with the app running, `pip install -e sdk/python` works; `hbt.bdh("AAPL","close",start,end)` equals the Chart panel data (pytest -m live); bdp, bdib, `hbt.sql()` work; no-token → 401; "Copy as Python" from Quote/Chart/Watchlist runs as-is — [todo]
- [ ] T4.1 axum API on 127.0.0.1:port, per-launch token in `<app data>/api.json` (0600), bearer auth (constant-time), /v1/health, /capabilities, /query, /bars, /quote, /sql, /export; tower tests — files: src-tauri/src/api/* — (parallel: yes)
- [ ] T4.2 Read-only SQL (SELECT/WITH only, external access off, row cap); tests — files: src-tauri/src/store/sql.rs — (parallel: yes)
- [ ] T4.3 SDK `hyperbloom`: client (discovery), blp.py (bdp/bdh/bdib, xbbg ticker parsing, PX_LAST aliases), modern.py, frames.py (pandas/polars + provenance), errors — files: sdk/python/* — (parallel: yes)
- [ ] T4.4 SDK tests (MockTransport + recorded API fixtures, live marker) — files: sdk/python/tests/*, scripts/record_sdk_fixtures.py — (parallel: no, after T4.1+T4.3)
- [ ] T4.5 PanelMenu: export + Copy as Python; python.ts builders; snapshot tests — files: src/lib/python.ts, src/components/PanelMenu.tsx, panel defs — (parallel: yes)
- [ ] T4.6 Wiring (spawn API, port setting, pytest in check.sh, README SDK section) — (parallel: no)

### M5: Markets breadth via Yahoo (M) — done when: WEI, MOST, WCRS, Commodities/Futures, IMAP show real delayed-labelled data; crumb session recovers from invalid crumb (test); default layout has Market overview + Movers; SDK reaches new datasets — [todo]
- [ ] T5.1 Yahoo cookie+crumb session w/ refresh — files: src-tauri/src/providers/yahoo/session.rs — (parallel: yes)
- [ ] T5.2 Symbol universes (indices, FX, futures, sectors; symbols only) — files: src-tauri/src/universe/* — (parallel: yes)
- [ ] T5.3 Movers via Yahoo predefined screeners (verify endpoint) — files: src-tauri/src/providers/yahoo/screener.rs — (parallel: no, after T5.1)
- [ ] T5.4 Panels WEI, MOST, WCRS (fxcross.ts tested), Commodities — files: src/panels/{wei,movers,fx,commodities}/* — (parallel: yes)
- [ ] T5.5 Heatmap (echarts treemap) + shared echarts setup — files: src/panels/heatmap/*, src/lib/echarts.ts — (parallel: yes)
- [ ] T5.6 Wiring + SDK wrappers — (parallel: no)

### M6: SEC EDGAR (L) — done when: with contact set, FA shows AAPL annual/quarterly statements; CF lists filings (open in browser); Insiders shows parsed Form 4; Holders shows a filer's 13F; DES shows profile; without contact → "set contact email" empty state; ≤10 req/s (test) — [todo]
- [ ] T6.1 EDGAR client, ticker→CIK map, submissions (profile, filings), UA required — files: src-tauri/src/providers/edgar/{mod.rs,tickers.rs,submissions.rs} — (parallel: yes)
- [ ] T6.2 companyfacts → normalized statements — files: src-tauri/src/providers/edgar/facts.rs, src-tauri/src/model/fundamentals.rs — (parallel: yes)
- [ ] T6.3 Form 4 XML (quick-xml) — files: src-tauri/src/providers/edgar/form4.rs, model/insider.rs — (parallel: yes)
- [ ] T6.4 13F-HR info table — files: src-tauri/src/providers/edgar/thirteenf.rs, model/holdings.rs — (parallel: yes)
- [ ] T6.5 Panels FA, CF, Insiders, Holders, DES profile — files: src/panels/{fa,filings,insiders,holders}/*, src/panels/quote/Profile.tsx — (parallel: yes)
- [ ] T6.6 Wiring + store tables + SDK wrappers — (parallel: no)

### M7: Macro, calendars, news (M) — done when: GC shows today's Treasury curve vs comparison dates (keyless); ECO/Earnings show "needs FRED/Finnhub key" empty states and unlock live when keys are added; News works keyless and is richer with Finnhub — [todo]
- [ ] T7.1 Treasury XML provider — files: src-tauri/src/providers/treasury.rs — (parallel: yes)
- [ ] T7.2 FRED provider (observations, search, release dates) — files: src-tauri/src/providers/fred.rs — (parallel: yes)
- [ ] T7.3 Finnhub REST news + earnings calendar (60/min) — files: src-tauri/src/providers/finnhub/* — (parallel: yes)
- [ ] T7.4 Keyless news: Yahoo RSS (verify) + EDGAR 8-K fallback — files: src-tauri/src/providers/rss.rs — (parallel: yes)
- [ ] T7.5 Panels GC, ECO, Earnings, News — files: src/panels/{yield-curve,eco,earnings,news}/* — (parallel: yes)
- [ ] T7.6 Wiring + SDK wrappers — (parallel: no)

### M8: Streaming (L) — done when: Crypto panel shows live BTC-USD trades + L2 book (Coinbase keyless, Binance vision fallback); `hbt.stream("BTC-USD")` yields live ticks over /v1/ws; with Finnhub/Alpaca keys watchlist streams real-time-labelled prices; reconnect backoff tested; ticks persisted — [todo]
- [ ] T8.1 TickBus (broadcast per topic, refcounts, lag), reconnect, batched DuckDB sink — files: src-tauri/src/streams/* — (parallel: yes)
- [ ] T8.2 Coinbase WS + order book model; replay tests — files: src-tauri/src/providers/crypto/{mod.rs,coinbase.rs}, model/orderbook.rs — (parallel: yes)
- [ ] T8.3 Binance vision WS + klines, binance.us fallback — files: src-tauri/src/providers/crypto/binance.rs — (parallel: yes)
- [ ] T8.4 Finnhub WS (50 sym) + Alpaca IEX REST/WS (30 sym) — files: src-tauri/src/providers/finnhub/ws.rs, src-tauri/src/providers/alpaca/* — (parallel: yes)
- [ ] T8.5 `subscribe_stream` via Tauri Channels, useStream, Crypto panel (tape, ladder, live chart) — files: src-tauri/src/commands/stream.rs, src/lib/stream.ts, src/panels/crypto/* — (parallel: yes)
- [ ] T8.6 API /v1/ws + SDK stream.py — files: src-tauri/src/api/ws.rs, sdk/python/src/hyperbloom/stream.py — (parallel: yes)
- [ ] T8.7 Wiring (TickBus state, ws route, watchlist streaming) — (parallel: no)

### M9: Analytics + personal panels (L) — done when: OMON shows AAPL's real chain; EQS filters; CORR matrix for 5+ tickers via DuckDB corr(); Portfolio (manual + CSV) shows live P&L; an alert fires an OS notification on a real cross; Notes persist per ticker; every Scope panel is in the registry (test) — [todo]
- [ ] T9.1 Options (Yahoo v7 w/ crumb) + OMON — (parallel: yes)
- [ ] T9.2 Screener EQS — (parallel: yes)
- [ ] T9.3 Correlation CORR (DuckDB corr + echarts heatmap) — (parallel: yes)
- [ ] T9.4 Portfolio (positions, read_csv import w/ row errors, P&L) — (parallel: yes)
- [ ] T9.5 Alerts (rules, evaluator, notification plugin; cross/hysteresis/fire-once tests) — (parallel: yes)
- [ ] T9.6 Notes per ticker — (parallel: yes)
- [ ] T9.7 Wiring + SDK wrappers + coverage test (every Scope panel, every data panel has toPython/toRequest) — (parallel: no)

### M10: Hardening, first-run, release (M) — done when: clean profile launches into default retail layout with only real data or labelled empty states; all 8 Scope done-when items checked with evidence; check.sh + live_smoke.sh pass; `npm run tauri build` produces .app/.dmg — [todo]
- [ ] T10.1 First-run onboarding + EDGAR contact prompt + final default layout — (parallel: yes)
- [ ] T10.2 Live smoke suite — files: src-tauri/tests/live_*.rs, scripts/live_smoke.sh — (parallel: yes)
- [ ] T10.3 Error/offline audit (retry everywhere; offline → cached data labelled stale) — (parallel: yes)
- [ ] T10.4 Docs (README, data limitations, NOTICE, PLUGINS.md) — (parallel: yes)
- [ ] T10.5 Release review (CSP, minimal capabilities, bundle, done-when checklist) — (parallel: no)

### M11 (stretch, optional): In-app backtest (L) — done when: Backtest panel runs SMA-cross on cached bars with equity curve, reproducible via `hbt.backtest(...)` — [todo]

### Dependencies by milestone ([NEW] = not on RESEARCH.md shortlist)
- M1: tokio, reqwest (rustls, json), governor; [NEW] thiserror, async-trait, chrono; [NEW] eslint + typescript-eslint + eslint-plugin-react-hooks + prettier
- M2: duckdb (bundled), tauri-plugin-store, dockview, lightweight-charts; [NEW] tauri-plugin-dialog, uuid, zustand, tempfile (dev)
- M3: keyring; [NEW] cmdk
- M4: axum (ws); [NEW] subtle, tower (dev); Python: hatchling, httpx, pandas, (polars, pyarrow optional), pytest (dev). Token via uuid v4 (no rand).
- M5: echarts; reqwest `cookies` feature
- M6: [NEW] quick-xml
- M8: tokio-tungstenite; Python websockets
- M9: [NEW] tauri-plugin-notification

### Risks
1. Yahoo breaks / 429 — provider trait, configurable URL, hard caching, live smoke suite, self-healing crumb, Finnhub/Alpaca alternates.
2. Pop-out + dockview sync — spike in M2; Rust owns link state; fallback to dockview floating groups.
3. DuckDB single-writer lock + slow cold build — SDK goes through /v1/sql; Parquet mirror on demand/exit.
4. iCloud eviction + breadth (25+ panels) — `*.nosync`, push every milestone; registry + wiring pattern; slipping panels ship as empty states.
5. Free-tier limits / delayed data — per-host limiters, symbol caps with explicit "limit reached" state, delay/venue always in the badge.

### Decisions (2026-11-29, user-approved)
- 13F Holders panel is fund-first; per-ticker holders = labelled empty state ("needs a holdings-aggregation provider").
- Store access: SDK via `hbt.sql()` over the local API + Parquet mirror written on demand and at app exit.
- EDGAR contact email asked on first run (plugin-store, not secret); EDGAR panels show "set contact email" until set.
- Local API: port 8765 (configurable), fresh token per launch in `<app data>/api.json` (0600), read by the SDK.
- Provider fall-through (approved 2026-11-29): `not_found` and provider "unsupported symbol" errors fall
  through to the next provider; if every provider fails that way, return the FIRST provider's not_found.
  Update docs/CONTRACTS.md + service tests. Do this as part of the M2 review fixes, before M3.
- All listed dependencies (shortlist + [NEW]) approved. ts-rs not used in v1.

## Checkpoints
- M1 build: b76f329 — M1 reviewed: 4d02d1f
- M2 build: addfb26 — M2 recovered fixes: 59cb3ec — M2 reviewed: 2c3dc82
- M3 build: a522599

## Autonomy (filled in during prep, 2026-11-29)
- Approved dependencies: the shortlist in docs/RESEARCH.md + every item under "Dependencies by milestone"
  (thiserror, async-trait, chrono, uuid, quick-xml, subtle, tauri-plugin-dialog, tauri-plugin-notification,
  tempfile + tower dev-only, zustand, cmdk, eslint + typescript-eslint + eslint-plugin-react-hooks + prettier,
  Python: hatchling, httpx, pandas, polars + pyarrow optional, websockets, pytest). ts-rs: NO.
  Small transitive/companion pieces are fine (e.g. @tauri-apps/plugin-store JS side, @eslint/js, globals,
  @types/*). Anything else → Blockers, don't add.
- Defaults:
  - Default retail layout → Watchlist left, Chart center, Quote + News right, Market overview bottom
    (panels not built yet are simply left out until their milestone).
  - Starter watchlist → AAPL, MSFT, NVDA, AMZN, SPY, QQQ, BTC-USD.
  - Fonts → system UI stack + system monospace for numbers; no font packages.
  - Up/down colors → muted green/red that fit the graphite/silver theme, as design tokens.
  - Default chart → 6 months, daily candles.
  - App icon → keep Tauri default until M10.
  - Decisions listed under "Decisions" above are final.
- When stuck: log it under Blockers with a recommendation, defer that task, carry on; commit + push what's clean.
- Run through: **M4**. After M4 is done (reviewed + re-saved), add a Blockers entry "Planned stop after M4 for
  user review" and set `Phase: blocked` so overnight.sh stops. Do not start M5.
- Unattended command rules (only allowlisted commands work in -p mode):
  - No `cd`: use `cargo <cmd> --manifest-path src-tauri/Cargo.toml` and run npm from the repo root.
  - Run project scripts as `./scripts/<name>.sh` (chmod +x them when created).
  - Python: create the venv with `python3 -m venv sdk/python/.venv.nosync`; then use only
    `sdk/python/.venv.nosync/bin/pip ...` and `sdk/python/.venv.nosync/bin/python -m pytest ...`.
  - No curl: fixture recording must go through a Rust or Python script (e.g. an `#[ignore]` cargo test or
    `scripts/record_fixtures.sh` that calls cargo/python), never by hand-writing JSON.
  - Tests must never touch the real macOS Keychain (use the in-memory SecretStore); keyring use stays behind
    `#[ignore]` live tests, or a Keychain prompt will hang the run.
  - Nobody can look at the GUI overnight: verify with `npm run build`, typecheck, tests and
    `cargo build`. List visual checks needed ("open app, confirm X") in the Log for the morning.

## Blockers
- 2026-11-29 M2 note: adding tauri-plugin-dialog 2.8.4 made cargo resolve tauri 2.12.7 (was 2.13.0). Still Tauri 2;
  no action unless a 2.13-only API is needed.
- 2026-11-29 M2 note: duckdb gets the `parquet` + `json` crate features (compiled in, so exports work offline).
  Same approved crate, no new dependency.
- 2026-11-29 M2 note: installed `dockview` 8.10 is the vanilla package (no DockviewReact; React bindings are the
  separate, unapproved `dockview-react`). Workspace uses `createDockview` + React portals instead (same approach the
  official bindings use). Approve `dockview-react` only if the portal bridge becomes a maintenance problem.
- 2026-11-29 M2 decisions: store open failure → in-memory store for the session (logged), never blocks startup;
  store read/write errors never fail a query (logged); export dialog opens in Rust (no `dialog:*` permission for
  the webview); JSON export is NDJSON saved as `.jsonl`; export of an uncached request fetches first and does not
  fall back to stale data offline (M10 T10.3 can revisit).

## Deferred
- M1 review: no hook-level tests for useDataQuery's effect (timer scheduling, cleanup, refetch). Needs a DOM test
  env (jsdom + @testing-library/react), not on the approved list; pure reducer/poll-decision fns are tested.
- M1 review: Yahoo fallback "open" uses the first surviving bar even if the 09:30 bar was null. Check against
  `currentTradingPeriod.regular.start` (M5 hardening of Yahoo).
- M1 review: `HbtError` doesn't serialize `retry_after_secs`; the seconds are in the message only. Consider an
  optional contract field when the UI shows a retry countdown.
- M1 review: tokio `net`/`io-util` features only serve test servers; move to dev-deps once nothing in lib needs them
  (the M4 axum API will need `net` anyway).
- M1 review: `quotePython` always appends " US Equity" (wrong for FX/crypto). Fix with real ticker parsing in M4 (T4.3/T4.5).
- M1 review: `check_no_mock.sh` is name-based; hard-coded numbers would pass it. Reviewers keep checking by eye.
- M1 review r2: zero/past `Retry-After` on every 429 uses the full retry budget back-to-back (server said "now";
  only the host limiter spaces them). Consider `policy.backoff(attempt)` as a floor.
- M1 review r2: bare-429 counter is per request, not per streak (by design); add a test pinning it. "after 1 attempts" plural nit.
- M1 review r2: the last hourly bar of a historical session is dated 30 min past the 16:00 close (open + 60m).
  Fix with exchange session hours (`currentTradingPeriod`) in M5 Yahoo hardening.
- M2 review r1 (Medium, design): bars rows are shared per symbol+interval and a hit needs every row to carry
  the entry's exact provenance, so overlapping ranges (AAPL 1d 6mo vs 1y, or flipping ranges) invalidate each
  other and the cache-hit badge only shows for exact repeats. Recommendation: serve a hit when every row's
  fetched_at is within the entry's TTL (per-row freshness) instead of an exact match; decide in M10 T10.3.
- M2 review r1 fix: export rejects with "could not save it" when an overlapping request replaced the entry's
  rows between the query and the export (ms window). Kept: exporting those rows would not match the panel.
- M2 review r1 (done-when gap): no UI calls `export_data` until T4.5 PanelMenu; in M2 export is only reachable
  from devtools. Covered by command/store tests.
- In-app scripting / backtest panel — biggest effort, quants already do this in Python via the SDK.

## Log
- 2026-11-30 M3 build (a522599): finished partial run (Quotes batch via per-symbol Quote, keychain SecretStore, settings.json, list_plugins, cmdk palette, Settings/Watchlist/6 plug-in panels, docs/PLUGINS.md). Gate green (609 vitest, 266 cargo). Review r1 next.
- 2026-11-29 M2 review: found ~2k lines of uncommitted review fixes + not_found fall-through from an unlogged
  run; check.sh green (421 vitest, 183 cargo) → committed 7268509, 59cb3ec. Fresh M2 review (round 1) running
  over bdc29c0..59cb3ec.
- 2026-11-29 M2 review r1: FIX FIRST. Critical: `core:window:allow-destroy` not granted (quitting needs two
  clicks, old pop-outs don't close on layout load). High: `store:default` lets any webview read/write any path.
  Medium: failed layout load wipes autosave; optimistic link not rolled back; export may serve stale entry.
  Low: pop-out state update race, flush in-flight race, unused JS dialog package. Two coders fixing in parallel.
- 2026-11-29 M2 r1 fixes committed dd413a7 (gate green: 470 vitest, 198 cargo). Review r2: CLEAN (no Critical/High).
  Fixing its Medium (plugin-store `store://change` broadcasts layouts to every webview → direct atomic
  layouts.json) and 3 Lows (failed save still applied in memory, legacy keys with control chars, caller-only
  update_popout_state, A-then-B link rollback).
- 2026-11-29 M2 done (2c3dc82): DuckDB cache + export, dockview workspace with named layouts, link groups, Chart (GP),
  native pop-outs. Review caught missing window-destroy permission, store plugin path/broadcast leaks (layouts now
  Rust-owned atomic file), stale export, link rollback, pop-out update races. Gate: 486 vitest, 206 cargo.
  Morning visual checks: `npm run tauri dev` → split/tab/maximize/drag Quote + Chart; save two named layouts,
  restart, both load; red link drives both; pop out the Chart, change ticker in main, pop-out follows; close
  main once (single click quits, pop-outs close); reopen a chart range → cache-hit badge.
- 2026-11-29 Recovery: iCloud evicted the Desktop copy (38 GB of build output filled the disk; a stray
  src-tauri/target came from cargo run at the repo root). Repo re-cloned to ~/Developer/hyper-bloom-terminal
  (symlinked from claude-dev/projects). The unpushed M2 review findings and the partial fixes from 3 fix agents
  (killed by the headless 10-min background limit) were lost: **re-run the M2 review (4c) from addfb26**.
  Root .cargo/config.toml added; old node_modules/target blockers resolved.
- 2026-11-29 Scope approved. Scaffold rebuilt after iCloud evicted the first copy.
- 2026-11-29 M1 done: Rust contracts, net layer (limiter/retry), Yahoo chart provider, DataService, themed Quote panel.
  Review r1 fixed 429/5xx retry classification and bar `as_of`; r2 found no Critical/High; its Medium (as_of
  overshoot on historical bars) fixed. Morning visual check: `npm run tauri dev` → graphite window, Quote panel
  shows AAPL's real price + provenance badge.
