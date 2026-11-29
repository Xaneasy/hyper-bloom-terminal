import { LazyStore } from "@tauri-apps/plugin-store";
import type { LayoutBackend } from "./layoutStore";

export const LAYOUTS_FILE = "layouts.json";

/**
 * plugin-store backend (file in the app data dir). Kept out of layoutStore.ts so tests never
 * import the Tauri bridge. Auto-save is off: the layout store calls save() itself, so a failed
 * write rejects to the caller instead of failing silently in a background timer.
 */
export function createTauriLayoutBackend(path: string = LAYOUTS_FILE): LayoutBackend {
  const store = new LazyStore(path, { autoSave: false });
  return {
    get: (key) => store.get<unknown>(key),
    set: (key, value) => store.set(key, value),
    delete: (key) => store.delete(key),
    keys: () => store.keys(),
    save: () => store.save(),
  };
}
