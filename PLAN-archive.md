# HBT plan archive

Finished milestone task lists and old log lines, moved out of PLAN.md.

## Milestones M1-M3 (archived 2026-11-30)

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

### M3: Command palette, Settings + keys, Watchlist, plug-in empty states (M) — done when: Cmd/Ctrl+K "AAPL chart", "AAPL GP", "AAPL US Equity DES" open the right linked panel; a Finnhub key saved in Settings appears in Keychain and no command returns it (test); key add/remove updates empty states live; EDGAR contact persists; Watchlist shows real quotes; 6 plug-in panels show documented empty states — [done]
- [x] T3.1 Palette parser (tickers incl. "AAPL US Equity", keywords, mnemonics, `<GO>`), ranked actions; table tests — files: src/palette/parse.ts, tests — (parallel: yes)
- [x] T3.2 Palette UI (cmdk), hotkey, recents, actions — files: src/palette/*, package.json — (parallel: no, after T3.1)
- [x] T3.3 SecretStore trait (keyring + in-memory), settings (plugin-store), set/delete_api_key, key_status (bools), get/update_settings, `hbt://capabilities-changed`; tests — files: src-tauri/src/{secrets.rs,settings.rs}, src-tauri/src/commands/settings.rs, Cargo.toml — (parallel: yes)
- [x] T3.4 Settings panel — files: src/panels/settings/* — (parallel: yes)
- [x] T3.5 Plug-in traits (Chat, Execution, Depth, NewsWire, Credit, ESG) + 6 empty-state panels + docs/PLUGINS.md — files: src-tauri/src/plugins/*, src/panels/plugins/*, docs/PLUGINS.md — (parallel: yes)
- [x] T3.6 Watchlist (persisted, link on click, batched quotes under limiter) — files: src/panels/watchlist/*, src-tauri/src/providers/yahoo/quotes.rs — (parallel: yes)
- [x] T3.7 Wiring (Quotes variant, palette mount, default layout) — (parallel: no)



### M4: Local API + Python SDK (L) — done when: with the app running, `pip install -e sdk/python` works; `hbt.bdh("AAPL","close",start,end)` equals the Chart panel data (pytest -m live); bdp, bdib, `hbt.sql()` work; no-token → 401; "Copy as Python" from Quote/Chart/Watchlist runs as-is — [done]
- [x] T4.1 axum API on 127.0.0.1:port, per-launch token in `<app data>/api.json` (0600), bearer auth (constant-time), /v1/health, /capabilities, /query, /bars, /quote, /sql, /export; tower tests — files: src-tauri/src/api/* — (parallel: yes)
- [x] T4.2 Read-only SQL (SELECT/WITH only, external access off, row cap); tests — files: src-tauri/src/store/sql.rs — (parallel: yes)
- [x] T4.3 SDK `hyperbloom`: client (discovery), blp.py (bdp/bdh/bdib, xbbg ticker parsing, PX_LAST aliases), modern.py, frames.py (pandas/polars + provenance), errors — files: sdk/python/* — (parallel: yes)
- [x] T4.4 SDK tests (MockTransport + recorded API fixtures, live marker) — files: sdk/python/tests/*, scripts/record_sdk_fixtures.sh (cargo ignored test replays recorded Yahoo fixtures through the real API) — (parallel: no, after T4.1+T4.3)
- [x] T4.5 PanelMenu: export + Copy as Python; python.ts builders; snapshot tests — files: src/lib/python.ts, src/components/PanelMenu.tsx, panel defs — (parallel: yes)
- [x] T4.6 Wiring (spawn API, port setting, pytest in check.sh, README SDK section) — (parallel: no)

