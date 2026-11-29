import { createContext, useContext } from "react";
import type { CapabilityStatus, HbtError } from "../lib/types";
import type { PopOutHandler } from "./types";

/** Runtime state every panel needs but that must never be serialized into the layout. */
export interface WorkspaceContextValue {
  capabilities: readonly CapabilityStatus[] | undefined;
  onPopOut: PopOutHandler | undefined;
  /** A background action inside a panel or its header failed (e.g. a link broadcast). */
  onError(error: HbtError): void;
}

function reportUnhandled(error: HbtError) {
  console.error("Workspace action failed:", error);
}

export const WorkspaceContext = createContext<WorkspaceContextValue>({
  capabilities: undefined,
  onPopOut: undefined,
  onError: reportUnhandled,
});

export function useWorkspaceContext(): WorkspaceContextValue {
  return useContext(WorkspaceContext);
}
