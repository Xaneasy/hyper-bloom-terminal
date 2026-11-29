import type { SerializedDockview } from "dockview";
import { isLinkGroup, type LinkGroup } from "./types";

export const LAYOUT_VERSION = 1;

/** The single dockview component key every HBT panel renders through. */
export const PANEL_COMPONENT = "panel";

/** A panel that lives in its own native window instead of the dock. */
export interface PopoutEntry {
  instanceId: string;
  panelId: string;
  panelParams: unknown;
  linkGroup: LinkGroup | null;
}

export interface LayoutFile {
  version: 1;
  dockview: SerializedDockview;
  popouts: PopoutEntry[];
}

// Deep enough for any real layout; stops a corrupt or hostile file from blowing the stack.
const MAX_GRID_DEPTH = 32;

type Obj = Record<string, unknown>;

function isObj(x: unknown): x is Obj {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function isStringArray(x: unknown): x is string[] {
  return Array.isArray(x) && x.every((v) => typeof v === "string");
}

function isOptionalLinkGroup(x: unknown): boolean {
  return x === undefined || x === null || isLinkGroup(x);
}

/** Collects every panel id the grid references, or returns false if the tree is malformed. */
function collectGridViews(node: unknown, depth: number, out: string[]): boolean {
  if (depth > MAX_GRID_DEPTH || !isObj(node)) return false;
  if (node.size !== undefined && typeof node.size !== "number") return false;
  if (node.type === "leaf") {
    const group = node.data;
    if (!isObj(group) || typeof group.id !== "string" || !isStringArray(group.views)) return false;
    if (group.activeView !== undefined && typeof group.activeView !== "string") return false;
    out.push(...group.views);
    return true;
  }
  if (node.type === "branch") {
    if (!Array.isArray(node.data)) return false;
    return node.data.every((child) => collectGridViews(child, depth + 1, out));
  }
  return false;
}

function isPanelState(id: string, state: unknown): boolean {
  if (!isObj(state) || state.id !== id) return false;
  if (state.contentComponent !== undefined && state.contentComponent !== PANEL_COMPONENT) {
    return false;
  }
  const params = state.params;
  return (
    isObj(params) && typeof params.panelId === "string" && isOptionalLinkGroup(params.linkGroup)
  );
}

function isSerializedDockview(x: unknown): x is SerializedDockview {
  if (!isObj(x) || !isObj(x.grid) || !isObj(x.panels)) return false;
  const { grid, panels } = x;
  if (typeof grid.width !== "number" || typeof grid.height !== "number") return false;
  if (grid.orientation !== "HORIZONTAL" && grid.orientation !== "VERTICAL") return false;

  const views: string[] = [];
  if (!collectGridViews(grid.root, 0, views)) return false;
  // Dockview throws mid-restore on a dangling view id, so catch it here instead.
  if (!views.every((id) => Object.prototype.hasOwnProperty.call(panels, id))) return false;
  if (!Object.entries(panels).every(([id, state]) => isPanelState(id, state))) return false;

  if (x.activeGroup !== undefined && typeof x.activeGroup !== "string") return false;
  for (const key of ["floatingGroups", "popoutGroups"] as const) {
    if (x[key] !== undefined && !Array.isArray(x[key])) return false;
  }
  return true;
}

function isPopoutEntry(x: unknown): x is PopoutEntry {
  return (
    isObj(x) &&
    typeof x.instanceId === "string" &&
    x.instanceId.length > 0 &&
    typeof x.panelId === "string" &&
    "panelParams" in x &&
    (x.linkGroup === null || isLinkGroup(x.linkGroup))
  );
}

/**
 * Validates a stored layout and upgrades it to the current version. Returns null for anything
 * it can't trust (garbage, unknown or future versions) so the caller falls back to the default
 * layout instead of crashing on a bad file.
 */
export function migrateLayout(raw: unknown): LayoutFile | null {
  if (!isObj(raw) || raw.version !== LAYOUT_VERSION) return null;
  if (!isSerializedDockview(raw.dockview)) return null;
  const popouts = raw.popouts ?? [];
  if (!Array.isArray(popouts) || !popouts.every(isPopoutEntry)) return null;
  return { version: LAYOUT_VERSION, dockview: raw.dockview, popouts };
}
