import { DEFAULT_CHART_PARAMS, type ChartParams } from "../panels/chart";
import { DEFAULT_QUOTE_PARAMS, type QuoteParams } from "../panels/quote";
import { DEFAULT_WATCHLIST_PARAMS } from "../panels/watchlist";
import type { WorkspaceApi } from "./types";

/**
 * The first-run retail layout (PLAN.md Autonomy): Watchlist left, Chart center, Quote + News
 * right, Market overview bottom, all on the red link group. Panels that don't exist yet are left
 * out; each milestone's wiring task fills in its slot below.
 */
export function buildDefaultLayout(api: WorkspaceApi): void {
  // The chart goes in first so it owns the center; everything else is placed relative to it.
  const chartParams: ChartParams = { ...DEFAULT_CHART_PARAMS, symbol: "AAPL" };
  const chartId = api.addPanel("chart", chartParams, { linkGroup: "red" });

  api.addPanel(
    "watchlist",
    { ...DEFAULT_WATCHLIST_PARAMS, symbol: "AAPL" },
    {
      linkGroup: "red",
      position: { direction: "left", referenceInstanceId: chartId },
      initialSize: { width: 300 },
    },
  );

  const quoteParams: QuoteParams = { ...DEFAULT_QUOTE_PARAMS, symbol: "AAPL" };
  api.addPanel("quote", quoteParams, {
    linkGroup: "red",
    position: { direction: "right", referenceInstanceId: chartId },
    initialSize: { width: 360 },
  });

  // SLOT News (M7): below the Quote.
  // SLOT Market overview (M5): along the bottom, under everything.
}

/** "Reset to default" from the layout menu. */
export function resetToDefaultLayout(api: WorkspaceApi): void {
  api.clear();
  buildDefaultLayout(api);
}
