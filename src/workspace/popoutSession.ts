// Main-window side of pop-outs: which panels live in their own windows, and moving them
// between the dock and those windows. Pure of Tauri so it can be tested with fakes; App wires
// it to popOutPanel and the hbt://popout-* events.

import { toHbtError } from "../lib/ipc";
import type { HbtError } from "../lib/types";
import type { PopoutEntry } from "./layoutSchema";
import type { PopoutStateEvent } from "./popout";
import type { PanelState, WorkspaceApi } from "./types";

/** Labels of pop-out windows (Rust's POPOUT_LABEL_PREFIX). */
export const POPOUT_LABEL_PREFIX = "panel-";

/** A pop-out window found already open, e.g. after the main webview reloaded. */
export interface ExistingPopout {
  label: string;
  /** Its state from Rust; null when unreadable. */
  state: PopoutEntry | null;
}

export interface PopoutSessionDeps {
  /** Opens a native window for the entry; resolves to its label. */
  open(entry: PopoutEntry, title: string): Promise<string>;
  /** Closes a pop-out window without re-docking it. */
  close(label: string): Promise<void>;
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
  /**
   * Takes over pop-out windows that are already open (the main webview reloaded while they
   * stayed up), so restore() doesn't open a second copy. A docked copy of an adopted panel is
   * removed; a window with unreadable state is closed.
   */
  adopt(windows: readonly ExistingPopout[]): void;
  /**
   * Closes every pop-out of the current layout without re-docking it, before another layout
   * replaces it. Forgetting them happens synchronously, so the next snapshot no longer lists
   * them; the promise settles once the windows were asked to close. Opens still in flight are
   * closed as they land. A window that fails to close stays tracked and is reported.
   */
  reset(): Promise<void>;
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
  // Windows closed on purpose by reset/adopt; their closed event must not re-dock them.
  const discarded = new Set<string>();
  // Bumped by reset(); opens and restores started under an older generation are stale.
  let generation = 0;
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

  const discard = (label: string, title: string) => {
    discarded.add(label);
    return deps.close(label).then(
      () => true,
      (e: unknown) => {
        discarded.delete(label);
        fail(`Could not close the "${title}" window`, e);
        return false;
      },
    );
  };

  /**
   * "open": the window opened and is still open. "closed": it closed before `open` resolved,
   * or failed to open; its panel never left the dock. "stale": a reset happened meanwhile, so
   * the entry belongs to a layout that is gone.
   */
  const openWindow = async (entry: PopoutEntry): Promise<"open" | "closed" | "stale"> => {
    const started = generation;
    const title = deps.titleOf(entry.panelId);
    opening.add(entry.instanceId);
    try {
      const label = await deps.open(entry, title);
      if (closedEarly.delete(label)) return started === generation ? "closed" : "stale";
      if (started !== generation) {
        void discard(label, title);
        return "stale";
      }
      byLabel.set(label, entry);
      changed();
      return "open";
    } catch (e) {
      fail(`Could not open "${title}" in a new window`, e);
      return started === generation ? "closed" : "stale";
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
      if ((await openWindow(entry)) !== "open") return;
      if (!api?.getPanelState(panel.instanceId)) return;
      try {
        api.removePanel(panel.instanceId);
      } catch (e) {
        fail(`Could not remove "${deps.titleOf(panel.panelId)}" from the dock`, e);
      }
    },

    async restore(entries) {
      const started = generation;
      for (const entry of entries) {
        if (started !== generation) return;
        if (isOut(entry.instanceId)) continue;
        const result = await openWindow(entry);
        if (result === "stale") return;
        if (result === "closed") redock(entry);
      }
    },

    adopt(windows) {
      let adopted = false;
      for (const { label, state } of windows) {
        if (byLabel.has(label) || discarded.has(label)) continue;
        if (!state) {
          // Without its state the panel can't be tracked or re-docked; a dangling window is worse.
          void discard(label, label);
          continue;
        }
        byLabel.set(label, state);
        adopted = true;
        if (!api?.getPanelState(state.instanceId)) continue;
        try {
          api.removePanel(state.instanceId);
        } catch (e) {
          fail(`Could not remove "${deps.titleOf(state.panelId)}" from the dock`, e);
        }
      }
      if (adopted) changed();
    },

    async reset() {
      generation++;
      const closing = [...byLabel];
      byLabel.clear();
      if (closing.length > 0) changed();
      const closed = await Promise.all(
        closing.map(([label, entry]) => discard(label, deps.titleOf(entry.panelId))),
      );
      // Still open: keep tracking it so closing it later re-docks the panel instead of losing it.
      let kept = false;
      closing.forEach(([label, entry], i) => {
        if (closed[i]) return;
        byLabel.set(label, entry);
        kept = true;
      });
      if (kept) changed();
    },

    handleClosed({ label, state }) {
      if (discarded.delete(label)) return;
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
