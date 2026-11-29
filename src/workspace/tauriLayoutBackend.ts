import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import type { InvokeFn } from "../lib/ipc";
import type { LayoutBackend } from "./layoutStore";

/** The file Rust keeps layouts in (commands::layout::LAYOUTS_FILE), inside the app data dir. */
export const LAYOUTS_FILE = "layouts.json";

/** `layout_get` result: null when the key is missing, so a stored null stays distinguishable. */
type StoredLayout = { value: unknown } | null;

/**
 * Layouts through Rust's `layout_*` commands. The webview has no store-plugin permission, since
 * that would let it read and write any path; Rust owns the file name. Kept out of layoutStore.ts
 * so tests never import the Tauri bridge.
 */
export function createTauriLayoutBackend(
  invoke: InvokeFn = (cmd, args) => tauriInvoke(cmd, args),
): LayoutBackend {
  return {
    async get(key) {
      const stored = await invoke<StoredLayout>("layout_get", { key });
      return stored === null ? undefined : stored.value;
    },
    set: (key, value) => invoke<void>("layout_set", { key, value }),
    delete: (key) => invoke<boolean>("layout_delete", { key }),
    keys: () => invoke<string[]>("layout_keys"),
    // Rust writes the file on every set and on a delete that removed something, and rejects
    // the mutation if that write fails, so there is nothing left to save here.
    save: () => Promise.resolve(),
  };
}
