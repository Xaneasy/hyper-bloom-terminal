import { useEffect, useState } from "react";
import { listCapabilities } from "./ipc";
import type { CapabilityStatus, HbtError } from "./types";

export type CapabilitiesState =
  | { status: "loading" }
  | { status: "ok"; data: CapabilityStatus[] }
  | { status: "error"; error: HbtError };

/** Fetches the backend's capability list once per mount. */
export function useCapabilities(): CapabilitiesState {
  const [state, setState] = useState<CapabilitiesState>({ status: "loading" });

  useEffect(() => {
    let active = true;
    listCapabilities().then(
      (data) => {
        if (active) setState({ status: "ok", data });
      },
      // ipc rejects with an HbtError already (it normalizes every rejection).
      (error: HbtError) => {
        if (active) setState({ status: "error", error });
      },
    );
    return () => {
      active = false;
    };
  }, []);

  return state;
}
