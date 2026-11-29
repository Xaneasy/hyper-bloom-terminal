import { describe, expect, it } from "vitest";
import {
  actionKey,
  actionLabel,
  fromBloomberg,
  parseQuery,
  tokenize,
  toTarget,
  type PalettePanel,
} from "../parse";

// Test input only: the shape of the registered panels, not market data.
const PANELS: PalettePanel[] = [
  { id: "quote", title: "Quote", mnemonics: ["DES", "Q"], linkable: true },
  { id: "chart", title: "Chart", mnemonics: ["GP", "G"], linkable: true },
  { id: "watchlist", title: "Watchlist", mnemonics: ["MON"], linkable: false },
  { id: "settings", title: "Settings", mnemonics: ["SET"], linkable: false },
];

function top(query: string, panels = PANELS) {
  return parseQuery(query, panels)[0];
}

describe("parseQuery: panel + ticker", () => {
  const cases: [string, string, string][] = [
    ["AAPL chart", "chart", "AAPL"],
    ["AAPL GP", "chart", "AAPL"],
    ["AAPL US Equity DES", "quote", "AAPL"],
    ["aapl des <GO>", "quote", "AAPL"],
    ["aapl des <go>", "quote", "AAPL"],
    ["aapl des go", "quote", "AAPL"],
    ["chart aapl", "chart", "AAPL"],
    ["des aapl", "quote", "AAPL"],
    ["GP MSFT", "chart", "MSFT"],
    ["show me the AAPL chart", "chart", "AAPL"],
    ["AAPL price", "quote", "AAPL"],
    ["AAPL candles", "chart", "AAPL"],
    ["  AAPL    chart  ", "chart", "AAPL"],
  ];
  it.each(cases)("%s -> open %s on %s", (query, panelId, symbol) => {
    expect(top(query)).toMatchObject({ kind: "open_panel", panelId, symbol });
  });
});

describe("parseQuery: short tickers and filler-word tickers", () => {
  const cases: [string, string, string][] = [
    ["C chart", "chart", "C"],
    ["T chart", "chart", "T"],
    ["T GP", "chart", "T"],
    ["D des", "quote", "D"],
    ["MO chart", "chart", "MO"],
    ["ON chart", "chart", "ON"],
    ["chart for AAPL", "chart", "AAPL"],
    ["chart on AAPL", "chart", "AAPL"],
    ["show me the AAPL chart", "chart", "AAPL"],
    ["ON US Equity DES", "quote", "ON"],
    ["IN US Equity DES", "quote", "IN"],
    ["AAPL US Equity DES", "quote", "AAPL"],
    ["chart on AAPL US Equity", "chart", "AAPL"],
  ];
  it.each(cases)("%s -> open %s on %s", (query, panelId, symbol) => {
    expect(top(query)).toMatchObject({ kind: "open_panel", panelId, symbol });
  });

  it("tokenize keeps ticker-like filler unless two other tokens remain", () => {
    expect(tokenize("on chart")).toEqual(["ON", "CHART"]);
    expect(tokenize("chart on aapl")).toEqual(["CHART", "AAPL"]);
    expect(tokenize("on us equity")).toEqual(["ON", "US", "EQUITY"]);
    expect(top("ON US Equity")).toMatchObject({ kind: "set_symbol", symbol: "ON" });
    expect(top("IN US Equity")).toMatchObject({ kind: "set_symbol", symbol: "IN" });
  });
});

describe("parseQuery: Bloomberg securities", () => {
  it("maps an index to Yahoo's name", () => {
    expect(top("SPX Index")).toMatchObject({ kind: "set_symbol", symbol: "^GSPC" });
    expect(top("SPX Index GP")).toMatchObject({ panelId: "chart", symbol: "^GSPC" });
  });

  it("maps a currency pair to Yahoo's =X form", () => {
    expect(top("EURUSD Curncy")).toMatchObject({ kind: "set_symbol", symbol: "EURUSD=X" });
    expect(top("EURUSD Curncy chart")).toMatchObject({ panelId: "chart", symbol: "EURUSD=X" });
  });

  it("maps foreign exchange codes to suffixes and share classes to dashes", () => {
    expect(top("VOD LN Equity DES")).toMatchObject({ panelId: "quote", symbol: "VOD.L" });
    expect(top("BRK/B US Equity GP")).toMatchObject({ panelId: "chart", symbol: "BRK-B" });
  });

  it("keeps an unknown index as typed", () => {
    expect(fromBloomberg("ZZZ", "Index")).toBe("ZZZ");
  });

  it("does not take the sector or exchange word for a ticker", () => {
    expect(top("AAPL US Equity")).toMatchObject({ kind: "set_symbol", symbol: "AAPL" });
  });
});

describe("parseQuery: keyword only", () => {
  it("opens the panel on the link group's ticker (symbol null)", () => {
    expect(top("chart")).toMatchObject({ kind: "open_panel", panelId: "chart", symbol: null });
    expect(top("GP")).toMatchObject({ panelId: "chart", symbol: null });
  });

  it("reads plain-language synonyms", () => {
    expect(top("graph")).toMatchObject({ panelId: "chart", symbol: null });
    expect(top("preferences")).toMatchObject({ panelId: "settings", symbol: null });
  });

  it("matches a partial keyword", () => {
    expect(top("cha")).toMatchObject({ panelId: "chart" });
  });

  it("opens a non-linkable panel without a symbol", () => {
    expect(top("watchlist")).toMatchObject({ panelId: "watchlist", symbol: null });
    expect(top("AAPL watchlist")).toMatchObject({ panelId: "watchlist", symbol: null });
  });

  it("finds panels registered later (live registry)", () => {
    const more: PalettePanel[] = [
      ...PANELS,
      { id: "plugin-depth", title: "Depth", mnemonics: ["DEPTH"], linkable: false },
    ];
    expect(top("depth", more)).toMatchObject({ panelId: "plugin-depth" });
    // Unknown to this registry, so it can only be a ticker.
    expect(top("depth", PANELS)).toMatchObject({ kind: "set_symbol", symbol: "DEPTH" });
  });
});

describe("parseQuery: ticker only", () => {
  it("ranks set_symbol first, then opening each linkable panel on it", () => {
    const actions = parseQuery("AAPL", PANELS);
    expect(actions[0]).toMatchObject({ kind: "set_symbol", symbol: "AAPL" });
    const opens = actions.slice(1);
    expect(opens.map((a) => (a.kind === "open_panel" ? a.panelId : null))).toEqual([
      "quote",
      "chart",
    ]);
    expect(opens.every((a) => a.kind === "open_panel" && a.symbol === "AAPL")).toBe(true);
  });

  it("does not read a function code as the ticker next to a real one", () => {
    expect(top("AAPL FA")).toMatchObject({ symbol: "AAPL" });
  });

  it("normalizes case", () => {
    expect(top("msft")).toMatchObject({ kind: "set_symbol", symbol: "MSFT" });
  });
});

describe("parseQuery: junk", () => {
  it.each(["", "   ", "<GO>", "!!!", "\u0000", "💥", "a".repeat(500), "<<>>  ;;", "go"])(
    "does not crash on %j",
    (query) => {
      expect(() => parseQuery(query, PANELS)).not.toThrow();
      expect(Array.isArray(parseQuery(query, PANELS))).toBe(true);
    },
  );

  it("returns nothing for blank input", () => {
    expect(parseQuery("", PANELS)).toEqual([]);
    expect(parseQuery("   ", PANELS)).toEqual([]);
    expect(parseQuery("<GO>", PANELS)).toEqual([]);
  });

  it("returns nothing for an over-long token and an empty registry", () => {
    expect(parseQuery("a".repeat(500), PANELS)).toEqual([]);
    expect(parseQuery("AAPL chart", [])[0]).toMatchObject({ kind: "set_symbol", symbol: "AAPL" });
  });

  it("never returns a non-positive score and sorts best first", () => {
    for (const q of ["AAPL chart", "AAPL", "chart zzz", "x y z"]) {
      const scores = parseQuery(q, PANELS).map((a) => a.score);
      expect(scores.every((s) => s > 0)).toBe(true);
      expect(scores).toEqual([...scores].sort((a, b) => b - a));
    }
  });
});

describe("helpers", () => {
  it("tokenize drops <GO>, a trailing GO and filler words", () => {
    expect(tokenize("show me the aapl chart <GO>")).toEqual(["AAPL", "CHART"]);
    expect(tokenize("open")).toEqual(["OPEN"]);
  });

  it("labels and keys targets, and strips ranking in toTarget", () => {
    const action = top("AAPL chart")!;
    expect(action.label).toBe("Chart: AAPL");
    expect(toTarget(action)).toEqual({ kind: "open_panel", panelId: "chart", symbol: "AAPL" });
    expect(actionKey(toTarget(action))).toBe("open:chart:AAPL");
    expect(actionLabel({ kind: "set_symbol", symbol: "AAPL" }, PANELS)).toBe(
      "Set linked ticker to AAPL",
    );
    expect(actionLabel({ kind: "open_panel", panelId: "gone", symbol: null }, PANELS)).toBe(
      "Open gone",
    );
  });
});
