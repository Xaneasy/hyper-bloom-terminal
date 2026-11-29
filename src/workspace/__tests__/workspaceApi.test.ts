import { describe, expect, it, vi } from "vitest";
import type { AddPanelOptions as DockviewAddPanelOptions } from "dockview";
import { createPanelRegistry, type PanelDef } from "../../panels";
import type { PopoutEntry } from "../layoutSchema";
import { createWorkspaceApi, type DockviewLike } from "../workspaceApi";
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
    }
    expect.assertions(3);
  });
});
