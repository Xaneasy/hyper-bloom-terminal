import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createPanelRegistry, type PanelDef } from "../../panels";
import type { CapabilityStatus } from "../../lib/types";
import { GroupActionsView } from "../GroupActions";
import { LayoutMenuView, type LayoutMenuViewProps } from "../LayoutMenu";
import { toPanelParams } from "../renderers";
import { WorkspacePanelView } from "../WorkspacePanel";

const noop = () => {};

function Echo({ params }: { params: { symbol: string } }) {
  return <span>echo {params.symbol}</span>;
}

const echo: PanelDef<{ symbol: string }> = {
  id: "echo",
  title: "Echo",
  mnemonics: ["ECHO"],
  category: "system",
  requiredCapabilities: ["quote"],
  emptyState: { purpose: "Echo purpose", needs: "Echo needs" },
  component: Echo,
  defaultParams: { symbol: "DEFAULT" },
  linkable: true,
};

const registry = createPanelRegistry();
registry.register(echo);

const quoteUp: CapabilityStatus[] = [{ capability: "quote", available: true, providers: [] }];
const quoteDown: CapabilityStatus[] = [{ capability: "quote", available: false, providers: [] }];

describe("WorkspacePanelView", () => {
  const render = (panelId: string, panelParams: unknown, capabilities = quoteUp) =>
    renderToStaticMarkup(
      <WorkspacePanelView
        params={{ panelId, panelParams, linkGroup: "red" }}
        capabilities={capabilities}
        onParamsChange={noop}
        registry={registry}
      />,
    );

  it("renders the registered panel with its instance params", () => {
    expect(render("echo", { symbol: "MSFT" })).toContain("echo MSFT");
  });

  it("falls back to the panel's default params when none are stored", () => {
    expect(render("echo", undefined)).toContain("echo DEFAULT");
  });

  it("passes capabilities down so unavailable panels show their empty state", () => {
    const html = render("echo", { symbol: "MSFT" }, quoteDown);
    expect(html).not.toContain("echo MSFT");
    expect(html).toContain("Echo purpose");
  });

  it("labels an unknown panel id instead of crashing", () => {
    const html = render("from-the-future", {});
    expect(html).toContain("Unknown panel");
    expect(html).toContain("from-the-future");
    expect(html).toContain('role="alert"');
  });
});

describe("toPanelParams", () => {
  it("keeps valid params and coerces the rest", () => {
    expect(
      toPanelParams({ panelId: "quote", panelParams: { symbol: "A" }, linkGroup: "green" }),
    ).toEqual({ panelId: "quote", panelParams: { symbol: "A" }, linkGroup: "green" });
    expect(toPanelParams({ panelId: 7, linkGroup: "purple" })).toEqual({
      panelId: "",
      panelParams: undefined,
      linkGroup: null,
    });
    expect(toPanelParams(undefined)).toEqual({
      panelId: "",
      panelParams: undefined,
      linkGroup: null,
    });
  });
});

describe("GroupActionsView", () => {
  const render = (canMaximize: boolean, isMaximized: boolean, canPopOut: boolean) =>
    renderToStaticMarkup(
      <GroupActionsView
        canMaximize={canMaximize}
        isMaximized={isMaximized}
        canPopOut={canPopOut}
        onToggleMaximize={noop}
        onPopOut={noop}
      />,
    );

  it("toggles between maximize and restore", () => {
    expect(render(true, false, false)).toContain('aria-label="Maximize panel"');
    const maximized = render(true, true, false);
    expect(maximized).toContain('aria-label="Restore panel"');
    expect(maximized).toContain('aria-pressed="true"');
  });

  it("only shows the buttons that apply", () => {
    expect(render(false, false, false)).not.toContain("<button");
    const popOnly = render(false, false, true);
    expect(popOnly).toContain("Pop out to a new window");
    expect(popOnly).not.toContain("Maximize panel");
  });
});

describe("LayoutMenuView", () => {
  const base: LayoutMenuViewProps = {
    open: true,
    names: ["Desk", "Morning"],
    busy: false,
    error: null,
    status: null,
    draft: null,
    confirmDelete: null,
    onToggle: noop,
    onEscape: noop,
    onLoad: noop,
    onAskDelete: noop,
    onDelete: noop,
    onStartSave: noop,
    onDraftChange: noop,
    onCancelSave: noop,
    onSave: noop,
    onReset: noop,
  };
  const render = (over: Partial<LayoutMenuViewProps>) =>
    renderToStaticMarkup(<LayoutMenuView {...base} {...over} />);

  it("shows only the trigger when closed", () => {
    const html = render({ open: false });
    expect(html).toContain("Layouts");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("Reset to default");
  });

  it("lists named layouts with load and delete, plus save-as and reset", () => {
    const html = render({});
    expect(html).toContain('aria-label="Load layout Desk"');
    expect(html).toContain('aria-label="Delete layout Morning"');
    expect(html).toContain("Save current as…");
    expect(html).toContain("Reset to default");
  });

  it("says so when there are no saved layouts, or while loading", () => {
    expect(render({ names: [] })).toContain("No saved layouts yet.");
    expect(render({ names: null, busy: true })).toContain("Loading…");
    expect(render({ names: null, busy: false })).toContain("Could not list layouts.");
  });

  it("asks before deleting", () => {
    const html = render({ confirmDelete: "Desk" });
    expect(html).toContain("Confirm delete");
    expect(html).not.toContain('aria-label="Delete layout Desk"');
    expect(html).toContain('aria-label="Delete layout Morning"');
  });

  it("shows the inline save form, warning before an overwrite", () => {
    const fresh = render({ draft: "New" });
    expect(fresh).toContain("Layout name");
    expect(fresh).toContain('maxLength="40"');
    expect(fresh).toContain(">Save<");
    expect(render({ draft: " Desk " })).toContain(">Overwrite<");
    expect(render({ draft: "   " })).toMatch(/<button type="submit"[^>]*disabled=""/);
  });

  it("shows errors inline as an alert", () => {
    const html = render({ error: 'Could not save layout "A": disk full', status: 'Saved "B".' });
    expect(html).toContain('role="alert"');
    expect(html).toContain("disk full");
    expect(html).not.toContain("Saved &quot;B&quot;.");
    expect(html).not.toContain('role="status"');
  });
});
