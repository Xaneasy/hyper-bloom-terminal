import type { ReactNode } from "react";

export interface PortalEntry {
  key: string;
  /** The DOM node dockview owns; React renders `node` into it via createPortal. */
  element: HTMLElement;
  node: ReactNode;
}

/**
 * Dockview creates panel and header DOM nodes imperatively. Rendering them as portals of one
 * React tree (instead of a createRoot per panel) keeps context such as capabilities flowing
 * into every panel. Snapshots are immutable so useSyncExternalStore can compare by reference.
 */
export interface PortalStore {
  set(entry: PortalEntry): void;
  remove(key: string): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): readonly PortalEntry[];
}

export function createPortalStore(): PortalStore {
  const entries = new Map<string, PortalEntry>();
  const listeners = new Set<() => void>();
  let snapshot: readonly PortalEntry[] = [];

  const publish = () => {
    snapshot = [...entries.values()];
    for (const listener of listeners) listener();
  };

  return {
    set(entry) {
      entries.set(entry.key, entry);
      publish();
    },
    remove(key) {
      if (entries.delete(key)) publish();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot() {
      return snapshot;
    },
  };
}

let nextKey = 0;

/** Unique per renderer instance: dockview can recreate a panel's renderer under the same id. */
export function nextPortalKey(prefix: string): string {
  nextKey += 1;
  return `${prefix}:${nextKey}`;
}
