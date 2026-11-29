import { useCallback, useSyncExternalStore } from "react";
import type { DockviewApi, IDockviewGroupPanel } from "dockview";
import { LinkChip } from "../components/LinkChip";
import { panels } from "../panels";
import { useLinkStore, type LinkGroup } from "../state/linkStore";
import { changeLinkGroup, effectivePanelParams } from "./linkedPanel";
import { toPanelParams } from "./renderers";
import { useWorkspaceContext } from "./WorkspaceContext";

export interface GroupActionsProps {
  group: IDockviewGroupPanel;
  containerApi: DockviewApi;
}

/** Right-hand group header: link chip for the active tab, maximize and pop-out buttons. */
export function GroupActions({ group, containerApi }: GroupActionsProps) {
  const { onPopOut, onError } = useWorkspaceContext();

  // Follows the active tab and that tab's params, so the chip always reflects the visible panel.
  const subscribeActive = useCallback(
    (cb: () => void) => {
      let paramsSub = group.activePanel?.api.onDidParametersChange(cb);
      const activeSub = group.api.onDidActivePanelChange(() => {
        paramsSub?.dispose();
        paramsSub = group.activePanel?.api.onDidParametersChange(cb);
        cb();
      });
      return () => {
        activeSub.dispose();
        paramsSub?.dispose();
      };
    },
    [group],
  );
  const activePanel = useSyncExternalStore(subscribeActive, () => group.activePanel);
  // getParameters returns dockview's stored object, so the snapshot is stable between changes.
  const rawParams = useSyncExternalStore(subscribeActive, () =>
    group.activePanel?.api.getParameters(),
  );
  const params = toPanelParams(rawParams);
  const def = panels.get(params.panelId);
  const linkGroup = params.linkGroup ?? null;
  const linkedSymbol = useLinkStore((s) => (linkGroup ? s.groups[linkGroup] : undefined));

  const subscribeLayout = useCallback(
    (cb: () => void) => {
      const a = containerApi.onDidMaximizedGroupChange(cb);
      const b = group.api.onDidLocationChange(cb);
      return () => {
        a.dispose();
        b.dispose();
      };
    },
    [containerApi, group],
  );
  const isMaximized = useSyncExternalStore(subscribeLayout, () => group.api.isMaximized());
  // Dockview only maximizes groups docked in the grid, not floating or edge groups.
  const inGrid = useSyncExternalStore(subscribeLayout, () => group.api.location.type === "grid");

  const popOut = () => {
    if (!activePanel || !onPopOut) return;
    const panelParams = def
      ? effectivePanelParams(def, params.panelParams, linkGroup, useLinkStore.getState().groups)
      : params.panelParams;
    onPopOut({ instanceId: activePanel.id, panelId: params.panelId, panelParams, linkGroup });
  };

  const onLinkChange = (next: LinkGroup | null) => {
    if (!activePanel) return;
    changeLinkGroup(
      next,
      params.panelParams,
      (g) => activePanel.api.updateParameters({ ...params, linkGroup: g }),
      onError,
    );
  };

  return (
    <>
      {def?.linkable && (
        <LinkChip group={linkGroup} symbol={linkedSymbol} onChange={onLinkChange} />
      )}
      <GroupActionsView
        canMaximize={inGrid}
        isMaximized={isMaximized}
        canPopOut={onPopOut !== undefined && activePanel !== undefined}
        onToggleMaximize={() => (isMaximized ? group.api.exitMaximized() : group.api.maximize())}
        onPopOut={popOut}
      />
    </>
  );
}

export interface GroupActionsViewProps {
  canMaximize: boolean;
  isMaximized: boolean;
  canPopOut: boolean;
  onToggleMaximize(): void;
  onPopOut(): void;
}

export function GroupActionsView({
  canMaximize,
  isMaximized,
  canPopOut,
  onToggleMaximize,
  onPopOut,
}: GroupActionsViewProps) {
  const maximizeLabel = isMaximized ? "Restore panel" : "Maximize panel";
  return (
    <div className="hbt-group-actions">
      {canMaximize && (
        <button
          type="button"
          className="hbt-group-actions__button"
          aria-label={maximizeLabel}
          title={maximizeLabel}
          aria-pressed={isMaximized}
          onClick={onToggleMaximize}
        >
          {isMaximized ? <RestoreIcon /> : <MaximizeIcon />}
        </button>
      )}
      {canPopOut && (
        <button
          type="button"
          className="hbt-group-actions__button"
          aria-label="Pop out to a new window"
          title="Pop out to a new window"
          onClick={onPopOut}
        >
          <PopOutIcon />
        </button>
      )}
    </div>
  );
}

function MaximizeIcon() {
  return (
    <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
      <rect x="1.5" y="1.5" width="9" height="9" rx="1.5" fill="none" stroke="currentColor" />
    </svg>
  );
}

function RestoreIcon() {
  return (
    <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
      <rect x="1.5" y="3.5" width="7" height="7" rx="1.5" fill="none" stroke="currentColor" />
      <path d="M3.5 1.5h5.5a1.5 1.5 0 0 1 1.5 1.5v5.5" fill="none" stroke="currentColor" />
    </svg>
  );
}

function PopOutIcon() {
  return (
    <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
      <path
        d="M5 1.5H2.5a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V7M7 1.5h3.5V5M10.5 1.5 5.5 6.5"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
