import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  allowedIntervals,
  ChartBody,
  ChartPanel,
  chartPanel,
  coerceInterval,
  DEFAULT_CHART_PARAMS,
  INDICATOR_PRESETS,
  indicatorLines,
  isValidCombo,
  RANGES,
  readChartTheme,
  toChartData,
  toggleIndicator,
  withAlpha,
  type ChartParams,
} from "..";
import type { Bar, DataResponse, HbtError, Provenance } from "../../../lib/types";
import { chartNotes, chartViewKey, shouldFitContent, volumeSeries } from "../chartData";
import { intervalLabel } from "../ChartPanel";

// Test-only values, built inline. App code never contains bars.
const provenance: Provenance = {
  source: "yahoo",
  fetched_at: "2026-11-29T12:00:00Z",
  as_of: "2026-11-28T21:00:00Z",
  delay: { kind: "end_of_day" },
  cache_hit: false,
};

function bar(ts: number, open: number, close: number, volume: number | null = 100): Bar {
  return {
    ts,
    open,
    high: Math.max(open, close) + 1,
    low: Math.min(open, close) - 1,
    close,
    volume,
    adj_close: null,
  };
}

const colors = { up: "UP", down: "DOWN" };
const params = (overrides: Partial<ChartParams> = {}): ChartParams => ({
  ...DEFAULT_CHART_PARAMS,
  ...overrides,
});
const barsResponse = (bars: Bar[], prov: Provenance = provenance): DataResponse => ({
  kind: "bars",
  data: { symbol: "AAPL", interval: "1d", bars },
  provenance: prov,
});
const noop = () => {};

describe("chart panel def", () => {
  it("has the agreed metadata", () => {
    expect(chartPanel.id).toBe("chart");
    expect(chartPanel.title).toBe("Chart");
    expect(chartPanel.mnemonics).toEqual(["GP", "G"]);
    expect(chartPanel.category).toBe("market");
    expect(chartPanel.requiredCapabilities).toEqual(["bars"]);
    expect(chartPanel.linkable).toBe(true);
    expect(chartPanel.emptyState).toEqual({
      purpose: "Price chart with indicators",
      needs: "Needs a bars provider (Yahoo, keyless).",
    });
  });

  it("defaults to six months of daily candles without indicators", () => {
    expect(chartPanel.defaultParams).toEqual({
      symbol: "AAPL",
      range: "6mo",
      interval: "1d",
      indicators: [],
    });
  });

  it("builds a bars request, normalizing the symbol", () => {
    expect(chartPanel.toRequest?.(params({ symbol: " msft " }))).toEqual({
      kind: "bars",
      symbol: "MSFT",
      interval: "1d",
      span: { kind: "range", range: "6mo" },
    });
  });

  it("builds no request for a blank symbol or an invalid combo", () => {
    expect(chartPanel.toRequest?.(params({ symbol: "  " }))).toBeNull();
    expect(chartPanel.toRequest?.(params({ range: "1y", interval: "1m" }))).toBeNull();
  });

  it("builds the SDK snippet", () => {
    expect(chartPanel.toPython?.(params())).toBe(
      "import hyperbloom as hbt\n\n" +
        'hbt.bdh("AAPL", ["PX_OPEN", "PX_HIGH", "PX_LOW", "PX_LAST", "VOLUME"], range="6mo", interval="1d")',
    );
    expect(chartPanel.toPython?.(params({ symbol: 'a"b', range: "5d", interval: "5m" }))).toContain(
      'hbt.bdh("A\\"B", [',
    );
    for (const s of ["EURUSD=X", "BTC-USD", "^GSPC"]) {
      expect(chartPanel.toPython?.(params({ symbol: s }))).toContain(`hbt.bdh("${s}", [`);
    }
  });
});

describe("range / interval combos", () => {
  it("keeps intraday intervals inside Yahoo's history limits", () => {
    for (const range of RANGES) {
      const allowed = allowedIntervals(range);
      expect(allowed.includes("1m"), `1m over ${range}`).toBe(range === "1d" || range === "5d");
      expect(allowed.includes("5m"), `5m over ${range}`).toBe(["1d", "5d", "1mo"].includes(range));
      expect(allowed.includes("1h"), `1h over ${range}`).toBe(
        !["2y", "5y", "10y", "max"].includes(range),
      );
    }
  });

  it("never offers a single-candle daily chart", () => {
    expect(isValidCombo("1d", "1d")).toBe(false);
    expect(isValidCombo("5d", "1d")).toBe(true);
  });

  it("coerces to a valid interval when the range changes", () => {
    expect(coerceInterval("6mo", "1d")).toBe("1d");
    expect(coerceInterval("1y", "1m")).toBe("1d");
    expect(coerceInterval("1d", "1d")).toBe("5m");
    for (const range of RANGES) {
      for (const interval of ["1m", "1d", "1mo"] as const) {
        expect(isValidCombo(range, coerceInterval(range, interval))).toBe(true);
      }
    }
  });
});

describe("toggleIndicator", () => {
  it("adds and removes by identity, keeping the others", () => {
    const [sma20, sma50] = INDICATOR_PRESETS;
    const one = toggleIndicator([], sma20);
    const two = toggleIndicator(one, sma50);
    expect(two).toEqual([sma20, sma50]);
    expect(toggleIndicator(two, { kind: "sma", period: 20 })).toEqual([sma50]);
  });
});

describe("toChartData", () => {
  it("maps unix seconds to chart time and tags volume by direction", () => {
    const data = toChartData([bar(100, 10, 12), bar(200, 12, 11), bar(300, 11, 11)]);
    expect(data.candles).toEqual([
      { time: 100, open: 10, high: 13, low: 9, close: 12 },
      { time: 200, open: 12, high: 13, low: 10, close: 11 },
      { time: 300, open: 11, high: 12, low: 10, close: 11 },
    ]);
    // An unchanged bar counts as up, matching the candle colour lightweight-charts picks.
    expect(data.volume.map((v) => v.up)).toEqual([true, false, true]);
    expect(data.volume.map((v) => v.value)).toEqual([100, 100, 100]);
    expect(data.closes).toEqual([12, 11, 11]);
    expect(data.dropped).toBe(0);
  });

  it("sorts bars and keeps the later of two with the same ts", () => {
    const data = toChartData([bar(300, 1, 2), bar(100, 1, 2), bar(300, 5, 4)]);
    expect(data.candles.map((c) => c.time)).toEqual([100, 300]);
    expect(data.candles[1].open).toBe(5);
  });

  it("leaves bars without volume out of the histogram, never as zero", () => {
    const data = toChartData([bar(100, 1, 2, null), bar(200, 2, 3, 50)]);
    expect(data.candles).toHaveLength(2);
    expect(data.volume).toEqual([{ time: 200, value: 50, up: true }]);
  });

  it("handles an empty series", () => {
    expect(toChartData([])).toEqual({ candles: [], volume: [], closes: [], dropped: 0 });
  });

  it("drops and counts bars with a non-finite time or price instead of passing them on", () => {
    const data = toChartData([
      bar(100, 1, 2),
      bar(200, 2, Number.NaN),
      { ...bar(300, 2, 3), high: Number.POSITIVE_INFINITY },
      bar(Number.NaN, 1, 1),
      bar(500, 3, 4),
    ]);
    expect(data.candles.map((c) => c.time)).toEqual([100, 500]);
    expect(data.closes).toEqual([2, 4]);
    expect(data.dropped).toBe(3);
  });

  it("keeps the candle but drops the column when only the volume is non-finite", () => {
    const data = toChartData([bar(100, 1, 2, Number.NaN), bar(200, 2, 3, 50)]);
    expect(data.candles).toHaveLength(2);
    expect(data.volume.map((v) => v.time)).toEqual([200]);
    expect(data.dropped).toBe(0);
  });

  it("a non-finite close no longer makes indicators throw", () => {
    const data = toChartData([1, 2, Number.NaN, 4, 5].map((c, i) => bar((i + 1) * 100, c, c)));
    const result = indicatorLines(data, [{ kind: "sma", period: 2 }]);
    expect(result.failed).toEqual([]);
    expect(result.lines[0].data.map((p) => p.value)).toEqual([1.5, 3, 4.5]);
  });
});

describe("volumeSeries", () => {
  it("colours each column by direction", () => {
    const data = toChartData([bar(100, 10, 12), bar(200, 12, 11)]);
    expect(volumeSeries(data.volume, colors)).toEqual([
      { time: 100, value: 100, color: "UP" },
      { time: 200, value: 100, color: "DOWN" },
    ]);
  });
});

describe("indicatorLines", () => {
  const data = toChartData([1, 2, 3, 4, 5].map((c, i) => bar((i + 1) * 100, c, c)));

  it("drops warm-up values and aligns the rest to bar times", () => {
    const { lines, failed } = indicatorLines(data, [{ kind: "sma", period: 3 }]);
    expect(failed).toEqual([]);
    const [line] = lines;
    expect(line).toMatchObject({ id: "sma:3", label: "SMA 3", pane: "price", role: "main" });
    expect(line.data).toEqual([
      { time: 300, value: 2 },
      { time: 400, value: 3 },
      { time: 500, value: 4 },
    ]);
  });

  it("splits Bollinger into a mid and two bands, and puts RSI in its own pane", () => {
    const { lines } = indicatorLines(data, [
      { kind: "bollinger", period: 2, width: 2 },
      { kind: "rsi", period: 2 },
    ]);
    expect(lines.map((l) => [l.id, l.pane, l.role])).toEqual([
      ["bollinger:2:2:mid", "price", "main"],
      ["bollinger:2:2:upper", "price", "band"],
      ["bollinger:2:2:lower", "price", "band"],
      ["rsi:2", "rsi", "main"],
    ]);
    expect(lines[3].data.map((p) => p.value)).toEqual([100, 100, 100]);
  });

  it("yields empty lines when there are fewer bars than the period", () => {
    const [line] = indicatorLines(data, [{ kind: "sma", period: 50 }]).lines;
    expect(line.data).toEqual([]);
  });

  it("reports an indicator that throws and still draws the others", () => {
    const { lines, failed } = indicatorLines(data, [
      { kind: "sma", period: 0 },
      { kind: "ema", period: 2 },
    ]);
    expect(lines.map((l) => l.id)).toEqual(["ema:2"]);
    expect(failed).toEqual([
      { label: "SMA 0", message: "SMA period must be a positive integer, got 0" },
    ]);
  });
});

describe("chartNotes", () => {
  it("is empty when everything drew", () => {
    expect(chartNotes(0, [])).toEqual([]);
  });

  it("names dropped bars and failed indicators", () => {
    expect(chartNotes(1, [])).toEqual([
      "1 bar left out: the source sent a non-numeric price or time.",
    ]);
    expect(chartNotes(3, [{ label: "RSI 0", message: "bad period" }])).toEqual([
      "3 bars left out: the source sent a non-numeric price or time.",
      "RSI 0 not shown: bad period",
    ]);
  });
});

describe("shouldFitContent", () => {
  const key = chartViewKey("AAPL", "6mo", "1d");

  it("fits the first data and any change of symbol, range or interval", () => {
    expect(shouldFitContent(null, key)).toBe(true);
    expect(shouldFitContent(key, chartViewKey("MSFT", "6mo", "1d"))).toBe(true);
    expect(shouldFitContent(key, chartViewKey("AAPL", "1y", "1d"))).toBe(true);
    expect(shouldFitContent(key, chartViewKey("AAPL", "6mo", "1wk"))).toBe(true);
  });

  it("keeps the user's zoom on a refresh of the same view", () => {
    expect(shouldFitContent(key, chartViewKey("AAPL", "6mo", "1d"))).toBe(false);
  });
});

describe("chart theme", () => {
  it("adds alpha to hex tokens and passes other formats through", () => {
    expect(withAlpha("#5fb38a", 0.5)).toBe("rgba(95, 179, 138, 0.5)");
    expect(withAlpha(" #abc ", 1)).toBe("rgba(170, 187, 204, 1)");
    expect(withAlpha("rgb(1, 2, 3)", 0.5)).toBe("rgb(1, 2, 3)");
  });

  it("reads tokens and falls back when one is missing", () => {
    const theme = readChartTheme((token) => (token === "--up" ? " #000000 " : ""));
    expect(theme.up).toBe("#000000");
    expect(theme.upVolume).toBe("rgba(0, 0, 0, 0.45)");
    expect(theme.down).toBe("#d9706b");
    expect(theme.lines.length).toBeGreaterThan(0);
  });
});

describe("ChartBody", () => {
  const err: HbtError = { kind: "network", message: "offline", retryable: true };
  const body = (p: ChartParams, query: Parameters<typeof ChartBody>[0]["query"]) =>
    renderToStaticMarkup(<ChartBody params={p} query={query} />);

  it("shows a loading message without any numbers", () => {
    const html = body(params({ symbol: "MSFT" }), { status: "loading", refetch: noop });
    expect(html).toContain("Loading MSFT…");
    expect(html).not.toMatch(/\d/);
  });

  it("asks for a symbol when it is blank", () => {
    const html = body(params({ symbol: " " }), { status: "idle", refetch: noop });
    expect(html).toContain("Enter a symbol to load a chart.");
  });

  it("explains an unsupported interval instead of loading forever", () => {
    const html = body(params({ range: "5y", interval: "1m" }), { status: "idle", refetch: noop });
    expect(html).toContain("Unsupported interval");
    expect(html).toContain("1 min bars aren&#x27;t available over 5Y");
  });

  it("shows an error with a retry button", () => {
    const html = body(params(), { status: "error", error: err, refetch: noop });
    expect(html).toContain("offline");
    expect(html).toContain("Retry");
  });

  it("shows a labelled empty state for zero bars, never a chart", () => {
    const html = body(params(), { status: "ok", data: barsResponse([]), refetch: noop });
    expect(html).toContain("No bars");
    expect(html).toContain("yahoo returned no daily bars for AAPL over 6M");
    expect(html).not.toContain("hbt-chart__canvas");
  });

  it("renders the chart with provenance once bars arrive", () => {
    const html = body(params(), {
      status: "ok",
      data: barsResponse([bar(100, 1, 2)]),
      refetch: noop,
    });
    expect(html).toContain("hbt-chart__canvas");
    expect(html).toContain("hbt-prov");
    expect(html).toContain("End of day");
    expect(html).not.toContain("Cached");
  });

  it("marks data served from the local store", () => {
    const html = body(params(), {
      status: "ok",
      data: barsResponse([bar(100, 1, 2)], { ...provenance, cache_hit: true }),
      refetch: noop,
    });
    expect(html).toContain("Cached");
  });

  it("keeps the last chart visible alongside a refresh error", () => {
    const html = body(params(), {
      status: "error",
      data: barsResponse([bar(100, 1, 2)]),
      error: err,
      refetch: noop,
    });
    expect(html).toContain("offline");
    expect(html).toContain("hbt-chart__canvas");
  });

  it("names an interval the client doesn't know by its raw value instead of throwing", () => {
    expect(intervalLabel("1d")).toBe("Daily");
    expect(intervalLabel("90m")).toBe("90m");
    expect(intervalLabel("toString")).toBe("toString");
    // Built as JSON from the backend would be: nothing checks interval at runtime.
    const odd = JSON.parse(
      JSON.stringify(barsResponse([])).replace('"interval":"1d"', '"interval":"90m"'),
    ) as DataResponse;
    const html = body(params(), { status: "ok", data: odd, refetch: noop });
    expect(html).toContain("yahoo returned no 90m bars for AAPL over 6M");
  });

  it("notes bars it had to leave out and still draws the chart", () => {
    const html = body(params({ indicators: [{ kind: "sma", period: 2 }] }), {
      status: "ok",
      data: barsResponse([bar(100, 1, 2), bar(200, 2, Number.NaN), bar(300, 2, 3)]),
      refetch: noop,
    });
    expect(html).toContain("1 bar left out");
    expect(html).toContain("hbt-chart__canvas");
  });

  it("flags a response of the wrong kind", () => {
    const quote: DataResponse = {
      kind: "quote",
      data: {
        symbol: "AAPL",
        name: null,
        price: 1,
        prev_close: null,
        change: null,
        change_pct: null,
        open: null,
        day_high: null,
        day_low: null,
        volume: null,
        currency: null,
        exchange: null,
        market_time: null,
      },
      provenance,
    };
    const html = body(params(), { status: "ok", data: quote, refetch: noop });
    expect(html).toContain("Expected a bars response");
  });
});

describe("ChartPanel", () => {
  it("renders the header, toolbar and initial loading state", () => {
    const html = renderToStaticMarkup(
      <ChartPanel params={params({ indicators: [INDICATOR_PRESETS[4]] })} onParamsChange={noop} />,
    );
    expect(html).toContain(">GP<");
    expect(html).toContain('value="AAPL"');
    expect(html).toMatch(/aria-pressed="true"[^>]*>6M</);
    expect(html).toMatch(/aria-pressed="true"[^>]*>RSI 14</);
    expect(html).toMatch(/aria-pressed="false"[^>]*>SMA 20</);
    expect(html).toContain("Loading AAPL…");
  });

  it("only offers intervals valid for the range", () => {
    const html = renderToStaticMarkup(<ChartPanel params={params()} onParamsChange={noop} />);
    expect(html).toContain('value="1h"');
    expect(html).toContain('value="1wk"');
    expect(html).not.toContain('value="1m"');
    expect(html).not.toContain('value="5m"');
  });
});
