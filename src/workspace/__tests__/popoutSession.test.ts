import { describe, expect, it, vi } from "vitest";
import { buildDefaultLayout } from "../defaultLayout";
import type { PopoutEntry } from "../layoutSchema";
import { createPopoutSession, type PopoutSessionDeps } from "../popoutSession";
import type { AddPanelOptions, PanelState, WorkspaceApi } from "../types";

interface AddCall {
  panelId: string;
  panelParams: unknown;
  opts: AddPanelOptions | undefined;
}

/** Map-backed WorkspaceApi: enough to check what the session docks and undocks. */
function fakeApi(initial: PanelState[] = []) {
  const docked = new Map(initial.map((p) => [p.instanceId, p]));
  const adds: AddCall[] = [];
  let next = 0;
  const api: WorkspaceApi = {
    addPanel(panelId, panelParams, opts) {
      if (panelId === "missing") throw new Error(`Cannot add panel "${panelId}"`);
      const instanceId = opts?.instanceId ?? `gen-${++next}`;
      if (docked.has(instanceId)) throw new Error(`instance id "${instanceId}" in use`);
      adds.push({ panelId, panelParams, opts });
      docked.set(instanceId, {
        instanceId,
        panelId,
        panelParams,
        linkGroup: opts?.linkGroup ?? null,
      });
      return instanceId;
    },
    removePanel(id) {
      if (!docked.delete(id)) throw new Error(`no panel ${id}`);
    },
    getPanelState: (id) => docked.get(id),
    listPanels: () => [...docked.values()],
    clear: () => docked.clear(),
    toJSON: () => {
      throw new Error("not used");
    },
    fromJSON: () => {
      throw new Error("not used");
    },
  };
  return { api, docked, adds };
}

const chart: PanelState = {
  instanceId: "c1",
  panelId: "chart",
  panelParams: { symbol: "AAPL" },
  linkGroup: "red",
};

function setup(
  open: PopoutSessionDeps["open"] = async () => "panel-1",
  docked = [chart],
  close: PopoutSessionDeps["close"] = async () => {},
) {
  const onChange = vi.fn<(p: PopoutEntry[]) => void>();
  const onError = vi.fn();
  const closeSpy = vi.fn(close);
  const session = createPopoutSession({
    open,
    close: closeSpy,
    titleOf: (id) => id.toUpperCase(),
    onChange,
    onError,
  });
  const ws = fakeApi(docked);
  session.attach(ws.api);
  return { session, onChange, onError, close: closeSpy, ...ws };
}

const quote: PopoutEntry = {
  instanceId: "q1",
  panelId: "quote",
  panelParams: { symbol: "MSFT" },
  linkGroup: null,
};

/** open() that hands out panel-1, panel-2, ... */
function counter() {
  let n = 0;
  return vi.fn(async () => `panel-${++n}`);
}

describe("createPopoutSession", () => {
  it("moves a panel out of the dock once its window has opened", async () => {
    const open = vi.fn(async () => "panel-1");
    const { session, docked, onChange } = setup(open);
    await session.popOut(chart);
    expect(open).toHaveBeenCalledWith(chart, "CHART");
    expect(docked.has("c1")).toBe(false);
    expect(session.list()).toEqual([chart]);
    expect(onChange).toHaveBeenLastCalledWith([chart]);
  });

  it("keeps the panel docked and reports when the window can't open", async () => {
    const { session, docked, onError } = setup(async () => {
      throw "window creation failed";
    });
    await session.popOut(chart);
    expect(docked.has("c1")).toBe(true);
    expect(session.list()).toEqual([]);
    expect(onError.mock.calls[0][0].message).toContain('Could not open "CHART"');
  });

  it("ignores a second pop-out of the same panel while the first is opening", async () => {
    let resolve!: (label: string) => void;
    const open = vi.fn(() => new Promise<string>((r) => (resolve = r)));
    const { session } = setup(open);
    const first = session.popOut(chart);
    await session.popOut(chart);
    resolve("panel-1");
    await first;
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("re-docks a closed pop-out with its last state from Rust", async () => {
    const { session, docked, adds } = setup();
    await session.popOut(chart);
    const last = { ...chart, panelParams: { symbol: "MSFT" }, linkGroup: null };
    session.handleClosed({ label: "panel-1", state: last });
    expect(session.list()).toEqual([]);
    expect(adds[adds.length - 1]).toEqual({
      panelId: "chart",
      panelParams: { symbol: "MSFT" },
      opts: { instanceId: "c1", linkGroup: null },
    });
    expect(docked.get("c1")?.panelParams).toEqual({ symbol: "MSFT" });
  });

  it("falls back to the last known state when the closed event's state is unreadable", async () => {
    const { session, docked } = setup();
    await session.popOut(chart);
    session.handleClosed({ label: "panel-1", state: null });
    expect(docked.get("c1")?.panelParams).toEqual({ symbol: "AAPL" });
  });

  it("re-docks under a fresh id when the old one is taken by a loaded layout", async () => {
    const { session, api, docked } = setup();
    await session.popOut(chart);
    api.addPanel("quote", {}, { instanceId: "c1" });
    session.handleClosed({ label: "panel-1", state: chart });
    expect(docked.get("c1")?.panelId).toBe("quote");
    expect([...docked.values()].filter((p) => p.panelId === "chart")).toHaveLength(1);
  });

  it("doesn't dock a second copy when the window closes before open resolves", async () => {
    let resolve!: (label: string) => void;
    const { session, docked, adds } = setup(() => new Promise<string>((r) => (resolve = r)));
    const pending = session.popOut(chart);
    session.handleClosed({ label: "panel-1", state: chart });
    resolve("panel-1");
    await pending;
    expect(adds).toHaveLength(0);
    expect(docked.has("c1")).toBe(true);
    expect(session.list()).toEqual([]);
  });

  it("tracks updates from open pop-outs and ignores unknown windows", async () => {
    const { session, onChange } = setup();
    await session.popOut(chart);
    const moved = { ...chart, panelParams: { symbol: "NVDA" } };
    session.handleUpdated({ label: "panel-1", state: moved });
    session.handleUpdated({ label: "panel-x", state: chart });
    session.handleUpdated({ label: "panel-1", state: null });
    expect(session.list()).toEqual([moved]);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("reopens saved pop-outs and docks the ones that fail", async () => {
    const quote: PopoutEntry = {
      instanceId: "q1",
      panelId: "quote",
      panelParams: {},
      linkGroup: null,
    };
    const open = vi.fn(async (entry: PopoutEntry) => {
      if (entry.panelId === "quote") throw new Error("no display");
      return "panel-7";
    });
    const { session, docked, onError } = setup(open, []);
    await session.restore([chart, quote]);
    expect(session.list()).toEqual([chart]);
    expect(docked.has("q1")).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("reports a pop-out that can't be docked again (panel removed from this build)", async () => {
    const gone: PopoutEntry = {
      instanceId: "x1",
      panelId: "missing",
      panelParams: {},
      linkGroup: null,
    };
    const { session, onError } = setup(async () => "panel-2", []);
    await session.restore([gone]);
    session.handleClosed({ label: "panel-2", state: gone });
    expect(onError.mock.calls[0][0].message).toContain('Could not dock "MISSING" again');
  });

  describe("reset", () => {
    it("forgets the current pop-outs at once and closes their windows without re-docking", async () => {
      const { session, close, adds, onChange } = setup(counter(), []);
      await session.restore([chart, quote]);
      const pending = session.reset();
      // Synchronous, so a layout applied right after reset never snapshots the old pop-outs.
      expect(session.list()).toEqual([]);
      expect(onChange).toHaveBeenLastCalledWith([]);
      await pending;
      expect(close.mock.calls.map(([label]) => label)).toEqual(["panel-1", "panel-2"]);
      session.handleClosed({ label: "panel-1", state: chart });
      session.handleClosed({ label: "panel-2", state: quote });
      expect(adds).toHaveLength(0);
    });

    it("keeps tracking a window that refused to close, so closing it later re-docks it", async () => {
      const { session, docked, onError } = setup(counter(), [], async () => {
        throw new Error("denied");
      });
      await session.restore([chart]);
      await session.reset();
      expect(session.list()).toEqual([chart]);
      expect(onError.mock.calls[0][0].message).toContain('Could not close the "CHART" window');
      session.handleClosed({ label: "panel-1", state: chart });
      expect(docked.has("c1")).toBe(true);
    });

    it("closes a window from the old layout that finishes opening after the reset", async () => {
      let resolve!: (label: string) => void;
      const open = vi.fn(() => new Promise<string>((r) => (resolve = r)));
      const { session, close, adds } = setup(open, []);
      const restoring = session.restore([chart, quote]);
      void session.reset();
      resolve("panel-9");
      await restoring;
      expect(session.list()).toEqual([]);
      expect(close).toHaveBeenCalledWith("panel-9");
      // The rest of the old layout's pop-outs are neither opened nor docked.
      expect(open).toHaveBeenCalledTimes(1);
      expect(adds).toHaveLength(0);
    });

    it("lets the next layout pop out the same instance ids again", async () => {
      const { session } = setup(counter(), []);
      await session.restore([chart]);
      await session.reset();
      await session.restore([chart]);
      expect(session.list()).toEqual([chart]);
    });
  });

  describe("adopt", () => {
    it("tracks windows left open by a reload, so restore doesn't open them twice", async () => {
      const open = counter();
      const { session, onChange } = setup(open, []);
      session.adopt([{ label: "panel-old", state: chart }]);
      expect(onChange).toHaveBeenLastCalledWith([chart]);
      await session.restore([chart, quote]);
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith(quote, "QUOTE");
      expect(session.list()).toEqual([chart, quote]);
    });

    it("removes a docked copy of an adopted panel", () => {
      const { session, docked } = setup(counter(), [chart]);
      session.adopt([{ label: "panel-old", state: chart }]);
      expect(docked.has("c1")).toBe(false);
    });

    it("closes a window whose state is unreadable and ignores its closed event", async () => {
      const { session, close, adds } = setup(counter(), []);
      session.adopt([{ label: "panel-bad", state: null }]);
      await Promise.resolve();
      expect(close).toHaveBeenCalledWith("panel-bad");
      expect(session.list()).toEqual([]);
      session.handleClosed({ label: "panel-bad", state: null });
      expect(adds).toHaveLength(0);
    });

    it("re-docks an adopted window when it closes, like any other pop-out", () => {
      const { session, docked } = setup(counter(), []);
      session.adopt([{ label: "panel-old", state: chart }]);
      session.handleClosed({ label: "panel-old", state: chart });
      expect(docked.has("c1")).toBe(true);
    });
  });
});

describe("buildDefaultLayout", () => {
  it("puts the chart in the center, the watchlist left and the quote right, all on red", () => {
    const { api, adds } = fakeApi();
    buildDefaultLayout(api);
    expect(adds.map((a) => a.panelId)).toEqual(["chart", "watchlist", "quote"]);
    const [chartAdd, watchAdd, quoteAdd] = adds;
    expect(chartAdd.opts?.linkGroup).toBe("red");
    expect(watchAdd.opts?.linkGroup).toBe("red");
    expect(watchAdd.opts?.position).toEqual({ direction: "left", referenceInstanceId: "gen-1" });
    expect(watchAdd.panelParams).toMatchObject({ symbol: "AAPL" });
    expect(quoteAdd.opts?.linkGroup).toBe("red");
    expect(quoteAdd.opts?.position).toEqual({ direction: "right", referenceInstanceId: "gen-1" });
    expect(chartAdd.panelParams).toMatchObject({ symbol: "AAPL", range: "6mo", interval: "1d" });
  });
});
