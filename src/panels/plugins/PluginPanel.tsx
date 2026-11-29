import { useEffect, useState } from "react";
import { Bubble, BubbleBody, EmptyState, PanelHeader } from "../../components";
import { listPlugins } from "../../lib/ipc";
import type { PluginPanelDef } from "./defs";
import { parsePluginStatuses, statusFor, type PluginStatus } from "./status";

export const PLUGIN_DOCS = "docs/PLUGINS.md";

/**
 * The one component behind all six plug-in panels. Nothing is faked: the backend's
 * `list_plugins` says whether a plug-in is registered; while that loads (or if it fails)
 * the static defs say what the panel is for and what would connect it.
 */
export function PluginPanel({ def }: { def: PluginPanelDef }) {
  const [statuses, setStatuses] = useState<PluginStatus[] | null>(null);

  useEffect(() => {
    let active = true;
    listPlugins().then(
      (raw) => {
        if (active) setStatuses(parsePluginStatuses(raw));
      },
      () => undefined, // the static fallback stays on screen
    );
    return () => {
      active = false;
    };
  }, []);

  return <PluginPanelView def={def} status={statusFor(statuses, def.kind)} />;
}

export function PluginPanelView({ def, status }: { def: PluginPanelDef; status?: PluginStatus }) {
  return (
    <Bubble aria-label={def.title}>
      <PanelHeader title={def.title} mnemonic={def.mnemonics[0]} />
      <BubbleBody>
        {status?.state === "connected" ? (
          <EmptyState
            title={`Connected — ${status.provider_name ?? status.provider_id ?? "plug-in"}`}
            purpose={status.purpose}
            needs="The panel view arrives with the provider."
          />
        ) : (
          <EmptyState
            title="Not connected"
            purpose={status?.purpose ?? def.purpose}
            needs={`${status?.needs ?? def.needs} See ${PLUGIN_DOCS}.`}
          />
        )}
      </BubbleBody>
    </Bubble>
  );
}
