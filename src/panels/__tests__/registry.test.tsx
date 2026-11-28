import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createPanelRegistry, panels, PanelHost, unavailableCapabilities, type PanelDef } from "..";
import type { CapabilityStatus } from "../../lib/types";

function Dummy({ params }: { params: { n: number } }) {
  return <span>panel {params.n}</span>;
}

function def(id: string, mnemonics: string[]): PanelDef<{ n: number }> {
  return {
    id,
    title: `Title ${id}`,
    mnemonics,
    category: "system",
    requiredCapabilities: ["quote"],
    emptyState: { purpose: `Purpose ${id}`, needs: `Needs ${id}` },
    component: Dummy,
    defaultParams: { n: 1 },
    linkable: false,
  };
}

const status = (capability: "quote" | "bars", available: boolean): CapabilityStatus => ({
  capability,
  available,
  providers: [],
});

describe("createPanelRegistry", () => {
  it("registers and looks up by id", () => {
    const r = createPanelRegistry();
    const a = def("a", ["AA"]);
    r.register(a);
    expect(r.get("a")).toBe(a);
    expect(r.get("missing")).toBeUndefined();
  });

  it("looks up mnemonics case-insensitively and trims", () => {
    const r = createPanelRegistry();
    const a = def("a", ["Des", "q"]);
    r.register(a);
    expect(r.byMnemonic("DES")).toBe(a);
    expect(r.byMnemonic("des")).toBe(a);
    expect(r.byMnemonic(" Q ")).toBe(a);
    expect(r.byMnemonic("GP")).toBeUndefined();
  });

  it("throws on a duplicate id", () => {
    const r = createPanelRegistry();
    r.register(def("a", ["AA"]));
    expect(() => r.register(def("a", ["BB"]))).toThrow(/already registered/);
  });

  it("throws when a mnemonic is already claimed, case-insensitively, and leaves no partial state", () => {
    const r = createPanelRegistry();
    r.register(def("a", ["AA"]));
    expect(() => r.register(def("b", ["BB", "aa"]))).toThrow(/claimed by panel "a"/);
    expect(r.get("b")).toBeUndefined();
    expect(r.byMnemonic("BB")).toBeUndefined();
  });

  it("rejects empty or repeated mnemonics within one panel", () => {
    const r = createPanelRegistry();
    expect(() => r.register(def("a", [" "]))).toThrow(/empty mnemonic/);
    expect(() => r.register(def("b", ["X", "x"]))).toThrow(/same mnemonic twice/);
  });

  it("lists panels in registration order", () => {
    const r = createPanelRegistry();
    r.register(def("a", ["AA"]));
    r.register(def("b", ["BB"]));
    expect(r.list().map((d) => d.id)).toEqual(["a", "b"]);
  });
});

describe("app registry", () => {
  it("has the quote panel under DES and Q", () => {
    expect(panels.get("quote")?.title).toBe("Quote");
    expect(panels.byMnemonic("des")?.id).toBe("quote");
    expect(panels.byMnemonic("Q")?.id).toBe("quote");
  });
});

describe("unavailableCapabilities", () => {
  it("reports nothing while statuses are unknown", () => {
    expect(unavailableCapabilities(["quote"], undefined)).toEqual([]);
  });

  it("reports capabilities marked unavailable or not listed", () => {
    expect(unavailableCapabilities(["quote", "bars"], [status("quote", true)])).toEqual(["bars"]);
    expect(unavailableCapabilities(["quote"], [status("quote", false)])).toEqual(["quote"]);
    expect(unavailableCapabilities(["quote"], [status("quote", true)])).toEqual([]);
  });
});

describe("PanelHost", () => {
  const noop = () => {};

  it("renders the panel when capabilities are available", () => {
    const html = renderToStaticMarkup(
      <PanelHost
        def={def("a", ["AA"])}
        params={{ n: 7 }}
        onParamsChange={noop}
        capabilities={[status("quote", true)]}
      />,
    );
    expect(html).toContain("panel 7");
  });

  it("renders the def's empty state when a required capability is unavailable", () => {
    const html = renderToStaticMarkup(
      <PanelHost
        def={def("a", ["AA"])}
        params={{ n: 7 }}
        onParamsChange={noop}
        capabilities={[status("quote", false)]}
      />,
    );
    expect(html).not.toContain("panel 7");
    expect(html).toContain("Unavailable: quote");
    expect(html).toContain("Purpose a");
    expect(html).toContain("Needs a");
    expect(html).toContain(">AA<");
  });
});
