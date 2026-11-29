import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { PanelHeader } from "..";
import { PanelMenu } from "../PanelMenu";
import {
  PanelMenuContext,
  exportDisabledReason,
  exportNotice,
  runCopyPython,
  runExport,
  type PanelMenuSource,
} from "../menuLogic";
import { createIpc } from "../../lib/ipc";
import type { DataRequest } from "../../lib/types";

const quote: DataRequest = { kind: "quote", symbol: "AAPL" };
const src = (request: DataRequest | null, python = true): PanelMenuSource => ({
  request,
  python: python ? () => "code" : null,
});
const render = (source: PanelMenuSource | null, open = true) =>
  renderToStaticMarkup(
    <PanelMenuContext.Provider value={source}>
      <PanelMenu initialOpen={open} />
    </PanelMenuContext.Provider>,
  );

describe("exportDisabledReason", () => {
  it("allows a single-symbol request", () => {
    expect(exportDisabledReason(src(quote))).toBeNull();
    expect(
      exportDisabledReason(
        src({ kind: "bars", symbol: "A", interval: "1d", span: { kind: "range", range: "1mo" } }),
      ),
    ).toBeNull();
  });
  it("explains why a null request or a batch cannot export", () => {
    expect(exportDisabledReason(src(null))).toBe("Nothing to export yet");
    expect(exportDisabledReason(src({ kind: "quotes", symbols: ["A", "B"] }))).toBe(
      "Export one symbol at a time from Quote",
    );
  });
});

describe("runExport", () => {
  it("calls export_data with req and format and reports rows and path", async () => {
    const invoke = vi.fn().mockResolvedValue({ path: "/tmp/a.csv", rows: 126 });
    const ipc = createIpc(invoke);
    const notice = await runExport(ipc.exportData, quote, "csv");
    expect(invoke).toHaveBeenCalledWith("export_data", { req: quote, format: "csv" });
    expect(notice).toEqual({ kind: "ok", text: "Saved 126 rows to /tmp/a.csv" });
  });
  it("says nothing when the dialog is cancelled", async () => {
    const ipc = createIpc(vi.fn().mockResolvedValue(null));
    expect(await runExport(ipc.exportData, quote, "parquet")).toBeNull();
  });
  it("turns a rejection into an error notice", async () => {
    const err = { kind: "invalid_request", message: "batch not allowed", retryable: false };
    const ipc = createIpc(vi.fn().mockRejectedValue(err));
    expect(await runExport(ipc.exportData, quote, "json")).toEqual({
      kind: "error",
      text: "batch not allowed",
    });
  });
  it("uses the singular for one row", () => {
    expect(exportNotice({ path: "/x", rows: 1 }).text).toBe("Saved 1 row to /x");
  });
});

describe("runCopyPython", () => {
  it("copies the snippet and confirms", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    expect(await runCopyPython(write, () => "print(1)")).toEqual({ kind: "ok", text: "Copied" });
    expect(write).toHaveBeenCalledWith("print(1)");
  });
  it("reports a refused clipboard", async () => {
    const write = vi.fn().mockRejectedValue(new Error("denied"));
    expect(await runCopyPython(write, () => "x")).toEqual({
      kind: "error",
      text: "Clipboard refused: denied",
    });
  });
});

describe("PanelMenu render", () => {
  it("renders an accessible closed trigger", () => {
    const html = render(src(quote), false);
    expect(html).toContain('aria-label="Panel menu"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("Export CSV");
  });
  it("lists all four items enabled for a single-symbol request", () => {
    const html = render(src(quote));
    for (const label of ["Export CSV", "Export Parquet", "Export JSON", "Copy as Python"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain('aria-expanded="true"');
    expect(html).not.toContain("disabled");
  });
  it("disables export with an explanation for the watchlist batch, keeps copy", () => {
    const html = render(src({ kind: "quotes", symbols: ["A"] }));
    expect(html.match(/disabled/g)).toHaveLength(3);
    expect(html).toContain('title="Export one symbol at a time from Quote"');
  });
  it("disables everything when there is no request", () => {
    expect(render(src(null)).match(/disabled/g)).toHaveLength(4);
  });
  it("renders nothing without a source", () => {
    expect(render(null)).toBe("");
  });
});

describe("PanelHeader menu slot", () => {
  it("shows the menu when a source is provided", () => {
    const html = renderToStaticMarkup(
      <PanelMenuContext.Provider value={src(quote)}>
        <PanelHeader title="Quote" />
      </PanelMenuContext.Provider>,
    );
    expect(html).toContain("hbt-panel-header__actions");
    expect(html).toContain('aria-label="Panel menu"');
  });
});
