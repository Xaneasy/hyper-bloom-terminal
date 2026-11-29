import { describe, expect, it } from "vitest";
import { panels } from "..";
import {
  chartRequest,
  DEFAULT_CHART_PARAMS,
  isValidCombo,
  parseChartParams,
  type ChartParams,
} from "../chart";
import { DEFAULT_QUOTE_PARAMS, parseQuoteParams } from "../quote";

describe("app panels", () => {
  it.each(panels.list().map((d) => [d.id, d] as const))("%s validates stored params", (_, d) => {
    expect(d.parseParams).toBeTypeOf("function");
  });
});

describe("parseQuoteParams", () => {
  it("keeps a valid symbol", () => {
    expect(parseQuoteParams({ symbol: "MSFT" })).toEqual({ symbol: "MSFT" });
  });

  it.each<[string, unknown]>([
    ["null", null],
    ["undefined", undefined],
    ["a string", "MSFT"],
    ["an array", ["MSFT"]],
    ["an empty object", {}],
    ["a numeric symbol", { symbol: 42 }],
    ["an empty symbol", { symbol: "" }],
    ["a whitespace symbol", { symbol: "   " }],
  ])("falls back to defaults for %s", (_, raw) => {
    expect(parseQuoteParams(raw)).toEqual(DEFAULT_QUOTE_PARAMS);
  });

  it("drops unknown fields", () => {
    expect(parseQuoteParams({ symbol: "SPY", extra: { deep: true } })).toEqual({ symbol: "SPY" });
  });
});

describe("parseChartParams", () => {
  const valid: ChartParams = {
    symbol: "MSFT",
    range: "1y",
    interval: "1wk",
    indicators: [
      { kind: "sma", period: 20 },
      { kind: "bollinger", period: 20, width: 2 },
      { kind: "rsi", period: 14 },
    ],
  };

  it("keeps fully valid params", () => {
    expect(parseChartParams(valid)).toEqual(valid);
  });

  it.each<[string, unknown, Partial<ChartParams>]>([
    ["null", null, {}],
    ["a string", "AAPL", {}],
    ["symbol only (the crash from M2 review)", { symbol: "AAPL" }, { symbol: "AAPL" }],
    ["a numeric symbol", { ...valid, symbol: 7 }, { ...valid, symbol: "AAPL" }],
    ["an unknown range", { ...valid, range: "3y" }, { ...valid, range: "6mo" }],
    ["a numeric range", { ...valid, range: 1 }, { ...valid, range: "6mo" }],
    ["an unknown interval", { ...valid, interval: "2h" }, { ...valid, interval: "1d" }],
    [
      "indicators that are not a list",
      { ...valid, indicators: "sma" },
      { ...valid, indicators: [] },
    ],
  ])("repairs %s", (_, raw, expected) => {
    expect(parseChartParams(raw)).toEqual({ ...DEFAULT_CHART_PARAMS, ...expected });
  });

  it("coerces a range/interval combo the source would reject", () => {
    const parsed = parseChartParams({ ...valid, range: "max", interval: "1m" });
    expect(parsed.range).toBe("max");
    expect(isValidCombo(parsed.range, parsed.interval)).toBe(true);
  });

  it("drops garbage indicators and duplicates, keeping the good ones in order", () => {
    const parsed = parseChartParams({
      ...valid,
      indicators: [
        null,
        "sma",
        { kind: "macd", period: 12 },
        { kind: "sma" },
        { kind: "sma", period: 0 },
        { kind: "sma", period: -5 },
        { kind: "sma", period: 2.5 },
        { kind: "ema", period: "20" },
        { kind: "bollinger", period: 20 },
        { kind: "bollinger", period: 20, width: -1 },
        { kind: "bollinger", period: 20, width: Number.POSITIVE_INFINITY },
        { kind: "ema", period: 9, junk: true },
        { kind: "ema", period: 9 },
        { kind: "bollinger", period: 10, width: 0 },
      ],
    });
    expect(parsed.indicators).toEqual([
      { kind: "ema", period: 9 },
      { kind: "bollinger", period: 10, width: 0 },
    ]);
  });

  it("always yields params chartRequest accepts", () => {
    for (const raw of [null, {}, { symbol: "AAPL" }, { range: "1d", interval: "1mo" }]) {
      expect(chartRequest(parseChartParams(raw))).not.toBeNull();
    }
  });

  it("does not share the default indicator list", () => {
    expect(parseChartParams(null).indicators).not.toBe(DEFAULT_CHART_PARAMS.indicators);
  });
});
