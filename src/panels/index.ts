// The app's panel registry. Each milestone appends its panels here.
import { chartPanel } from "./chart";
import { pluginPanels } from "./plugins";
import { quotePanel } from "./quote";
import { createPanelRegistry } from "./registry";
import { settingsPanel } from "./settings";
import { watchlistPanel } from "./watchlist";

export const panels = createPanelRegistry();

panels.register(quotePanel);
panels.register(chartPanel);
panels.register(watchlistPanel);
panels.register(settingsPanel);
for (const def of pluginPanels) panels.register(def);

export { PanelHost } from "./PanelHost";
export type { PanelHostProps } from "./PanelHost";
export { createPanelRegistry, unavailableCapabilities } from "./registry";
export type { AnyPanelDef, PanelCategory, PanelDef, PanelProps, PanelRegistry } from "./registry";
