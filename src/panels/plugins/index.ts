import { createElement } from "react";
import type { PanelDef } from "../registry";
import { PLUGIN_PANEL_DEFS, type PluginPanelDef } from "./defs";
import { PluginPanel } from "./PluginPanel";

type PluginParams = Record<string, never>;

function toPanelDef(def: PluginPanelDef): PanelDef<PluginParams> {
  return {
    id: def.id,
    title: def.title,
    mnemonics: def.mnemonics,
    category: "plugin",
    requiredCapabilities: [],
    emptyState: { purpose: def.purpose, needs: def.needs },
    component: () => createElement(PluginPanel, { def }),
    defaultParams: {},
    parseParams: () => ({}),
    linkable: false,
  };
}

export const pluginPanels: PanelDef<PluginParams>[] = PLUGIN_PANEL_DEFS.map(toPanelDef);

export { PluginPanel, PluginPanelView, PLUGIN_DOCS } from "./PluginPanel";
export { parsePluginStatuses, statusFor } from "./status";
export type { PluginStatus } from "./status";
export { PLUGIN_PANEL_DEFS } from "./defs";
export type { PluginPanelDef } from "./defs";
