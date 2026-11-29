import type { DataRequest, Interval, RangeKey } from "../../lib/types";
import { isSymbol, normalizeSymbol } from "../quote/params";

export type IndicatorSpec =
  | { kind: "sma"; period: number }
  | { kind: "ema"; period: number }
  | { kind: "bollinger"; period: number; width: number }
  | { kind: "rsi"; period: number };

export interface ChartParams {
  symbol: string;
  range: RangeKey;
  interval: Interval;
  indicators: IndicatorSpec[];
}

export const DEFAULT_CHART_PARAMS: ChartParams = {
  symbol: "AAPL",
  range: "6mo",
  interval: "1d",
  indicators: [],
};

export const RANGES: readonly RangeKey[] = [
  "1d",
  "5d",
  "1mo",
  "3mo",
  "6mo",
  "ytd",
  "1y",
  "2y",
  "5y",
  "10y",
  "max",
];

export const INTERVALS: readonly Interval[] = ["1m", "5m", "15m", "30m", "1h", "1d", "1wk", "1mo"];

/**
 * Interval choices per range. Upper bounds are Yahoo's intraday history limits
 * (1m: 7 days, 5m-30m: 60 days, 1h: 730 days; 2y can exceed 730 days so 1h stops at 1y).
 * Lower bounds drop combos Yahoo accepts but that yield a handful of bars (a 1d range of
 * daily bars is a single candle).
 */
const ALLOWED: Record<RangeKey, readonly Interval[]> = {
  "1d": ["1m", "5m", "15m", "30m", "1h"],
  "5d": ["1m", "5m", "15m", "30m", "1h", "1d"],
  "1mo": ["5m", "15m", "30m", "1h", "1d"],
  "3mo": ["1h", "1d", "1wk"],
  "6mo": ["1h", "1d", "1wk"],
  ytd: ["1h", "1d", "1wk"],
  "1y": ["1h", "1d", "1wk", "1mo"],
  "2y": ["1d", "1wk", "1mo"],
  "5y": ["1d", "1wk", "1mo"],
  "10y": ["1d", "1wk", "1mo"],
  max: ["1d", "1wk", "1mo"],
};

/** Used when switching range leaves the current interval invalid. */
const PREFERRED: Record<RangeKey, Interval> = {
  "1d": "5m",
  "5d": "15m",
  "1mo": "1d",
  "3mo": "1d",
  "6mo": "1d",
  ytd: "1d",
  "1y": "1d",
  "2y": "1d",
  "5y": "1wk",
  "10y": "1wk",
  max: "1mo",
};

export function allowedIntervals(range: RangeKey): readonly Interval[] {
  return ALLOWED[range];
}

export function isValidCombo(range: RangeKey, interval: Interval): boolean {
  return ALLOWED[range].includes(interval);
}

/** Keeps the interval if the range allows it, else the range's preferred interval. */
export function coerceInterval(range: RangeKey, interval: Interval): Interval {
  return isValidCombo(range, interval) ? interval : PREFERRED[range];
}

export function isIntraday(interval: Interval): boolean {
  return interval !== "1d" && interval !== "1wk" && interval !== "1mo";
}

function isRangeKey(x: unknown): x is RangeKey {
  return typeof x === "string" && (RANGES as readonly string[]).includes(x);
}

function isInterval(x: unknown): x is Interval {
  return typeof x === "string" && (INTERVALS as readonly string[]).includes(x);
}

// The indicator functions throw on these, so a bad stored spec must never reach them.
function isPeriod(x: unknown): x is number {
  return typeof x === "number" && Number.isSafeInteger(x) && x > 0;
}

function parseIndicator(raw: unknown): IndicatorSpec | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { kind, period, width } = raw as Record<string, unknown>;
  if (!isPeriod(period)) return null;
  switch (kind) {
    case "sma":
    case "ema":
    case "rsi":
      return { kind, period };
    case "bollinger":
      return typeof width === "number" && Number.isFinite(width) && width >= 0
        ? { kind, period, width }
        : null;
    default:
      return null;
  }
}

/** Keeps the well-formed specs, once each (indicatorId doubles as a React key). */
function parseIndicators(raw: unknown): IndicatorSpec[] {
  if (!Array.isArray(raw)) return [...DEFAULT_CHART_PARAMS.indicators];
  const out: IndicatorSpec[] = [];
  for (const item of raw) {
    const spec = parseIndicator(item);
    if (spec && !hasIndicator(out, spec)) out.push(spec);
  }
  return out;
}

/**
 * Validates stored params; see PanelDef.parseParams. An interval the range doesn't allow is
 * coerced to the range's preferred one rather than reset, so a stored range survives.
 */
export function parseChartParams(raw: unknown): ChartParams {
  const o = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const range = isRangeKey(o.range) ? o.range : DEFAULT_CHART_PARAMS.range;
  const interval = isInterval(o.interval) ? o.interval : DEFAULT_CHART_PARAMS.interval;
  return {
    symbol: isSymbol(o.symbol) ? o.symbol : DEFAULT_CHART_PARAMS.symbol,
    range,
    interval: coerceInterval(range, interval),
    indicators: parseIndicators(o.indicators),
  };
}

/** Null for a blank symbol or a range/interval combo the source would reject. */
export function chartRequest(p: ChartParams): DataRequest | null {
  const symbol = normalizeSymbol(p.symbol);
  if (!symbol || !isValidCombo(p.range, p.interval)) return null;
  return { kind: "bars", symbol, interval: p.interval, span: { kind: "range", range: p.range } };
}

/** The SDK call M4 implements. JSON.stringify yields valid Python string literals. */
export function chartPython(p: ChartParams): string {
  const security = JSON.stringify(`${normalizeSymbol(p.symbol) ?? ""} US Equity`);
  const fields = '["PX_OPEN", "PX_HIGH", "PX_LOW", "PX_LAST", "VOLUME"]';
  return (
    "import hyperbloom as hbt\n\n" +
    `hbt.bdh(${security}, ${fields}, range=${JSON.stringify(p.range)}, interval=${JSON.stringify(p.interval)})`
  );
}

/** Stable identity for toggling and React keys. */
export function indicatorId(spec: IndicatorSpec): string {
  return spec.kind === "bollinger"
    ? `bollinger:${spec.period}:${spec.width}`
    : `${spec.kind}:${spec.period}`;
}

export function indicatorLabel(spec: IndicatorSpec): string {
  switch (spec.kind) {
    case "sma":
      return `SMA ${spec.period}`;
    case "ema":
      return `EMA ${spec.period}`;
    case "bollinger":
      return `BB ${spec.period}/${spec.width}`;
    case "rsi":
      return `RSI ${spec.period}`;
  }
}

/** The toggles the header offers. */
export const INDICATOR_PRESETS: readonly IndicatorSpec[] = [
  { kind: "sma", period: 20 },
  { kind: "sma", period: 50 },
  { kind: "ema", period: 20 },
  { kind: "bollinger", period: 20, width: 2 },
  { kind: "rsi", period: 14 },
];

export function hasIndicator(list: readonly IndicatorSpec[], spec: IndicatorSpec): boolean {
  const id = indicatorId(spec);
  return list.some((s) => indicatorId(s) === id);
}

export function toggleIndicator(
  list: readonly IndicatorSpec[],
  spec: IndicatorSpec,
): IndicatorSpec[] {
  const id = indicatorId(spec);
  return hasIndicator(list, spec) ? list.filter((s) => indicatorId(s) !== id) : [...list, spec];
}
