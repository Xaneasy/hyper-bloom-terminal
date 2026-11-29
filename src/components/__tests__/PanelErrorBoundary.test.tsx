import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement, ReactNode } from "react";
import { PanelErrorBoundary, panelRenderError } from "../PanelErrorBoundary";

// react-dom/server has no error boundaries, so the tests drive the class's lifecycle directly:
// getDerivedStateFromError is what React calls after a child throws.
function renderAfterThrow(cause: unknown, frame?: (n: ReactNode) => ReactNode): string {
  const boundary = new PanelErrorBoundary({
    title: "Chart",
    mnemonic: "GP",
    frame,
    children: <span>child</span>,
  });
  boundary.state = PanelErrorBoundary.getDerivedStateFromError(cause);
  return renderToStaticMarkup(boundary.render() as ReactElement);
}

describe("PanelErrorBoundary", () => {
  it("renders its children while nothing has failed", () => {
    const html = renderToStaticMarkup(
      <PanelErrorBoundary title="Chart">
        <span>child</span>
      </PanelErrorBoundary>,
    );
    expect(html).toBe("<span>child</span>");
  });

  it("replaces a failed panel with a labelled, retryable error", () => {
    const html = renderAfterThrow(new TypeError("ALLOWED[range] is undefined"));
    expect(html).not.toContain("child");
    expect(html).toContain('role="alert"');
    expect(html).toContain("Chart panel failed to render: ALLOWED[range] is undefined");
    expect(html).toContain(">GP<");
    expect(html).toContain("Retry");
  });

  it("wraps the fallback in the host's frame", () => {
    const html = renderAfterThrow(new Error("x"), (n) => <section id="frame">{n}</section>);
    expect(html.startsWith('<section id="frame">')).toBe(true);
  });

  it("treats a thrown undefined as a failure", () => {
    expect(renderAfterThrow(undefined)).toContain("failed to render: undefined");
  });
});

describe("panelRenderError", () => {
  it("describes non-Error throws", () => {
    expect(panelRenderError("Quote", "boom")).toEqual({
      kind: "internal",
      message: "Quote panel failed to render: boom",
      retryable: true,
    });
  });
});
