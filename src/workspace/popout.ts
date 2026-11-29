// Pop-out panels: Rust (windows::popout) creates a native WebviewWindow per popped-out panel
// and keeps its state; this module is the frontend side of that contract.

import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { toHbtError } from "../lib/ipc";
import { isLinkGroup } from "../state/linkStore";
import type { PopoutEntry } from "./layoutSchema";

export type { PopoutEntry } from "./layoutSchema";

export type BootMode = { mode: "main" } | { mode: "popout"; id: string };

/** Payload of `hbt://popout-closed` / `hbt://popout-updated` after validation. */
export interface PopoutStateEvent {
  label: string;
  /** null when the stored state no longer matches PopoutEntry. */
  state: PopoutEntry | null;
}

export const POPOUT_CLOSED_EVENT = "hbt://popout-closed";
export const POPOUT_UPDATED_EVENT = "hbt://popout-updated";

/**
 * Decides which root a window renders. Any `mode=popout` URL boots as a pop-out, even with a
 * missing id, so a broken pop-out shows an error instead of a second main workspace that would
 * fight the real one over the saved layout.
 */
export function parseBootMode(search: string): BootMode {
  const params = new URLSearchParams(search);
  if (params.get("mode") !== "popout") return { mode: "main" };
  return { mode: "popout", id: (params.get("id") ?? "").trim() };
}

export function parsePopoutEntry(raw: unknown): PopoutEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.instanceId !== "string" || !o.instanceId) return null;
  if (typeof o.panelId !== "string" || !o.panelId) return null;
  const linkGroup = o.linkGroup ?? null;
  if (linkGroup !== null && !isLinkGroup(linkGroup)) return null;
  return {
    instanceId: o.instanceId,
    panelId: o.panelId,
    panelParams: o.panelParams ?? null,
    linkGroup,
  };
}

export function parsePopoutStateEvent(raw: unknown): PopoutStateEvent | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { label, state } = raw as Record<string, unknown>;
  if (typeof label !== "string" || !label) return null;
  return { label, state: parsePopoutEntry(state) };
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await tauriInvoke<T>(cmd, args);
  } catch (err) {
    throw toHbtError(err);
  }
}

/** Opens the panel in its own native window; resolves to the window label. */
export function popOutPanel(entry: PopoutEntry, title: string = entry.panelId): Promise<string> {
  return call<string>("open_panel_window", { stateJson: JSON.stringify(entry), title });
}

/** A pop-out's state plus the `seq` of the last update Rust applied (0 before any). */
export interface PopoutSnapshot {
  entry: PopoutEntry;
  seq: number;
}

/** Validates `get_popout_state`'s `{ state, seq }`; null when unusable. */
export function parsePopoutSnapshot(raw: unknown): PopoutSnapshot | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { state, seq } = raw as Record<string, unknown>;
  const entry = parsePopoutEntry(state);
  if (!entry || typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return null;
  return { entry, seq };
}

/** Rejects if the window is unknown or its state is corrupt. */
export async function getPopoutSnapshot(label: string): Promise<PopoutSnapshot> {
  const raw = await call<unknown>("get_popout_state", { label });
  const snapshot = parsePopoutSnapshot(raw);
  if (!snapshot) {
    throw toHbtError(new Error(`Pop-out ${label} has no usable panel state`));
  }
  return snapshot;
}

/** The pop-out's state. Rejects if the window is unknown or the state is corrupt. */
export async function getPopoutState(label: string): Promise<PopoutEntry> {
  return (await getPopoutSnapshot(label)).entry;
}

/**
 * Pushes a param or link change from the pop-out; Rust forwards it to main as
 * `hbt://popout-updated`. `seq` must increase with every call from the window: updates aren't
 * awaited one by one, and Rust drops any that arrives after a newer one.
 */
export function updatePopoutState(label: string, entry: PopoutEntry, seq: number): Promise<void> {
  return call<void>("update_popout_state", { label, seq, stateJson: JSON.stringify(entry) });
}

/**
 * Main only: closes a pop-out without re-docking it. A window that is already gone counts as
 * closed, since that is the outcome the caller wants.
 */
export async function closePopout(label: string): Promise<void> {
  try {
    await call<void>("close_popout", { label });
  } catch (e) {
    if (toHbtError(e).kind !== "not_found") throw e;
  }
}

/** Main only: finishes closing the main window once its close handler is done. */
export function closeMainWindow(): Promise<void> {
  return call<void>("close_main_window");
}

function onPopoutEvent(event: string, cb: (e: PopoutStateEvent) => void): Promise<UnlistenFn> {
  return listen<unknown>(event, (e) => {
    const parsed = parsePopoutStateEvent(e.payload);
    if (parsed) cb(parsed);
  });
}

/** Main window: a pop-out closed; `state` is its last state, ready to re-dock or forget. */
export function onPopoutClosed(cb: (e: PopoutStateEvent) => void): Promise<UnlistenFn> {
  return onPopoutEvent(POPOUT_CLOSED_EVENT, cb);
}

/** Main window: a pop-out changed its params or link group; persist it in the layout. */
export function onPopoutUpdated(cb: (e: PopoutStateEvent) => void): Promise<UnlistenFn> {
  return onPopoutEvent(POPOUT_UPDATED_EVENT, cb);
}
