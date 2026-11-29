// Recent palette targets, kept in localStorage behind a tiny storage interface so the logic is
// testable without a DOM.

import { actionKey, type PaletteTarget } from "./parse";

export const RECENTS_KEY = "hbt.palette.recents";
export const MAX_RECENTS = 8;

export interface RecentsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function isTarget(x: unknown): x is PaletteTarget {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  if (o.kind === "set_symbol") return typeof o.symbol === "string" && o.symbol !== "";
  if (o.kind === "open_panel") {
    return (
      typeof o.panelId === "string" &&
      o.panelId !== "" &&
      (o.symbol === null || (typeof o.symbol === "string" && o.symbol !== ""))
    );
  }
  return false;
}

/** Keeps only well-formed entries (stored data is untrusted), capped, without duplicates. */
export function parseRecents(raw: unknown): PaletteTarget[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: PaletteTarget[] = [];
  for (const item of raw) {
    if (!isTarget(item)) continue;
    const target: PaletteTarget =
      item.kind === "set_symbol"
        ? { kind: "set_symbol", symbol: item.symbol }
        : { kind: "open_panel", panelId: item.panelId, symbol: item.symbol };
    const key = actionKey(target);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(target);
    if (out.length === MAX_RECENTS) break;
  }
  return out;
}

/** Puts `target` first, dropping its earlier occurrence and anything past the cap. */
export function addRecent(
  recents: readonly PaletteTarget[],
  target: PaletteTarget,
): PaletteTarget[] {
  const key = actionKey(target);
  return [target, ...recents.filter((r) => actionKey(r) !== key)].slice(0, MAX_RECENTS);
}

/** Unreadable or corrupt storage is the same as no history. */
export function loadRecents(storage: Pick<RecentsStorage, "getItem">): PaletteTarget[] {
  let text: string | null;
  try {
    text = storage.getItem(RECENTS_KEY);
    return text === null ? [] : parseRecents(JSON.parse(text));
  } catch {
    return [];
  }
}

/** Throws if the storage refuses (quota, privacy mode); the caller decides how to report it. */
export function saveRecents(storage: Pick<RecentsStorage, "setItem">, recents: PaletteTarget[]) {
  storage.setItem(RECENTS_KEY, JSON.stringify(recents));
}
