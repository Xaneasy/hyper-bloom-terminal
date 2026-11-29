// The app's panel registry. Each milestone appends its panels here.
import { chartPanel } from "./chart";
import { quotePanel } from "./quote";
import { createPanelRegistry } from "./registry";

export const panels = createPanelRegistry();

panels.register(quotePanel);
panels.register(chartPanel);

export { PanelHost } from "./PanelHost";
export type { PanelHostProps } from "./PanelHost";
export { createPanelRegistry, unavailableCapabilities } from "./registry";
export type { AnyPanelDef, PanelCategory, PanelDef, PanelProps, PanelRegistry } from "./registry";
