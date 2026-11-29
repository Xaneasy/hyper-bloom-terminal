// Frontend side of the settings/keys commands (T3.3). Kept here rather than in lib/ipc.ts so the
// panel owns its contract; the shapes mirror the Rust serde types.

import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { toHbtError, type InvokeFn } from "../../lib/ipc";
import type { HbtError } from "../../lib/types";

export type KeyName = "finnhub" | "fred" | "alpaca_key_id" | "alpaca_secret_key";

export const KEY_NAMES: readonly KeyName[] = [
  "finnhub",
  "fred",
  "alpaca_key_id",
  "alpaca_secret_key",
];

/** Whether a key is stored. Rust never sends the value itself. */
export interface KeyStatus {
  name: KeyName;
  label: string;
  help_url: string;
  present: boolean;
}

export interface Settings {
  edgar_contact: string | null;
}

/** Absent = unchanged; null or "" = clear. */
export interface SettingsPatch {
  edgar_contact?: string | null;
}

export interface SettingsIpc {
  keyStatus(): Promise<KeyStatus[]>;
  /** Main window only. */
  setApiKey(name: KeyName, value: string): Promise<KeyStatus[]>;
  /** Main window only. */
  deleteApiKey(name: KeyName): Promise<KeyStatus[]>;
  getSettings(): Promise<Settings>;
  /** Main window only. */
  updateSettings(patch: SettingsPatch): Promise<Settings>;
}

export function isKeyName(x: unknown): x is KeyName {
  return typeof x === "string" && (KEY_NAMES as readonly string[]).includes(x);
}

function isKeyStatus(x: unknown): x is KeyStatus {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return (
    isKeyName(o.name) &&
    typeof o.label === "string" &&
    typeof o.help_url === "string" &&
    typeof o.present === "boolean"
  );
}

function parseError(message: string): HbtError {
  return { kind: "parse", message, retryable: false };
}

/** Validates a KeyStatus[] response; throws an HbtError when Rust's shape has drifted. */
export function parseKeyStatuses(raw: unknown): KeyStatus[] {
  if (!Array.isArray(raw) || !raw.every(isKeyStatus)) {
    throw parseError("Unexpected key status response from the backend");
  }
  // Copy only the contract fields so nothing extra a future backend sends is rendered by accident.
  return raw.map(({ name, label, help_url, present }) => ({ name, label, help_url, present }));
}

export function parseSettings(raw: unknown): Settings {
  if (typeof raw !== "object" || raw === null) {
    throw parseError("Unexpected settings response from the backend");
  }
  const contact = (raw as Record<string, unknown>).edgar_contact ?? null;
  if (contact !== null && typeof contact !== "string") {
    throw parseError("Unexpected settings response from the backend");
  }
  return { edgar_contact: contact };
}

/**
 * Last line of defence for the secret: whatever a rejection says, it never carries the key
 * the user just typed into an error message the UI renders.
 */
export function redactSecret(error: HbtError, secret: string): HbtError {
  if (!secret || !error.message.includes(secret)) return error;
  return { ...error, message: error.message.split(secret).join("[redacted]") };
}

async function call<T>(
  invoke: InvokeFn,
  cmd: string,
  args: Record<string, unknown> | undefined,
  parse: (raw: unknown) => T,
): Promise<T> {
  let raw: unknown;
  try {
    raw = await invoke<unknown>(cmd, args);
  } catch (err) {
    throw toHbtError(err);
  }
  return parse(raw);
}

/** Factory so tests can inject a fake invoke; the app uses the default `settingsIpc`. */
export function createSettingsIpc(invoke: InvokeFn): SettingsIpc {
  return {
    keyStatus() {
      return call(invoke, "key_status", undefined, parseKeyStatuses);
    },
    async setApiKey(name, value) {
      try {
        return await call(invoke, "set_api_key", { name, value }, parseKeyStatuses);
      } catch (err) {
        throw redactSecret(toHbtError(err), value);
      }
    },
    deleteApiKey(name) {
      return call(invoke, "delete_api_key", { name }, parseKeyStatuses);
    },
    getSettings() {
      return call(invoke, "get_settings", undefined, parseSettings);
    },
    updateSettings(patch) {
      return call(invoke, "update_settings", { patch }, parseSettings);
    },
  };
}

export const settingsIpc: SettingsIpc = createSettingsIpc((cmd, args) => tauriInvoke(cmd, args));
