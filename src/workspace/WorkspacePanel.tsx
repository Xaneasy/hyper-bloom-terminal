import { useCallback, useSyncExternalStore } from "react";
import { Bubble, BubbleBody, ErrorState, PanelHeader } from "../components";
import type { CapabilityStatus, HbtError } from "../lib/types";
import { PanelHost, panels, type AnyPanelDef, type PanelRegistry } from "../panels";
import { useLinkedPanel } from "./linkedPanel";
import type { WorkspacePanelParams } from "./types";
import { useWorkspaceContext } from "./WorkspaceContext";

/** Live params of one dockview panel, fed by the content renderer. */
export interface ParamsSource {
  subscribe(listener: () => void): () => void;
  getSnapshot(): WorkspacePanelParams;
}

export interface WorkspacePanelProps {
  source: ParamsSource;
  /** Writes merged params back into dockview, which persists them in the layout. */
  updateParams(next: WorkspacePanelParams): void;
}

/** The dockview "panel" component: subscribes to its params and renders the registry panel. */
export function WorkspacePanel({ source, updateParams }: WorkspacePanelProps) {
  const params = useSyncExternalStore(source.subscribe, source.getSnapshot);
  const { capabilities, onError } = useWorkspaceContext();
  return (
    <WorkspacePanelView
      params={params}
      capabilities={capabilities}
      onParamsChange={updateParams}
      onLinkError={onError}
    />
  );
}

export interface WorkspacePanelViewProps {
  params: WorkspacePanelParams;
  capabilities: readonly CapabilityStatus[] | undefined;
  onParamsChange(next: WorkspacePanelParams): void;
  onLinkError?(error: HbtError): void;
  /** Injectable for tests; the app registry otherwise. */
  registry?: Pick<PanelRegistry, "get">;
}

const ignoreLinkError = () => {};

export function WorkspacePanelView({
  params,
  capabilities,
  onParamsChange,
  onLinkError = ignoreLinkError,
  registry = panels,
}: WorkspacePanelViewProps) {
  const def = registry.get(params.panelId);
  if (!def) {
    // A layout saved by a newer build, or naming a panel that was removed, must not crash the dock.
    return (
      <Bubble aria-label="Unknown panel">
        <PanelHeader title="Unknown panel" />
        <BubbleBody>
          <ErrorState
            error={{
              kind: "internal",
              message: `This layout names a panel "${params.panelId}" that this version of HBT does not have. Close this tab or reset the layout.`,
              retryable: false,
            }}
          />
        </BubbleBody>
      </Bubble>
    );
  }
  return (
    <LinkedPanelHost
      def={def}
      params={params}
      capabilities={capabilities}
      onParamsChange={onParamsChange}
      onLinkError={onLinkError}
    />
  );
}

interface LinkedPanelHostProps {
  def: AnyPanelDef;
  params: WorkspacePanelParams;
  capabilities: readonly CapabilityStatus[] | undefined;
  onParamsChange(next: WorkspacePanelParams): void;
  onLinkError(error: HbtError): void;
}

// Split out so the link hook only runs for registered panels (hooks can't follow the early return).
function LinkedPanelHost({
  def,
  params,
  capabilities,
  onParamsChange,
  onLinkError,
}: LinkedPanelHostProps) {
  const onPanelParamsChange = useCallback(
    (panelParams: unknown) => onParamsChange({ ...params, panelParams }),
    [params, onParamsChange],
  );
  const linked = useLinkedPanel({
    def,
    panelParams: params.panelParams,
    linkGroup: params.linkGroup ?? null,
    onPanelParamsChange,
    onLinkError,
  });
  return (
    <PanelHost
      def={def}
      params={linked.params}
      onParamsChange={linked.onParamsChange}
      capabilities={capabilities}
    />
  );
}
