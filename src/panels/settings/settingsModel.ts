import type { Capability, CapabilityStatus, HbtError } from "../../lib/types";
import type { KeyName, KeyStatus, SettingsPatch } from "./settingsIpc";

/** The settings panel has no options; `{}` keeps it storable in layouts like any other panel. */
export type SettingsParams = Record<string, never>;

export const DEFAULT_SETTINGS_PARAMS: SettingsParams = {};

/** Validates stored params; see PanelDef.parseParams. Never throws. */
export const parseSettingsParams: (raw: unknown) => SettingsParams = () => ({});

export interface KeyRow {
  name: KeyName;
  label: string;
  /** null when Rust's URL isn't a plain https link, so nothing else is ever handed to the OS. */
  helpUrl: string | null;
  present: boolean;
  statusText: "Saved in Keychain" | "Not set";
  /** Capabilities a provider needing this key would serve. */
  unlocks: Capability[];
}

export function safeHelpUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export function keyUnlocks(
  name: KeyName,
  capabilities: readonly CapabilityStatus[] | undefined,
): Capability[] {
  if (!capabilities) return [];
  return capabilities
    .filter((c) => c.providers.some((p) => p.needs_key === name))
    .map((c) => c.capability);
}

export function keyRows(
  statuses: readonly KeyStatus[],
  capabilities: readonly CapabilityStatus[] | undefined,
): KeyRow[] {
  return statuses.map((s) => ({
    name: s.name,
    label: s.label,
    helpUrl: safeHelpUrl(s.help_url),
    present: s.present,
    statusText: s.present ? "Saved in Keychain" : "Not set",
    unlocks: keyUnlocks(s.name, capabilities),
  }));
}

function invalid(message: string): HbtError {
  return { kind: "invalid_request", message, retryable: false };
}

export type KeyValueCheck = { ok: true; value: string } | { ok: false; error: HbtError };

/**
 * Trims a pasted key (copying from a dashboard often brings a trailing newline). The error
 * message never includes the input, since it may be a real secret.
 */
export function checkKeyValue(raw: string): KeyValueCheck {
  const value = raw.trim();
  if (!value) return { ok: false, error: invalid("Paste a key before saving.") };
  return { ok: true, value };
}

export type ContactPatchResult =
  { ok: true; patch: SettingsPatch } | { ok: false; error: HbtError };

/**
 * Builds the update_settings patch for the EDGAR contact. Blank clears it. The check here is only
 * a quick hint; Rust validates for real and its error is shown as-is.
 */
export function contactPatch(draft: string): ContactPatchResult {
  const contact = draft.trim();
  if (!contact) return { ok: true, patch: { edgar_contact: null } };
  if (!contact.includes("@")) {
    return { ok: false, error: invalid("Enter an email address, e.g. you@example.com.") };
  }
  return { ok: true, patch: { edgar_contact: contact } };
}

export interface LatestGate {
  /** Call when a request starts; pass the id to `accept` when it settles. */
  begin(): number;
  /** True only if no newer request has started since `id`. */
  accept(id: number): boolean;
}

/**
 * Guards state fed by overlapping async calls (a key_status refetch racing a set_api_key
 * result): only the newest request's result may be applied, so a slow older answer can't put a
 * stale "Not set" back on screen.
 */
export function createLatestGate(): LatestGate {
  let latest = 0;
  return {
    begin: () => ++latest,
    accept: (id) => id === latest,
  };
}
