import type { CandlestickData, HistogramData, LineData, UTCTimestamp } from "lightweight-charts";
import type { Bar } from "../../lib/types";
import { bollinger, ema, rsi, sma, type Series } from "./indicators";
import { indicatorId, indicatorLabel, type IndicatorSpec } from "./params";

export interface VolumeColors {
  up: string;
  down: string;
}

export interface ChartData {
  candles: CandlestickData<UTCTimestamp>[];
  volume: HistogramData<UTCTimestamp>[];
  /** Closes in the same order as candles, for indicators. */
  closes: number[];
}

/**
 * Maps contract bars onto lightweight-charts points. The library throws on unsorted or
 * repeated times, so bars are ordered by ts and a repeated ts keeps the later bar (the
 * source's most recent revision of it). Bars without volume get no volume column.
 */
export function toChartData(bars: readonly Bar[], colors: VolumeColors): ChartData {
  const byTs = new Map<number, Bar>();
  for (const bar of bars) byTs.set(bar.ts, bar);
  const ordered = [...byTs.values()].sort((a, b) => a.ts - b.ts);

  const candles: CandlestickData<UTCTimestamp>[] = [];
  const volume: HistogramData<UTCTimestamp>[] = [];
  const closes: number[] = [];
  for (const bar of ordered) {
    const time = bar.ts as UTCTimestamp;
    candles.push({ time, open: bar.open, high: bar.high, low: bar.low, close: bar.close });
    closes.push(bar.close);
    if (bar.volume !== null) {
      const color = bar.close >= bar.open ? colors.up : colors.down;
      volume.push({ time, value: bar.volume, color });
    }
  }
  return { candles, volume, closes };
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

function toLine(times: readonly UTCTimestamp[], values: Series): LineData<UTCTimestamp>[] {
  const out: LineData<UTCTimestamp>[] = [];
  values.forEach((value, i) => {
    if (value !== null) out.push({ time: times[i], value });
  });
  return out;
}

/** Computes each indicator over the closes and drops warm-up nulls (they plot as gaps). */
export function indicatorLines(data: ChartData, specs: readonly IndicatorSpec[]): IndicatorLine[] {
  const times = data.candles.map((c) => c.time);
  const lines: IndicatorLine[] = [];
  for (const spec of specs) {
    const id = indicatorId(spec);
    const label = indicatorLabel(spec);
    switch (spec.kind) {
      case "sma":
      case "ema": {
        const values =
          spec.kind === "sma" ? sma(data.closes, spec.period) : ema(data.closes, spec.period);
        lines.push({ id, label, pane: "price", role: "main", data: toLine(times, values) });
        break;
      }
      case "bollinger": {
        const bands = bollinger(data.closes, spec.period, spec.width);
        lines.push(
          { id: `${id}:mid`, label, pane: "price", role: "main", data: toLine(times, bands.mid) },
          {
            id: `${id}:upper`,
            label,
            pane: "price",
            role: "band",
            data: toLine(times, bands.upper),
          },
          {
            id: `${id}:lower`,
            label,
            pane: "price",
            role: "band",
            data: toLine(times, bands.lower),
          },
        );
        break;
      }
      case "rsi":
        lines.push({
          id,
          label,
          pane: "rsi",
          role: "main",
          data: toLine(times, rsi(data.closes, spec.period)),
        });
        break;
    }
  }
  return lines;
}
