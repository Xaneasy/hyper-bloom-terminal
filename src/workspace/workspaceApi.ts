import type { AddPanelPositionOptions, DockviewApi, IDockviewPanel } from "dockview";
import type { PanelRegistry } from "../panels";
import { errorWithCause } from "./errors";
import { LAYOUT_VERSION, PANEL_COMPONENT, type LayoutFile, type PopoutEntry } from "./layoutSchema";
import { toPanelParams } from "./renderers";
import type { AddPanelOptions, PanelState, WorkspaceApi, WorkspacePanelParams } from "./types";

/** The slice of dockview the wrapper uses; narrow so tests can supply a fake. */
export type DockviewLike = Pick<
  DockviewApi,
  "addPanel" | "getPanel" | "removePanel" | "panels" | "clear" | "toJSON" | "fromJSON"
>;

function newInstanceId(panelId: string): string {
  return `${panelId}-${crypto.randomUUID()}`;
}

function toState(panel: IDockviewPanel): PanelState {
  const { panelId, panelParams, linkGroup } = toPanelParams(panel.params);
  return { instanceId: panel.id, panelId, panelParams, linkGroup: linkGroup ?? null };
}

function toPosition(
  dv: DockviewLike,
  position: AddPanelOptions["position"],
): AddPanelPositionOptions | undefined {
  if (!position) return undefined;
  const { direction, referenceInstanceId } = position;
  if (referenceInstanceId !== undefined) {
    if (!dv.getPanel(referenceInstanceId)) {
      throw new Error(`Cannot place panel next to "${referenceInstanceId}": no such panel`);
    }
    return { referencePanel: referenceInstanceId, direction };
  }
  // "within" only has meaning relative to another panel; with none, let dockview pick the spot.
  return direction === "within" ? undefined : { direction };
}

export function createWorkspaceApi(
  dv: DockviewLike,
  getPopouts: () => PopoutEntry[],
  registry: Pick<PanelRegistry, "get">,
): WorkspaceApi {
  return {
    addPanel(panelId, panelParams, opts = {}) {
      const def = registry.get(panelId);
      if (!def) throw new Error(`Cannot add panel "${panelId}": it is not registered`);
      const instanceId = opts.instanceId ?? newInstanceId(panelId);
      if (dv.getPanel(instanceId)) {
        throw new Error(`Cannot add panel: instance id "${instanceId}" is already in use`);
      }
      const params: WorkspacePanelParams = {
        panelId,
        panelParams,
        linkGroup: opts.linkGroup ?? null,
      };
      dv.addPanel({
        id: instanceId,
        component: PANEL_COMPONENT,
        title: def.title,
        params,
        position: toPosition(dv, opts.position),
        initialWidth: opts.initialSize?.width,
        initialHeight: opts.initialSize?.height,
      });
      return instanceId;
    },

    removePanel(instanceId) {
      const panel = dv.getPanel(instanceId);
      if (!panel) throw new Error(`Cannot remove panel "${instanceId}": no such panel`);
      dv.removePanel(panel);
    },

    getPanelState(instanceId) {
      const panel = dv.getPanel(instanceId);
      return panel ? toState(panel) : undefined;
    },

    listPanels() {
      return dv.panels.map(toState);
    },

    clear() {
      dv.clear();
    },

    toJSON(): LayoutFile {
      return { version: LAYOUT_VERSION, dockview: dv.toJSON(), popouts: getPopouts() };
    },

    fromJSON(layout) {
      try {
        dv.fromJSON(layout.dockview);
      } catch (e) {
        // A half-restored dock is worse than an empty one: clear it, then let the caller decide.
        dv.clear();
        const reason = e instanceof Error ? e.message : String(e);
        throw errorWithCause(`Could not restore the layout: ${reason}`, e);
      }
    },
  };
}
