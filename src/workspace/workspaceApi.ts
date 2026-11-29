import type { AddPanelPositionOptions, DockviewApi, IDockviewPanel } from "dockview";
import type { PanelRegistry } from "../panels";
import { errorWithCause } from "./errors";
import { LAYOUT_VERSION, PANEL_COMPONENT, type LayoutFile, type PopoutEntry } from "./layoutSchema";
import type { Autosaver } from "./layoutStore";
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
      // dockview clears itself before it parses, so a rejected layout would otherwise leave
      // the user's working layout gone from the screen (and from the next autosave).
      const previous = dv.toJSON();
      try {
        dv.fromJSON(layout.dockview);
      } catch (e) {
        const reason = describe(e);
        try {
          dv.fromJSON(previous);
        } catch (restoreError) {
          // A half-restored dock is worse than an empty one: clear it, then let the caller decide.
          dv.clear();
          throw new LayoutApplyError(
            `Could not restore the layout: ${reason}. The previous layout could not be put back either: ${describe(restoreError)}`,
            false,
            e,
          );
        }
        throw new LayoutApplyError(`Could not restore the layout: ${reason}`, true, e);
      }
    },
  };
}

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Thrown by `WorkspaceApi.fromJSON`. */
export class LayoutApplyError extends Error {
  /** True when the dock was put back as it was before the call; false when it was cleared. */
  readonly previousKept: boolean;

  constructor(message: string, previousKept: boolean, cause: unknown) {
    super(message);
    this.name = "LayoutApplyError";
    this.previousKept = previousKept;
    Object.defineProperty(this, "cause", { value: cause, writable: true, configurable: true });
  }
}

/**
 * Loads a layout over the working one (the layout menu's Load). If it can't be applied and
 * the working layout couldn't be put back either, autosave is paused for good: the dock now
 * shows an empty workspace that must not overwrite the last saved working layout. Rethrows so
 * the caller can show why.
 */
export function applyLayout(
  api: Pick<WorkspaceApi, "fromJSON">,
  layout: LayoutFile,
  autosaver: Pick<Autosaver, "pause">,
): void {
  try {
    api.fromJSON(layout);
  } catch (e) {
    if (e instanceof LayoutApplyError && e.previousKept) throw e;
    autosaver.pause();
    throw errorWithCause(
      `${describe(e)}. Autosave is off so the last saved layout is kept; restart the app to turn it back on.`,
      e,
    );
  }
}
