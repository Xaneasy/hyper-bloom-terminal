import { useEffect, useState } from "react";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";
import { listCapabilities, toHbtError } from "./ipc";
import type { CapabilityStatus, HbtError } from "./types";

export type CapabilitiesState =
  | { status: "loading" }
  | { status: "ok"; data: CapabilityStatus[] }
  | { status: "error"; error: HbtError };

/** Emitted by Rust to every window after an API key is set or deleted. No payload. */
export const CAPABILITIES_CHANGED_EVENT = "hbt://capabilities-changed";

export type ListenFn = <T>(
  event: string,
  handler: (e: { payload: T }) => void,
) => Promise<UnlistenFn>;

/**
 * Calls `onChange` on every `hbt://capabilities-changed`. Returns a synchronous dispose, so a
 * React effect can clean up before `listen` has resolved: the late unlisten is then called as
 * soon as it arrives instead of leaking the subscription.
 */
export function onCapabilitiesChanged(
  onChange: () => void,
  opts: {
    listen?: ListenFn;
    /** Called once the subscription is live. */
    onReady?: () => void;
    onError?: (error: HbtError) => void;
  } = {},
): () => void {
  const listen = opts.listen ?? tauriListen;
  let disposed = false;
  let unlisten: UnlistenFn | null = null;
  listen<unknown>(CAPABILITIES_CHANGED_EVENT, () => {
    if (!disposed) onChange();
  }).then(
    (u) => {
      if (disposed) {
        u();
        return;
      }
      unlisten = u;
      opts.onReady?.();
    },
    (err: unknown) => {
      if (!disposed) opts.onError?.(toHbtError(err));
    },
  );
  return () => {
    disposed = true;
    unlisten?.();
    unlisten = null;
  };
}

export interface CapabilitiesDeps {
  fetch: () => Promise<CapabilityStatus[]>;
  listen?: ListenFn;
}

/**
 * Loads the capability list and reloads it on every capabilities-changed event, reporting each
 * new state. The first load waits for the subscription so no key change can slip between the
 * two, and only the newest load is reported, so a slow fetch that started before a key change
 * can't overwrite the list fetched after it. Returns a synchronous dispose.
 */
export function watchCapabilities(
  deps: CapabilitiesDeps,
  onState: (state: CapabilitiesState) => void,
): () => void {
  let disposed = false;
  let generation = 0;

  const load = () => {
    const mine = ++generation;
    deps.fetch().then(
      (data) => {
        if (!disposed && mine === generation) onState({ status: "ok", data });
      },
      (err: unknown) => {
        if (!disposed && mine === generation) onState({ status: "error", error: toHbtError(err) });
      },
    );
  };

  const stop = onCapabilitiesChanged(load, {
    listen: deps.listen,
    onReady: load,
    // Without the subscription the list could go stale silently after a key change, so the
    // failure is surfaced like a failed load instead of being dropped.
    onError: (error) => {
      onState({
        status: "error",
        error: { ...error, message: `Live provider updates unavailable: ${error.message}` },
      });
    },
  });

  return () => {
    disposed = true;
    stop();
  };
}

/** The backend's capability list, refetched whenever an API key is added or removed. */
export function useCapabilities(): CapabilitiesState {
  const [state, setState] = useState<CapabilitiesState>({ status: "loading" });

  useEffect(() => watchCapabilities({ fetch: listCapabilities }, setState), []);

  return state;
}
