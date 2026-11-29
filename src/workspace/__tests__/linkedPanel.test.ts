import { beforeEach, describe, expect, it } from "vitest";
import type { HbtError } from "../../lib/types";
import { panels } from "../../panels";
import { chartRequest, isValidCombo, type ChartParams } from "../../panels/chart";
import {
  applyLinkedSymbol,
  useLinkStore,
  type LinkGroup,
  type LinkState,
} from "../../state/linkStore";
import { migrateLayout } from "../layoutSchema";
import {
  broadcastLinkSymbol,
  effectivePanelParams,
  linkWriteBack,
  resolvePanelParams,
  resyncGroup,
  rollbackLocalSymbol,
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
      expect(chartRequest(params)).toMatchObject({ kind: "bars", symbol: "MSFT" });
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

describe("rollbackLocalSymbol", () => {
  const change = { group: "red" as const, symbol: "MSFT", previous: "AAPL", previousSeq: 3 };

  it("restores the previous symbol when nothing newer landed", () => {
    expect(rollbackLocalSymbol({ groups: { red: "MSFT" }, seqs: { red: 3 } }, change)).toEqual({
      red: "AAPL",
    });
  });

  it("removes a group that had no symbol before", () => {
    const fresh = { ...change, previous: undefined, previousSeq: undefined };
    const state = { groups: { red: "MSFT", blue: "X" }, seqs: {} };
    expect(rollbackLocalSymbol(state, fresh)).toEqual({ blue: "X" });
  });

  it("keeps a newer sequenced change", () => {
    const state = { groups: { red: "MSFT" }, seqs: { red: 4 } };
    expect(rollbackLocalSymbol(state, change)).toBe(state.groups);
  });

  it("keeps a later local change from this window", () => {
    const state = { groups: { red: "NVDA" }, seqs: { red: 3 } };
    expect(rollbackLocalSymbol(state, change)).toBe(state.groups);
  });
});

describe("broadcastLinkSymbol", () => {
  beforeEach(() => {
    useLinkStore.getState().replace({});
    useLinkStore.getState().apply({ group: "red", symbol: "AAPL", seq: 1 });
  });

  /** Each call returns its own promise; settle them by index, in any order. */
  function deferredSend() {
    const calls: { resolve: (v: unknown) => void; reject: (err: unknown) => void }[] = [];
    const sent: [LinkGroup, string][] = [];
    const send = (group: LinkGroup, symbol: string) => {
      sent.push([group, symbol]);
      return new Promise<unknown>((resolve, reject) => calls.push({ resolve, reject }));
    };
    return {
      send,
      sent,
      reject: (err: unknown, i = calls.length - 1) => calls[i].reject(err),
      resolve: (i = calls.length - 1) => calls[i].resolve(undefined),
    };
  }

  const rejected = { kind: "invalid_request", message: "no", retryable: false };
  const failingFetch = () => Promise.reject(new Error("get_link_state failed"));
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it.each(["BRK B", "A".repeat(33), "AA\tPL", "   "])(
    "reports %j without touching the group or calling Rust",
    (symbol) => {
      const errors: HbtError[] = [];
      const { send, sent } = deferredSend();
      broadcastLinkSymbol("red", symbol, (e) => errors.push(e), send);
      expect(sent).toEqual([]);
      expect(useLinkStore.getState().groups.red).toBe("AAPL");
      expect(errors.map((e) => e.kind)).toEqual(["invalid_request"]);
    },
  );

  it("applies a valid symbol, normalized, before Rust answers", async () => {
    const { send, sent, resolve } = deferredSend();
    broadcastLinkSymbol("red", " msft ", () => {}, send);
    expect(sent).toEqual([["red", "MSFT"]]);
    expect(useLinkStore.getState().groups.red).toBe("MSFT");
    resolve();
    await settle();
  });

  it("resyncs the group from Rust when Rust rejects", async () => {
    const errors: HbtError[] = [];
    const { send, reject } = deferredSend();
    const fetches: number[] = [];
    const fetchState = async () => {
      fetches.push(1);
      return { red: "AAPL", blue: "IGNORED" };
    };
    broadcastLinkSymbol("red", "MSFT", (e) => errors.push(e), send, fetchState);
    reject(rejected);
    await settle();
    expect(fetches).toHaveLength(1);
    // Only the rejected group is resynced.
    expect(useLinkStore.getState().groups).toEqual({ red: "AAPL" });
    expect(errors.map((e) => e.kind)).toEqual(["invalid_request"]);
  });

  it("ends where Rust is after two rejected changes in a row (A then B)", async () => {
    const errors: HbtError[] = [];
    const { send, reject } = deferredSend();
    const fetchState = async () => ({ red: "AAPL" });
    broadcastLinkSymbol("red", "MSFT", (e) => errors.push(e), send, fetchState);
    broadcastLinkSymbol("red", "NVDA", (e) => errors.push(e), send, fetchState);
    reject(rejected, 0);
    await settle();
    // B is still pending, so A's rejection doesn't touch the group.
    expect(useLinkStore.getState().groups.red).toBe("NVDA");
    reject(rejected, 1);
    await settle();
    expect(useLinkStore.getState().groups.red).toBe("AAPL");
    expect(errors).toHaveLength(2);
  });

  it("falls back to the symbol before the whole chain when get_link_state fails", async () => {
    const { send, reject } = deferredSend();
    broadcastLinkSymbol("red", "MSFT", () => {}, send, failingFetch);
    broadcastLinkSymbol("red", "NVDA", () => {}, send, failingFetch);
    reject(rejected, 0);
    reject(rejected, 1);
    await settle();
    expect(useLinkStore.getState().groups.red).toBe("AAPL");
  });

  it("keeps an accepted earlier change when a later one is rejected", async () => {
    const { send, reject, resolve } = deferredSend();
    broadcastLinkSymbol("red", "MSFT", () => {}, send, failingFetch);
    broadcastLinkSymbol("red", "NVDA", () => {}, send, failingFetch);
    // What setLinkSymbol does with Rust's answer for MSFT.
    useLinkStore.getState().apply({ group: "red", symbol: "MSFT", seq: 2 });
    resolve(0);
    reject(rejected, 1);
    await settle();
    expect(useLinkStore.getState().groups.red).toBe("MSFT");
  });

  it("restores the previous symbol when Rust rejects and get_link_state fails", async () => {
    const { send, reject } = deferredSend();
    broadcastLinkSymbol("red", "MSFT", () => {}, send, failingFetch);
    reject(rejected);
    await settle();
    expect(useLinkStore.getState().groups.red).toBe("AAPL");
  });

  it.each([
    // Rust already holds the other window's change when the snapshot is taken.
    ["resync", async () => ({ red: "TSLA" })],
    ["fallback", failingFetch],
  ])("keeps a newer change from another window when Rust rejects (%s)", async (_, fetch) => {
    const { send, reject } = deferredSend();
    broadcastLinkSymbol("red", "MSFT", () => {}, send, fetch);
    useLinkStore.getState().apply({ group: "red", symbol: "TSLA", seq: 2 });
    reject({ kind: "internal", message: "no", retryable: false });
    await settle();
    expect(useLinkStore.getState().groups.red).toBe("TSLA");
  });

  it("doesn't let a late snapshot clobber a change sent while it was loading", async () => {
    const { send, reject, resolve } = deferredSend();
    let answer: (s: LinkState) => void = () => {};
    const fetchState = () => new Promise<LinkState>((r) => (answer = r));
    broadcastLinkSymbol("red", "MSFT", () => {}, send, fetchState);
    reject(rejected);
    await settle();
    broadcastLinkSymbol("red", "NVDA", () => {}, send, fetchState);
    answer({ red: "AAPL" });
    await settle();
    expect(useLinkStore.getState().groups.red).toBe("NVDA");
    resolve(1);
    await settle();
  });
});

describe("resyncGroup", () => {
  it("takes the snapshot's symbol when no sequenced change landed meanwhile", () => {
    const state = { groups: { red: "MSFT", blue: "X" }, seqs: { red: 3 } };
    expect(resyncGroup(state, "red", { red: "AAPL", blue: "Y" }, 3)).toEqual({
      red: "AAPL",
      blue: "X",
    });
  });

  it("removes a group Rust has no symbol for", () => {
    const state = { groups: { red: "MSFT" }, seqs: {} };
    expect(resyncGroup(state, "red", {}, undefined)).toEqual({});
  });

  it("keeps a sequenced change that landed after the request", () => {
    const state = { groups: { red: "TSLA" }, seqs: { red: 4 } };
    expect(resyncGroup(state, "red", { red: "AAPL" }, 3)).toBe(state.groups);
  });

  it("returns the same object when already in sync", () => {
    const state = { groups: { red: "AAPL" }, seqs: { red: 3 } };
    expect(resyncGroup(state, "red", { red: "AAPL" }, 3)).toBe(state.groups);
  });
});
