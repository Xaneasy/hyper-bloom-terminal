import { errorWithCause } from "./errors";
import { migrateLayout, type LayoutFile } from "./layoutSchema";

/** Key-value persistence the layout store sits on: Rust `layout_*` commands in the app, a Map in tests. */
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
/** Copies of an autosave slot we could not use, kept before autosave may overwrite it. */
export const CURRENT_BACKUP_PREFIX = "current.unreadable-";

/**
 * Trims and checks the name of a layout to load or delete. Laxer than normalizeLayoutName:
 * older builds saved names with control characters, and those must stay loadable and deletable.
 */
function existingLayoutName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new Error("Layout name can't be empty.");
  if (name.length > MAX_LAYOUT_NAME_LENGTH) {
    throw new Error(`Layout name must be ${MAX_LAYOUT_NAME_LENGTH} characters or fewer.`);
  }
  return name;
}

/** Trims and checks a user-entered layout name; throws with a message fit for the UI. */
export function normalizeLayoutName(raw: string): string {
  const name = existingLayoutName(raw);
  // Same set Rust's char::is_control rejects in layout keys (Unicode Cc), checked here so the
  // user gets this message instead of a raw invalid_request.
  if (/\p{Cc}/u.test(name)) {
    throw new Error("Layout name can't contain tabs, line breaks or other control characters.");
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
  /**
   * The autosave slot. An unreadable value (garbage, or from a newer app version) is copied to
   * a backup key first, so the next autosave can't destroy it. Throws if the read or the
   * backup fails; the caller must then not autosave.
   */
  loadCurrent(): Promise<CurrentLayout>;
  saveCurrent(layout: LayoutFile): Promise<void>;
  /**
   * Copies the autosave slot as stored to a backup key, e.g. when it parsed but could not be
   * applied. Resolves to the backup key, or null when the slot is empty.
   */
  backupCurrent(): Promise<string | null>;
}

export type CurrentLayout =
  | { status: "absent" }
  | { status: "ok"; layout: LayoutFile }
  | { status: "unreadable"; backupKey: string };

export interface LayoutStoreOptions {
  /** Clock for backup key timestamps; injectable for tests. */
  now?: () => Date;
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

export function createLayoutStore(
  backend: LayoutBackend,
  { now = () => new Date() }: LayoutStoreOptions = {},
): LayoutStore {
  const write = async (key: string, value: unknown) => {
    await backend.set(key, value);
    await backend.save();
  };

  const backup = (raw: unknown) =>
    attempt("back up the unreadable layout", async () => {
      // The same bad value is seen on every launch until autosave replaces it; keep one copy.
      const same = JSON.stringify(raw);
      for (const key of await backend.keys()) {
        if (
          key.startsWith(CURRENT_BACKUP_PREFIX) &&
          JSON.stringify(await backend.get(key)) === same
        ) {
          return key;
        }
      }
      const key = CURRENT_BACKUP_PREFIX + now().toISOString();
      await write(key, raw);
      return key;
    });

  const readCurrent = () => attempt("load the last layout", () => backend.get(CURRENT_KEY));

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
      const name = existingLayoutName(rawName);
      const raw = await attempt(`load layout "${name}"`, () => backend.get(NAMED_PREFIX + name));
      if (raw === undefined) throw new Error(`No saved layout named "${name}".`);
      return migrateLayout(raw);
    },

    async deleteNamed(rawName) {
      const name = existingLayoutName(rawName);
      const existed = await attempt(`delete layout "${name}"`, async () => {
        const found = await backend.delete(NAMED_PREFIX + name);
        if (found) await backend.save();
        return found;
      });
      if (!existed) throw new Error(`No saved layout named "${name}".`);
    },

    async loadCurrent() {
      const raw = await readCurrent();
      if (raw === undefined) return { status: "absent" };
      const layout = migrateLayout(raw);
      if (layout) return { status: "ok", layout };
      return { status: "unreadable", backupKey: await backup(raw) };
    },

    saveCurrent: (layout) => attempt("autosave the layout", () => write(CURRENT_KEY, layout)),

    async backupCurrent() {
      const raw = await readCurrent();
      return raw === undefined ? null : backup(raw);
    },
  };
}

export interface Autosaver {
  /** Queues a save; each call restarts the delay so a drag saves once, at the end. */
  schedule(layout: LayoutFile): void;
  /**
   * Saves the queued layout now (e.g. before the window closes) and waits for any save already
   * in flight. Rejects if the save it waits on fails. Does nothing while paused.
   */
  flush(): Promise<void>;
  /** Drops the queued layout without saving. */
  cancel(): void;
  /**
   * Stops saving (the slot must not be overwritten yet) but keeps the latest layout queued, so
   * resume() can save it. Pausing for good is how autosave is switched off.
   */
  pause(): void;
  resume(): void;
}

export function createAutosaver(
  store: Pick<LayoutStore, "saveCurrent">,
  delayMs = 750,
  // A timer-driven save has no caller to throw to, so failures go here instead.
  onError: (error: Error) => void = (error) => console.error("Layout autosave failed:", error),
): Autosaver {
  let pending: LayoutFile | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let paused = false;
  // The latest save started. `pending` is cleared when a save starts, so without this a flush
  // during a timer save would find nothing to do and resolve before the layout hit disk.
  let inFlight: Promise<void> | null = null;

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const startSave = (layout: LayoutFile, previous: Promise<void> | null): Promise<void> => {
    const save = (async () => {
      // One save at a time, so an older layout can never land after a newer one. The previous
      // save's failure was already delivered to whoever started or awaited it.
      if (previous) await previous.catch(() => undefined);
      await store.saveCurrent(layout);
    })();
    const settle = () => {
      if (inFlight === save) inFlight = null;
    };
    void save.then(settle, settle);
    return save;
  };

  const flush = async () => {
    if (paused) return;
    clearTimer();
    const layout = pending;
    pending = null;
    if (layout) inFlight = startSave(layout, inFlight);
    if (inFlight) await inFlight;
  };

  const startTimer = () => {
    clearTimer();
    timer = setTimeout(() => {
      flush().catch((e: unknown) => onError(e instanceof Error ? e : new Error(String(e))));
    }, delayMs);
  };

  return {
    schedule(layout) {
      pending = layout;
      if (!paused) startTimer();
    },
    flush,
    cancel() {
      clearTimer();
      pending = null;
    },
    pause() {
      paused = true;
      clearTimer();
    },
    resume() {
      if (!paused) return;
      paused = false;
      if (pending) startTimer();
    },
  };
}

/**
 * Flushes, but gives up waiting after `timeoutMs` so a stuck save can never stop the window
 * from closing. Resolves true if the flush finished in time; rejects if it failed in time.
 */
export function flushWithin(saver: Pick<Autosaver, "flush">, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    saver.flush().then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
