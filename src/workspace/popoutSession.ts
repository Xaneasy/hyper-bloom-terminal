// Main-window side of pop-outs: which panels live in their own windows, and moving them
// between the dock and those windows. Pure of Tauri so it can be tested with fakes; App wires
// it to popOutPanel and the hbt://popout-* events.

import { toHbtError } from "../lib/ipc";
import type { HbtError } from "../lib/types";
import type { PopoutEntry } from "./layoutSchema";
import type { PopoutStateEvent } from "./popout";
import type { PanelState, WorkspaceApi } from "./types";

export interface PopoutSessionDeps {
  /** Opens a native window for the entry; resolves to its label. */
  open(entry: PopoutEntry, title: string): Promise<string>;
  titleOf(panelId: string): string;
  /** The set of popped-out panels changed; feed it to the workspace's `popouts` prop. */
  onChange(popouts: PopoutEntry[]): void;
  onError(error: HbtError): void;
}

export interface PopoutSession {
  /** Called once the workspace exists; panels can't be re-docked before that. */
  attach(api: WorkspaceApi): void;
  /** Moves a docked panel into its own window. It leaves the dock only once the window opened. */
  popOut(panel: PanelState): Promise<void>;
  /** Reopens pop-outs saved in a layout. Any that fail to open are docked instead. */
  restore(entries: readonly PopoutEntry[]): Promise<void>;
  /** A pop-out window closed: its panel goes back into the dock with its last state. */
  handleClosed(event: PopoutStateEvent): void;
  /** A pop-out changed params or link group. */
  handleUpdated(event: PopoutStateEvent): void;
  list(): PopoutEntry[];
}

export function createPopoutSession(deps: PopoutSessionDeps): PopoutSession {
  const byLabel = new Map<string, PopoutEntry>();
  // Instance ids with a window being opened, so a double click can't open two windows.
  const opening = new Set<string>();
  // Windows that closed before `open` resolved; their panel never left the dock.
  const closedEarly = new Set<string>();
  let api: WorkspaceApi | null = null;

  const list = () => [...byLabel.values()];
  const changed = () => deps.onChange(list());
  const isOut = (instanceId: string) =>
    opening.has(instanceId) || list().some((e) => e.instanceId === instanceId);

  const fail = (what: string, e: unknown) => {
    const err = toHbtError(e);
    deps.onError({ ...err, message: `${what}: ${err.message}` });
  };

  const redock = (entry: PopoutEntry) => {
    if (!api) return;
    try {
      // A layout loaded since the pop-out opened may already dock the same instance id.
      const taken = api.getPanelState(entry.instanceId) !== undefined;
      api.addPanel(entry.panelId, entry.panelParams, {
        instanceId: taken ? undefined : entry.instanceId,
        linkGroup: entry.linkGroup,
      });
    } catch (e) {
      fail(`Could not dock "${deps.titleOf(entry.panelId)}" again`, e);
    }
  };

  /** True when the window opened and is still open. */
  const openWindow = async (entry: PopoutEntry): Promise<boolean> => {
    opening.add(entry.instanceId);
    try {
      const label = await deps.open(entry, deps.titleOf(entry.panelId));
      if (closedEarly.delete(label)) return false;
      byLabel.set(label, entry);
      changed();
      return true;
    } catch (e) {
      fail(`Could not open "${deps.titleOf(entry.panelId)}" in a new window`, e);
      return false;
    } finally {
      opening.delete(entry.instanceId);
    }
  };

  return {
    attach(next) {
      api = next;
    },

    async popOut(panel) {
      if (isOut(panel.instanceId)) return;
      const entry: PopoutEntry = {
        instanceId: panel.instanceId,
        panelId: panel.panelId,
        panelParams: panel.panelParams,
        linkGroup: panel.linkGroup,
      };
      if (!(await openWindow(entry))) return;
      if (!api?.getPanelState(panel.instanceId)) return;
      try {
        api.removePanel(panel.instanceId);
      } catch (e) {
        fail(`Could not remove "${deps.titleOf(panel.panelId)}" from the dock`, e);
      }
    },

    async restore(entries) {
      for (const entry of entries) {
        if (isOut(entry.instanceId)) continue;
        if (!(await openWindow(entry))) redock(entry);
      }
    },

    handleClosed({ label, state }) {
      const known = byLabel.get(label);
      if (!known) {
        // Closed while `open` was still in flight: openWindow sees this and keeps it docked.
        closedEarly.add(label);
        return;
      }
      byLabel.delete(label);
      changed();
      // Rust sends the window's last state; fall back to what we last knew if it was unreadable.
      redock(state ?? known);
    },

    handleUpdated({ label, state }) {
      if (!state || !byLabel.has(label)) return;
      byLabel.set(label, state);
      changed();
    },

    list,
  };
}
