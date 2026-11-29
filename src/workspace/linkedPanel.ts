// Link-group behaviour for one panel instance, shared by the docked WorkspacePanel and the
// pop-out window so both follow (and drive) a group the same way.

import { useCallback, useEffect, useMemo } from "react";
import { toHbtError } from "../lib/ipc";
import type { HbtError } from "../lib/types";
import type { AnyPanelDef } from "../panels";
import {
  applyLinkedSymbol,
  setLinkSymbol,
  useLinkedSymbol,
  useLinkStore,
  type LinkGroup,
  type LinkState,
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

/**
 * Applies the change locally first, then asks Rust to broadcast it. Without the local apply
 * the panel would briefly re-render on the group's old symbol (and refetch it) while the
 * command is in flight. Rust's normalized answer replaces it when it arrives.
 */
export function broadcastLinkSymbol(
  group: LinkGroup,
  symbol: string,
  onError: (error: HbtError) => void,
): void {
  useLinkStore.getState().applyLocal(group, symbol);
  setLinkSymbol(group, symbol).catch((err: unknown) => onError(toHbtError(err)));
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
      onPanelParamsChange(next);
      const symbol = symbolToBroadcast(follows, params, next);
      if (symbol && linkGroup) broadcastLinkSymbol(linkGroup, symbol, onLinkError);
    },
    [onPanelParamsChange, follows, params, linkGroup, onLinkError],
  );

  return { params, onParamsChange, linkedSymbol };
}
