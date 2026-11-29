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
  the app runs without a store, and with `query`'s error if the data can't be fetched.

```ts
type ExportFormat = "csv" | "parquet" | "json"; // json is newline-delimited, saved as .jsonl
interface ExportResult { path: string; rows: number } // absolute path written, rows exported
```

The suggested file name is built from the request (`AAPL-bars-1d-6mo.csv`,
`SPY-bars-1d-20260102-20260331.parquet`, `AAPL-quote.csv`), keeping only `[A-Za-z0-9._-]`. If the
user types a name without an extension, the format's extension is added.

## Local store cache (M2)
`query` checks the DuckDB store (`<app_data_dir>/hbt.duckdb`) before any provider. A stored copy
younger than its TTL (`store::ttl_for`: quotes 15 s, 1m/5m bars 60 s, 15m/30m/1h bars 5 min,
daily and longer 1 h) is returned with `provenance.cache_hit: true` and its original `source` /
`fetched_at`; otherwise providers are tried as below and a successful answer is written back
(`cache_hit: false`). Errors are never cached. The key is the validated request, so `" aapl "`
and `"AAPL"` share an entry. Store read/write failures don't fail the query: a read error counts
as a miss and a write error still returns the fresh data; both are logged to stderr as
`hbt store: ...`.

## Rust side
- `Provider` trait (async-trait): `id()`, `name()`, `capabilities()`, `required_key()`, `fetch(&DataRequest)`.
- `ProviderRegistry`: providers ordered by priority per capability, skipping ones whose key is missing.
- `DataService::query`: validate, resolve providers for `req.capability()`, try in order. Fall
  through to the next provider on network / rate_limited / provider / parse errors; stop on
  not_found, invalid_request, internal, missing_key. All fail → last error. With a store, a fresh stored copy short-circuits
  this and successes are written back (see "Local store cache").
- `net::HttpClient::get(url, query) -> HttpResponse { status, body }`: errors only on transport
  failure or exhausted retries; 4xx bodies come back so providers can parse source error payloads.
