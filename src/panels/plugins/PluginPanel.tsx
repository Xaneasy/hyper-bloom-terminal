import { Bubble, BubbleBody, EmptyState, PanelHeader } from "../../components";
import type { PluginPanelDef } from "./defs";

export const PLUGIN_DOCS = "docs/PLUGINS.md";

/**
 * The one component behind all six plug-in panels. Nothing is faked: until a plug-in is
 * registered in the backend, the panel says what it is for and what would connect it.
 */
export function PluginPanel({ def }: { def: PluginPanelDef }) {
  return (
    <Bubble aria-label={def.title}>
      <PanelHeader title={def.title} mnemonic={def.mnemonics[0]} />
      <BubbleBody>
        <EmptyState
          title="Not connected"
          purpose={def.purpose}
          needs={`${def.needs} See ${PLUGIN_DOCS}.`}
        />
      </BubbleBody>
    </Bubble>
  );
}
