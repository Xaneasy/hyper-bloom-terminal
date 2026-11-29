import type { PanelDef } from "../registry";
import {
  DEFAULT_WATCHLIST_PARAMS,
  parseWatchlistParams,
  watchlistPython,
  watchlistRequest,
  type WatchlistParams,
} from "./params";
import { WatchlistPanel } from "./WatchlistPanel";

export const watchlistPanel: PanelDef<WatchlistParams> = {
  id: "watchlist",
  title: "Watchlist",
  mnemonics: ["MON", "WL"],
  category: "market",
  requiredCapabilities: ["quote"],
  emptyState: {
    purpose: "Live-ish quotes for your list of symbols",
    needs: "Needs a quote provider (Yahoo, keyless).",
  },
  component: WatchlistPanel,
  defaultParams: DEFAULT_WATCHLIST_PARAMS,
  parseParams: parseWatchlistParams,
  linkable: true,
  toRequest: watchlistRequest,
  toPython: watchlistPython,
};

export { WatchlistPanel, WatchlistBody, WatchlistRow, refreshIntervalMs } from "./WatchlistPanel";
export {
  addSymbol,
  cleanSymbols,
  DEFAULT_WATCHLIST_PARAMS,
  DEFAULT_WATCHLIST_SYMBOLS,
  MAX_WATCHLIST_SYMBOLS,
  parseWatchlistParams,
  removeSymbol,
  watchlistPython,
  watchlistRequest,
} from "./params";
export type { ListEdit, WatchlistParams } from "./params";
export { buildRows } from "./rows";
export type { WatchRow } from "./rows";
