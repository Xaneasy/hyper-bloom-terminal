import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAutosaver,
  createLayoutStore,
  createMemoryLayoutBackend,
  CURRENT_BACKUP_PREFIX,
  flushWithin,
  normalizeLayoutName,
  type LayoutBackend,
} from "../layoutStore";
import type { LayoutFile } from "../layoutSchema";
import { quoteLayout } from "./fixtures";

function withSymbol(symbol: string): LayoutFile {
  const layout = quoteLayout();
  layout.dockview.panels.q1.params = {
    panelId: "quote",
    panelParams: { symbol },
    linkGroup: "red",
  };
  return layout;
}

describe("normalizeLayoutName", () => {
  it("trims and keeps 1-40 characters", () => {
    expect(normalizeLayoutName("  Morning scan  ")).toBe("Morning scan");
    expect(normalizeLayoutName("x".repeat(40))).toBe("x".repeat(40));
    // Surrounding tabs and newlines are whitespace and trim away; only inner ones are refused.
    expect(normalizeLayoutName("\tMorning\n")).toBe("Morning");
  });

  it.each([
    ["empty", "", /can't be empty/],
    ["whitespace only", "   ", /can't be empty/],
    ["41 characters", "x".repeat(41), /40 characters or fewer/],
    ["a tab", "Morning\tscan", /control characters/],
    ["a line break", "Morning\nscan", /control characters/],
    ["a NUL", "a\u0000b", /control characters/],
    ["DEL", "a\u007fb", /control characters/],
    ["a C1 control", "a\u0085b", /control characters/],
  ])("rejects %s", (_label, raw, message) => {
    expect(() => normalizeLayoutName(raw)).toThrow(message);
  });
});

describe("createLayoutStore", () => {
  it("refuses to save a name with a control character, but loads and deletes an old one", async () => {
    const backend = createMemoryLayoutBackend({ "named:Old\tname": quoteLayout() });
    const store = createLayoutStore(backend);
    await expect(store.saveNamed("New\tname", quoteLayout())).rejects.toThrow(/control characters/);
    expect(await backend.keys()).toEqual(["named:Old\tname"]);

    expect(await store.listNamed()).toEqual(["Old\tname"]);
    expect(await store.loadNamed("Old\tname")).toEqual(quoteLayout());
    await store.deleteNamed("Old\tname");
    expect(await store.listNamed()).toEqual([]);
  });

  it("round-trips a named layout", async () => {
    const store = createLayoutStore(createMemoryLayoutBackend());
    await store.saveNamed("Morning", quoteLayout());
    expect(await store.loadNamed("Morning")).toEqual(quoteLayout());
  });

  it("trims names on save and load", async () => {
    const store = createLayoutStore(createMemoryLayoutBackend());
    await store.saveNamed("  Morning  ", quoteLayout());
    expect(await store.listNamed()).toEqual(["Morning"]);
    expect(await store.loadNamed(" Morning ")).toEqual(quoteLayout());
  });

  it("lists named layouts sorted, without the autosave slot", async () => {
    const store = createLayoutStore(createMemoryLayoutBackend());
    await store.saveNamed("Zeta", quoteLayout());
    await store.saveNamed("alpha", quoteLayout());
    await store.saveCurrent(quoteLayout());
    expect(await store.listNamed()).toEqual(["alpha", "Zeta"]);
  });

  it("overwrites a layout saved under the same name", async () => {
    const store = createLayoutStore(createMemoryLayoutBackend());
    await store.saveNamed("Desk", withSymbol("AAPL"));
    await store.saveNamed("Desk", withSymbol("MSFT"));
    expect(await store.listNamed()).toEqual(["Desk"]);
    expect(await store.loadNamed("Desk")).toEqual(withSymbol("MSFT"));
  });

  it("deletes a named layout", async () => {
    const store = createLayoutStore(createMemoryLayoutBackend());
    await store.saveNamed("A", quoteLayout());
    await store.saveNamed("B", quoteLayout());
    await store.deleteNamed("A");
    expect(await store.listNamed()).toEqual(["B"]);
    await expect(store.loadNamed("A")).rejects.toThrow(/No saved layout named "A"/);
  });

  it("throws when deleting or loading a layout that doesn't exist", async () => {
    const store = createLayoutStore(createMemoryLayoutBackend());
    await expect(store.deleteNamed("Ghost")).rejects.toThrow(/No saved layout named "Ghost"/);
    await expect(store.loadNamed("Ghost")).rejects.toThrow(/No saved layout named "Ghost"/);
  });

  it("rejects invalid names on every named operation", async () => {
    const store = createLayoutStore(createMemoryLayoutBackend());
    await expect(store.saveNamed(" ", quoteLayout())).rejects.toThrow(/can't be empty/);
    await expect(store.loadNamed("")).rejects.toThrow(/can't be empty/);
    await expect(store.deleteNamed("x".repeat(41))).rejects.toThrow(/40 characters/);
    expect(await store.listNamed()).toEqual([]);
  });

  it("returns null for a garbage or future-version named layout", async () => {
    const store = createLayoutStore(
      createMemoryLayoutBackend({
        "named:Garbage": "not a layout",
        "named:Future": { ...quoteLayout(), version: 2 },
      }),
    );
    expect(await store.loadNamed("Garbage")).toBeNull();
    expect(await store.loadNamed("Future")).toBeNull();
  });

  it("autosave slot: absent on first run, then round-trips", async () => {
    const store = createLayoutStore(createMemoryLayoutBackend());
    expect(await store.loadCurrent()).toEqual({ status: "absent" });
    await store.saveCurrent(quoteLayout());
    expect(await store.loadCurrent()).toEqual({ status: "ok", layout: quoteLayout() });
  });

  it("backs up an unreadable or newer-version autosave slot before reporting it", async () => {
    const future = { ...quoteLayout(), version: 2 };
    const backend = createMemoryLayoutBackend({ current: future });
    const store = createLayoutStore(backend, { now: () => new Date("2026-11-29T10:00:00Z") });
    const result = await store.loadCurrent();
    expect(result).toEqual({
      status: "unreadable",
      backupKey: "current.unreadable-2026-11-29T10:00:00.000Z",
    });
    expect(await backend.get("current.unreadable-2026-11-29T10:00:00.000Z")).toEqual(future);
    // The backup is not a named layout.
    expect(await store.listNamed()).toEqual([]);
  });

  it("keeps one backup when the same unreadable slot is loaded on every launch", async () => {
    const backend = createMemoryLayoutBackend({ current: "garbage" });
    let t = 0;
    const store = createLayoutStore(backend, { now: () => new Date(t++ * 1000) });
    const first = await store.loadCurrent();
    const second = await store.loadCurrent();
    expect(second).toEqual(first);
    await backend.set("current", "other garbage");
    const third = await store.loadCurrent();
    expect(third).not.toEqual(first);
    const backups = (await backend.keys()).filter((k) => k.startsWith(CURRENT_BACKUP_PREFIX));
    expect(backups).toHaveLength(2);
  });

  it("fails the load rather than risk autosave when the backup can't be written", async () => {
    const memory = createMemoryLayoutBackend({ current: "garbage" });
    const store = createLayoutStore({ ...memory, set: () => Promise.reject("disk full") });
    await expect(store.loadCurrent()).rejects.toThrow(
      "Could not back up the unreadable layout: disk full",
    );
  });

  it("backupCurrent copies the stored slot as-is, and is null when there is none", async () => {
    const backend = createMemoryLayoutBackend();
    const store = createLayoutStore(backend, { now: () => new Date(0) });
    expect(await store.backupCurrent()).toBeNull();
    await store.saveCurrent(quoteLayout());
    const key = await store.backupCurrent();
    expect(key).toBe("current.unreadable-1970-01-01T00:00:00.000Z");
    expect(await backend.get(key as string)).toEqual(quoteLayout());
  });

  it("flushes the backend to disk after every write", async () => {
    const backend = createMemoryLayoutBackend();
    const save = vi.spyOn(backend, "save");
    const store = createLayoutStore(backend);
    await store.saveNamed("A", quoteLayout());
    await store.saveCurrent(quoteLayout());
    await store.deleteNamed("A");
    expect(save).toHaveBeenCalledTimes(3);
  });

  it("reports backend failures with context, including Tauri's string rejections", async () => {
    const failing: LayoutBackend = {
      ...createMemoryLayoutBackend(),
      set: () => Promise.reject("disk full"),
      keys: () => Promise.reject(new Error("store closed")),
    };
    const store = createLayoutStore(failing);
    await expect(store.saveNamed("A", quoteLayout())).rejects.toThrow(
      'Could not save layout "A": disk full',
    );
    await expect(store.saveCurrent(quoteLayout())).rejects.toThrow(
      "Could not autosave the layout: disk full",
    );
    await expect(store.listNamed()).rejects.toThrow("Could not list saved layouts: store closed");
  });
});

describe("createAutosaver", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(delayMs?: number) {
    const saveCurrent = vi.fn<(layout: LayoutFile) => Promise<void>>(() => Promise.resolve());
    const onError = vi.fn();
    const saver = createAutosaver({ saveCurrent }, delayMs, onError);
    return { saveCurrent, onError, saver };
  }

  it("saves once, with the latest layout, after the delay goes quiet", async () => {
    const { saveCurrent, saver } = setup(750);
    saver.schedule(withSymbol("AAPL"));
    await vi.advanceTimersByTimeAsync(500);
    saver.schedule(withSymbol("MSFT"));
    await vi.advanceTimersByTimeAsync(749);
    expect(saveCurrent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(saveCurrent).toHaveBeenCalledTimes(1);
    expect(saveCurrent).toHaveBeenCalledWith(withSymbol("MSFT"));
  });

  it("defaults to a 750 ms delay", async () => {
    const saveCurrent = vi.fn(() => Promise.resolve());
    const saver = createAutosaver({ saveCurrent });
    saver.schedule(quoteLayout());
    await vi.advanceTimersByTimeAsync(749);
    expect(saveCurrent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(saveCurrent).toHaveBeenCalledTimes(1);
  });

  it("flush saves now and doesn't save again when the timer would have fired", async () => {
    const { saveCurrent, saver } = setup(750);
    saver.schedule(quoteLayout());
    await saver.flush();
    expect(saveCurrent).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(saveCurrent).toHaveBeenCalledTimes(1);
  });

  it("flush with nothing queued does nothing", async () => {
    const { saveCurrent, saver } = setup();
    await saver.flush();
    expect(saveCurrent).not.toHaveBeenCalled();
  });

  it("cancel drops the queued layout", async () => {
    const { saveCurrent, saver } = setup(750);
    saver.schedule(quoteLayout());
    saver.cancel();
    await vi.advanceTimersByTimeAsync(2000);
    await saver.flush();
    expect(saveCurrent).not.toHaveBeenCalled();
  });

  it("flush rejects when the save fails", async () => {
    const saver = createAutosaver({ saveCurrent: () => Promise.reject(new Error("disk full")) });
    saver.schedule(quoteLayout());
    await expect(saver.flush()).rejects.toThrow("disk full");
  });

  it("pause holds the latest layout without saving, even on flush; resume saves it", async () => {
    const { saveCurrent, saver } = setup(750);
    saver.pause();
    saver.schedule(withSymbol("AAPL"));
    saver.schedule(withSymbol("MSFT"));
    await saver.flush();
    await vi.advanceTimersByTimeAsync(2000);
    expect(saveCurrent).not.toHaveBeenCalled();
    saver.resume();
    await vi.advanceTimersByTimeAsync(750);
    expect(saveCurrent).toHaveBeenCalledTimes(1);
    expect(saveCurrent).toHaveBeenCalledWith(withSymbol("MSFT"));
  });

  it("pause stops a save that was already counting down", async () => {
    const { saveCurrent, saver } = setup(750);
    saver.schedule(quoteLayout());
    await vi.advanceTimersByTimeAsync(500);
    saver.pause();
    await vi.advanceTimersByTimeAsync(2000);
    expect(saveCurrent).not.toHaveBeenCalled();
  });

  it("resume with nothing queued does nothing", async () => {
    const { saveCurrent, saver } = setup(750);
    saver.pause();
    saver.resume();
    saver.resume();
    await vi.advanceTimersByTimeAsync(2000);
    expect(saveCurrent).not.toHaveBeenCalled();
  });

  it("reports a failed timer save to onError instead of losing it", async () => {
    const onError = vi.fn();
    const saver = createAutosaver({ saveCurrent: () => Promise.reject("disk full") }, 100, onError);
    saver.schedule(quoteLayout());
    await vi.advanceTimersByTimeAsync(100);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(onError.mock.calls[0][0].message).toBe("disk full");
  });

  /** A real layout store whose disk write (`save`) waits until the test releases it. */
  function deferredDisk() {
    const memory = createMemoryLayoutBackend();
    const releases: (() => void)[] = [];
    const backend: LayoutBackend = {
      ...memory,
      save: () => new Promise<void>((resolve) => releases.push(resolve)),
    };
    const release = () => releases.shift()?.();
    return { store: createLayoutStore(backend), memory, releases, release };
  }

  it("flush waits for a timer save that is still writing", async () => {
    const { store, releases, release } = deferredDisk();
    const saver = createAutosaver(store, 100);
    saver.schedule(withSymbol("MSFT"));
    await vi.advanceTimersByTimeAsync(100);
    // `set` has gone through; `save` has not.
    expect(releases).toHaveLength(1);

    let done = false;
    const flushed = saver.flush().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    release();
    await flushed;
    expect(done).toBe(true);
  });

  it("flushWithin at close doesn't report success before the in-flight save lands", async () => {
    const { store, release } = deferredDisk();
    const saver = createAutosaver(store, 100);
    saver.schedule(withSymbol("MSFT"));
    await vi.advanceTimersByTimeAsync(100);

    const result = flushWithin(saver, 1500);
    await vi.advanceTimersByTimeAsync(500);
    release();
    await expect(result).resolves.toBe(true);

    const stuck = deferredDisk();
    const stuckSaver = createAutosaver(stuck.store, 100);
    stuckSaver.schedule(withSymbol("MSFT"));
    await vi.advanceTimersByTimeAsync(100);
    const timedOut = flushWithin(stuckSaver, 1500);
    await vi.advanceTimersByTimeAsync(1500);
    await expect(timedOut).resolves.toBe(false);
  });

  it("runs saves one at a time so the newest layout is written last", async () => {
    const { store, memory, releases, release } = deferredDisk();
    const saver = createAutosaver(store, 100);
    saver.schedule(withSymbol("AAPL"));
    await vi.advanceTimersByTimeAsync(100);
    saver.schedule(withSymbol("MSFT"));
    const flushed = saver.flush();
    await vi.advanceTimersByTimeAsync(0);
    // The second save hasn't started its write while the first is still on disk.
    expect(releases).toHaveLength(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(releases).toHaveLength(1);
    release();
    await flushed;
    expect(await memory.get("current")).toEqual(withSymbol("MSFT"));
  });

  it("flush rejects when the in-flight save it waits on fails", async () => {
    let fail: (e: Error) => void = () => {};
    const onError = vi.fn();
    const saver = createAutosaver(
      { saveCurrent: () => new Promise<void>((_, reject) => (fail = reject)) },
      100,
      onError,
    );
    saver.schedule(quoteLayout());
    await vi.advanceTimersByTimeAsync(100);
    const flushed = saver.flush();
    fail(new Error("disk full"));
    await expect(flushed).rejects.toThrow("disk full");
    await vi.advanceTimersByTimeAsync(0);
    // The timer's own save still reports it too; it has no other caller.
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe("flushWithin", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves true when the flush finishes in time", async () => {
    await expect(flushWithin({ flush: () => Promise.resolve() }, 1500)).resolves.toBe(true);
  });

  it("gives up after the timeout so a hung save can't block closing", async () => {
    const result = flushWithin({ flush: () => new Promise<void>(() => {}) }, 1500);
    await vi.advanceTimersByTimeAsync(1500);
    await expect(result).resolves.toBe(false);
  });

  it("passes on a save that fails in time", async () => {
    const result = flushWithin({ flush: () => Promise.reject(new Error("disk full")) }, 1500);
    await expect(result).rejects.toThrow("disk full");
  });
});
