import type { CandlestickData, HistogramData, LineData, UTCTimestamp } from "lightweight-charts";
import type { Bar, Interval, RangeKey } from "../../lib/types";
import { bollinger, ema, rsi, sma, type Series } from "./indicators";
import { indicatorId, indicatorLabel, type IndicatorSpec } from "./params";

export interface VolumeColors {
  up: string;
  down: string;
}

/** One volume column; coloured by the view, which owns the theme. */
export interface VolumePoint {
  time: UTCTimestamp;
  value: number;
  /** Close at or above open, matching the candle colour lightweight-charts picks. */
  up: boolean;
}

export interface ChartData {
  candles: CandlestickData<UTCTimestamp>[];
  volume: VolumePoint[];
  /** Closes in the same order as candles, for indicators. */
  closes: number[];
  /** Bars left out because their time or a price was not a finite number. */
  dropped: number;
}

const finite = (...values: number[]) => values.every(Number.isFinite);

/**
 * Maps contract bars onto lightweight-charts points. The library throws on unsorted or
 * repeated times, so bars are ordered by ts and a repeated ts keeps the later bar (the
 * source's most recent revision of it). Bars without volume get no volume column.
 *
 * A bar with a non-finite time or price can't be plotted and would make every indicator over
 * the closes throw, so it is dropped and counted rather than allowed to blank the chart.
 */
export function toChartData(bars: readonly Bar[]): ChartData {
  const byTs = new Map<number, Bar>();
  let dropped = 0;
  for (const bar of bars) {
    if (finite(bar.ts, bar.open, bar.high, bar.low, bar.close)) byTs.set(bar.ts, bar);
    else dropped++;
  }
  const ordered = [...byTs.values()].sort((a, b) => a.ts - b.ts);

  const candles: CandlestickData<UTCTimestamp>[] = [];
  const volume: VolumePoint[] = [];
  const closes: number[] = [];
  for (const bar of ordered) {
    const time = bar.ts as UTCTimestamp;
    candles.push({ time, open: bar.open, high: bar.high, low: bar.low, close: bar.close });
    closes.push(bar.close);
    // A bad volume only costs its column; the candle is still good.
    if (bar.volume !== null && Number.isFinite(bar.volume)) {
      volume.push({ time, value: bar.volume, up: bar.close >= bar.open });
    }
  }
  return { candles, volume, closes, dropped };
}

export function volumeSeries(
  volume: readonly VolumePoint[],
  colors: VolumeColors,
): HistogramData<UTCTimestamp>[] {
  return volume.map(({ time, value, up }) => ({
    time,
    value,
    color: up ? colors.up : colors.down,
  }));
}

export interface IndicatorLine {
  /** Unique per line, e.g. "bollinger:20:2:upper". */
  id: string;
  label: string;
  /** Lines with pane "rsi" go in their own pane under the price. */
  pane: "price" | "rsi";
  /** Which band of a multi-line indicator, so the view can style it. */
  role: "main" | "band";
  data: LineData<UTCTimestamp>[];
}

export interface IndicatorFailure {
  label: string;
  message: string;
}

export interface IndicatorResult {
  lines: IndicatorLine[];
  /** Indicators that could not be computed; the others still draw. */
  failed: IndicatorFailure[];
}

function toLine(times: readonly UTCTimestamp[], values: Series): LineData<UTCTimestamp>[] {
  const out: LineData<UTCTimestamp>[] = [];
  values.forEach((value, i) => {
    if (value !== null) out.push({ time: times[i], value });
  });
  return out;
}

function linesFor(
  spec: IndicatorSpec,
  closes: readonly number[],
  times: readonly UTCTimestamp[],
): IndicatorLine[] {
  const id = indicatorId(spec);
  const label = indicatorLabel(spec);
  switch (spec.kind) {
    case "sma":
    case "ema": {
      const values = spec.kind === "sma" ? sma(closes, spec.period) : ema(closes, spec.period);
      return [{ id, label, pane: "price", role: "main", data: toLine(times, values) }];
    }
    case "bollinger": {
      const bands = bollinger(closes, spec.period, spec.width);
      return [
        { id: `${id}:mid`, label, pane: "price", role: "main", data: toLine(times, bands.mid) },
        { id: `${id}:upper`, label, pane: "price", role: "band", data: toLine(times, bands.upper) },
        { id: `${id}:lower`, label, pane: "price", role: "band", data: toLine(times, bands.lower) },
      ];
    }
    case "rsi":
      return [
        { id, label, pane: "rsi", role: "main", data: toLine(times, rsi(closes, spec.period)) },
      ];
  }
}

/**
 * Computes each indicator over the closes and drops warm-up nulls (they plot as gaps). Each
 * indicator is computed on its own, so one that throws (e.g. a bad period from a hand-edited
 * layout) is reported in `failed` instead of taking the chart down with it.
 */
export function indicatorLines(
  data: Pick<ChartData, "candles" | "closes">,
  specs: readonly IndicatorSpec[],
): IndicatorResult {
  const times = data.candles.map((c) => c.time);
  const result: IndicatorResult = { lines: [], failed: [] };
  for (const spec of specs) {
    try {
      result.lines.push(...linesFor(spec, data.closes, times));
    } catch (e) {
      result.failed.push({
        label: indicatorLabel(spec),
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return result;
}

/** Short notes shown above the chart when part of the data could not be drawn. */
export function chartNotes(dropped: number, failed: readonly IndicatorFailure[]): string[] {
  const notes: string[] = [];
  if (dropped > 0) {
    notes.push(
      `${dropped} bar${dropped === 1 ? "" : "s"} left out: the source sent a non-numeric price or time.`,
    );
  }
  for (const f of failed) notes.push(`${f.label} not shown: ${f.message}`);
  return notes;
}

/** What the chart is showing; a change means the old zoom no longer applies. */
export function chartViewKey(symbol: string, range: RangeKey, interval: Interval): string {
  return `${symbol}|${range}|${interval}`;
}

/**
 * Fit the time scale to the data only for a new view. A poll refresh of the same view keeps
 * whatever zoom and pan the user set.
 */
export function shouldFitContent(fittedKey: string | null, key: string): boolean {
  return fittedKey !== key;
}
