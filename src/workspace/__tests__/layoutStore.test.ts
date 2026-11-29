import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAutosaver,
  createLayoutStore,
  createMemoryLayoutBackend,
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
  });

  it.each([
    ["empty", "", /can't be empty/],
    ["whitespace only", "   ", /can't be empty/],
    ["41 characters", "x".repeat(41), /40 characters or fewer/],
  ])("rejects %s", (_label, raw, message) => {
    expect(() => normalizeLayoutName(raw)).toThrow(message);
  });
});

describe("createLayoutStore", () => {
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

  it("autosave slot: null on first run, round-trips, null when garbage", async () => {
    const backend = createMemoryLayoutBackend();
    const store = createLayoutStore(backend);
    expect(await store.loadCurrent()).toBeNull();
    await store.saveCurrent(quoteLayout());
    expect(await store.loadCurrent()).toEqual(quoteLayout());
    await backend.set("current", { version: 1, dockview: null });
    expect(await store.loadCurrent()).toBeNull();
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

  it("reports a failed timer save to onError instead of losing it", async () => {
    const onError = vi.fn();
    const saver = createAutosaver({ saveCurrent: () => Promise.reject("disk full") }, 100, onError);
    saver.schedule(quoteLayout());
    await vi.advanceTimersByTimeAsync(100);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(onError.mock.calls[0][0].message).toBe("disk full");
  });
});
