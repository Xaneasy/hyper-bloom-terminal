import { describe, expect, it, vi } from "vitest";
import type { InvokeFn } from "../../lib/ipc";
import { createLayoutStore } from "../layoutStore";
import { createTauriLayoutBackend } from "../tauriLayoutBackend";
import { quoteLayout } from "./fixtures";

/** Mimics commands::layout: a key-value map with the same result shapes. */
function fakeRust(initial: Record<string, unknown> = {}) {
  const data = new Map(Object.entries(initial));
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    const key = args?.key as string;
    switch (cmd) {
      case "layout_get":
        return data.has(key) ? { value: data.get(key) } : null;
      case "layout_set":
        data.set(key, args?.value);
        return undefined;
      case "layout_delete":
        return data.delete(key);
      case "layout_keys":
        return [...data.keys()];
      default:
        throw new Error(`unexpected command ${cmd}`);
    }
  });
  return { data, invoke, backend: createTauriLayoutBackend(invoke as unknown as InvokeFn) };
}

describe("createTauriLayoutBackend", () => {
  it("maps a missing key to undefined but keeps a stored null", async () => {
    const { backend } = fakeRust({ "named:Null": null });
    await expect(backend.get("current")).resolves.toBeUndefined();
    await expect(backend.get("named:Null")).resolves.toBeNull();
  });

  it("calls only the layout commands, never the store plugin", async () => {
    const { backend, invoke } = fakeRust();
    await backend.set("current", { a: 1 });
    await backend.get("current");
    await backend.delete("current");
    await backend.keys();
    await backend.save();
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      "layout_set",
      "layout_get",
      "layout_delete",
      "layout_keys",
    ]);
  });

  it("round-trips named layouts through the layout store", async () => {
    const { backend, data } = fakeRust();
    const store = createLayoutStore(backend);
    await store.saveNamed("Morning", quoteLayout());
    expect(data.get("named:Morning")).toEqual(quoteLayout());
    await expect(store.listNamed()).resolves.toEqual(["Morning"]);
    await expect(store.loadNamed("Morning")).resolves.toEqual(quoteLayout());
    await store.deleteNamed("Morning");
    await expect(store.listNamed()).resolves.toEqual([]);
  });

  it("passes a rejected write through to the caller", async () => {
    const { backend, invoke } = fakeRust();
    const failure = { kind: "internal", message: "could not write", retryable: false };
    invoke.mockRejectedValueOnce(failure);
    const store = createLayoutStore(backend);
    await expect(store.saveCurrent(quoteLayout())).rejects.toThrow("Could not autosave the layout");
  });
});
