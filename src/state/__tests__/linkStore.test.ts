import { describe, it, expect, beforeEach } from "vitest";
import type { InvokeFn } from "../../lib/ipc";
import {
  LINK_CHANGED_EVENT,
  applyLinkChange,
  applyLinkedSymbol,
  applyLocalSymbol,
  applySnapshot,
  initLinkSync,
  isLinkGroup,
  parseLinkChanged,
  parseLinkState,
  setLinkSymbol,
  useLinkStore,
  type LinkState,
  type LinkSyncDeps,
  type LinkSyncState,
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
    expect(parseLinkChanged({ group: "red", symbol: "AAPL", seq: 3 })).toEqual({
      group: "red",
      symbol: "AAPL",
      seq: 3,
    });
  });
  it("accepts seq 0", () => {
    expect(parseLinkChanged({ group: "red", symbol: "AAPL", seq: 0 })?.seq).toBe(0);
  });
  it.each([
    null,
    "red",
    { group: "purple", symbol: "AAPL", seq: 1 },
    { group: "red", seq: 1 },
    { group: "red", symbol: "", seq: 1 },
    { group: "red", symbol: "  ", seq: 1 },
    { group: "red", symbol: 5, seq: 1 },
    { group: "red", symbol: "AAPL" },
    { group: "red", symbol: "AAPL", seq: "1" },
    { group: "red", symbol: "AAPL", seq: -1 },
    { group: "red", symbol: "AAPL", seq: 1.5 },
    { group: "red", symbol: "AAPL", seq: Number.NaN },
  ])("rejects %j", (raw) => {
    expect(parseLinkChanged(raw)).toBeNull();
  });
});

describe("parseLinkState", () => {
  it("keeps valid groups and drops junk", () => {
    expect(
      parseLinkState({ red: "AAPL", purple: "X", blue: 3, green: "", yellow: "SPY", x: " " }),
    ).toEqual({ red: "AAPL", yellow: "SPY" });
  });
  it("drops whitespace-only symbols", () => {
    expect(parseLinkState({ red: "  " })).toEqual({});
  });
  it("returns empty for non-objects", () => {
    expect(parseLinkState(null)).toEqual({});
    expect(parseLinkState("x")).toEqual({});
  });
});

const sync = (groups: LinkState, seqs: LinkSyncState["seqs"] = {}): LinkSyncState => ({
  groups,
  seqs,
});

describe("applyLinkChange", () => {
  it("sets one group without touching others", () => {
    const before = sync({ red: "AAPL", blue: "MSFT" }, { red: 1 });
    const after = applyLinkChange(before, { group: "red", symbol: "NVDA", seq: 2 });
    expect(after).toEqual(sync({ red: "NVDA", blue: "MSFT" }, { red: 2 }));
    expect(before).toEqual(sync({ red: "AAPL", blue: "MSFT" }, { red: 1 }));
  });

  it("applies the first change for a group whatever its seq", () => {
    expect(applyLinkChange(sync({}), { group: "red", symbol: "AAPL", seq: 0 })).toEqual(
      sync({ red: "AAPL" }, { red: 0 }),
    );
  });

  it("ignores a change that is not newer than the last one seen", () => {
    const state = sync({ red: "NVDA" }, { red: 5 });
    expect(applyLinkChange(state, { group: "red", symbol: "AAPL", seq: 4 })).toBe(state);
    expect(applyLinkChange(state, { group: "red", symbol: "AAPL", seq: 5 })).toBe(state);
  });

  it("tracks seqs per group", () => {
    const state = sync({ red: "NVDA" }, { red: 9 });
    expect(applyLinkChange(state, { group: "blue", symbol: "SPY", seq: 2 })).toEqual(
      sync({ red: "NVDA", blue: "SPY" }, { red: 9, blue: 2 }),
    );
  });

  it("keeps the groups reference when only the seq moves", () => {
    const state = sync({ red: "AAPL" }, { red: 1 });
    const after = applyLinkChange(state, { group: "red", symbol: "AAPL", seq: 2 });
    expect(after.groups).toBe(state.groups);
    expect(after.seqs).toEqual({ red: 2 });
  });
});

describe("applySnapshot", () => {
  it("fills groups with no seen seq and keeps sequenced ones", () => {
    const state = sync({ red: "NVDA" }, { red: 3 });
    expect(applySnapshot(state, { red: "AAPL", blue: "QQQ" })).toEqual(
      sync({ red: "NVDA", blue: "QQQ" }, { red: 3 }),
    );
  });

  it("overrides an optimistic symbol that has no seq yet", () => {
    expect(applySnapshot(sync({ red: "TSLA" }), { red: "AAPL" }).groups).toEqual({ red: "AAPL" });
  });

  it("returns the same state when there is nothing to fill", () => {
    const state = sync({ red: "AAPL" });
    expect(applySnapshot(state, { red: "AAPL" })).toBe(state);
    expect(applySnapshot(state, {})).toBe(state);
  });
});

describe("applyLocalSymbol", () => {
  it("sets the symbol and keeps the reference for a no-op", () => {
    const state: LinkState = { red: "AAPL" };
    expect(applyLocalSymbol(state, "red", "MSFT")).toEqual({ red: "MSFT" });
    expect(applyLocalSymbol(state, "red", "AAPL")).toBe(state);
  });
});

describe("useLinkStore", () => {
  beforeEach(() => useLinkStore.getState().replace({}));

  it("lets Rust's confirmation replace an optimistic symbol", () => {
    const store = useLinkStore.getState();
    store.apply({ group: "red", symbol: "AAPL", seq: 1 });
    store.applyLocal("red", "msft");
    expect(useLinkStore.getState().groups.red).toBe("msft");
    store.apply({ group: "red", symbol: "MSFT", seq: 2 });
    expect(useLinkStore.getState().groups.red).toBe("MSFT");
  });

  it("replace forgets seen seqs", () => {
    useLinkStore.getState().apply({ group: "red", symbol: "AAPL", seq: 7 });
    useLinkStore.getState().replace({});
    useLinkStore.getState().apply({ group: "red", symbol: "MSFT", seq: 1 });
    expect(useLinkStore.getState().groups).toEqual({ red: "MSFT" });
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

    fire({ group: "blue", symbol: "MSFT", seq: 1 });
    fire({ group: "nope", symbol: "X", seq: 2 });
    fire({ group: "blue", symbol: "OLD", seq: 0 });
    expect(useLinkStore.getState().groups).toEqual({ red: "AAPL", blue: "MSFT" });
    unlisten();
  });

  it("keeps an event that arrives while the snapshot is loading", async () => {
    let fireDuringLoad: (p: unknown) => void = () => {};
    const { deps, fire } = fakeDeps(async () => {
      fireDuringLoad({ group: "red", symbol: "NVDA", seq: 4 });
      return { red: "AAPL", green: "SPY" };
    });
    fireDuringLoad = fire;
    await initLinkSync(deps);
    expect(useLinkStore.getState().groups).toEqual({ red: "NVDA", green: "SPY" });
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
      return { group: "green", symbol: "AAPL", seq: 1 };
    });
    await expect(setLinkSymbol("green", " aapl", deps)).resolves.toEqual({
      group: "green",
      symbol: "AAPL",
      seq: 1,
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
    const { deps } = fakeDeps(async () => ({ group: "red", symbol: "AAPL" }));
    await expect(setLinkSymbol("red", "AAPL", deps)).rejects.toMatchObject({ kind: "internal" });
  });
});

describe("out-of-order delivery", () => {
  beforeEach(() => useLinkStore.getState().replace({}));

  it("ends at the highest seq when a stale invoke result lands after a newer event", async () => {
    // This window sets MSFT (seq 2); another window sets NVDA (seq 3). The NVDA event
    // reaches us before our own invoke result.
    let resolveInvoke: (v: unknown) => void = () => {};
    const { deps, fire } = fakeDeps(
      (cmd) =>
        new Promise((resolve) => {
          if (cmd === "get_link_state") resolve({ red: "AAPL" });
          else resolveInvoke = resolve;
        }),
    );
    await initLinkSync(deps);
    const pending = setLinkSymbol("red", "msft", deps);

    fire({ group: "red", symbol: "NVDA", seq: 3 });
    fire({ group: "red", symbol: "MSFT", seq: 2 });
    resolveInvoke({ group: "red", symbol: "MSFT", seq: 2 });
    await pending;

    expect(useLinkStore.getState().groups.red).toBe("NVDA");
    expect(useLinkStore.getState().seqs.red).toBe(3);
  });

  it("ends at the highest seq when events themselves arrive shuffled", async () => {
    const { deps, fire } = fakeDeps(async () => ({}));
    await initLinkSync(deps);
    for (const [symbol, seq] of [
      ["B", 2],
      ["D", 4],
      ["A", 1],
      ["C", 3],
    ] as const) {
      fire({ group: "yellow", symbol, seq });
    }
    expect(useLinkStore.getState().groups.yellow).toBe("D");
  });
});
