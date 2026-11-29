import { describe, expect, it } from "vitest";
import { executeTarget, pickGroup, type HostPanel, type PaletteHost } from "../execute";

// Test input: just the registry fields executeTarget reads.
const DEFS = [
  { id: "quote", linkable: true, defaultParams: { symbol: "SPY" } },
  { id: "chart", linkable: true, defaultParams: { symbol: "SPY", range: "1y" } },
  { id: "settings", linkable: false, defaultParams: {} },
];
const registry = {
  get: (id: string) => DEFS.find((d) => d.id === id) as never,
  list: () => DEFS as never,
};

function fakeHost(open: HostPanel[] = []) {
  const calls: unknown[][] = [];
  const host: PaletteHost = {
    panels: () => open,
    openPanel: (...a) => void calls.push(["open", ...a]),
    setGroupSymbol: (...a) => void calls.push(["set", ...a]),
  };
  return { host, calls };
}

describe("pickGroup", () => {
  it("defaults to red", () => expect(pickGroup([])).toBe("red"));
  it("prefers the group of an open panel of the same kind", () => {
    const open: HostPanel[] = [
      { panelId: "quote", linkGroup: "red" },
      { panelId: "quote", linkGroup: "red" },
      { panelId: "chart", linkGroup: "blue" },
    ];
    expect(pickGroup(open, "chart")).toBe("blue");
  });
  it("else takes the most shared group", () => {
    const open: HostPanel[] = [
      { panelId: "quote", linkGroup: "green" },
      { panelId: "chart", linkGroup: "green" },
      { panelId: "quote", linkGroup: "blue" },
      { panelId: "quote", linkGroup: null },
    ];
    expect(pickGroup(open, "watchlist")).toBe("green");
  });
});

describe("executeTarget", () => {
  it("opens a linkable panel in the default group with the symbol set on the group", () => {
    const { host, calls } = fakeHost();
    executeTarget({ kind: "open_panel", panelId: "chart", symbol: "AAPL" }, host, registry);
    expect(calls).toEqual([
      ["set", "red", "AAPL"],
      ["open", "chart", { symbol: "AAPL", range: "1y" }, "red"],
    ]);
  });

  it("reuses a panel already following the group (only the ticker changes)", () => {
    const { host, calls } = fakeHost([{ panelId: "chart", linkGroup: "blue" }]);
    executeTarget({ kind: "open_panel", panelId: "chart", symbol: "MSFT" }, host, registry);
    expect(calls).toEqual([["set", "blue", "MSFT"]]);
  });

  it("opens on the group's ticker when no symbol is given", () => {
    const { host, calls } = fakeHost([{ panelId: "quote", linkGroup: "green" }]);
    executeTarget({ kind: "open_panel", panelId: "chart", symbol: null }, host, registry);
    expect(calls).toEqual([["open", "chart", { symbol: "SPY", range: "1y" }, "green"]]);
  });

  it("opens a non-linkable panel once, unlinked", () => {
    const first = fakeHost();
    executeTarget({ kind: "open_panel", panelId: "settings", symbol: null }, first.host, registry);
    expect(first.calls).toEqual([["open", "settings", {}, null]]);
    const again = fakeHost([{ panelId: "settings", linkGroup: null }]);
    executeTarget({ kind: "open_panel", panelId: "settings", symbol: null }, again.host, registry);
    expect(again.calls).toEqual([]);
  });

  it("set_symbol only sets when a linkable panel already follows the group", () => {
    const { host, calls } = fakeHost([{ panelId: "chart", linkGroup: "red" }]);
    executeTarget({ kind: "set_symbol", symbol: "AAPL" }, host, registry);
    expect(calls).toEqual([["set", "red", "AAPL"]]);
  });

  it("set_symbol with nothing following opens the first linkable panel on it", () => {
    const { host, calls } = fakeHost([{ panelId: "settings", linkGroup: null }]);
    executeTarget({ kind: "set_symbol", symbol: "AAPL" }, host, registry);
    expect(calls).toEqual([
      ["set", "red", "AAPL"],
      ["open", "quote", { symbol: "AAPL" }, "red"],
    ]);
  });

  it("throws for a panel that is no longer registered, touching nothing", () => {
    const { host, calls } = fakeHost();
    expect(() =>
      executeTarget({ kind: "open_panel", panelId: "gone", symbol: "AAPL" }, host, registry),
    ).toThrow(/not available/);
    expect(calls).toEqual([]);
  });
});
