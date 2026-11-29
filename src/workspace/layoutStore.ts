import { errorWithCause } from "./errors";
import { migrateLayout, type LayoutFile } from "./layoutSchema";

/** Key-value persistence the layout store sits on: plugin-store in the app, a Map in tests. */
export interface LayoutBackend {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  /** Resolves true if the key existed. */
  delete(key: string): Promise<boolean>;
  keys(): Promise<string[]>;
  /** Writes pending changes to disk. */
  save(): Promise<void>;
}

/** In-memory backend. Values round-trip through JSON, like the real store, so tests catch non-serializable state. */
export function createMemoryLayoutBackend(initial: Record<string, unknown> = {}): LayoutBackend {
  const data = new Map<string, string>();
  for (const [k, v] of Object.entries(initial)) data.set(k, JSON.stringify(v));
  return {
    async get(key) {
      const raw = data.get(key);
      return raw === undefined ? undefined : JSON.parse(raw);
    },
    async set(key, value) {
      data.set(key, JSON.stringify(value));
    },
    async delete(key) {
      return data.delete(key);
    },
    async keys() {
      return [...data.keys()];
    },
    async save() {},
  };
}

export const MAX_LAYOUT_NAME_LENGTH = 40;

const CURRENT_KEY = "current";
const NAMED_PREFIX = "named:";

/** Trims and checks a user-entered layout name; throws with a message fit for the UI. */
export function normalizeLayoutName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new Error("Layout name can't be empty.");
  if (name.length > MAX_LAYOUT_NAME_LENGTH) {
    throw new Error(`Layout name must be ${MAX_LAYOUT_NAME_LENGTH} characters or fewer.`);
  }
  return name;
}

export interface LayoutStore {
  /** Named layouts, sorted by name. */
  listNamed(): Promise<string[]>;
  saveNamed(name: string, layout: LayoutFile): Promise<void>;
  /** Null when the stored value is unreadable or from an unsupported version. Throws if missing. */
  loadNamed(name: string): Promise<LayoutFile | null>;
  deleteNamed(name: string): Promise<void>;
  /** The autosave slot. Null on first run or when the stored value is unreadable. */
  loadCurrent(): Promise<LayoutFile | null>;
  saveCurrent(layout: LayoutFile): Promise<void>;
}

function reason(e: unknown): string {
  // Tauri invoke rejects with plain strings, so don't assume an Error.
  return e instanceof Error ? e.message : String(e);
}

async function attempt<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    throw errorWithCause(`Could not ${what}: ${reason(e)}`, e);
  }
}

export function createLayoutStore(backend: LayoutBackend): LayoutStore {
  const write = async (key: string, value: unknown) => {
    await backend.set(key, value);
    await backend.save();
  };

  return {
    listNamed: () =>
      attempt("list saved layouts", async () =>
        (await backend.keys())
          .filter((k) => k.startsWith(NAMED_PREFIX))
          .map((k) => k.slice(NAMED_PREFIX.length))
          .sort((a, b) => a.localeCompare(b)),
      ),

    async saveNamed(rawName, layout) {
      const name = normalizeLayoutName(rawName);
      await attempt(`save layout "${name}"`, () => write(NAMED_PREFIX + name, layout));
    },

    async loadNamed(rawName) {
      const name = normalizeLayoutName(rawName);
      const raw = await attempt(`load layout "${name}"`, () => backend.get(NAMED_PREFIX + name));
      if (raw === undefined) throw new Error(`No saved layout named "${name}".`);
      return migrateLayout(raw);
    },

    async deleteNamed(rawName) {
      const name = normalizeLayoutName(rawName);
      const existed = await attempt(`delete layout "${name}"`, async () => {
        const found = await backend.delete(NAMED_PREFIX + name);
        if (found) await backend.save();
        return found;
      });
      if (!existed) throw new Error(`No saved layout named "${name}".`);
    },

    async loadCurrent() {
      const raw = await attempt("load the last layout", () => backend.get(CURRENT_KEY));
      return raw === undefined ? null : migrateLayout(raw);
    },

    saveCurrent: (layout) => attempt("autosave the layout", () => write(CURRENT_KEY, layout)),
  };
}

export interface Autosaver {
  /** Queues a save; each call restarts the delay so a drag saves once, at the end. */
  schedule(layout: LayoutFile): void;
  /** Saves the queued layout now (e.g. before the window closes). Rejects if the save fails. */
  flush(): Promise<void>;
  /** Drops the queued layout without saving. */
  cancel(): void;
}

export function createAutosaver(
  store: Pick<LayoutStore, "saveCurrent">,
  delayMs = 750,
  // A timer-driven save has no caller to throw to, so failures go here instead.
  onError: (error: Error) => void = (error) => console.error("Layout autosave failed:", error),
): Autosaver {
  let pending: LayoutFile | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const flush = async () => {
    clearTimer();
    const layout = pending;
    pending = null;
    if (layout) await store.saveCurrent(layout);
  };

  return {
    schedule(layout) {
      pending = layout;
      clearTimer();
      timer = setTimeout(() => {
        flush().catch((e: unknown) => onError(e instanceof Error ? e : new Error(String(e))));
      }, delayMs);
    },
    flush,
    cancel() {
      clearTimer();
      pending = null;
    },
  };
}
