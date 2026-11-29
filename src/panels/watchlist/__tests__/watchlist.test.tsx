import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { DataResponse, Provenance, Quote, QuoteItem } from "../../../lib/types";
import {
  addSymbol,
  buildRows,
  cleanSymbols,
  DEFAULT_WATCHLIST_PARAMS,
  DEFAULT_WATCHLIST_SYMBOLS,
  MAX_WATCHLIST_SYMBOLS,
  parseWatchlistParams,
  refreshIntervalMs,
  removeSymbol,
  watchlistPanel,
  watchlistPython,
  watchlistRequest,
  WatchlistBody,
} from "..";
import { responseMatches } from "../rows";

// Test-only values, built inline. App code never contains quotes.
const provenance: Provenance = {
  source: "yahoo",
  fetched_at: "2026-11-29T12:00:00Z",
  as_of: null,
  delay: { kind: "delayed", minutes: 15 },
  cache_hit: false,
};

function item(symbol: string, change: number, pct: number): QuoteItem {
  const quote: Quote = {
    symbol,
    name: `${symbol} Inc.`,
    price: 100,
    prev_close: 100 - change,
    change,
    change_pct: pct,
    open: null,
    day_high: null,
    day_low: null,
    volume: null,
    currency: "USD",
    exchange: null,
    market_time: null,
  };
  return { symbol, quote, provenance, error: null };
}

const failed = (symbol: string): QuoteItem => ({
  symbol,
  quote: null,
  provenance: null,
  error: { kind: "not_found", message: "no such symbol", retryable: false },
});

const response = (items: QuoteItem[]): DataResponse => ({
  kind: "quotes",
  data: { items },
  provenance,
});

describe("parseWatchlistParams", () => {
  it("returns the starter list for missing or malformed params", () => {
    for (const raw of [undefined, null, "x", 3, [], {}, { symbols: "AAPL" }]) {
      const p = parseWatchlistParams(raw);
      expect(p.symbols).toEqual([...DEFAULT_WATCHLIST_SYMBOLS]);
      expect(p.symbol).toBe("AAPL");
    }
  });

  it("starts with the Autonomy default symbols", () => {
    expect(DEFAULT_WATCHLIST_PARAMS.symbols).toEqual([
      "AAPL",
      "MSFT",
      "NVDA",
      "AMZN",
      "SPY",
      "QQQ",
      "BTC-USD",
    ]);
  });

  it("keeps a stored list, normalizing and dropping junk and duplicates", () => {
    const p = parseWatchlistParams({
      symbols: [" tsla", "TSLA", 5, null, "", "A B", "brk-b"],
      symbol: "brk-b",
    });
    expect(p.symbols).toEqual(["TSLA", "BRK-B"]);
    expect(p.symbol).toBe("brk-b");
  });

  it("keeps an emptied list instead of restoring the defaults", () => {
    const p = parseWatchlistParams({ symbols: [], symbol: "MSFT" });
    expect(p.symbols).toEqual([]);
    expect(p.symbol).toBe("MSFT");
  });

  it("falls back to the first symbol when the selected one is invalid", () => {
    expect(parseWatchlistParams({ symbols: ["X", "Y"], symbol: 7 }).symbol).toBe("X");
  });

  it("caps an oversized stored list", () => {
    const many = Array.from({ length: 80 }, (_, i) => `S${i}`);
    expect(cleanSymbols(many)).toHaveLength(MAX_WATCHLIST_SYMBOLS);
  });
});

describe("list edits", () => {
  it("adds a normalized symbol at the end", () => {
    expect(addSymbol(["AAPL"], " msft ")).toEqual({ ok: true, symbols: ["AAPL", "MSFT"] });
  });

  it("rejects a duplicate and leaves the list unchanged", () => {
    const edit = addSymbol(["AAPL"], "aapl");
    expect(edit.ok).toBe(false);
    expect(edit.symbols).toEqual(["AAPL"]);
    if (!edit.ok) expect(edit.error.message).toContain("already");
  });

  it("rejects input Rust would reject", () => {
    expect(addSymbol(["AAPL"], "A B").ok).toBe(false);
    expect(addSymbol(["AAPL"], "   ").ok).toBe(false);
  });

  it("rejects an add past the limit", () => {
    const full = Array.from({ length: MAX_WATCHLIST_SYMBOLS }, (_, i) => `S${i}`);
    const edit = addSymbol(full, "NEW");
    expect(edit.ok).toBe(false);
    expect(edit.symbols).toHaveLength(MAX_WATCHLIST_SYMBOLS);
  });

  it("removes a symbol case-insensitively and ignores unknown ones", () => {
    expect(removeSymbol(["AAPL", "MSFT"], "msft")).toEqual(["AAPL"]);
    expect(removeSymbol(["AAPL"], "ZZZ")).toEqual(["AAPL"]);
  });

  it("does not mutate its input", () => {
    const list = ["AAPL", "MSFT"];
    removeSymbol(list, "AAPL");
    addSymbol(list, "NVDA");
    expect(list).toEqual(["AAPL", "MSFT"]);
  });
});

describe("watchlistRequest", () => {
  it("is one batched quotes request", () => {
    expect(watchlistRequest({ symbols: ["AAPL", "MSFT"], symbol: "AAPL" })).toEqual({
      kind: "quotes",
      symbols: ["AAPL", "MSFT"],
    });
  });

  it("is null for an empty list, so nothing is fetched", () => {
    expect(watchlistRequest({ symbols: [], symbol: "AAPL" })).toBeNull();
  });

  it("has a Python equivalent naming every symbol", () => {
    expect(watchlistPython({ symbols: ["AAPL", "MSFT"], symbol: "AAPL" })).toBe(
      'import hyperbloom as hbt\n\nhbt.bdp(["AAPL", "MSFT"], ["PX_LAST", "CHG_NET_1D", "CHG_PCT_1D"])',
    );
    expect(watchlistPython({ symbols: ["EURUSD=X", "BTC-USD", "^GSPC"], symbol: "" })).toContain(
      '["EURUSD=X", "BTC-USD", "^GSPC"]',
    );
  });
});

describe("buildRows after the list changes", () => {
  const previous = response([item("AAPL", 1, 1), item("MSFT", 2, 2)]);

  it("keeps rows for symbols still listed and shows only the new one loading", () => {
    const rows = buildRows(["AAPL", "MSFT", "NVDA"], previous);
    expect(rows.map((r) => `${r.symbol}:${r.state}`)).toEqual([
      "AAPL:ok",
      "MSFT:ok",
      "NVDA:loading",
    ]);
  });

  it("drops a removed symbol at once", () => {
    expect(buildRows(["MSFT"], previous).map((r) => r.symbol)).toEqual(["MSFT"]);
  });
});

describe("refreshIntervalMs", () => {
  it("is 30 s for short lists and about a second per symbol beyond that", () => {
    expect(refreshIntervalMs(0)).toBe(30_000);
    expect(refreshIntervalMs(30)).toBe(30_000);
    expect(refreshIntervalMs(50)).toBe(50_000);
  });
});

describe("buildRows", () => {
  it("is all loading with no response", () => {
    expect(buildRows(["A", "B"], undefined).map((r) => r.state)).toEqual(["loading", "loading"]);
  });

  it("keeps list order and formats up, down and flat moves", () => {
    const rows = buildRows(
      ["B", "A", "C"],
      response([item("A", 1.5, 1.5), item("B", -2, -2), item("C", 0, 0)]),
    );
    expect(rows.map((r) => r.symbol)).toEqual(["B", "A", "C"]);
    const dirs = rows.map((r) => (r.state === "ok" ? r.direction : r.state));
    expect(dirs).toEqual(["down", "up", "flat"]);
    const a = rows[1];
    if (a.state !== "ok") throw new Error("expected ok row");
    expect(a.change).toBe("+1.50");
    expect(a.changePct).toBe("+1.50%");
    expect(a.provenance).toBe(provenance);
  });

  it("gives a failed item its own error row without affecting the others", () => {
    const rows = buildRows(["A", "ZZZZ"], response([item("A", 1, 1), failed("ZZZZ")]));
    expect(rows[0].state).toBe("ok");
    const bad = rows[1];
    expect(bad.state).toBe("error");
    if (bad.state === "error") expect(bad.error.kind).toBe("not_found");
  });

  it("shows a symbol missing from the response as loading, not as another row's data", () => {
    const rows = buildRows(["A", "NEW"], response([item("A", 1, 1)]));
    expect(rows[1]).toEqual({ state: "loading", symbol: "NEW" });
  });

  it("shows the query error on symbols the old response lacks, keeping covered rows", () => {
    const error = { kind: "network", message: "offline", retryable: true } as const;
    const rows = buildRows(["A", "NEW"], response([item("A", 1, 1)]), error);
    expect(rows[0].state).toBe("ok");
    expect(rows[1]).toEqual({ state: "error", symbol: "NEW", error });
  });

  it("matches the header provenance to the listed symbols only", () => {
    const data = response([item("A", 1, 1), item("B", 1, 1)]);
    expect(responseMatches(["B", "A"], data)).toBe(true);
    expect(responseMatches(["A", "B", "C"], data)).toBe(false);
    expect(responseMatches(["A"], data)).toBe(false);
    expect(responseMatches(["A"], undefined)).toBe(false);
  });

  it("flags an item with neither quote nor error", () => {
    const empty: QuoteItem = { symbol: "A", quote: null, provenance: null, error: null };
    expect(buildRows(["A"], response([empty]))[0].state).toBe("error");
  });

  it("ignores a response of another kind", () => {
    const other: DataResponse = {
      kind: "quote",
      data: { ...(item("A", 1, 1).quote as Quote) },
      provenance,
    };
    expect(buildRows(["A"], other)[0].state).toBe("loading");
  });
});

describe("WatchlistBody", () => {
  const noop = () => {};
  const render = (
    symbols: string[],
    query: Parameters<typeof WatchlistBody>[0]["query"],
    selected = "AAPL",
  ) =>
    renderToStaticMarkup(
      <WatchlistBody
        params={{ symbols, symbol: selected }}
        query={query}
        onSelect={noop}
        onRemove={noop}
      />,
    );

  it("renders rows with direction tokens and marks the selected one", () => {
    const html = render(["AAPL", "MSFT"], {
      status: "ok",
      data: response([item("AAPL", 1, 1), item("MSFT", -1, -1)]),
      refetch: vi.fn(),
    });
    expect(html).toContain('data-direction="up"');
    expect(html).toContain('data-direction="down"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("+1.00%");
  });

  it("renders a per-row error and keeps the good rows", () => {
    const html = render(["AAPL", "ZZZZ"], {
      status: "ok",
      data: response([item("AAPL", 1, 1), failed("ZZZZ")]),
      refetch: vi.fn(),
    });
    expect(html).toContain("not_found: no such symbol");
    expect(html).toContain("+1.00%");
  });

  it("shows an error row, not loading, for a new symbol when the refresh failed", () => {
    const html = render(["AAPL", "NEW"], {
      status: "error",
      data: response([item("AAPL", 1, 1)]),
      error: { kind: "network", message: "offline", retryable: true },
      refetch: vi.fn(),
    });
    expect(html).toContain('data-state="error"');
    expect(html).not.toContain("Loading");
    expect(html).toContain("+1.00%");
  });

  it("labels an empty list", () => {
    const html = render([], { status: "idle", refetch: vi.fn() });
    expect(html).toContain("Your watchlist is empty");
  });

  it("shows the request error when there is nothing else to show", () => {
    const html = render(["AAPL"], {
      status: "error",
      error: { kind: "network", message: "offline", retryable: true },
      refetch: vi.fn(),
    });
    expect(html).toContain("offline");
  });
});

describe("watchlistPanel", () => {
  it("is linkable and maps to the quote capability", () => {
    expect(watchlistPanel.linkable).toBe(true);
    expect(watchlistPanel.requiredCapabilities).toEqual(["quote"]);
    expect(watchlistPanel.mnemonics).toContain("MON");
  });
});
