import { formatChange, formatPct, formatPrice, MISSING } from "../../lib/format";
import type { DataResponse, HbtError, Provenance, Quote, QuoteItem } from "../../lib/types";
import { direction } from "../quote/QuoteView";

export type RowDirection = "up" | "down" | "flat";

export type WatchRow =
  | { state: "loading"; symbol: string }
  | { state: "error"; symbol: string; error: HbtError }
  | {
      state: "ok";
      symbol: string;
      name: string;
      last: string;
      change: string;
      changePct: string;
      direction: RowDirection;
      provenance: Provenance;
    };

function okRow(symbol: string, quote: Quote, provenance: Provenance): WatchRow {
  return {
    state: "ok",
    symbol,
    name: quote.name ?? MISSING,
    last: formatPrice(quote.price, quote.currency),
    change: formatChange(quote.change),
    changePct: formatPct(quote.change_pct),
    direction: direction(quote),
    provenance,
  };
}

function itemRow(item: QuoteItem): WatchRow {
  if (item.error) return { state: "error", symbol: item.symbol, error: item.error };
  if (item.quote && item.provenance) return okRow(item.symbol, item.quote, item.provenance);
  // Neither a quote nor an error: the contract forbids it, so say so instead of showing blanks.
  return {
    state: "error",
    symbol: item.symbol,
    error: { kind: "internal", message: "The backend returned no quote", retryable: false },
  };
}

/**
 * One row per listed symbol, in list order. A symbol the response doesn't cover yet (just
 * added, or no response) is "loading"; nothing from a response is shown under another symbol.
 */
export function buildRows(
  symbols: readonly string[],
  data: DataResponse | undefined,
  /** The query's error: a symbol the (old) response lacks shows it rather than loading forever. */
  error?: HbtError | null,
): WatchRow[] {
  const items = new Map<string, QuoteItem>();
  if (data?.kind === "quotes") for (const item of data.data.items) items.set(item.symbol, item);
  return symbols.map((symbol) => {
    const item = items.get(symbol);
    if (item) return itemRow(item);
    return error ? { state: "error", symbol, error } : { state: "loading", symbol };
  });
}

/** True when the response holds exactly the listed symbols (so its header provenance applies). */
export function responseMatches(symbols: readonly string[], data: DataResponse | undefined) {
  if (data?.kind !== "quotes") return false;
  const have = new Set(data.data.items.map((i) => i.symbol));
  return have.size === symbols.length && symbols.every((s) => have.has(s));
}
