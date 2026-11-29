import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddPanelOptions as DockviewAddPanelOptions } from "dockview";
import { createPanelRegistry, type PanelDef } from "../../panels";
import type { LayoutFile, PopoutEntry } from "../layoutSchema";
import { createAutosaver, createLayoutStore, createMemoryLayoutBackend } from "../layoutStore";
import {
  applyLayout,
  createWorkspaceApi,
  LayoutApplyError,
  type DockviewLike,
} from "../workspaceApi";
import { quoteLayout } from "./fixtures";

const dummy: PanelDef<{ symbol: string }> = {
  id: "quote",
  title: "Quote",
  mnemonics: ["DES"],
  category: "market",
  requiredCapabilities: ["quote"],
  emptyState: { purpose: "p", needs: "n" },
  component: () => null,
  defaultParams: { symbol: "AAPL" },
  linkable: true,
};

interface FakePanel {
  id: string;
  params: Record<string, unknown> | undefined;
}

/** Records what the wrapper asks dockview to do; only the methods DockviewLike names. */
function fakeDockview() {
  const panels: FakePanel[] = [];
  const added: DockviewAddPanelOptions[] = [];
  const fake = {
    get panels() {
      return panels;
    },
    addPanel: vi.fn((opts: DockviewAddPanelOptions) => {
      added.push(opts);
      const panel = { id: opts.id, params: opts.params as Record<string, unknown> };
      panels.push(panel);
      return panel;
    }),
    getPanel: (id: string) => panels.find((p) => p.id === id),
    removePanel: vi.fn((panel: FakePanel) => {
      panels.splice(panels.indexOf(panel), 1);
    }),
    clear: vi.fn(() => {
      panels.length = 0;
    }),
    toJSON: vi.fn(() => quoteLayout().dockview),
    fromJSON: vi.fn(),
  };
  return { fake, dv: fake as unknown as DockviewLike, added };
}

function setup(popouts: PopoutEntry[] = []) {
  const registry = createPanelRegistry();
  registry.register(dummy);
  const { fake, dv, added } = fakeDockview();
  const api = createWorkspaceApi(dv, () => popouts, registry);
  return { fake, api, added };
}

describe("createWorkspaceApi", () => {
  it("adds a registered panel through the single dockview component", () => {
    const { api, added } = setup();
    const id = api.addPanel("quote", { symbol: "MSFT" }, { linkGroup: "red", instanceId: "q1" });
    expect(id).toBe("q1");
    expect(added[0]).toMatchObject({
      id: "q1",
      component: "panel",
      title: "Quote",
      params: { panelId: "quote", panelParams: { symbol: "MSFT" }, linkGroup: "red" },
    });
    expect(added[0].position).toBeUndefined();
  });

  it("generates unique instance ids and defaults the link group to none", () => {
    const { api, added } = setup();
    const a = api.addPanel("quote", { symbol: "A" });
    const b = api.addPanel("quote", { symbol: "B" });
    expect(a).not.toBe(b);
    expect(a.startsWith("quote-")).toBe(true);
    expect(added[0].params).toMatchObject({ linkGroup: null });
  });

  it("throws for an unregistered panel or a reused instance id", () => {
    const { api, fake } = setup();
    expect(() => api.addPanel("nope", {})).toThrow(/"nope": it is not registered/);
    api.addPanel("quote", {}, { instanceId: "q1" });
    expect(() => api.addPanel("quote", {}, { instanceId: "q1" })).toThrow(/already in use/);
    expect(fake.addPanel).toHaveBeenCalledTimes(1);
  });

  it("maps positions onto dockview's", () => {
    const { api, added } = setup();
    api.addPanel("quote", {}, { instanceId: "q1" });
    api.addPanel("quote", {}, { position: { direction: "right", referenceInstanceId: "q1" } });
    api.addPanel("quote", {}, { position: { direction: "below" } });
    api.addPanel("quote", {}, { position: { direction: "within" } });
    expect(added[1].position).toEqual({ referencePanel: "q1", direction: "right" });
    expect(added[2].position).toEqual({ direction: "below" });
    expect(added[3].position).toBeUndefined();
  });

  it("throws when the reference panel doesn't exist", () => {
    const { api } = setup();
    expect(() =>
      api.addPanel("quote", {}, { position: { direction: "left", referenceInstanceId: "ghost" } }),
    ).toThrow(/next to "ghost"/);
  });

  it("reads panel state back, coercing bad params", () => {
    const { api, fake } = setup();
    api.addPanel("quote", { symbol: "NVDA" }, { instanceId: "q1", linkGroup: "blue" });
    fake.panels.push({ id: "broken", params: { linkGroup: "purple" } });
    expect(api.getPanelState("q1")).toEqual({
      instanceId: "q1",
      panelId: "quote",
      panelParams: { symbol: "NVDA" },
      linkGroup: "blue",
    });
    expect(api.getPanelState("broken")).toEqual({
      instanceId: "broken",
      panelId: "",
      panelParams: undefined,
      linkGroup: null,
    });
    expect(api.getPanelState("ghost")).toBeUndefined();
    expect(api.listPanels().map((p) => p.instanceId)).toEqual(["q1", "broken"]);
  });

  it("removes a panel, and throws for one that doesn't exist", () => {
    const { api } = setup();
    api.addPanel("quote", {}, { instanceId: "q1" });
    api.removePanel("q1");
    expect(api.listPanels()).toEqual([]);
    expect(() => api.removePanel("q1")).toThrow(/no such panel/);
  });

  it("serializes as a versioned layout file with the current pop-outs", () => {
    const popouts: PopoutEntry[] = [
      { instanceId: "p1", panelId: "quote", panelParams: { symbol: "SPY" }, linkGroup: null },
    ];
    const { api } = setup(popouts);
    expect(api.toJSON()).toEqual({ version: 1, dockview: quoteLayout().dockview, popouts });
  });

  it("restores the docked part of a layout", () => {
    const { api, fake } = setup();
    api.fromJSON(quoteLayout());
    expect(fake.fromJSON).toHaveBeenCalledWith(quoteLayout().dockview);
  });

  it("clears a half-restored dock and rethrows when dockview rejects a layout", () => {
    const { api, fake } = setup();
    const original = new Error("bad grid");
    fake.fromJSON.mockImplementation(() => {
      throw original;
    });
    expect(() => api.fromJSON(quoteLayout())).toThrow("Could not restore the layout: bad grid");
    expect(fake.clear).toHaveBeenCalledTimes(1);
    try {
      api.fromJSON(quoteLayout());
    } catch (e) {
      expect((e as { cause?: unknown }).cause).toBe(original);
      expect(e).toBeInstanceOf(LayoutApplyError);
      expect((e as LayoutApplyError).previousKept).toBe(false);
      expect((e as Error).message).toContain("could not be put back either");
    }
    expect.assertions(6);
  });

  it("puts the previous dock back when dockview rejects a layout", () => {
    const { api, fake } = setup();
    const previous = { grid: "previous" };
    fake.toJSON.mockReturnValue(previous as unknown as ReturnType<typeof fake.toJSON>);
    const original = new Error("bad grid");
    fake.fromJSON.mockImplementationOnce(() => {
      throw original;
    });
    let thrown: unknown;
    try {
      api.fromJSON(quoteLayout());
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(LayoutApplyError);
    expect((thrown as LayoutApplyError).previousKept).toBe(true);
    expect((thrown as LayoutApplyError).message).toBe("Could not restore the layout: bad grid");
    expect((thrown as { cause?: unknown }).cause).toBe(original);
    expect(fake.fromJSON.mock.calls).toEqual([[quoteLayout().dockview], [previous]]);
    expect(fake.clear).not.toHaveBeenCalled();
  });
});

/**
 * A dockview that behaves like the real one where it matters here: fromJSON clears first and
 * fires a layout change for the clear, before it finds out the layout is bad.
 */
function clearingDockview(initial: string[]) {
  let panels = initial.map((id) => ({ id, params: undefined }));
  const listeners: (() => void)[] = [];
  const changed = () => listeners.forEach((l) => l());
  const dv = {
    get panels() {
      return panels;
    },
    addPanel: vi.fn(),
    getPanel: (id: string) => panels.find((p) => p.id === id),
    removePanel: vi.fn(),
    clear: () => {
      panels = [];
      changed();
    },
    toJSON: () => ({ ids: panels.map((p) => p.id) }),
    fromJSON: (data: { ids?: unknown }) => {
      panels = [];
      changed();
      if (!Array.isArray(data.ids)) throw new Error("bad grid");
      panels = (data.ids as string[]).map((id) => ({ id, params: undefined }));
      changed();
    },
  };
  return {
    dv: dv as unknown as DockviewLike,
    onChange: (l: () => void) => listeners.push(l),
  };
}

describe("applyLayout", () => {
  const working: string[] = ["quote-1", "chart-1"];
  const bad = { ...quoteLayout(), dockview: { nope: true } } as unknown as LayoutFile;

  afterEach(() => {
    vi.useRealTimers();
  });

  async function scenario(dockview: ReturnType<typeof clearingDockview>) {
    vi.useFakeTimers();
    const backend = createMemoryLayoutBackend();
    const store = createLayoutStore(backend);
    const saver = createAutosaver(store, 100);
    const api = createWorkspaceApi(dockview.dv, () => [], createPanelRegistry());
    dockview.onChange(() => saver.schedule(api.toJSON()));
    let error: unknown;
    try {
      applyLayout(api, bad, saver);
    } catch (e) {
      error = e;
    }
    await vi.advanceTimersByTimeAsync(500);
    return { error, api, saved: await backend.get("current") };
  }

  it("keeps the working layout on screen and in the autosave when a layout can't be applied", async () => {
    const { error, api, saved } = await scenario(clearingDockview(working));
    expect((error as Error).message).toBe("Could not restore the layout: bad grid");
    expect(api.toJSON().dockview).toEqual({ ids: working });
    // Before the fix the clear inside fromJSON was what got autosaved: an empty dock.
    expect(saved).toEqual({ version: 1, dockview: { ids: working }, popouts: [] });
  });

  it("turns autosave off when the working layout can't be put back either", async () => {
    const dockview = clearingDockview(working);
    // The snapshot taken before the load is itself unloadable.
    (dockview.dv as { toJSON: () => unknown }).toJSON = () => ({});
    const { error, saved } = await scenario(dockview);
    expect((error as Error).message).toContain("Autosave is off");
    expect((error as { cause?: unknown }).cause).toBeInstanceOf(LayoutApplyError);
    // Nothing was written over the stored working layout.
    expect(saved).toBeUndefined();
  });

  it("applies a good layout without touching autosave", () => {
    const { fake, api } = setup();
    const pause = vi.fn();
    applyLayout(api, quoteLayout(), { pause });
    expect(fake.fromJSON).toHaveBeenCalledWith(quoteLayout().dockview);
    expect(pause).not.toHaveBeenCalled();
  });
});
