import { Bubble, BubbleBody, EmptyState, PanelHeader } from "../components";
import { PanelErrorBoundary } from "../components/PanelErrorBoundary";
import { PanelMenuContext, type PanelMenuSource } from "../components/menuLogic";
import type { CapabilityStatus } from "../lib/types";
import { unavailableCapabilities, type PanelDef } from "./registry";

export interface PanelHostProps<P> {
  def: PanelDef<P>;
  params: P;
  onParamsChange: (p: P) => void;
  /** Undefined while loading or after a failed fetch; the panel then renders normally. */
  capabilities: readonly CapabilityStatus[] | undefined;
}

/**
 * Renders a panel, or its labelled empty state when the backend can't serve it. A panel that
 * throws while rendering shows an error in its own slot instead of taking down the window.
 */
export function PanelHost<P>({ def, params, onParamsChange, capabilities }: PanelHostProps<P>) {
  const missing = unavailableCapabilities(def.requiredCapabilities, capabilities);
  if (missing.length > 0) {
    return (
      <Bubble aria-label={def.title}>
        <PanelHeader title={def.title} mnemonic={def.mnemonics[0]} />
        <BubbleBody>
          <EmptyState
            title={`Unavailable: ${missing.join(", ")}`}
            purpose={def.emptyState.purpose}
            needs={def.emptyState.needs}
          />
        </BubbleBody>
      </Bubble>
    );
  }
  const Panel = def.component;
  const { toRequest, toPython } = def;
  // Panels without a data request (Settings, plug-ins) get no menu.
  const menu: PanelMenuSource | null =
    toRequest || toPython
      ? {
          request: toRequest?.(params) ?? null,
          python: toPython ? () => toPython(params) : null,
        }
      : null;
  return (
    // Keyed by panel so switching to another panel starts with a clean boundary.
    <PanelErrorBoundary key={def.id} title={def.title} mnemonic={def.mnemonics[0]}>
      <PanelMenuContext.Provider value={menu}>
        <Panel params={params} onParamsChange={onParamsChange} />
      </PanelMenuContext.Provider>
    </PanelErrorBoundary>
  );
}
