import type { PanelDef } from "../registry";
import {
  chartPython,
  chartRequest,
  DEFAULT_CHART_PARAMS,
  parseChartParams,
  type ChartParams,
} from "./params";
import { ChartPanel } from "./ChartPanel";

export const chartPanel: PanelDef<ChartParams> = {
  id: "chart",
  title: "Chart",
  mnemonics: ["GP", "G"],
  category: "market",
  requiredCapabilities: ["bars"],
  emptyState: {
    purpose: "Price chart with indicators",
    needs: "Needs a bars provider (Yahoo, keyless).",
  },
  component: ChartPanel,
  defaultParams: DEFAULT_CHART_PARAMS,
  parseParams: parseChartParams,
  linkable: true,
  toRequest: chartRequest,
  toPython: chartPython,
};

export { ChartPanel, ChartBody } from "./ChartPanel";
export { ChartView } from "./ChartView";
export { indicatorLines, toChartData } from "./chartData";
export type { ChartData, IndicatorLine, VolumeColors } from "./chartData";
export { bollinger, ema, rsi, sma } from "./indicators";
export type { BollingerBands, Series } from "./indicators";
export { readChartTheme, withAlpha } from "./theme";
export type { ChartTheme } from "./theme";
export type { ChartParams, IndicatorSpec } from "./params";
export {
  allowedIntervals,
  chartPython,
  chartRequest,
  coerceInterval,
  DEFAULT_CHART_PARAMS,
  INDICATOR_PRESETS,
  indicatorId,
  isValidCombo,
  parseChartParams,
  RANGES,
  toggleIndicator,
} from "./params";
