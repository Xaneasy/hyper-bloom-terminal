// Runs a palette target against the workspace. Pure of React and Tauri: the host interface is
// the only way it touches the app, so it is unit-testable with a fake.

import type { PanelRegistry } from "../panels/registry";
import { LINK_GROUPS, type LinkGroup } from "../state/linkStore";
import type { PaletteTarget } from "./parse";

/** The default group when nothing in the workspace is linked yet. */
export const DEFAULT_GROUP: LinkGroup = "red";

export interface HostPanel {
  panelId: string;
  linkGroup: LinkGroup | null;
}

export interface PaletteHost {
  panels(): HostPanel[];
  /** Adds a panel instance; `params` already carries the symbol for linkable panels. */
  openPanel(panelId: string, params: unknown, linkGroup: LinkGroup | null): void;
  /** Sets (and broadcasts) the group's ticker. */
  setGroupSymbol(group: LinkGroup, symbol: string): void;
}

/**
 * The group a palette command acts on: the group of an open panel of the wanted kind, else the
 * group most panels share, else red. The workspace has no "focused panel" to ask, so this is
 * the closest reading of "the active link group".
 */
export function pickGroup(open: readonly HostPanel[], panelId?: string): LinkGroup {
  const same = open.find((p) => p.panelId === panelId && p.linkGroup);
  if (same?.linkGroup) return same.linkGroup;
  const counts = new Map<LinkGroup, number>();
  for (const p of open)
    if (p.linkGroup) counts.set(p.linkGroup, (counts.get(p.linkGroup) ?? 0) + 1);
  let best: LinkGroup = DEFAULT_GROUP;
  let bestCount = 0;
  for (const g of LINK_GROUPS) {
    const n = counts.get(g) ?? 0;
    if (n > bestCount) {
      best = g;
      bestCount = n;
    }
  }
  return best;
}

function withSymbol(params: unknown, symbol: string): unknown {
  return typeof params === "object" && params !== null ? { ...params, symbol } : { symbol };
}

/**
 * - open_panel, linkable: set the group's ticker (when given) and make sure one instance of the
 *   panel follows that group. An existing instance is reused: it already follows the group.
 * - open_panel, not linkable: open it unless one is already open.
 * - set_symbol: set the group's ticker; if no linkable panel follows that group, open the first
 *   linkable one so the ticker is visible.
 * Throws for an unknown panel id (a stale recent) so the caller can say so.
 */
export function executeTarget(
  target: PaletteTarget,
  host: PaletteHost,
  registry: Pick<PanelRegistry, "get" | "list">,
): void {
  const open = host.panels();

  if (target.kind === "set_symbol") {
    const group = pickGroup(open);
    host.setGroupSymbol(group, target.symbol);
    const followed = open.some(
      (p) => p.linkGroup === group && registry.get(p.panelId)?.linkable === true,
    );
    const first = registry.list().find((d) => d.linkable);
    if (!followed && first) {
      host.openPanel(first.id, withSymbol(first.defaultParams, target.symbol), group);
    }
    return;
  }

  const def = registry.get(target.panelId);
  if (!def) throw new Error(`Panel "${target.panelId}" is not available.`);

  if (!def.linkable) {
    if (!open.some((p) => p.panelId === def.id)) host.openPanel(def.id, def.defaultParams, null);
    return;
  }

  const group = pickGroup(open, def.id);
  if (target.symbol) host.setGroupSymbol(group, target.symbol);
  const present = open.some((p) => p.panelId === def.id && p.linkGroup === group);
  if (!present) {
    host.openPanel(
      def.id,
      target.symbol ? withSymbol(def.defaultParams, target.symbol) : def.defaultParams,
      group,
    );
  }
}
