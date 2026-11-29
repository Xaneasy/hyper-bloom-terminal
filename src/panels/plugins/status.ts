import type { PluginPanelDef } from "./defs";

export type PluginState = "not_connected" | "connected";

/** Mirrors `PluginStatus` in src-tauri/src/plugins/mod.rs. */
export interface PluginStatus {
  kind: PluginPanelDef["kind"];
  state: PluginState;
  provider_id: string | null;
  provider_name: string | null;
  purpose: string;
  needs: string;
}

const KINDS = new Set(["chat", "execution", "depth", "newswire", "credit", "esg"]);

const isStr = (v: unknown): v is string => typeof v === "string";
const isStrOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";

/** Validates the `list_plugins` response; entries that don't match the contract are dropped. */
export function parsePluginStatuses(raw: unknown): PluginStatus[] {
  if (!Array.isArray(raw)) return [];
  const out: PluginStatus[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    if (
      typeof r === "object" &&
      r !== null &&
      isStr(r.kind) &&
      KINDS.has(r.kind) &&
      (r.state === "connected" || r.state === "not_connected") &&
      isStrOrNull(r.provider_id) &&
      isStrOrNull(r.provider_name) &&
      isStr(r.purpose) &&
      isStr(r.needs)
    ) {
      out.push(r as unknown as PluginStatus);
    }
  }
  return out;
}

/** The backend's status for a panel's kind, or undefined while loading, on error, or if absent. */
export function statusFor(
  statuses: readonly PluginStatus[] | null,
  kind: PluginPanelDef["kind"],
): PluginStatus | undefined {
  return statuses?.find((s) => s.kind === kind);
}
