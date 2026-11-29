import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { panels } from "../..";
import {
  PLUGIN_PANEL_DEFS,
  PluginPanel,
  PluginPanelView,
  parsePluginStatuses,
  statusFor,
} from "..";

const IDS = [
  "plugin-chat",
  "plugin-execution",
  "plugin-depth",
  "plugin-newswire",
  "plugin-credit",
  "plugin-esg",
];

describe("plug-in panels", () => {
  it("registers all six", () => {
    expect(PLUGIN_PANEL_DEFS.map((d) => d.id)).toEqual(IDS);
    for (const id of IDS) expect(panels.get(id)?.category).toBe("plugin");
  });

  it.each(IDS)("%s has a non-empty empty state and a mnemonic", (id) => {
    const def = panels.get(id);
    expect(def?.emptyState.purpose.trim()).not.toBe("");
    expect(def?.emptyState.needs.trim()).not.toBe("");
    expect(def?.mnemonics.length).toBeGreaterThan(0);
    expect(def?.parseParams?.({ junk: 1 })).toEqual({});
  });

  it("resolves each by its mnemonic", () => {
    expect(panels.byMnemonic("ib")?.id).toBe("plugin-chat");
    expect(panels.byMnemonic("EMSX")?.id).toBe("plugin-execution");
    expect(panels.byMnemonic("L2")?.id).toBe("plugin-depth");
    expect(panels.byMnemonic("ESG")?.id).toBe("plugin-esg");
  });

  it("renders the documented not-connected state, with no data", () => {
    const depth = PLUGIN_PANEL_DEFS.find((d) => d.id === "plugin-depth");
    if (!depth) throw new Error("missing depth def");
    const html = renderToStaticMarkup(<PluginPanel def={depth} />);
    expect(html).toContain("Not connected");
    expect(html).toContain("Level 2 order book");
    expect(html).toContain("Needs a depth-data (Level 2) provider.");
    expect(html).toContain("docs/PLUGINS.md");
  });
});

describe("list_plugins status", () => {
  const depth = PLUGIN_PANEL_DEFS[2];
  const wire = (state: string, name: string | null) => ({
    kind: "depth",
    state,
    provider_id: name === null ? null : "test-provider",
    provider_name: name,
    purpose: "Backend purpose",
    needs: "Backend needs.",
  });

  it("parses valid entries and drops malformed ones", () => {
    const good = wire("connected", "Test Provider");
    expect(parsePluginStatuses([good, { kind: "nope" }, null, wire("weird", null)])).toEqual([
      good,
    ]);
    expect(parsePluginStatuses("x")).toEqual([]);
  });

  it("renders the backend text when not connected", () => {
    const status = statusFor(parsePluginStatuses([wire("not_connected", null)]), "depth");
    const html = renderToStaticMarkup(<PluginPanelView def={depth} status={status} />);
    expect(html).toContain("Not connected");
    expect(html).toContain("Backend purpose");
    expect(html).toContain("Backend needs.");
  });

  it("renders Connected with the provider name", () => {
    const status = statusFor(parsePluginStatuses([wire("connected", "Test Provider")]), "depth");
    const html = renderToStaticMarkup(<PluginPanelView def={depth} status={status} />);
    expect(html).toContain("Connected");
    expect(html).toContain("Test Provider");
    expect(html).toContain("arrives with the provider");
    expect(html).not.toContain("Not connected");
  });
});
