import type { DataRequest, HbtError } from "../../lib/types";
import { checkSymbol, isSymbol, normalizeSymbol } from "../quote/params";

/**
 * `symbols` is the list; `symbol` is the selected row. It is named `symbol` so the link-group
 * machinery (linkedPanel.ts) treats the watchlist like Quote and Chart: clicking a row
 * broadcasts it, and a symbol picked elsewhere in the group is highlighted here.
 */
export interface WatchlistParams {
  symbols: string[];
  symbol: string;
}

/** PLAN.md Autonomy defaults: the starter watchlist. */
export const DEFAULT_WATCHLIST_SYMBOLS: readonly string[] = [
  "AAPL",
  "MSFT",
  "NVDA",
  "AMZN",
  "SPY",
  "QQQ",
  "BTC-USD",
];

/** Rust's `request::MAX_BATCH_SYMBOLS`: one `quotes` request carries the whole list. */
export const MAX_WATCHLIST_SYMBOLS = 50;

export const DEFAULT_WATCHLIST_PARAMS: WatchlistParams = {
  symbols: [...DEFAULT_WATCHLIST_SYMBOLS],
  symbol: DEFAULT_WATCHLIST_SYMBOLS[0],
};

/** Normalizes, drops anything Rust would reject, de-duplicates in order and caps the list. */
export function cleanSymbols(raw: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const check = checkSymbol(item);
    if (check.ok && !out.includes(check.symbol)) out.push(check.symbol);
    if (out.length === MAX_WATCHLIST_SYMBOLS) break;
  }
  return out;
}

/**
 * Validates stored params; see PanelDef.parseParams. A stored empty list is kept (the user
 * removed everything), but a missing or non-array one means "never set" and gets the defaults.
 */
export function parseWatchlistParams(raw: unknown): WatchlistParams {
  const o = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const symbols = Array.isArray(o.symbols)
    ? cleanSymbols(o.symbols)
    : [...DEFAULT_WATCHLIST_PARAMS.symbols];
  const symbol = isSymbol(o.symbol) ? o.symbol : (symbols[0] ?? DEFAULT_WATCHLIST_PARAMS.symbol);
  return { symbols, symbol };
}

export function watchlistRequest(p: WatchlistParams): DataRequest | null {
  return p.symbols.length > 0 ? { kind: "quotes", symbols: p.symbols } : null;
}

/** The SDK call M4 implements, one bdp over every symbol. */
export function watchlistPython(p: WatchlistParams): string {
  const securities = p.symbols.map((s) => `${s} US Equity`);
  return (
    "import hyperbloom as hbt\n\n" +
    `hbt.bdp(${JSON.stringify(securities)}, ["PX_LAST", "CHG_NET_1D", "CHG_PCT_1D"])`
  );
}

export type ListEdit =
  { ok: true; symbols: string[] } | { ok: false; error: HbtError; symbols: string[] };

function rejected(symbols: string[], message: string): ListEdit {
  return { ok: false, symbols, error: { kind: "invalid_request", message, retryable: false } };
}

/** Appends a typed symbol. Duplicates and a full list are reported, never silently ignored. */
export function addSymbol(symbols: readonly string[], raw: string): ListEdit {
  const current = [...symbols];
  const check = checkSymbol(raw);
  if (!check.ok) return { ok: false, symbols: current, error: check.error };
  if (current.includes(check.symbol)) {
    return rejected(current, `${check.symbol} is already in the watchlist`);
  }
  if (current.length >= MAX_WATCHLIST_SYMBOLS) {
    return rejected(current, `A watchlist holds at most ${MAX_WATCHLIST_SYMBOLS} symbols`);
  }
  return { ok: true, symbols: [...current, check.symbol] };
}

export function removeSymbol(symbols: readonly string[], symbol: string): string[] {
  const target = normalizeSymbol(symbol);
  return symbols.filter((s) => s !== target);
}
