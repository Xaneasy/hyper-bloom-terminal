// Command palette parser: turns a typed query into ranked actions. Pure, no React.
//
// A query is a bag of tokens in any order: at most one ticker plus panel keywords (title words,
// ids, plain-language synonyms, mnemonics such as GP or DES), optionally ending in `<GO>`.
// Bloomberg-style securities ("AAPL US Equity", "SPX Index", "EURUSD Curncy") are recognised
// first and turned into the Yahoo-style symbols the backend serves.

import type { AnyPanelDef } from "../panels/registry";
import { checkSymbol } from "../panels/quote/params";

export type PaletteAction =
  | {
      kind: "open_panel";
      panelId: string;
      /** Null opens the panel on the link group's current ticker (or without one if unlinkable). */
      symbol: string | null;
      score: number;
      label: string;
    }
  | { kind: "set_symbol"; symbol: string; score: number; label: string };

/** What a recent entry stores: an action without its ranking or display text. */
export type PaletteTarget =
  | { kind: "open_panel"; panelId: string; symbol: string | null }
  | { kind: "set_symbol"; symbol: string };

export type PalettePanel = Pick<AnyPanelDef, "id" | "title" | "mnemonics" | "linkable">;

/**
 * Plain-language words per panel id. Ids not registered yet are harmless; each milestone adds
 * its panels' words here.
 */
export const PANEL_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  quote: ["price", "prices", "quotes", "description", "describe", "profile", "last"],
  chart: ["graph", "candles", "candlestick", "plot", "history", "ohlc"],
  watchlist: ["watch", "monitor", "list", "tickers"],
  settings: ["preferences", "prefs", "config", "keys", "api"],
  "plugin-chat": ["chat", "messaging", "messages"],
  "plugin-execution": ["execution", "broker", "trade", "orders"],
  "plugin-depth": ["depth", "level2", "l2", "book", "orderbook"],
  "plugin-newswire": ["newswire", "wire", "wires"],
  "plugin-credit": ["credit", "bonds", "bond"],
  "plugin-esg": ["esg", "sustainability"],
};

/**
 * Function codes planned for later milestones (PLAN.md Scope). They are never read as a ticker
 * while another ticker is in the query, so "AAPL FA" keeps AAPL instead of switching to "FA".
 */
export const RESERVED_MNEMONICS: ReadonlySet<string> = new Set([
  "WEI",
  "MOST",
  "WCRS",
  "IMAP",
  "FA",
  "CF",
  "OMON",
  "EQS",
  "ECO",
  "GC",
  "CN",
  "TOP",
  "CORR",
  "IB",
  "EMSX",
  "PORT",
  "ALRT",
  "NOTE",
]);

/** Connecting words people type ("show me the AAPL chart"); dropped when other tokens remain. */
const FILLER_WORDS: ReadonlySet<string> = new Set(["OPEN", "SHOW", "THE", "FOR", "OF"]);

/**
 * Filler that is also a real ticker (ON Semiconductor, IN, ME). Dropped only when two or more
 * other tokens remain, so "ON chart" is the ticker ON but "chart on AAPL" ignores the "on".
 */
const TICKER_FILLER_WORDS: ReadonlySet<string> = new Set(["ME", "IN", "ON"]);

/** Bloomberg yellow keys (market sectors). */
const MARKET_SECTORS: ReadonlySet<string> = new Set([
  "EQUITY",
  "CURNCY",
  "INDEX",
  "COMDTY",
  "GOVT",
  "CORP",
  "MTGE",
  "MUNI",
  "PFD",
  "M-MKT",
]);

/**
 * Well-known Bloomberg index tickers mapped to Yahoo's. Anything else typed with `Index` is
 * kept as typed rather than guessed at (Yahoo's `^` names don't follow Bloomberg's).
 */
export const INDEX_ALIASES: Readonly<Record<string, string>> = {
  SPX: "^GSPC",
  INDU: "^DJI",
  CCMP: "^IXIC",
  NDX: "^NDX",
  RTY: "^RUT",
  VIX: "^VIX",
  UKX: "^FTSE",
  DAX: "^GDAXI",
  CAC: "^FCHI",
  SX5E: "^STOXX50E",
  NKY: "^N225",
  HSI: "^HSI",
};

/**
 * Bloomberg exchange codes for non-US listings mapped to Yahoo suffixes. US composite and
 * venue codes (US, UW, UN, UQ, ...) and any code not listed leave the ticker as typed.
 */
const EXCHANGE_SUFFIXES: Readonly<Record<string, string>> = {
  LN: ".L",
  GY: ".DE",
  GR: ".DE",
  FP: ".PA",
  NA: ".AS",
  SM: ".MC",
  IM: ".MI",
  SW: ".SW",
  JT: ".T",
  JP: ".T",
  HK: ".HK",
  CN: ".TO",
  CT: ".TO",
  AU: ".AX",
  AT: ".AX",
};

const TICKER_SHAPE = /^\^?[A-Z0-9][A-Z0-9.\-=^/]*$/;
const GO_KEY = /<\s*go\s*>/gi;

// Score weights. Only their order matters; tests pin the resulting rankings.
const EXACT = 1;
const SYNONYM = 0.95;
const PREFIX_BASE = 0.5;
const PREFIX_SPAN = 0.4;
const SYMBOL_BONUS = 0.1;
const UNEXPLAINED_PENALTY = 0.3;
const AMBIGUOUS_TICKER_PENALTY = 0.25;
const RESERVED_PENALTY = 0.1;
const UNLINKABLE_WITH_SYMBOL_PENALTY = 0.3;
const SET_SYMBOL_SCORE = 0.9;
const SUGGESTION_SCORE = 0.5;

interface Token {
  /** Uppercased as typed. */
  text: string;
  /** Best keyword strength per panel id. */
  panels: Map<string, number>;
  /** A full title word, id or synonym: never read as a ticker. */
  keyword: boolean;
  /** Fully equals a panel mnemonic (GP, DES), as opposed to merely starting a panel word. */
  exactMnemonic: boolean;
  /** A planned mnemonic with no panel yet. */
  reserved: boolean;
  /** Normalized ticker when the token could be one. */
  ticker: string | null;
}

function words(def: PalettePanel): { exact: string[]; synonyms: string[]; mnemonics: string[] } {
  const exact = [def.id, ...def.id.split(/[-_]/), ...def.title.split(/\s+/)]
    .map((w) => w.toUpperCase())
    .filter(Boolean);
  const synonyms = (PANEL_SYNONYMS[def.id] ?? []).map((w) => w.toUpperCase());
  const mnemonics = def.mnemonics.map((m) => m.trim().toUpperCase()).filter(Boolean);
  return { exact, synonyms, mnemonics };
}

function prefixStrength(token: string, word: string): number {
  if (word.length <= token.length || !word.startsWith(token)) return 0;
  return PREFIX_BASE + PREFIX_SPAN * (token.length / word.length);
}

function classify(text: string, panels: readonly PalettePanel[]): Token {
  const matches = new Map<string, number>();
  let keyword = false;
  let exactMnemonic = false;
  const note = (id: string, strength: number) => {
    if (strength > (matches.get(id) ?? 0)) matches.set(id, strength);
  };
  for (const def of panels) {
    const { exact, synonyms, mnemonics } = words(def);
    if (mnemonics.includes(text)) {
      note(def.id, EXACT);
      exactMnemonic = true;
    }
    if (exact.includes(text)) {
      note(def.id, EXACT);
      keyword = true;
    }
    if (synonyms.includes(text)) {
      note(def.id, SYNONYM);
      keyword = true;
    }
    for (const w of [...exact, ...synonyms, ...mnemonics]) note(def.id, prefixStrength(text, w));
  }
  const check = checkSymbol(text);
  const ticker = !keyword && check.ok && TICKER_SHAPE.test(check.symbol) ? check.symbol : null;
  return {
    text,
    panels: matches,
    keyword,
    exactMnemonic,
    reserved: RESERVED_MNEMONICS.has(text),
    ticker,
  };
}

/** The Yahoo-style symbol for a Bloomberg security, or null if it doesn't make a valid one. */
export function fromBloomberg(ticker: string, sector: string, exchange?: string): string | null {
  const t = ticker.toUpperCase();
  const s = sector.toUpperCase();
  let symbol = t;
  if (s === "EQUITY") {
    // Bloomberg writes share classes with a slash (BRK/B); Yahoo uses a dash.
    symbol =
      t.replace(/\//g, "-") + (exchange ? (EXCHANGE_SUFFIXES[exchange.toUpperCase()] ?? "") : "");
  } else if (s === "CURNCY") {
    symbol = /^[A-Z]{6}$/.test(t) ? `${t}=X` : t;
  } else if (s === "INDEX") {
    symbol = INDEX_ALIASES[t] ?? t;
  }
  const check = checkSymbol(symbol);
  return check.ok ? check.symbol : null;
}

interface Bloomberg {
  symbol: string;
  /** Token indexes it used up. */
  consumed: number[];
}

/** Finds `TICKER [EXCH] SECTOR` anywhere in the tokens. */
function findBloomberg(tokens: readonly string[]): Bloomberg | null {
  for (let i = 1; i < tokens.length; i++) {
    if (!MARKET_SECTORS.has(tokens[i])) continue;
    const hasExchange = i >= 2 && /^[A-Z]{2}$/.test(tokens[i - 1]);
    const tickerAt = hasExchange ? i - 2 : i - 1;
    const symbol = fromBloomberg(
      tokens[tickerAt],
      tokens[i],
      hasExchange ? tokens[i - 1] : undefined,
    );
    if (!symbol) continue;
    const consumed = hasExchange ? [i - 2, i - 1, i] : [i - 1, i];
    return { symbol, consumed };
  }
  return null;
}

/** Splits the query into uppercase tokens without `<GO>`, a trailing `GO`, or filler words. */
export function tokenize(query: string): string[] {
  let tokens = query.replace(GO_KEY, " ").trim().split(/\s+/).filter(Boolean);
  tokens = tokens.map((t) => t.toUpperCase());
  if (tokens.length > 1 && tokens[tokens.length - 1] === "GO") tokens = tokens.slice(0, -1);
  const meaningful = tokens.filter((t) => !FILLER_WORDS.has(t));
  if (meaningful.length === 0) return tokens;
  // "ON US Equity DES": a ticker-like word inside a Bloomberg security is the ticker, not filler.
  const security = new Set(findBloomberg(meaningful)?.consumed);
  const others = meaningful.filter((t, i) => security.has(i) || !TICKER_FILLER_WORDS.has(t));
  return others.length >= 2 ? others : meaningful;
}

export function actionLabel(target: PaletteTarget, panels: readonly PalettePanel[]): string {
  if (target.kind === "set_symbol") return `Set linked ticker to ${target.symbol}`;
  const title = panels.find((p) => p.id === target.panelId)?.title ?? target.panelId;
  return target.symbol ? `${title}: ${target.symbol}` : `Open ${title}`;
}

export function actionKey(target: PaletteTarget): string {
  return target.kind === "set_symbol"
    ? `set:${target.symbol}`
    : `open:${target.panelId}:${target.symbol ?? ""}`;
}

export function toTarget(action: PaletteAction): PaletteTarget {
  return action.kind === "set_symbol"
    ? { kind: "set_symbol", symbol: action.symbol }
    : { kind: "open_panel", panelId: action.panelId, symbol: action.symbol };
}

interface SymbolChoice {
  symbol: string;
  /** Token index the ticker came from; null for a Bloomberg security. */
  tokenAt: number | null;
  /** The token also reads as a keyword or reserved mnemonic. */
  ambiguous: boolean;
}

/**
 * Ranked actions for a query, best first. An empty query yields nothing (the UI shows recents).
 * Each reading of the query (which token, if any, is the ticker) is scored by how well the
 * remaining tokens name panels; the best score per distinct action is kept.
 */
export function parseQuery(query: string, panels: readonly PalettePanel[]): PaletteAction[] {
  const raw = tokenize(query);
  if (raw.length === 0) return [];

  const bloomberg = findBloomberg(raw);
  const consumed = new Set(bloomberg?.consumed ?? []);
  const tokens = raw.map((text, i) => (consumed.has(i) ? null : classify(text, panels)));

  let choices: (SymbolChoice | null)[];
  if (bloomberg) {
    choices = [{ symbol: bloomberg.symbol, tokenAt: null, ambiguous: false }];
  } else {
    const candidates: SymbolChoice[] = [];
    tokens.forEach((t, i) => {
      if (t?.ticker) {
        candidates.push({
          symbol: t.ticker,
          tokenAt: i,
          // A mere prefix of a panel word ("C", "CHA") is only doubtful when nothing else in
          // the query names a panel exactly ("C chart" is the ticker C; a lone "cha" is not).
          ambiguous:
            t.reserved ||
            t.exactMnemonic ||
            (t.panels.size > 0 &&
              !tokens.some((o, j) => j !== i && o !== null && (o.keyword || o.exactMnemonic))),
        });
      }
    });
    // A token that is only a ticker beats one that could also be a function code.
    const strong = candidates.filter((c) => !c.ambiguous);
    choices = [null, ...(strong.length > 0 ? strong : candidates)];
  }

  const best = new Map<string, PaletteAction>();
  const offer = (target: PaletteTarget, score: number) => {
    if (score <= 0) return;
    const key = actionKey(target);
    const prev = best.get(key);
    if (prev && prev.score >= score) return;
    const label = actionLabel(target, panels);
    best.set(key, { ...target, score, label });
  };

  for (const choice of choices) {
    const rest = tokens.filter((t, i): t is Token => t !== null && i !== choice?.tokenAt);
    let penalty = choice?.ambiguous ? AMBIGUOUS_TICKER_PENALTY : 0;
    const strengths = new Map<string, number>();
    for (const t of rest) {
      if (t.panels.size === 0) {
        penalty += t.reserved ? RESERVED_PENALTY : UNEXPLAINED_PENALTY;
        continue;
      }
      for (const [id, s] of t.panels) strengths.set(id, Math.max(strengths.get(id) ?? 0, s));
    }

    for (const def of panels) {
      const strength = strengths.get(def.id);
      if (strength === undefined) continue;
      if (def.linkable) {
        const symbol = choice?.symbol ?? null;
        offer(
          { kind: "open_panel", panelId: def.id, symbol },
          strength - penalty + (symbol ? SYMBOL_BONUS : 0),
        );
      } else {
        const extra = choice ? UNLINKABLE_WITH_SYMBOL_PENALTY : 0;
        offer({ kind: "open_panel", panelId: def.id, symbol: null }, strength - penalty - extra);
      }
    }

    // A bare ticker: switch the group, with opening a linked panel on it as runners-up.
    if (choice && strengths.size === 0) {
      offer({ kind: "set_symbol", symbol: choice.symbol }, SET_SYMBOL_SCORE - penalty);
      for (const def of panels) {
        if (!def.linkable) continue;
        offer(
          { kind: "open_panel", panelId: def.id, symbol: choice.symbol },
          SUGGESTION_SCORE - penalty,
        );
      }
    }
  }

  // The sort is stable, so ties keep the order they were first offered in (registry order).
  return [...best.values()].sort((a, b) => b.score - a.score);
}
