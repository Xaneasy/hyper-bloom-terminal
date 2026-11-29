import { describe, expect, it } from "vitest";
import { isPaletteHotkey } from "../CommandPalette";
import type { PaletteTarget } from "../parse";
import {
  addRecent,
  loadRecents,
  MAX_RECENTS,
  parseRecents,
  RECENTS_KEY,
  saveRecents,
} from "../recents";

const chart = (symbol: string | null): PaletteTarget => ({
  kind: "open_panel",
  panelId: "chart",
  symbol,
});

function memory(initial?: string) {
  const data = new Map<string, string>();
  if (initial !== undefined) data.set(RECENTS_KEY, initial);
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}

describe("addRecent", () => {
  it("puts the newest first and moves repeats up instead of duplicating", () => {
    let r: PaletteTarget[] = [];
    r = addRecent(r, chart("AAPL"));
    r = addRecent(r, chart("MSFT"));
    r = addRecent(r, chart("AAPL"));
    expect(r).toEqual([chart("AAPL"), chart("MSFT")]);
  });

  it("caps the list", () => {
    let r: PaletteTarget[] = [];
    for (let i = 0; i < 20; i++) r = addRecent(r, { kind: "set_symbol", symbol: `T${i}` });
    expect(r).toHaveLength(MAX_RECENTS);
    expect(r[0]).toEqual({ kind: "set_symbol", symbol: "T19" });
  });
});

describe("load/save", () => {
  it("round-trips", () => {
    const s = memory();
    const list = [chart("AAPL"), { kind: "set_symbol", symbol: "MSFT" } as const, chart(null)];
    saveRecents(s, list);
    expect(loadRecents(s)).toEqual(list);
  });

  it("treats missing, corrupt or throwing storage as empty", () => {
    expect(loadRecents(memory())).toEqual([]);
    expect(loadRecents(memory("{not json"))).toEqual([]);
    expect(loadRecents(memory('{"a":1}'))).toEqual([]);
    expect(
      loadRecents({
        getItem: () => {
          throw new Error("denied");
        },
      }),
    ).toEqual([]);
  });

  it("drops malformed and duplicate entries and extra fields", () => {
    const raw = [
      chart("AAPL"),
      chart("AAPL"),
      { kind: "open_panel", panelId: "", symbol: null },
      { kind: "open_panel", panelId: "chart", symbol: 5 },
      { kind: "set_symbol", symbol: "" },
      { kind: "other" },
      null,
      "x",
      { kind: "set_symbol", symbol: "MSFT", extra: true },
    ];
    expect(parseRecents(raw)).toEqual([chart("AAPL"), { kind: "set_symbol", symbol: "MSFT" }]);
  });

  it("lets a failing save surface", () => {
    expect(() =>
      saveRecents(
        {
          setItem: () => {
            throw new Error("quota");
          },
        },
        [],
      ),
    ).toThrow("quota");
  });
});

describe("isPaletteHotkey", () => {
  const key = (o: Partial<KeyboardEvent>) =>
    isPaletteHotkey({ key: "k", metaKey: false, ctrlKey: false, altKey: false, ...o });
  it("accepts Cmd+K and Ctrl+K", () => {
    expect(key({ metaKey: true })).toBe(true);
    expect(key({ ctrlKey: true, key: "K" })).toBe(true);
  });
  it("rejects bare K, other keys and Alt combos", () => {
    expect(key({})).toBe(false);
    expect(key({ metaKey: true, key: "j" })).toBe(false);
    expect(key({ metaKey: true, altKey: true })).toBe(false);
  });
});
