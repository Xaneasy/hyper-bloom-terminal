import { useEffect, useMemo, useRef } from "react";
import {
  CandlestickSeries,
  ColorType,
  createChart,
  HistogramSeries,
  LineSeries,
  LineStyle,
  type IChartApi,
  type ISeriesApi,
} from "lightweight-charts";
import type { Bar, Interval } from "../../lib/types";
import {
  chartNotes,
  indicatorLines,
  shouldFitContent,
  toChartData,
  volumeSeries,
} from "./chartData";
import { isIntraday, type IndicatorSpec } from "./params";
import { themeFromElement, type ChartTheme } from "./theme";
import "./Chart.css";

export interface ChartViewProps {
  bars: readonly Bar[];
  interval: Interval;
  indicators: readonly IndicatorSpec[];
  /** Identifies the view (see chartViewKey); the time scale is fitted only when it changes. */
  viewKey: string;
}

interface Handles {
  chart: IChartApi;
  candles: ISeriesApi<"Candlestick">;
  volume: ISeriesApi<"Histogram">;
  lines: ISeriesApi<"Line">[];
  theme: ChartTheme;
}

const VOLUME_SCALE = "volume";
const RSI_PANE = 1;
// Price gets three quarters of the height when the RSI pane is open.
const PRICE_STRETCH = 3;
const RSI_STRETCH = 1;
const RSI_BANDS = [70, 30];

export function ChartView({ bars, interval, indicators, viewKey }: ChartViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const handlesRef = useRef<Handles | null>(null);
  // The view the time scale was last fitted for, so a poll refresh keeps the user's zoom.
  const fittedKeyRef = useRef<string | null>(null);

  // Computed during render (pure) so problems show inline instead of throwing from an effect.
  const data = useMemo(() => toChartData(bars), [bars]);
  const computed = useMemo(() => indicatorLines(data, indicators), [data, indicators]);
  const notes = chartNotes(data.dropped, computed.failed);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const theme = themeFromElement(el);
    // autoSize follows the container with a ResizeObserver, so dockview tile resizes just work.
    const chart = createChart(el, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: theme.background },
        textColor: theme.text,
        fontFamily: theme.fontFamily,
        // Required by the Lightweight Charts licence (see NOTICE); keep it on.
        attributionLogo: true,
        panes: { separatorColor: theme.border, separatorHoverColor: theme.grid },
      },
      grid: { vertLines: { color: theme.grid }, horzLines: { color: theme.grid } },
      rightPriceScale: { borderColor: theme.border },
      timeScale: { borderColor: theme.border },
    });
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: theme.up,
      downColor: theme.down,
      borderUpColor: theme.up,
      borderDownColor: theme.down,
      wickUpColor: theme.up,
      wickDownColor: theme.down,
    });
    // Volume shares the price pane on its own overlay scale, squeezed into the bottom fifth.
    const volume = chart.addSeries(HistogramSeries, {
      priceScaleId: VOLUME_SCALE,
      priceFormat: { type: "volume" },
      lastValueVisible: false,
      priceLineVisible: false,
    });
    chart.priceScale(VOLUME_SCALE).applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
    candles.priceScale().applyOptions({ scaleMargins: { top: 0.05, bottom: 0.25 } });
    handlesRef.current = { chart, candles, volume, lines: [], theme };

    return () => {
      handlesRef.current = null;
      fittedKeyRef.current = null;
      chart.remove();
    };
  }, []);

  useEffect(() => {
    const h = handlesRef.current;
    if (!h) return;
    h.candles.setData(data.candles);
    h.volume.setData(volumeSeries(data.volume, { up: h.theme.upVolume, down: h.theme.downVolume }));
    h.chart.applyOptions({ timeScale: { timeVisible: isIntraday(interval) } });
    if (shouldFitContent(fittedKeyRef.current, viewKey)) {
      h.chart.timeScale().fitContent();
      fittedKeyRef.current = viewKey;
    }
  }, [data, interval, viewKey]);

  // Separate from the data effect so toggling an indicator keeps the user's zoom.
  useEffect(() => {
    const h = handlesRef.current;
    if (!h) return;
    for (const series of h.lines) h.chart.removeSeries(series);
    h.lines = [];

    let colorIndex = 0;
    for (const line of computed.lines) {
      const color =
        line.role === "band" ? h.theme.band : h.theme.lines[colorIndex++ % h.theme.lines.length];
      const series = h.chart.addSeries(
        LineSeries,
        {
          color,
          lineWidth: 1,
          lineStyle: line.role === "band" ? LineStyle.Dashed : LineStyle.Solid,
          title: line.role === "main" ? line.label : "",
          priceLineVisible: false,
          lastValueVisible: line.role === "main",
          crosshairMarkerVisible: line.role === "main",
        },
        line.pane === "rsi" ? RSI_PANE : 0,
      );
      series.setData(line.data);
      if (line.pane === "rsi") {
        for (const price of RSI_BANDS) {
          series.createPriceLine({
            price,
            color: h.theme.band,
            lineWidth: 1,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: true,
            title: "",
          });
        }
      }
      h.lines.push(series);
    }

    // Panes left without series are dropped by the library, so only size them when present.
    const panes = h.chart.panes();
    if (panes.length > RSI_PANE) {
      panes[0].setStretchFactor(PRICE_STRETCH);
      panes[RSI_PANE].setStretchFactor(RSI_STRETCH);
    }
  }, [computed]);

  return (
    <>
      {notes.length > 0 && (
        <ul className="hbt-chart__notes" aria-label="Chart notes">
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
      <div ref={containerRef} className="hbt-chart__canvas" />
    </>
  );
}
