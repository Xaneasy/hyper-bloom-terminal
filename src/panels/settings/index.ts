import type { PanelDef } from "../registry";
import { DEFAULT_SETTINGS_PARAMS, parseSettingsParams, type SettingsParams } from "./settingsModel";
import { SettingsPanel } from "./SettingsPanel";

export const settingsPanel: PanelDef<SettingsParams> = {
  id: "settings",
  title: "Settings",
  mnemonics: ["SET", "SETTINGS"],
  category: "system",
  requiredCapabilities: [],
  emptyState: {
    purpose: "API keys and SEC EDGAR contact",
    needs: "Needs the desktop app backend.",
  },
  component: SettingsPanel,
  defaultParams: DEFAULT_SETTINGS_PARAMS,
  parseParams: parseSettingsParams,
  linkable: false,
};

export { SettingsPanel, SettingsView } from "./SettingsPanel";
