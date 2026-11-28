import { Bubble, BubbleBody, EmptyState, PanelHeader } from "../components";
import type { CapabilityStatus } from "../lib/types";
import { unavailableCapabilities, type PanelDef } from "./registry";

export interface PanelHostProps<P> {
  def: PanelDef<P>;
  params: P;
  onParamsChange: (p: P) => void;
  /** Undefined while loading or after a failed fetch; the panel then renders normally. */
  capabilities: readonly CapabilityStatus[] | undefined;
}

/** Renders a panel, or its labelled empty state when the backend can't serve it. */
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
  return <Panel params={params} onParamsChange={onParamsChange} />;
}
