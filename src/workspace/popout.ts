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

/** The pop-out's state, fetched once at boot. Rejects if the window is unknown or the state is corrupt. */
export async function getPopoutState(label: string): Promise<PopoutEntry> {
  const raw = await call<unknown>("get_popout_state", { label });
  const entry = parsePopoutEntry(raw);
  if (!entry) {
    throw toHbtError(new Error(`Pop-out ${label} has no usable panel state`));
  }
  return entry;
}

/** Pushes a param or link change from the pop-out; Rust forwards it to main as `hbt://popout-updated`. */
export function updatePopoutState(label: string, entry: PopoutEntry): Promise<void> {
  return call<void>("update_popout_state", { label, stateJson: JSON.stringify(entry) });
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
