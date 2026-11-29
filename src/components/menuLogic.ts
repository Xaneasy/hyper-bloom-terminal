import { createContext } from "react";
import { toHbtError } from "../lib/ipc";
import type { DataRequest, ExportFormat, ExportResult } from "../lib/types";

/** What a panel offers its header menu; provided by PanelHost, absent for panels without data. */
export interface PanelMenuSource {
  request: DataRequest | null;
  python: (() => string) | null;
}

export const PanelMenuContext = createContext<PanelMenuSource | null>(null);

export interface Notice {
  kind: "ok" | "error";
  text: string;
}

export const EXPORT_ITEMS: readonly { format: ExportFormat; label: string }[] = [
  { format: "csv", label: "Export CSV" },
  { format: "parquet", label: "Export Parquet" },
  { format: "json", label: "Export JSON" },
];

/** Null when exporting is possible. export_data rejects `quotes` batches, so say so up front. */
export function exportDisabledReason(source: PanelMenuSource): string | null {
  if (!source.request) return "Nothing to export yet";
  if (source.request.kind === "quotes") return "Export one symbol at a time from Quote";
  return null;
}

export function exportNotice(result: ExportResult): Notice {
  const rows = `${result.rows} ${result.rows === 1 ? "row" : "rows"}`;
  return { kind: "ok", text: `Saved ${rows} to ${result.path}` };
}

/** Null when the user cancelled the save dialog: that is not worth a message. */
export async function runExport(
  exportData: (req: DataRequest, format: ExportFormat) => Promise<ExportResult | null>,
  req: DataRequest,
  format: ExportFormat,
): Promise<Notice | null> {
  try {
    const result = await exportData(req, format);
    return result ? exportNotice(result) : null;
  } catch (err) {
    return { kind: "error", text: toHbtError(err).message };
  }
}

export async function runCopyPython(
  writeText: (text: string) => Promise<void>,
  python: () => string,
): Promise<Notice> {
  try {
    await writeText(python());
    return { kind: "ok", text: "Copied" };
  } catch (err) {
    return { kind: "error", text: `Clipboard refused: ${toHbtError(err).message}` };
  }
}
