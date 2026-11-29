// Link-group behaviour for one panel instance, shared by the docked WorkspacePanel and the
// pop-out window so both follow (and drive) a group the same way.

import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo } from "react";
import { toHbtError } from "../lib/ipc";
import type { HbtError } from "../lib/types";
import type { AnyPanelDef } from "../panels";
import { checkSymbol } from "../panels/quote/params";
import {
  applyLinkedSymbol,
  parseLinkState,
  setLinkSymbol,
  useLinkedSymbol,
  useLinkStore,
  type LinkGroup,
  type LinkState,
  type LinkSyncState,
} from "../state/linkStore";

type LinkableDef = Pick<AnyPanelDef, "linkable" | "defaultParams" | "parseParams">;

/** Only linkable panels in a group follow it; anything else keeps its own symbol. */
export function followsLink(
  def: Pick<AnyPanelDef, "linkable"> | undefined,
  group: LinkGroup | null | undefined,
): group is LinkGroup {
  return Boolean(def?.linkable && group);
}

/**
 * Stored params made safe to render. Layouts and pop-out state come from disk or another
 * window, so they go through the panel's validator; a panel without one (test doubles) gets
 * its defaults when nothing is stored.
 */
export function resolvePanelParams(def: LinkableDef, panelParams: unknown): unknown {
  if (def.parseParams) return def.parseParams(panelParams);
  return panelParams === undefined || panelParams === null ? def.defaultParams : panelParams;
}

/** What the panel should render: its own params with the group's symbol applied. */
export function effectivePanelParams(
  def: LinkableDef,
  panelParams: unknown,
  group: LinkGroup | null | undefined,
  groups: LinkState,
): unknown {
  const params = resolvePanelParams(def, panelParams);
  return followsLink(def, group) ? applyLinkedSymbol(params, groups[group]) : params;
}

/** Linkable panels keep their ticker in `params.symbol` by convention. */
export function symbolOf(params: unknown): string | undefined {
  if (typeof params !== "object" || params === null) return undefined;
  const symbol = (params as Record<string, unknown>).symbol;
  return typeof symbol === "string" && symbol ? symbol : undefined;
}

/**
 * The params to persist so storage matches the screen, or null when it already does. Only a
 * followed group symbol makes them differ; without the write-back, unlinking (or closing a
 * pop-out back into the dock) would revert to the ticker the panel had before it followed.
 */
export function linkWriteBack(rendered: unknown, stored: unknown): unknown {
  return rendered === stored ? null : rendered;
}

/**
 * The symbol to broadcast after a param change, or null. Only a change of symbol counts, so
 * switching a chart's range doesn't re-announce the ticker to the whole group.
 */
export function symbolToBroadcast(
  follows: boolean,
  current: unknown,
  next: unknown,
): string | null {
  if (!follows) return null;
  const symbol = symbolOf(next);
  return symbol && symbol !== symbolOf(current) ? symbol : null;
}

/**
 * When a panel joins a group nobody has set yet, its ticker becomes the group's; joining a
 * group that already has one makes the panel follow it instead.
 */
export function seedSymbolOnJoin(
  next: LinkGroup | null,
  groups: LinkState,
  params: unknown,
): string | null {
  if (!next || groups[next]) return null;
  return symbolOf(params) ?? null;
}

/** What the group looked like before an optimistic change, to undo it if Rust says no. */
export interface LocalLinkChange {
  group: LinkGroup;
  /** The symbol applied optimistically. */
  symbol: string;
  previous: string | undefined;
  previousSeq: number | undefined;
}

/**
 * Groups after undoing a rejected optimistic change, or `state.groups` itself when the undo
 * would clobber something newer: a sequenced change from Rust (the seq moved) or a later local
 * change in this window (the symbol is no longer the one that was applied).
 */
export function rollbackLocalSymbol(state: LinkSyncState, change: LocalLinkChange): LinkState {
  const { group, symbol, previous, previousSeq } = change;
  if (state.seqs[group] !== previousSeq || state.groups[group] !== symbol) return state.groups;
  if (previous !== undefined) return { ...state.groups, [group]: previous };
  const groups = { ...state.groups };
  delete groups[group];
  return groups;
}

/**
 * Groups after resyncing `group` to Rust's `get_link_state` snapshot. The snapshot has no seq,
 * so the same rule as for sequenced changes is applied by hand: if any sequenced change landed
 * for the group since the snapshot was requested (`seqAtRequest`), it is at least as new and
 * wins. Returns `state.groups` itself when nothing changes.
 */
export function resyncGroup(
  state: LinkSyncState,
  group: LinkGroup,
  snapshot: LinkState,
  seqAtRequest: number | undefined,
): LinkState {
  if (state.seqs[group] !== seqAtRequest) return state.groups;
  const symbol = snapshot[group];
  if (state.groups[group] === symbol) return state.groups;
  if (symbol !== undefined) return { ...state.groups, [group]: symbol };
  const groups = { ...state.groups };
  delete groups[group];
  return groups;
}

async function fetchLinkState(): Promise<LinkState> {
  return parseLinkState(await tauriInvoke<unknown>("get_link_state"));
}

/**
 * Optimistic changes of this window still waiting on Rust, per group. Only the newest one
 * settles the group: an older rejection would otherwise undo to a symbol a newer, still
 * pending change has already replaced. `base` is the group before the first of them, so the
 * fallback rollback goes back to a symbol Rust actually accepted.
 */
const inFlight = new Map<LinkGroup, { token: object; base: LocalLinkChange }>();

/**
 * Applies the change locally first, then asks Rust to broadcast it. Without the local apply
 * the panel would briefly re-render on the group's old symbol (and refetch it) while the
 * command is in flight. Rust's normalized answer replaces it when it arrives. On a rejection
 * the group is resynced from Rust (`get_link_state`), so this window ends up where the others
 * are even after several rejected changes in a row; only if that fails too is the change
 * rolled back locally.
 *
 * Symbols Rust would reject are reported without touching the group at all.
 */
export function broadcastLinkSymbol(
  group: LinkGroup,
  symbol: string,
  onError: (error: HbtError) => void,
  send: (group: LinkGroup, symbol: string) => Promise<unknown> = setLinkSymbol,
  fetchState: () => Promise<LinkState> = fetchLinkState,
): void {
  const check = checkSymbol(symbol);
  if (!check.ok) {
    onError(check.error);
    return;
  }
  const before = useLinkStore.getState();
  const base = inFlight.get(group)?.base ?? {
    group,
    symbol: check.symbol,
    previous: before.groups[group],
    previousSeq: before.seqs[group],
  };
  const change: LocalLinkChange = { ...base, symbol: check.symbol };
  const token = {};
  inFlight.set(group, { token, base });
  const isNewest = () => inFlight.get(group)?.token === token;
  before.applyLocal(group, check.symbol);

  send(group, check.symbol).then(
    () => {
      if (isNewest()) inFlight.delete(group);
    },
    (err: unknown) => {
      onError(toHbtError(err));
      if (!isNewest()) return;
      inFlight.delete(group);
      const seqAtRequest = useLinkStore.getState().seqs[group];
      fetchState().then(
        (snapshot) => {
          // A change sent meanwhile is newer than the snapshot; it settles the group itself.
          if (inFlight.has(group)) return;
          useLinkStore.setState((s) => ({
            groups: resyncGroup(s, group, snapshot, seqAtRequest),
          }));
        },
        () => {
          if (inFlight.has(group)) return;
          useLinkStore.setState((s) => ({ groups: rollbackLocalSymbol(s, change) }));
        },
      );
    },
  );
}

/** Chip handler: seeds an unset group with the panel's ticker, then reports the new group. */
export function changeLinkGroup(
  next: LinkGroup | null,
  params: unknown,
  commit: (group: LinkGroup | null) => void,
  onError: (error: HbtError) => void,
): void {
  const seed = seedSymbolOnJoin(next, useLinkStore.getState().groups, params);
  commit(next);
  if (next && seed) broadcastLinkSymbol(next, seed, onError);
}

export interface LinkedPanelOptions {
  def: AnyPanelDef | undefined;
  panelParams: unknown;
  linkGroup: LinkGroup | null;
  /** Persists the panel's own params (dockview params or the pop-out's Rust state). */
  onPanelParamsChange(panelParams: unknown): void;
  onLinkError(error: HbtError): void;
}

export interface LinkedPanel {
  /** Params to render; undefined only when `def` is. */
  params: unknown;
  onParamsChange(panelParams: unknown): void;
  /** The group's symbol, for the link chip's tooltip. */
  linkedSymbol: string | undefined;
}

export function useLinkedPanel({
  def,
  panelParams,
  linkGroup,
  onPanelParamsChange,
  onLinkError,
}: LinkedPanelOptions): LinkedPanel {
  const follows = followsLink(def, linkGroup);
  const linkedSymbol = useLinkedSymbol(linkGroup);
  // Memoized because parseParams returns a fresh object, and panels key effects on params.
  const stored = useMemo(
    () => (def ? resolvePanelParams(def, panelParams) : panelParams),
    [def, panelParams],
  );
  const params = useMemo(
    () => (follows ? applyLinkedSymbol(stored, linkedSymbol) : stored),
    [follows, stored, linkedSymbol],
  );

  // Write the group's symbol back into the stored params so the saved layout, exports and
  // pop-outs see what is on screen.
  useEffect(() => {
    const writeBack = def ? linkWriteBack(params, stored) : null;
    if (writeBack !== null) onPanelParamsChange(writeBack);
  }, [def, params, stored, onPanelParamsChange]);

  const onParamsChange = useCallback(
    (next: unknown) => {
      const symbol = symbolToBroadcast(follows, params, next);
      if (symbol && linkGroup) {
        // Rejected before persisting too, or the autosaved layout would keep a symbol the
        // group never took.
        const check = checkSymbol(symbol);
        if (!check.ok) {
          onLinkError(check.error);
          return;
        }
        onPanelParamsChange(next);
        broadcastLinkSymbol(linkGroup, check.symbol, onLinkError);
        return;
      }
      onPanelParamsChange(next);
    },
    [onPanelParamsChange, follows, params, linkGroup, onLinkError],
  );

  return { params, onParamsChange, linkedSymbol };
}
