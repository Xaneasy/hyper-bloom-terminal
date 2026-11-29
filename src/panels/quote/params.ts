import type { DataRequest, HbtError } from "../../lib/types";

export interface QuoteParams {
  symbol: string;
}

export const DEFAULT_QUOTE_PARAMS: QuoteParams = { symbol: "AAPL" };

/** Same bound as Rust's `request::MAX_SYMBOL_LEN`, counted in code points like `chars()`. */
export const MAX_SYMBOL_LEN = 32;

// Rust's `str::trim` strips Unicode White_Space, which differs from JS `trim` (JS also strips
// U+FEFF and keeps U+0085), so the property escape is used to agree with Rust exactly.
const EDGE_WHITESPACE = /^\p{White_Space}+|\p{White_Space}+$/gu;
// `char::is_whitespace` is White_Space and `char::is_control` is General_Category Cc.
const BAD_SYMBOL_CHAR = /[\p{White_Space}\p{Cc}]/u;

function trimLikeRust(raw: string): string {
  return raw.replace(EDGE_WHITESPACE, "");
}

/** Normalizes user input into a ticker; returns null for blank input. */
export function normalizeSymbol(raw: string): string | null {
  const symbol = trimLikeRust(raw).toUpperCase();
  return symbol ? symbol : null;
}

export type SymbolCheck = { ok: true; symbol: string } | { ok: false; error: HbtError };

function invalidSymbol(message: string): SymbolCheck {
  return { ok: false, error: { kind: "invalid_request", message, retryable: false } };
}

/**
 * Mirrors Rust's `request::normalize_symbol` (used by queries and `set_link_symbol`), so input
 * Rust would reject is caught before anything is applied optimistically or broadcast.
 */
export function checkSymbol(raw: string): SymbolCheck {
  const trimmed = trimLikeRust(raw);
  if (!trimmed) return invalidSymbol("symbol is empty");
  if ([...trimmed].length > MAX_SYMBOL_LEN) {
    return invalidSymbol(`symbol is longer than ${MAX_SYMBOL_LEN} characters`);
  }
  if (BAD_SYMBOL_CHAR.test(trimmed)) {
    return invalidSymbol(
      `symbol contains whitespace or control characters: ${JSON.stringify(trimmed)}`,
    );
  }
  return { ok: true, symbol: trimmed.toUpperCase() };
}

export interface SymbolDraftResult {
  /** What the input should show next. */
  draft: string;
  /** The symbol to submit, or null when nothing should change. */
  submit: string | null;
  /** Shown in the panel's error state; the typed draft stays so it can be fixed. */
  error: HbtError | null;
}

/**
 * Decides what a symbol input does on submit. Blank input reverts to the current symbol, and
 * input Rust would reject is never submitted, so a linked panel can't push it to its group.
 */
export function resolveSymbolDraft(draft: string, current: string): SymbolDraftResult {
  if (normalizeSymbol(draft) === null) return { draft: current, submit: null, error: null };
  const check = checkSymbol(draft);
  if (!check.ok) return { draft, submit: null, error: check.error };
  return {
    draft: check.symbol,
    submit: check.symbol === current ? null : check.symbol,
    error: null,
  };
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
