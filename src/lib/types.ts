// Mirrors docs/CONTRACTS.md and the Rust serde types. Change both sides together.
// Timestamps are RFC 3339 UTC strings, except Bar.ts (unix seconds).

export type Delay =
  | { kind: "real_time" }
  /** minutes null = the source is delayed but doesn't say by how much. */
  | { kind: "delayed"; minutes: number | null }
  | { kind: "end_of_day" };

export interface Provenance {
  /** Provider id, e.g. "yahoo". */
  source: string;
  /** When HBT fetched it. */
  fetched_at: string;
  /** The market time the value refers to, if the source says. */
  as_of: string | null;
  delay: Delay;
  /** Served from the local store (M2+). */
  cache_hit: boolean;
}

export interface Envelope<T> {
  data: T;
  provenance: Provenance;
}

export type Interval = "1m" | "5m" | "15m" | "30m" | "1h" | "1d" | "1wk" | "1mo";

export type RangeKey =
  "1d" | "5d" | "1mo" | "3mo" | "6mo" | "ytd" | "1y" | "2y" | "5y" | "10y" | "max";

export type Span =
  { kind: "range"; range: RangeKey } | { kind: "between"; start: string; end: string };

export interface Bar {
  /** Unix seconds, bar open time. */
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  adj_close: number | null;
}

export interface BarSeries {
  symbol: string;
  interval: Interval;
  bars: Bar[];
}

export interface Quote {
  symbol: string;
  name: string | null;
  price: number;
  prev_close: number | null;
  change: number | null;
  /** Percent, e.g. 1.25 means +1.25%. */
  change_pct: number | null;
  open: number | null;
  day_high: number | null;
  day_low: number | null;
  volume: number | null;
  currency: string | null;
  exchange: string | null;
  market_time: string | null;
}

/**
 * One symbol of a quotes batch: `quote` + `provenance` on success, `error` on failure, never
 * both. `symbol` is always the normalized request symbol.
 */
export interface QuoteItem {
  symbol: string;
  quote: Quote | null;
  provenance: Provenance | null;
  error: HbtError | null;
}

/** The envelope's provenance is the stalest of the succeeded items (source "mixed" if several). */
export interface QuoteBatch {
  items: QuoteItem[];
}

export type DataRequest =
  | { kind: "quote"; symbol: string }
  /** 1..50 symbols; Rust de-duplicates and normalizes, answering one item per distinct symbol. */
  | { kind: "quotes"; symbols: string[] }
  | { kind: "bars"; symbol: string; interval: Interval; span: Span };

export type ExportFormat = "csv" | "parquet" | "json";
/** Absolute path written and rows exported (docs/CONTRACTS.md, `export_data`). */
export interface ExportResult {
  path: string;
  rows: number;
}

/** Internally tagged: the Envelope fields sit next to `kind`. */
export type DataResponse =
  | { kind: "quote"; data: Quote; provenance: Provenance }
  | { kind: "quotes"; data: QuoteBatch; provenance: Provenance }
  | { kind: "bars"; data: BarSeries; provenance: Provenance };

export type Capability = "quote" | "bars";

export interface ProviderStatus {
  id: string;
  name: string;
  needs_key: string | null;
  key_present: boolean;
}

export interface CapabilityStatus {
  capability: Capability;
  available: boolean;
  providers: ProviderStatus[];
}

export type HbtErrorKind =
  | "network"
  | "rate_limited"
  | "not_found"
  | "invalid_request"
  | "parse"
  | "provider"
  | "no_provider"
  | "missing_key"
  | "internal";

export interface HbtError {
  kind: HbtErrorKind;
  message: string;
  retryable: boolean;
}

export const HBT_ERROR_KINDS: readonly HbtErrorKind[] = [
  "network",
  "rate_limited",
  "not_found",
  "invalid_request",
  "parse",
  "provider",
  "no_provider",
  "missing_key",
  "internal",
];

export function isHbtError(x: unknown): x is HbtError {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return (
    typeof o.kind === "string" &&
    (HBT_ERROR_KINDS as readonly string[]).includes(o.kind) &&
    typeof o.message === "string" &&
    typeof o.retryable === "boolean"
  );
}
