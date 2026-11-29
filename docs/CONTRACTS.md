# Data contracts (M1)

The shapes the Rust backend serializes (serde) and the frontend (`src/lib/types.ts`) mirrors.
The same `DataRequest` / `DataResponse` go over Tauri IPC (`query`) and, from M4, the local API
(`/v1/query`). Change both sides together.

All timestamps are RFC 3339 UTC strings, except `Bar.ts`, which is unix seconds (compact for series).
Enum tags and field names are `snake_case`.

```ts
type Delay =
  | { kind: "real_time" }
  | { kind: "delayed"; minutes: number | null } // null = source is delayed but doesn't say by how much
  | { kind: "end_of_day" };

interface Provenance {
  source: string;          // provider id, e.g. "yahoo"
  fetched_at: string;      // when HBT fetched it
  as_of: string | null;    // the market time the value refers to, if the source says
  delay: Delay;
  cache_hit: boolean;      // served from the local store (M2+)
}

interface Envelope<T> { data: T; provenance: Provenance }

type Interval = "1m" | "5m" | "15m" | "30m" | "1h" | "1d" | "1wk" | "1mo";
type RangeKey = "1d" | "5d" | "1mo" | "3mo" | "6mo" | "ytd" | "1y" | "2y" | "5y" | "10y" | "max";
type Span =
  | { kind: "range"; range: RangeKey }
  | { kind: "between"; start: string; end: string };

interface Bar {
  ts: number;              // unix seconds, bar open time
  open: number; high: number; low: number; close: number;
  volume: number | null;
  adj_close: number | null;
}
interface BarSeries { symbol: string; interval: Interval; bars: Bar[] }

interface Quote {
  symbol: string;
  name: string | null;
  price: number;
  prev_close: number | null;
  change: number | null;
  change_pct: number | null;   // percent, e.g. 1.25 means +1.25%
  open: number | null;
  day_high: number | null;
  day_low: number | null;
  volume: number | null;
  currency: string | null;
  exchange: string | null;
  market_time: string | null;
}

type DataRequest =
  | { kind: "quote"; symbol: string }
  | { kind: "bars"; symbol: string; interval: Interval; span: Span };

// Internally tagged: the Envelope fields sit next to `kind`.
type DataResponse =
  | { kind: "quote"; data: Quote; provenance: Provenance }
  | { kind: "bars"; data: BarSeries; provenance: Provenance };

type Capability = "quote" | "bars";

interface ProviderStatus { id: string; name: string; needs_key: string | null; key_present: boolean }
interface CapabilityStatus { capability: Capability; available: boolean; providers: ProviderStatus[] }

interface HbtError {
  kind: "network" | "rate_limited" | "not_found" | "invalid_request" | "parse"
      | "provider" | "no_provider" | "missing_key" | "internal";
  message: string;
  retryable: boolean;
}
```

## Tauri commands
- `query({ req: DataRequest }) -> DataResponse` (rejects with `HbtError`)
- `list_capabilities() -> CapabilityStatus[]`
- `export_data({ req: DataRequest, format: ExportFormat }) -> ExportResult | null` (M2; rejects
  with `HbtError`). Fetches `req` through `query` first (a cache hit when a panel just showed it),
  then opens the native save dialog from Rust; the webview never supplies the write path.
  Resolves `null` when the user cancels. Rejects with `internal` "local store unavailable" when
  the app runs without a store, with `query`'s error if the data can't be fetched, with
  `internal` "... the local store could not save it (see logs) ..." if the fetch succeeded but
  the write-back failed (checked before the dialog opens: the stored entry must be at least as
  new, by `fetched_at` to the microsecond, as the response `query` returned, so an older entry is
  never exported in its place), and with `invalid_request` "... already exists ..." if adding the
  extension (below) would name an existing file the dialog never confirmed overwriting.
- `set_link_symbol({ group: LinkGroup, symbol: string }) -> LinkChanged` (M2; rejects with
  `invalid_request` for a symbol `query` would reject). Stores the normalized symbol and
  broadcasts it to every window as `hbt://link-changed`.
- `get_link_state() -> LinkState`

```ts
type LinkGroup = "red" | "green" | "blue" | "yellow";
type LinkState = Partial<Record<LinkGroup, string>>; // { red: "AAPL" }; unset groups absent
// Payload of `hbt://link-changed` and the result of `set_link_symbol`.
interface LinkChanged { group: LinkGroup; symbol: string; seq: number }
```

`seq` is a hub-wide counter (starts at 1, +1 per stored change across all groups), assigned in
the same critical section that stores the change. Storing and broadcasting are separate steps,
so concurrent sets can arrive out of order; a window applies a `LinkChanged` (event or command
result) only if its `seq` is greater than the last `seq` it applied for that group.

```ts
type ExportFormat = "csv" | "parquet" | "json"; // json is newline-delimited, saved as .jsonl
interface ExportResult { path: string; rows: number } // absolute path written, rows exported
```

The suggested file name is built from the request (`AAPL-bars-1d-6mo.csv`,
`SPY-bars-1d-20260102-20260331.parquet`, `AAPL-quote.csv`), keeping only `[A-Za-z0-9._-]`. If the
user types a name without an extension, the format's extension is added.

### Quotes batch (M3)
`query({ req: { kind: "quotes", symbols: string[] } })` resolves
`{ kind: "quotes", data: { items: QuoteItem[] }, provenance }`.
- Validation: 1..=50 symbols as sent; each trimmed and uppercased; duplicates dropped keeping the
  first position. One invalid symbol rejects the whole request with `invalid_request`
  ("symbols[i]: ...").
- `items` has one entry per distinct symbol, in request order. Each is
  `{ symbol, quote, provenance, error }`: on success `quote` and `provenance` are set and `error`
  is `null`; on failure `quote` and `provenance` are `null` and `error` is
  `{ kind, message, retryable }` (the `HbtError` wire shape). One failing symbol never fails the
  batch. If every symbol fails, the call rejects with the first item's error instead.
- Each symbol runs as a normal `quote` query (cache first, then providers), so a batch fills and
  reads the per-symbol cache; the batch itself is not cached. `export_data` rejects a `quotes`
  request with `invalid_request` (export one symbol at a time).
- Envelope `provenance` summarizes the successful items so it never claims more than its stalest
  member: `source` is the shared source or `"mixed"`; `fetched_at` the oldest; `as_of` the oldest
  (null if any is null); `delay` the most delayed; `cache_hit` true only if all were.

### Settings and keys (M3, main window for writes)
- `key_status() -> KeyStatus[]`, `set_api_key({ name, value }) -> KeyStatus[]`,
  `delete_api_key({ name }) -> KeyStatus[]` where
  `KeyStatus = { name: "finnhub"|"fred"|"alpaca_key_id"|"alpaca_secret_key", label, help_url, present }`.
  Values are only ever written (to the OS keychain); no command returns one. After a set or delete
  Rust emits `hbt://capabilities-changed` (no payload) to every window.
- `get_settings() -> { edgar_contact: string | null }`,
  `update_settings({ patch: { edgar_contact?: string | null } }) -> Settings` (absent = unchanged,
  `null` or `""` = clear; an invalid email rejects with `invalid_request`).
- `list_plugins() -> PluginStatus[]` (`kind`, `state`, `provider_id`, `provider_name`, `purpose`,
  `needs`), one per plug-in kind.

### Windows, pop-outs and layouts (M2)
No webview holds the store-plugin or window `destroy` permission (`capabilities/default.json` is
`core:default` + `opener:default`). Closing windows and reading or writing layouts go through
these commands, which check the calling window themselves. "Main only" commands reject with
`invalid_request` when called from any other window.

- `open_panel_window({ stateJson: string, title: string }) -> string` (called by main) opens a pop-out
  and resolves to its label, `panel-<32 hex>`.
- `get_popout_state({ label }) -> PopoutSnapshot` (rejects with `not_found` for an unknown label).
- `update_popout_state({ label, seq: number, stateJson }) -> void` (from the pop-out). Stores
  the state and forwards it to main as `hbt://popout-updated`. The pop-out sends updates
  without awaiting each one, so they can arrive out of order: every update carries a per-window
  `seq` that increases by one per update, starting above the `seq` in its `PopoutSnapshot` (so it
  keeps increasing across a webview reload). An update whose `seq` is not above the last one
  applied is stale; it resolves without storing or forwarding anything. Caller-only: `label`
  must be the calling window's own label, otherwise `invalid_request` (so no window can push a
  huge `seq` for another pop-out and freeze its updates).
- `close_popout({ label }) -> void` (main only) destroys a pop-out without re-docking it.
  Rejects with `invalid_request` for a label that isn't `panel-*` and `not_found` for a window
  that isn't open. `hbt://popout-closed` still fires.
- `close_main_window() -> void` (main only) destroys the calling main window, after its close
  handler has flushed the layout. Pop-outs close with it.
- `layout_get({ key }) -> { value: unknown } | null` (main only); `null` when the key is missing.
- `layout_set({ key, value }) -> void`, `layout_delete({ key }) -> boolean` (true if it
  existed), `layout_keys() -> string[]` (all main only). The file is Rust's fixed
  `<app_data_dir>/layouts.json`, in plugin-store's format (a pretty-printed JSON object of key to
  value) but read and written by Rust directly, not through the plugin, whose `set`/`delete`
  broadcast `store://change` with the value to every webview. Every set, and every delete that
  removed something, writes the whole file atomically (temp file in the same directory, then
  rename) before resolving; if that fails it rejects with `internal` and nothing changes, in
  memory or on disk. A `layouts.json` that isn't a JSON object is renamed to
  `layouts.json.corrupt-<UTC timestamp>` (logged as `hbt layouts: ...` on stderr) and the app
  starts with no layouts, so the next write can't destroy it; if the rename or the read itself
  fails, every `layout_*` command rejects with `internal` until it works.
  Keys written must be `current`, `named:<name>` or `current.unreadable-<suffix>`, without
  control characters, and at most 64 characters, and a value at most 1 MiB as JSON; otherwise
  `invalid_request`. `layout_get` and `layout_delete` also accept a key already in the file that
  starts with `named:` or `current` even if it has control characters (older builds wrote
  them), still capped at 64 characters.

```ts
interface PopoutSnapshot { state: unknown; seq: number } // seq: last applied update, 0 before any
// Payload of `hbt://popout-closed` (last state) and `hbt://popout-updated`, sent to main only.
interface PopoutStateEvent { label: string; state: unknown }
```

## Local store cache (M2)
`query` checks the DuckDB store (`<app_data_dir>/hbt.duckdb`) before any provider. A stored copy
younger than its TTL (`store::ttl_for`: quotes 15 s, 1m/5m bars 60 s, 15m/30m/1h bars 5 min,
daily and longer 1 h) is returned with `provenance.cache_hit: true` and its original `source` /
`fetched_at`; otherwise providers are tried as below and a successful answer is written back
(`cache_hit: false`). Errors are never cached. The key is the validated request, so `" aapl "`
and `"AAPL"` share an entry. Store read/write failures don't fail the query: a read error counts
as a miss and a write error still returns the fresh data; both are logged to stderr as
`hbt store: ...`.

A hit never mixes provenance: bars rows are shared by every request for the same symbol and
interval, so a stored bars entry is served only if every row in its window still carries the
entry's exact provenance and the row count matches what it stored; otherwise it is a miss and
is refetched. Writes only overwrite rows (and entries) with an equal or newer `fetched_at`, and
a bars write drops older rows inside its window that the new response no longer contains. An
entry whose `fetched_at` is later than now (clock moved back) counts as stale.

## Rust side
- `Provider` trait (async-trait): `id()`, `name()`, `capabilities()`, `required_key()`, `fetch(&DataRequest)`.
- `ProviderRegistry`: providers ordered by priority per capability, skipping ones whose key is missing.
- `DataService::query`: validate, resolve providers for `req.capability()`, try in order (see
  "Provider selection"). With a store, a fresh stored copy short-circuits this and successes
  are written back (see "Local store cache").

## Provider selection
Providers for a capability are tried in priority order (highest first; key-gated ones without
a key are skipped).
- Fall through to the next provider on network / rate_limited / provider / parse errors, and on
  not_found. A provider that doesn't cover a symbol (e.g. a keyed source without `^GSPC`)
  reports it as `not_found`, so a lower-priority source still gets the chance.
- Stop at once on invalid_request, internal, missing_key.
- Every provider failed with not_found → the FIRST provider's not_found. Any other mix of
  fall-through failures → the last error.
- `net::HttpClient::get(url, query) -> HttpResponse { status, body }`: errors only on transport
  failure or exhausted retries; 4xx bodies come back so providers can parse source error payloads.

## Local API (M4)
HTTP on `127.0.0.1:<port>` only (default 8765; `api_port` in `<app data>/settings.json`). Same
`DataRequest` / `DataResponse` / `HbtError` shapes as IPC; every route goes through `DataService`.

- **Discovery**: on startup the app writes `<app data>/api.json` (mode 0600, atomic) =
  `{ "version": 1, "url": "http://127.0.0.1:8765", "port": 8765, "token": "<32 hex>", "pid": 123 }`.
  Fresh token every launch (uuid v4, simple form). Removed on clean exit. App data dir =
  macOS `~/Library/Application Support/com.hyperbloom.terminal`, Linux
  `$XDG_DATA_HOME|~/.local/share/com.hyperbloom.terminal`, Windows `%APPDATA%\com.hyperbloom.terminal`.
  SDK order: explicit args → env `HBT_API_URL` + `HBT_API_TOKEN` → api.json.
- **Auth**: every route, `/v1/health` included, needs `Authorization: Bearer <token>`, compared in
  constant time. Missing/wrong → 401 `{ "kind": "unauthorized", "message", "retryable": false }`.
  No CORS headers are ever sent. Bodies over 1 MiB → 413.
- **Errors**: body is the `HbtError` wire shape. Status: invalid_request 400, unauthorized 401,
  not_found 404, rate_limited 429, missing_key / no_provider 503, network / provider / parse 502,
  internal 500. Unknown route 404 with `kind: "not_found"`.

| Route | Request | Response |
|---|---|---|
| `GET /v1/health` | | `{ "status": "ok", "version": "<app version>" }` |
| `GET /v1/capabilities` | | `CapabilityStatus[]` |
| `POST /v1/query` | `DataRequest` JSON | `DataResponse` |
| `GET /v1/quote?symbol=AAPL` | | `DataResponse` (quote) |
| `GET /v1/bars?symbol=AAPL&interval=1d&range=6mo` or `&start=..&end=..` | start/end RFC 3339 or `YYYY-MM-DD` (UTC midnight); range and start/end are exclusive; neither → `range=6mo`; interval default `1d` | `DataResponse` (bars) |
| `POST /v1/sql` | `{ "sql": string, "limit"?: number }` | `{ "columns": [{ "name", "type" }], "rows": [[...]], "truncated": bool }` |
| `POST /v1/export` | `{ "req": DataRequest, "format": ExportFormat }` | file bytes; `Content-Type` text/csv, application/vnd.apache.parquet or application/x-ndjson; `Content-Disposition: attachment; filename="<default_file_name>"` |

`/v1/export` follows `export_data` (fetch through `query`, then the stored entry must be current)
but writes to a temp file and streams it back instead of opening a dialog.

### `/v1/sql` (read-only)
- One statement. Parsed with DuckDB `json_serialize_sql`, so only SELECT queries (incl. WITH)
  pass; anything else → `invalid_request`.
- No file or network access: table functions are rejected except `range`, `generate_series`,
  `unnest`; a table reference must name an existing table or view (so `FROM 'x.csv'`
  replacement scans fail). Runs in a transaction that is always rolled back.
- Row cap: `limit` default 10 000, max 100 000; `truncated` is true when more rows existed.
- Values: integers and floats as JSON numbers (NaN/inf → null), booleans, strings, null;
  TIMESTAMP as RFC 3339 UTC strings; DATE as `YYYY-MM-DD`; anything else as its DuckDB text form.
- Tables: `bars`, `quotes`, `cache_entries` (schema in `src-tauri/src/store/schema.rs`).
