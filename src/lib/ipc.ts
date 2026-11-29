import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import {
  isHbtError,
  type CapabilityStatus,
  type DataRequest,
  type DataResponse,
  type ExportFormat,
  type ExportResult,
  type HbtError,
} from "./types";

export type InvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export type RequestOf<K extends DataRequest["kind"]> = Extract<DataRequest, { kind: K }>;
export type ResponseOf<K extends DataRequest["kind"]> = Extract<DataResponse, { kind: K }>;

export interface Ipc {
  query<K extends DataRequest["kind"]>(req: RequestOf<K>): Promise<ResponseOf<K>>;
  listCapabilities(): Promise<CapabilityStatus[]>;
  /** Raw `list_plugins` response; validate with `parsePluginStatuses`. */
  listPlugins(): Promise<unknown>;
  /** Null when the user cancels the save dialog. */
  exportData(req: DataRequest, format: ExportFormat): Promise<ExportResult | null>;
}

/**
 * Normalizes anything a command can reject with into an HbtError, so callers
 * only ever handle one error shape. Backend HbtErrors pass through untouched.
 */
export function toHbtError(err: unknown): HbtError {
  if (isHbtError(err)) return err;
  return { kind: "internal", message: describeError(err), retryable: false };
}

function describeError(err: unknown): string {
  if (typeof err === "string") return err || "Unknown error";
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === "object" && err !== null) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return msg;
    try {
      return JSON.stringify(err);
    } catch {
      return "Unknown error";
    }
  }
  return err === undefined ? "Unknown error" : String(err);
}

async function call<T>(invoke: InvokeFn, cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    throw toHbtError(err);
  }
}

/** Factory so tests can inject a fake invoke; the app uses the default `ipc`. */
export function createIpc(invoke: InvokeFn): Ipc {
  return {
    query<K extends DataRequest["kind"]>(req: RequestOf<K>) {
      return call<ResponseOf<K>>(invoke, "query", { req });
    },
    listCapabilities() {
      return call<CapabilityStatus[]>(invoke, "list_capabilities");
    },
    listPlugins() {
      return call<unknown>(invoke, "list_plugins");
    },
    exportData(req, format) {
      return call<ExportResult | null>(invoke, "export_data", { req, format });
    },
  };
}

export const ipc: Ipc = createIpc((cmd, args) => tauriInvoke(cmd, args));

export const query: Ipc["query"] = (req) => ipc.query(req);
export const listCapabilities: Ipc["listCapabilities"] = () => ipc.listCapabilities();

export const listPlugins: Ipc["listPlugins"] = () => ipc.listPlugins();
export const exportData: Ipc["exportData"] = (req, format) => ipc.exportData(req, format);

export default ipc;
