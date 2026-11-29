// Link groups: panels sharing a colour follow one ticker. Rust (windows::link::LinkHub) owns
// the state so the main window and every pop-out agree; this store only mirrors it.

import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";
import { create } from "zustand";
import { toHbtError, type InvokeFn } from "../lib/ipc";

export type LinkGroup = "red" | "green" | "blue" | "yellow";

export const LINK_GROUPS: readonly LinkGroup[] = ["red", "green", "blue", "yellow"];

/** Groups never set are absent. Same shape as `get_link_state`. */
export type LinkState = Partial<Record<LinkGroup, string>>;

/** Payload of `hbt://link-changed` and the result of `set_link_symbol`. */
export interface LinkChanged {
  group: LinkGroup;
  symbol: string;
}

export const LINK_CHANGED_EVENT = "hbt://link-changed";

export function isLinkGroup(x: unknown): x is LinkGroup {
  return typeof x === "string" && (LINK_GROUPS as readonly string[]).includes(x);
}

export function parseLinkChanged(raw: unknown): LinkChanged | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { group, symbol } = raw as Record<string, unknown>;
  if (!isLinkGroup(group) || typeof symbol !== "string" || !symbol) return null;
  return { group, symbol };
}

/** Keeps only known groups with non-empty string symbols. */
export function parseLinkState(raw: unknown): LinkState {
  const out: LinkState = {};
  if (typeof raw !== "object" || raw === null) return out;
  for (const [group, symbol] of Object.entries(raw as Record<string, unknown>)) {
    if (isLinkGroup(group) && typeof symbol === "string" && symbol) out[group] = symbol;
  }
  return out;
}

/** Returns the same object when nothing changed, so zustand subscribers don't re-render. */
export function applyLinkChange(state: LinkState, change: LinkChanged): LinkState {
  if (state[change.group] === change.symbol) return state;
  return { ...state, [change.group]: change.symbol };
}

/**
 * Merges the initial snapshot with events that arrived while it was loading. Those events are
 * newer than (or equal to) the snapshot, so they win.
 */
export function mergeSnapshot(snapshot: LinkState, pending: readonly LinkChanged[]): LinkState {
  return pending.reduce(applyLinkChange, snapshot);
}

/**
 * Puts the group's symbol into a linkable panel's params (`{ symbol }` by convention).
 * Returns `params` unchanged when there is nothing to apply, keeping references stable.
 */
export function applyLinkedSymbol(params: unknown, symbol: string | undefined): unknown {
  if (symbol === undefined || typeof params !== "object" || params === null) return params;
  const current = params as Record<string, unknown>;
  if (current.symbol === symbol) return params;
  return { ...current, symbol };
}

interface LinkStore {
  groups: LinkState;
  apply: (change: LinkChanged) => void;
  replace: (groups: LinkState) => void;
}

export const useLinkStore = create<LinkStore>()((set) => ({
  groups: {},
  apply: (change) => set((s) => ({ groups: applyLinkChange(s.groups, change) })),
  replace: (groups) => set({ groups }),
}));

/** The group's current symbol, or undefined when unlinked or not set yet. */
export function useLinkedSymbol(group: LinkGroup | null | undefined): string | undefined {
  return useLinkStore((s) => (group ? s.groups[group] : undefined));
}

type ListenFn = <T>(event: string, handler: (e: { payload: T }) => void) => Promise<UnlistenFn>;

export interface LinkSyncDeps {
  invoke: InvokeFn;
  listen: ListenFn;
  store: Pick<LinkStore, "apply" | "replace">;
}

function defaultDeps(): LinkSyncDeps {
  return {
    invoke: (cmd, args) => tauriInvoke(cmd, args),
    listen: tauriListen,
    store: useLinkStore.getState(),
  };
}

/**
 * Loads the current link state and follows `hbt://link-changed`. Resolves to the unlisten
 * function; rejects with an HbtError (and stops listening) if the initial load fails.
 */
export async function initLinkSync(deps: LinkSyncDeps = defaultDeps()): Promise<UnlistenFn> {
  // Listen before loading so no change can slip between the snapshot and the subscription.
  let pending: LinkChanged[] | null = [];
  const unlisten = await deps.listen<unknown>(LINK_CHANGED_EVENT, (e) => {
    const change = parseLinkChanged(e.payload);
    if (!change) return;
    if (pending) pending.push(change);
    else deps.store.apply(change);
  });
  try {
    const snapshot = parseLinkState(await deps.invoke<unknown>("get_link_state"));
    deps.store.replace(mergeSnapshot(snapshot, pending));
    pending = null;
  } catch (err) {
    unlisten();
    throw toHbtError(err);
  }
  return unlisten;
}

/**
 * Asks Rust to normalize and broadcast the symbol. The returned change is applied right away
 * (it is identical to the event every window receives), so the caller sees it without waiting.
 */
export async function setLinkSymbol(
  group: LinkGroup,
  symbol: string,
  deps: Pick<LinkSyncDeps, "invoke" | "store"> = defaultDeps(),
): Promise<LinkChanged> {
  let raw: unknown;
  try {
    raw = await deps.invoke<unknown>("set_link_symbol", { group, symbol });
  } catch (err) {
    throw toHbtError(err);
  }
  const change = parseLinkChanged(raw);
  if (!change) {
    throw toHbtError(new Error("set_link_symbol returned an unexpected payload"));
  }
  deps.store.apply(change);
  return change;
}
