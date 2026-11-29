import { describe, it, expect, beforeEach } from "vitest";
import type { InvokeFn } from "../../lib/ipc";
import {
  LINK_CHANGED_EVENT,
  applyLinkChange,
  applyLinkedSymbol,
  initLinkSync,
  isLinkGroup,
  mergeSnapshot,
  parseLinkChanged,
  parseLinkState,
  setLinkSymbol,
  useLinkStore,
  type LinkChanged,
  type LinkState,
  type LinkSyncDeps,
} from "../linkStore";

describe("isLinkGroup", () => {
  it.each(["red", "green", "blue", "yellow"])("accepts %s", (g) => {
    expect(isLinkGroup(g)).toBe(true);
  });
  it.each(["purple", "Red", "", null, 1])("rejects %j", (g) => {
    expect(isLinkGroup(g)).toBe(false);
  });
});

describe("parseLinkChanged", () => {
  it("accepts the event payload", () => {
    expect(parseLinkChanged({ group: "red", symbol: "AAPL" })).toEqual({
      group: "red",
      symbol: "AAPL",
    });
  });
  it.each([
    null,
    "red",
    { group: "purple", symbol: "AAPL" },
    { group: "red" },
    { group: "red", symbol: "" },
    { group: "red", symbol: 5 },
  ])("rejects %j", (raw) => {
    expect(parseLinkChanged(raw)).toBeNull();
  });
});

describe("parseLinkState", () => {
  it("keeps valid groups and drops junk", () => {
    expect(parseLinkState({ red: "AAPL", purple: "X", blue: 3, green: "", yellow: "SPY" })).toEqual(
      { red: "AAPL", yellow: "SPY" },
    );
  });
  it("returns empty for non-objects", () => {
    expect(parseLinkState(null)).toEqual({});
    expect(parseLinkState("x")).toEqual({});
  });
});

describe("applyLinkChange", () => {
  it("sets one group without touching others", () => {
    const before: LinkState = { red: "AAPL", blue: "MSFT" };
    const after = applyLinkChange(before, { group: "red", symbol: "NVDA" });
    expect(after).toEqual({ red: "NVDA", blue: "MSFT" });
    expect(before).toEqual({ red: "AAPL", blue: "MSFT" });
  });
  it("returns the same object for a no-op change", () => {
    const state: LinkState = { red: "AAPL" };
    expect(applyLinkChange(state, { group: "red", symbol: "AAPL" })).toBe(state);
  });
});

describe("mergeSnapshot", () => {
  it("lets events received during the load win over the snapshot", () => {
    const pending: LinkChanged[] = [
      { group: "red", symbol: "MSFT" },
      { group: "red", symbol: "NVDA" },
      { group: "green", symbol: "SPY" },
    ];
    expect(mergeSnapshot({ red: "AAPL", blue: "QQQ" }, pending)).toEqual({
      red: "NVDA",
      blue: "QQQ",
      green: "SPY",
    });
  });
});

describe("applyLinkedSymbol", () => {
  it("replaces the symbol param", () => {
    expect(applyLinkedSymbol({ symbol: "AAPL", range: "6mo" }, "MSFT")).toEqual({
      symbol: "MSFT",
      range: "6mo",
    });
  });
  it("keeps the same reference when nothing changes", () => {
    const params = { symbol: "AAPL" };
    expect(applyLinkedSymbol(params, "AAPL")).toBe(params);
    expect(applyLinkedSymbol(params, undefined)).toBe(params);
  });
  it("leaves non-object params alone", () => {
    expect(applyLinkedSymbol(null, "AAPL")).toBeNull();
    expect(applyLinkedSymbol("x", "AAPL")).toBe("x");
  });
});

/** A fake event bus plus invoke, so the sync flow runs in node without Tauri. */
function fakeDeps(invokeImpl: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  const handlers = new Map<string, (e: { payload: unknown }) => void>();
  let unlistened = 0;
  const deps: LinkSyncDeps = {
    invoke: ((cmd: string, args?: Record<string, unknown>) => invokeImpl(cmd, args)) as InvokeFn,
    listen: async <T>(event: string, handler: (e: { payload: T }) => void) => {
      handlers.set(event, handler as (e: { payload: unknown }) => void);
      return () => {
        unlistened += 1;
        handlers.delete(event);
      };
    },
    store: useLinkStore.getState(),
  };
  const fire = (payload: unknown) => handlers.get(LINK_CHANGED_EVENT)?.({ payload });
  return { deps, fire, unlistenCount: () => unlistened, listening: () => handlers.size > 0 };
}

describe("initLinkSync", () => {
  beforeEach(() => useLinkStore.getState().replace({}));

  it("loads the snapshot, then follows events", async () => {
    const { deps, fire } = fakeDeps(async () => ({ red: "AAPL" }));
    const unlisten = await initLinkSync(deps);
    expect(useLinkStore.getState().groups).toEqual({ red: "AAPL" });

    fire({ group: "blue", symbol: "MSFT" });
    fire({ group: "nope", symbol: "X" });
    expect(useLinkStore.getState().groups).toEqual({ red: "AAPL", blue: "MSFT" });
    unlisten();
  });

  it("keeps an event that arrives while the snapshot is loading", async () => {
    let fireDuringLoad: (p: unknown) => void = () => {};
    const { deps, fire } = fakeDeps(async () => {
      fireDuringLoad({ group: "red", symbol: "NVDA" });
      return { red: "AAPL" };
    });
    fireDuringLoad = fire;
    await initLinkSync(deps);
    expect(useLinkStore.getState().groups).toEqual({ red: "NVDA" });
  });

  it("stops listening and rejects with an HbtError when the load fails", async () => {
    const { deps, unlistenCount, listening } = fakeDeps(async () => {
      throw { kind: "internal", message: "state not managed", retryable: false };
    });
    await expect(initLinkSync(deps)).rejects.toEqual({
      kind: "internal",
      message: "state not managed",
      retryable: false,
    });
    expect(unlistenCount()).toBe(1);
    expect(listening()).toBe(false);
  });
});

describe("setLinkSymbol", () => {
  beforeEach(() => useLinkStore.getState().replace({}));

  it("invokes the command and applies the normalized result", async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const { deps } = fakeDeps(async (cmd, args) => {
      calls.push({ cmd, args });
      return { group: "green", symbol: "AAPL" };
    });
    await expect(setLinkSymbol("green", " aapl", deps)).resolves.toEqual({
      group: "green",
      symbol: "AAPL",
    });
    expect(calls).toEqual([{ cmd: "set_link_symbol", args: { group: "green", symbol: " aapl" } }]);
    expect(useLinkStore.getState().groups).toEqual({ green: "AAPL" });
  });

  it("passes backend rejections through and leaves state alone", async () => {
    const rejection = { kind: "invalid_request", message: "symbol is empty", retryable: false };
    const { deps } = fakeDeps(async () => {
      throw rejection;
    });
    await expect(setLinkSymbol("red", " ", deps)).rejects.toEqual(rejection);
    expect(useLinkStore.getState().groups).toEqual({});
  });

  it("rejects a malformed result", async () => {
    const { deps } = fakeDeps(async () => ({ group: "red" }));
    await expect(setLinkSymbol("red", "AAPL", deps)).rejects.toMatchObject({ kind: "internal" });
  });
});
