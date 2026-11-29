# Hyper Bloom Terminal (HBT)

@~/Desktop/claude-dev/CLAUDE.md

Modern Bloomberg-style market terminal (Tauri desktop app) for retail traders and quants.

## Stack
- Language / runtime: Rust (backend), TypeScript (frontend), Python (SDK in `sdk/python`, later)
- Framework: Tauri 2, React 19, Vite
- Key libraries: see `docs/RESEARCH.md` (shortlist; each one is approved before adding)

## Commands
- Install: `npm install`
- Run / dev: `npm run tauri dev`
- Test: `npm test` and `cargo test --manifest-path src-tauri/Cargo.toml` (full gate: `./scripts/check.sh` from M1)
- Lint / format: `npm run typecheck`; `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`; `cargo fmt --manifest-path src-tauri/Cargo.toml --check`
- Build: `npm run tauri build`

## Layout
- `src/` React frontend; tests in `src/**/__tests__`
- `src-tauri/` Rust backend (Tauri commands, data providers, store, local API)
- `docs/` research and design notes
- `PLAN.md` milestone plan and status (source of truth)

## Conventions in this repo
- **No mock data, ever.** A panel shows real data or a labelled empty state naming what it is for and which provider/key it needs.
- Every data value carries provenance: source, fetched_at, delayed/real-time.
- API keys live in the OS keychain via Rust; they never reach the webview or files.
- The local API binds to 127.0.0.1 only and requires a token.

## Gotchas
- **Location**: the real repo is `~/Developer/hyper-bloom-terminal` (outside iCloud); `~/Desktop/claude-dev/projects/hyper-bloom-terminal` is a symlink to it. It was moved on 2026-11-29 after iCloud evicted the repo twice. Never move it back under ~/Desktop.
- Cargo builds to `src-tauri/target.nosync` from both the repo root and `src-tauri/` (two `.cargo/config.toml` files). Don't create a second target dir.
- DuckDB `bundled` feature makes the first Rust build slow (5-15 min).

## Current focus
- M2 review, then M3-M4 (see PLAN.md Status/Autonomy).

## Code graph
`graphify-out/graph.json` maps the code. For "where does X live" or "what depends on Y", (read `graphify-out/GRAPH_REPORT.md` too if it exists and) run `graphify query "<question>"`, `graphify explain "<name>"` or `graphify path "<A>" "<B>"` before grepping. The graph is refreshed with `graphify update .` after each milestone save.
