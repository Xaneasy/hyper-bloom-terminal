import { describe, expect, it } from "vitest";
import { panels } from "../../panels";
import { chartRequest, isValidCombo, type ChartParams } from "../../panels/chart";
import { applyLinkedSymbol } from "../../state/linkStore";
import { migrateLayout } from "../layoutSchema";
import {
  effectivePanelParams,
  linkWriteBack,
  resolvePanelParams,
  seedSymbolOnJoin,
  symbolOf,
  symbolToBroadcast,
} from "../linkedPanel";
import { quoteLayout } from "./fixtures";

const chart = panels.get("chart")!;
const quote = panels.get("quote")!;
const bare = { linkable: true, defaultParams: { symbol: "DEFAULT" } };

describe("resolvePanelParams", () => {
  it("runs stored params through the panel's validator", () => {
    expect(resolvePanelParams(quote, { symbol: 3 })).toEqual({ symbol: "AAPL" });
    expect(resolvePanelParams(quote, null)).toEqual({ symbol: "AAPL" });
  });

  it("falls back to defaults for a panel without a validator only when nothing is stored", () => {
    expect(resolvePanelParams(bare, undefined)).toEqual({ symbol: "DEFAULT" });
    expect(resolvePanelParams(bare, { symbol: "X" })).toEqual({ symbol: "X" });
  });
});

describe("a bad stored layout", () => {
  // Real shape of the M2 review crash: a chart saved with only a symbol.
  function layoutWithChart(panelParams: unknown) {
    const file = JSON.parse(JSON.stringify(quoteLayout()));
    file.dockview.panels.q1.params = { panelId: "chart", panelParams, linkGroup: "red" };
    file.popouts = [{ instanceId: "p1", panelId: "chart", panelParams: null, linkGroup: null }];
    return file as unknown;
  }

  it.each<[string, unknown]>([
    ["symbol only", { symbol: "AAPL" }],
    ["wrong types", { symbol: 1, range: [], interval: {}, indicators: [{ kind: "sma" }] }],
    ["a bad combo", { symbol: "AAPL", range: "max", interval: "1m", indicators: [] }],
    ["a string", "garbage"],
  ])("still loads, and %s resolves to renderable params", (_, panelParams) => {
    const layout = migrateLayout(layoutWithChart(panelParams));
    expect(layout).not.toBeNull();
    const stored = layout!.dockview.panels.q1.params as { panelParams: unknown };
    for (const raw of [stored.panelParams, layout!.popouts[0].panelParams]) {
      const params = effectivePanelParams(chart, raw, "red", { red: "MSFT" }) as ChartParams;
      expect(isValidCombo(params.range, params.interval)).toBe(true);
      expect(Array.isArray(params.indicators)).toBe(true);
      expect(chartRequest(params)?.symbol).toBe("MSFT");
    }
  });
});

describe("effectivePanelParams", () => {
  it("applies the group's symbol only to a linked, linkable panel", () => {
    expect(effectivePanelParams(quote, { symbol: "SPY" }, "red", { red: "MSFT" })).toEqual({
      symbol: "MSFT",
    });
    expect(effectivePanelParams(quote, { symbol: "SPY" }, null, { red: "MSFT" })).toEqual({
      symbol: "SPY",
    });
    const unlinkable = { ...bare, linkable: false };
    expect(effectivePanelParams(unlinkable, { symbol: "SPY" }, "red", { red: "MSFT" })).toEqual({
      symbol: "SPY",
    });
  });
});

describe("linkWriteBack", () => {
  it("writes back when the rendered params carry a different (linked) symbol", () => {
    const stored = { symbol: "SPY" };
    const rendered = { symbol: "MSFT" };
    expect(linkWriteBack(rendered, stored)).toBe(rendered);
  });

  it("does nothing once storage matches the screen", () => {
    const stored = { symbol: "SPY" };
    expect(linkWriteBack(stored, stored)).toBeNull();
  });

  it("settles after one write-back for a validated panel", () => {
    // What the hook does: resolve, apply the group symbol, write back, resolve again.
    let panelParams: unknown = { symbol: "SPY" };
    let writes = 0;
    for (let i = 0; i < 5; i++) {
      const stored = resolvePanelParams(quote, panelParams);
      const rendered = applyLinkedSymbol(stored, "MSFT");
      const next = linkWriteBack(rendered, stored);
      if (next === null) break;
      panelParams = next;
      writes += 1;
    }
    expect(writes).toBe(1);
    expect(panelParams).toEqual({ symbol: "MSFT" });
  });
});

describe("symbolOf", () => {
  it("reads a non-empty string symbol", () => {
    expect(symbolOf({ symbol: "AAPL" })).toBe("AAPL");
    expect(symbolOf({ symbol: "" })).toBeUndefined();
    expect(symbolOf({ symbol: 1 })).toBeUndefined();
    expect(symbolOf(null)).toBeUndefined();
  });
});

describe("symbolToBroadcast", () => {
  it("announces only a changed symbol of a following panel", () => {
    expect(symbolToBroadcast(true, { symbol: "A" }, { symbol: "B" })).toBe("B");
    expect(symbolToBroadcast(true, { symbol: "A", range: "1y" }, { symbol: "A" })).toBeNull();
    expect(symbolToBroadcast(false, { symbol: "A" }, { symbol: "B" })).toBeNull();
  });
});

describe("seedSymbolOnJoin", () => {
  it("seeds an unset group with the panel's symbol", () => {
    expect(seedSymbolOnJoin("blue", { red: "AAPL" }, { symbol: "NVDA" })).toBe("NVDA");
  });

  it("follows a group that already has a symbol", () => {
    expect(seedSymbolOnJoin("red", { red: "AAPL" }, { symbol: "NVDA" })).toBeNull();
  });

  it("does nothing when unlinking or the panel has no symbol", () => {
    expect(seedSymbolOnJoin(null, {}, { symbol: "NVDA" })).toBeNull();
    expect(seedSymbolOnJoin("blue", {}, {})).toBeNull();
  });
});
