import type { DataRequest } from "../../lib/types";

export interface QuoteParams {
  symbol: string;
}

export const DEFAULT_QUOTE_PARAMS: QuoteParams = { symbol: "AAPL" };

/** Normalizes user input into a ticker; returns null for blank input. */
export function normalizeSymbol(raw: string): string | null {
  const symbol = raw.trim().toUpperCase();
  return symbol ? symbol : null;
}

/** A usable stored ticker: a string with something other than whitespace in it. */
export function isSymbol(x: unknown): x is string {
  return typeof x === "string" && normalizeSymbol(x) !== null;
}

/** Validates stored params; see PanelDef.parseParams. */
export function parseQuoteParams(raw: unknown): QuoteParams {
  const o = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return { symbol: isSymbol(o.symbol) ? o.symbol : DEFAULT_QUOTE_PARAMS.symbol };
}

export function quoteRequest(p: QuoteParams): DataRequest | null {
  const symbol = normalizeSymbol(p.symbol);
  return symbol ? { kind: "quote", symbol } : null;
}

/** The SDK call M4 implements. JSON.stringify yields a valid Python string literal for tickers. */
export function quotePython(p: QuoteParams): string {
  const security = JSON.stringify(`${normalizeSymbol(p.symbol) ?? ""} US Equity`);
  return (
    "import hyperbloom as hbt\n\n" +
    `hbt.bdp(${security}, ["PX_LAST", "CHG_NET_1D", "CHG_PCT_1D", "VOLUME"])`
  );
}
