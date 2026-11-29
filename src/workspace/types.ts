// Workspace types shared with the rest of the app. Dockview types stay inside src/workspace.

import type { LinkGroup } from "../state/linkStore";
import type { LayoutFile } from "./layoutSchema";

// One definition of link groups, owned by the link store; re-exported so workspace callers
// don't reach into src/state.
export { isLinkGroup, LINK_GROUPS } from "../state/linkStore";
export type { LinkGroup } from "../state/linkStore";

/** What the layout stores per panel instance (dockview panel params). Must stay JSON-serializable. */
export interface WorkspacePanelParams {
  /** Registry id, e.g. "quote". */
  panelId: string;
  /** The panel's own params; validated by the panel, not the workspace. */
  panelParams: unknown;
  linkGroup?: LinkGroup | null;
}

/** A panel instance as the rest of the app sees it. */
export interface PanelState {
  instanceId: string;
  panelId: string;
  panelParams: unknown;
  linkGroup: LinkGroup | null;
}

export type PanelDirection = "left" | "right" | "above" | "below" | "within";

export interface AddPanelOptions {
  /** Defaults to a fresh random id. */
  instanceId?: string;
  linkGroup?: LinkGroup | null;
  /**
   * Where to place the panel. With `referenceInstanceId` the direction is relative to that
   * panel ("within" = same tab group); without it the direction is relative to the whole workspace.
   */
  position?: { direction: PanelDirection; referenceInstanceId?: string };
  /** Starting size in px when the panel opens a new group; the user can resize it after. */
  initialSize?: { width?: number; height?: number };
}

/** The workspace surface the app uses. A thin wrapper so dockview never leaks out. */
export interface WorkspaceApi {
  /** Adds a panel instance and returns its instance id. Throws for an unknown panel id. */
  addPanel(panelId: string, panelParams: unknown, opts?: AddPanelOptions): string;
  removePanel(instanceId: string): void;
  getPanelState(instanceId: string): PanelState | undefined;
  listPanels(): PanelState[];
  /** Removes every panel. */
  clear(): void;
  toJSON(): LayoutFile;
  /**
   * Replaces the docked layout. `layout.popouts` is not applied here: pop-out windows are
   * reopened by the pop-out module. If dockview rejects it, puts the previous dock back when it can and throws
   * `LayoutApplyError` (`previousKept` says whether it could).
   */
  fromJSON(layout: LayoutFile): void;
}

/**
 * Called by the group header's pop-out button with the group's active panel. `panelParams`
 * already carries the link group's symbol, so the window opens on what the tab showed.
 */
export type PopOutHandler = (panel: PanelState) => void;
