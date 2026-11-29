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
  /** Hub-wide, strictly increasing per change; orders events against invoke results. */
  seq: number;
}

/** The highest `seq` applied per group. Absent until a group's first event or result. */
export type LinkSeqs = Partial<Record<LinkGroup, number>>;

export interface LinkSyncState {
  groups: LinkState;
  seqs: LinkSeqs;
}

export const LINK_CHANGED_EVENT = "hbt://link-changed";

export function isLinkGroup(x: unknown): x is LinkGroup {
  return typeof x === "string" && (LINK_GROUPS as readonly string[]).includes(x);
}

// Whitespace-only counts as empty: panels' param validators reject it, and a linked symbol
// they reject would make the write-back to stored params loop forever.
function isLinkSymbol(x: unknown): x is string {
  return typeof x === "string" && x.trim() !== "";
}

export function parseLinkChanged(raw: unknown): LinkChanged | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { group, symbol, seq } = raw as Record<string, unknown>;
  if (!isLinkGroup(group) || !isLinkSymbol(symbol)) return null;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return null;
  return { group, symbol, seq };
}

/** Keeps only known groups with non-empty string symbols. */
export function parseLinkState(raw: unknown): LinkState {
  const out: LinkState = {};
  if (typeof raw !== "object" || raw === null) return out;
  for (const [group, symbol] of Object.entries(raw as Record<string, unknown>)) {
    if (isLinkGroup(group) && isLinkSymbol(symbol)) out[group] = symbol;
  }
  return out;
}

/**
 * Applies a change only if it is newer than anything seen for its group. Tauri doesn't order
 * invoke responses against events, so a stale one can arrive last; without the check a window
 * would stay on the older symbol for good. Returns `state` itself when the change is ignored.
 */
export function applyLinkChange(state: LinkSyncState, change: LinkChanged): LinkSyncState {
  const seen = state.seqs[change.group];
  if (seen !== undefined && change.seq <= seen) return state;
  const groups =
    state.groups[change.group] === change.symbol
      ? state.groups
      : { ...state.groups, [change.group]: change.symbol };
  return { groups, seqs: { ...state.seqs, [change.group]: change.seq } };
}

/**
 * Fills groups from the `get_link_state` snapshot. The snapshot carries no seq, so any group
 * that already has a sequenced change is at least as new and keeps it.
 */
export function applySnapshot(state: LinkSyncState, snapshot: LinkState): LinkSyncState {
  let groups = state.groups;
  for (const group of LINK_GROUPS) {
    const symbol = snapshot[group];
    if (symbol === undefined || state.seqs[group] !== undefined || groups[group] === symbol) {
      continue;
    }
    groups = { ...groups, [group]: symbol };
  }
  return groups === state.groups ? state : { ...state, groups };
}

/**
 * Shows a symbol before Rust confirms it. The seq is left alone, so Rust's answer for this
 * change (or any newer one) still replaces it.
 */
export function applyLocalSymbol(state: LinkState, group: LinkGroup, symbol: string): LinkState {
  return state[group] === symbol ? state : { ...state, [group]: symbol };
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

interface LinkStore extends LinkSyncState {
  /** A sequenced change from Rust (event or `set_link_symbol` result). */
  apply: (change: LinkChanged) => void;
  /** An optimistic local change; see applyLocalSymbol. */
  applyLocal: (group: LinkGroup, symbol: string) => void;
  applySnapshot: (snapshot: LinkState) => void;
  /** Resets to `groups` and forgets every seen seq. */
  replace: (groups: LinkState) => void;
}

export const useLinkStore = create<LinkStore>()((set) => ({
  groups: {},
  seqs: {},
  apply: (change) => set((s) => applyLinkChange(s, change)),
  applyLocal: (group, symbol) =>
    set((s) => ({ groups: applyLocalSymbol(s.groups, group, symbol) })),
  applySnapshot: (snapshot) => set((s) => applySnapshot(s, snapshot)),
  replace: (groups) => set({ groups, seqs: {} }),
}));

/** The group's current symbol, or undefined when unlinked or not set yet. */
export function useLinkedSymbol(group: LinkGroup | null | undefined): string | undefined {
  return useLinkStore((s) => (group ? s.groups[group] : undefined));
}

type ListenFn = <T>(event: string, handler: (e: { payload: T }) => void) => Promise<UnlistenFn>;

export interface LinkSyncDeps {
  invoke: InvokeFn;
  listen: ListenFn;
  store: Pick<LinkStore, "apply" | "applySnapshot">;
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
  // Events received during the load are applied as they come; the snapshot then only fills
  // groups that no event has covered.
  const unlisten = await deps.listen<unknown>(LINK_CHANGED_EVENT, (e) => {
    const change = parseLinkChanged(e.payload);
    if (change) deps.store.apply(change);
  });
  try {
    deps.store.applySnapshot(parseLinkState(await deps.invoke<unknown>("get_link_state")));
  } catch (err) {
    unlisten();
    throw toHbtError(err);
  }
  return unlisten;
}

/**
 * Asks Rust to normalize and broadcast the symbol. The returned change is applied right away
 * (it is identical to the event every window receives) unless a newer change already landed.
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
