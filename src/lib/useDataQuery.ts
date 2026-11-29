import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { ipc, toHbtError } from "./ipc";
import type { DataRequest, DataResponse, HbtError } from "./types";

export type QueryStatus = "idle" | "loading" | "ok" | "error";

export interface QueryState {
  status: QueryStatus;
  data?: DataResponse;
  error?: HbtError;
  /** Id of the newest request started; responses for any other id are stale. */
  reqId: number;
  /** JSON key of the request `data` belongs to. */
  key: string | null;
}

export type QueryAction =
  | { type: "reset" }
  | { type: "start"; id: number; key: string; keepPrevious?: boolean }
  | { type: "success"; id: number; data: DataResponse }
  | { type: "failure"; id: number; error: HbtError };

export function initialQueryState(key: string | null): QueryState {
  return { status: key === null ? "idle" : "loading", reqId: 0, key };
}

export function queryReducer(state: QueryState, action: QueryAction): QueryState {
  switch (action.type) {
    case "reset":
      return initialQueryState(null);
    case "start": {
      // Same request (refresh / retry): keep the last good data on screen.
      // Different request (new symbol): drop it so another ticker's numbers never show,
      // unless the caller merges by item and opted in to keepPrevious.
      const sameKey = action.key === state.key || action.keepPrevious === true;
      return {
        status: "loading",
        data: sameKey ? state.data : undefined,
        error: undefined,
        reqId: action.id,
        key: action.key,
      };
    }
    case "success":
      if (action.id !== state.reqId) return state;
      return { ...state, status: "ok", data: action.data, error: undefined };
    case "failure":
      if (action.id !== state.reqId) return state;
      return { ...state, status: "error", error: action.error };
  }
}

export interface UseDataQueryOptions {
  /** Poll interval. The next poll is scheduled after the previous one settles, so slow sources never pile up. */
  refreshMs?: number;
  /**
   * Keep the last response visible while a different request loads. Only for callers that
   * match items to their own keys (the watchlist); default off so one symbol's data never shows as another's.
   */
  keepPreviousData?: boolean;
}

export interface UseDataQueryResult {
  status: QueryStatus;
  data?: DataResponse;
  error?: HbtError;
  refetch: () => void;
}

export function useDataQuery(
  req: DataRequest | null,
  { refreshMs, keepPreviousData = false }: UseDataQueryOptions = {},
): UseDataQueryResult {
  // Keyed by JSON so callers can pass a fresh object literal every render.
  const key = req === null ? null : JSON.stringify(req);
  const [state, dispatch] = useReducer(queryReducer, key, initialQueryState);
  const nextId = useRef(0);
  const [refetchTick, setRefetchTick] = useState(0);

  useEffect(() => {
    if (key === null) {
      dispatch({ type: "reset" });
      return;
    }
    const request = JSON.parse(key) as DataRequest;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = () => {
      nextId.current += 1;
      const id = nextId.current;
      dispatch({ type: "start", id, key, keepPrevious: keepPreviousData });
      ipc
        .query(request)
        .then(
          (data) => dispatch({ type: "success", id, data }),
          (err: unknown) => dispatch({ type: "failure", id, error: toHbtError(err) }),
        )
        .finally(() => {
          if (active && refreshMs !== undefined && refreshMs > 0) {
            timer = setTimeout(run, refreshMs);
          }
        });
    };

    run();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [key, refreshMs, keepPreviousData, refetchTick]);

  // Re-running the effect restarts the poll timer from the manual fetch, which is what we want.
  const refetch = useCallback(() => setRefetchTick((t) => t + 1), []);

  return { ...viewOf(state, key, keepPreviousData), refetch };
}

/**
 * What the caller should see for `key`. Between a request change and the effect
 * that starts it, state still belongs to the old key; hide it rather than show
 * the previous request's data under the new one.
 */
export function viewOf(
  state: QueryState,
  key: string | null,
  keepPrevious = false,
): Omit<UseDataQueryResult, "refetch"> {
  if (state.key !== key) {
    if (key === null) return { status: "idle" };
    return keepPrevious ? { status: "loading", data: state.data } : { status: "loading" };
  }
  return { status: state.status, data: state.data, error: state.error };
}
