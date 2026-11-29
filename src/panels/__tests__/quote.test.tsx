import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  quotePanel,
  QuoteBody,
  QuotePanel,
  QuoteView,
  checkSymbol,
  direction,
  MAX_SYMBOL_LEN,
  normalizeSymbol,
  resolveSymbolDraft,
  type QuoteParams,
} from "../quote";
import type { DataResponse, HbtError, Provenance, Quote } from "../../lib/types";

// Test-only values, built inline. App code never contains quotes.
const provenance: Provenance = {
  source: "yahoo",
  fetched_at: "2026-11-29T12:00:00Z",
  as_of: "2026-11-29T11:45:00Z",
  delay: { kind: "delayed", minutes: 15 },
  cache_hit: false,
};

function testQuote(overrides: Partial<Quote> = {}): Quote {
  return {
    symbol: "AAPL",
    name: "Apple Inc.",
    price: 1234.5,
    prev_close: 1230,
    change: 4.5,
    change_pct: 0.37,
    open: 1231,
    day_high: 1240,
    day_low: 1229,
    volume: 51_200_000,
    currency: "USD",
    exchange: "NMS",
    market_time: "2026-11-29T11:45:00Z",
    ...overrides,
  };
}

const nullQuote = (): Quote =>
  testQuote({
    name: null,
    prev_close: null,
    change: null,
    change_pct: null,
    open: null,
    day_high: null,
    day_low: null,
    volume: null,
    exchange: null,
    market_time: null,
  });

const view = (quote: Quote, prov: Provenance = provenance) =>
  renderToStaticMarkup(
    <QuoteView quote={quote} provenance={prov} now={Date.parse(prov.fetched_at)} />,
  );

const noop = () => {};

describe("QuoteView", () => {
  it("renders symbol, name, price with currency and the grid", () => {
    const html = view(testQuote());
    expect(html).toContain(">AAPL<");
    expect(html).toContain("Apple Inc.");
    expect(html).toContain("$1,234.50");
    expect(html).toContain("Prev close");
    expect(html).toContain("$1,230.00");
    expect(html).toContain("51.20M");
    expect(html).toContain("NMS");
  });

  it("colours a positive change up with explicit signs", () => {
    const html = view(testQuote());
    expect(html).toMatch(/class="hbt-quote__change num up"/);
    expect(html).toContain("+4.50");
    expect(html).toContain("(+0.37%)");
  });

  it("colours a negative change down", () => {
    const html = view(testQuote({ change: -2.25, change_pct: -0.18 }));
    expect(html).toMatch(/class="hbt-quote__change num down"/);
    expect(html).toContain("-2.25");
    expect(html).toContain("(-0.18%)");
  });

  it("is flat when change is zero or missing", () => {
    expect(direction(testQuote({ change: 0, change_pct: 0 }))).toBe("flat");
    expect(direction(nullQuote())).toBe("flat");
    // Falls back to percent when the absolute change is missing.
    expect(direction(testQuote({ change: null, change_pct: -1 }))).toBe("down");
  });

  it("shows the provenance badge with source and delay label", () => {
    const html = view(testQuote());
    expect(html).toContain("hbt-prov");
    expect(html).toContain(">yahoo<");
    expect(html).toContain("Delayed 15m");
  });

  it("shows the badge for real-time data too", () => {
    const html = view(testQuote(), { ...provenance, delay: { kind: "real_time" } });
    expect(html).toContain("Real-time");
  });

  it("renders missing values as an em dash, never a number", () => {
    const html = view(nullQuote());
    const dashes = html.match(/—/g) ?? [];
    // name, change, pct, open, high, low, prev close, volume, exchange, market time
    expect(dashes.length).toBe(10);
    expect(html).toContain("$1,234.50");
    expect(html).toMatch(/num flat/);
  });
});

describe("QuoteBody", () => {
  const ok: DataResponse = { kind: "quote", data: testQuote(), provenance };
  const err: HbtError = { kind: "network", message: "offline", retryable: true };

  it("shows a loading message without any numbers", () => {
    const html = renderToStaticMarkup(
      <QuoteBody symbol="MSFT" query={{ status: "loading", refetch: noop }} />,
    );
    expect(html).toContain("Loading MSFT…");
    expect(html).not.toMatch(/\d/);
  });

  it("shows an error with a retry button", () => {
    const html = renderToStaticMarkup(
      <QuoteBody symbol="AAPL" query={{ status: "error", error: err, refetch: noop }} />,
    );
    expect(html).toContain("offline");
    expect(html).toContain("Retry");
  });

  it("keeps the last quote visible alongside a refresh error", () => {
    const html = renderToStaticMarkup(
      <QuoteBody symbol="AAPL" query={{ status: "error", data: ok, error: err, refetch: noop }} />,
    );
    expect(html).toContain("offline");
    expect(html).toContain("$1,234.50");
  });

  it("keeps the last quote while refetching", () => {
    const html = renderToStaticMarkup(
      <QuoteBody symbol="AAPL" query={{ status: "loading", data: ok, refetch: noop }} />,
    );
    expect(html).toContain("$1,234.50");
    expect(html).not.toContain("Loading");
  });

  it("flags a response of the wrong kind", () => {
    const bars: DataResponse = {
      kind: "bars",
      data: { symbol: "AAPL", interval: "1d", bars: [] },
      provenance,
    };
    const html = renderToStaticMarkup(
      <QuoteBody symbol="AAPL" query={{ status: "ok", data: bars, refetch: noop }} />,
    );
    expect(html).toContain("Expected a quote response");
  });
});

describe("QuotePanel", () => {
  it("renders the header, symbol input and initial loading state", () => {
    const html = renderToStaticMarkup(
      <QuotePanel params={{ symbol: "AAPL" }} onParamsChange={noop} />,
    );
    expect(html).toContain(">DES<");
    expect(html).toContain('aria-label="Symbol"');
    expect(html).toContain('value="AAPL"');
    expect(html).toContain("Loading AAPL…");
  });
});

describe("quote panel def", () => {
  const p = (symbol: string): QuoteParams => ({ symbol });

  it("has the agreed metadata", () => {
    expect(quotePanel.id).toBe("quote");
    expect(quotePanel.mnemonics).toEqual(["DES", "Q"]);
    expect(quotePanel.category).toBe("market");
    expect(quotePanel.requiredCapabilities).toEqual(["quote"]);
    expect(quotePanel.defaultParams).toEqual({ symbol: "AAPL" });
    expect(quotePanel.emptyState).toEqual({
      purpose: "Quote and description for a ticker",
      needs: "Needs a quote provider (Yahoo, keyless).",
    });
  });

  it("builds a quote request, normalizing the symbol", () => {
    expect(quotePanel.toRequest?.(p("AAPL"))).toEqual({ kind: "quote", symbol: "AAPL" });
    expect(quotePanel.toRequest?.(p(" msft "))).toEqual({ kind: "quote", symbol: "MSFT" });
    expect(quotePanel.toRequest?.(p("  "))).toBeNull();
  });

  it("builds the SDK snippet with the plain symbol", () => {
    expect(quotePanel.toPython?.(p("AAPL"))).toBe(
      'import hyperbloom as hbt\n\nhbt.bdp("AAPL", ["PX_LAST", "CHG_NET_1D", "CHG_PCT_1D", "VOLUME"])',
    );
    expect(quotePanel.toPython?.(p("tsla"))).toContain('hbt.bdp("TSLA", [');
    for (const s of ["EURUSD=X", "BTC-USD", "^GSPC"]) {
      expect(quotePanel.toPython?.(p(s))).toContain(`hbt.bdp("${s}", [`);
    }
  });

  it("escapes quotes so the snippet stays valid Python", () => {
    expect(quotePanel.toPython?.(p('A"B'))).toContain('hbt.bdp("A\\"B", [');
  });
});

describe("normalizeSymbol", () => {
  it("trims and uppercases, rejecting blanks", () => {
    expect(normalizeSymbol("  brk-b ")).toBe("BRK-B");
    expect(normalizeSymbol("   ")).toBeNull();
  });
});

describe("checkSymbol", () => {
  // Each case mirrors src-tauri/src/request.rs normalize_symbol.
  it("trims and uppercases a valid symbol", () => {
    expect(checkSymbol("  brk-b ")).toEqual({ ok: true, symbol: "BRK-B" });
    expect(checkSymbol("eurusd=x")).toEqual({ ok: true, symbol: "EURUSD=X" });
  });

  it.each([
    ["blank", "   ", "symbol is empty"],
    ["too long", "A".repeat(MAX_SYMBOL_LEN + 1), "longer than 32"],
    ["inner space", "BRK B", "whitespace or control"],
    ["inner tab", "AA\tPL", "whitespace or control"],
    ["inner no-break space", "AA PL", "whitespace or control"],
    ["control character", "AA\u0007PL", "whitespace or control"],
  ])("rejects %s as invalid_request", (_, raw, message) => {
    const check = checkSymbol(raw);
    expect(check.ok).toBe(false);
    if (check.ok) return;
    expect(check.error.kind).toBe("invalid_request");
    expect(check.error.retryable).toBe(false);
    expect(check.error.message).toContain(message);
  });

  it("allows exactly the maximum length, counted in code points", () => {
    expect(checkSymbol("A".repeat(MAX_SYMBOL_LEN)).ok).toBe(true);
    // Astral characters are two UTF-16 units each but one Rust char.
    expect(checkSymbol("\u{1D400}".repeat(MAX_SYMBOL_LEN)).ok).toBe(true);
    expect(checkSymbol("\u{1D400}".repeat(MAX_SYMBOL_LEN + 1)).ok).toBe(false);
  });

  it("trims what Rust trims, not what JS trims", () => {
    // U+0085 is White_Space: Rust trims it, JS trim doesn't.
    expect(checkSymbol("\u0085AAPL\u0085")).toEqual({ ok: true, symbol: "AAPL" });
    // U+FEFF is neither White_Space nor Cc: Rust keeps it, JS trim would strip it.
    expect(checkSymbol("﻿AAPL")).toEqual({ ok: true, symbol: "﻿AAPL" });
  });
});

describe("resolveSymbolDraft", () => {
  it("submits a changed valid symbol, normalized", () => {
    expect(resolveSymbolDraft(" msft ", "AAPL")).toEqual({
      draft: "MSFT",
      submit: "MSFT",
      error: null,
    });
  });

  it("submits nothing when the symbol is unchanged", () => {
    expect(resolveSymbolDraft("aapl", "AAPL").submit).toBeNull();
  });

  it("reverts blank input to the current symbol", () => {
    expect(resolveSymbolDraft("  ", "AAPL")).toEqual({ draft: "AAPL", submit: null, error: null });
  });

  it("keeps the draft and reports input Rust would reject", () => {
    const result = resolveSymbolDraft("BRK B", "AAPL");
    expect(result.draft).toBe("BRK B");
    expect(result.submit).toBeNull();
    expect(result.error?.kind).toBe("invalid_request");
  });
});
