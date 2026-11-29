import { describe, it, expect } from "vitest";
import { initialQueryState, queryReducer, viewOf, type QueryState } from "../useDataQuery";
import type { DataResponse, HbtError } from "../types";

// Test-only response; app code never builds quotes.
const response = (price: number): DataResponse => ({
  kind: "quote",
  data: {
    symbol: "AAPL",
    name: null,
    price,
    prev_close: null,
    change: null,
    change_pct: null,
    open: null,
    day_high: null,
    day_low: null,
    volume: null,
    currency: "USD",
    exchange: null,
    market_time: null,
  },
  provenance: {
    source: "yahoo",
    fetched_at: "2026-11-29T12:00:00Z",
    as_of: null,
    delay: { kind: "delayed", minutes: 15 },
    cache_hit: false,
  },
});

const rateLimited: HbtError = { kind: "rate_limited", message: "slow down", retryable: true };
const K1 = '{"kind":"quote","symbol":"AAPL"}';
const K2 = '{"kind":"quote","symbol":"MSFT"}';

function loaded(key: string, id: number, price: number): QueryState {
  let s = queryReducer(initialQueryState(key), { type: "start", id, key });
  s = queryReducer(s, { type: "success", id, data: response(price) });
  return s;
}

describe("queryReducer", () => {
  it("starts idle with no request and loading with one", () => {
    expect(initialQueryState(null).status).toBe("idle");
    expect(initialQueryState(K1).status).toBe("loading");
  });

  it("stores data on success", () => {
    const s = loaded(K1, 1, 100);
    expect(s.status).toBe("ok");
    expect(s.data).toEqual(response(100));
  });

  it("keeps the previous data while refetching the same request", () => {
    const s = queryReducer(loaded(K1, 1, 100), { type: "start", id: 2, key: K1 });
    expect(s.status).toBe("loading");
    expect(s.data).toEqual(response(100));
  });

  it("drops previous data when the request changes", () => {
    const s = queryReducer(loaded(K1, 1, 100), { type: "start", id: 2, key: K2 });
    expect(s.status).toBe("loading");
    expect(s.data).toBeUndefined();
  });

  it("keeps previous data across a request change when keepPrevious is set", () => {
    const s = queryReducer(loaded(K1, 1, 100), {
      type: "start",
      id: 2,
      key: K2,
      keepPrevious: true,
    });
    expect(s).toMatchObject({ status: "loading", key: K2, data: response(100) });
  });

  it("ignores responses from older requests", () => {
    let s = queryReducer(loaded(K1, 1, 100), { type: "start", id: 2, key: K1 });
    s = queryReducer(s, { type: "start", id: 3, key: K1 });
    const afterStale = queryReducer(s, { type: "success", id: 2, data: response(999) });
    expect(afterStale).toBe(s);
    const afterStaleError = queryReducer(s, { type: "failure", id: 2, error: rateLimited });
    expect(afterStaleError).toBe(s);
    const fresh = queryReducer(s, { type: "success", id: 3, data: response(101) });
    expect(fresh.data).toEqual(response(101));
  });

  it("records errors and keeps the last good data", () => {
    let s = queryReducer(loaded(K1, 1, 100), { type: "start", id: 2, key: K1 });
    s = queryReducer(s, { type: "failure", id: 2, error: rateLimited });
    expect(s.status).toBe("error");
    expect(s.error).toEqual(rateLimited);
    expect(s.data).toEqual(response(100));
  });

  it("clears the error when a new request starts", () => {
    let s = queryReducer(initialQueryState(K1), { type: "start", id: 1, key: K1 });
    s = queryReducer(s, { type: "failure", id: 1, error: rateLimited });
    s = queryReducer(s, { type: "start", id: 2, key: K1 });
    expect(s.error).toBeUndefined();
    expect(s.status).toBe("loading");
  });

  it("resets to idle", () => {
    expect(queryReducer(loaded(K1, 1, 100), { type: "reset" })).toEqual(initialQueryState(null));
  });
});

describe("viewOf", () => {
  it("hides state that belongs to a different request key", () => {
    expect(viewOf(loaded(K1, 1, 100), K2)).toEqual({ status: "loading" });
    expect(viewOf(loaded(K1, 1, 100), null)).toEqual({ status: "idle" });
  });

  it("passes through state for the current key", () => {
    expect(viewOf(loaded(K1, 1, 100), K1).data).toEqual(response(100));
  });

  it("shows old data as loading under a new key only with keepPrevious", () => {
    const s = loaded(K1, 1, 100);
    expect(viewOf(s, K2, true)).toEqual({ status: "loading", data: response(100) });
    expect(viewOf(s, null, true)).toEqual({ status: "idle" });
  });
});
