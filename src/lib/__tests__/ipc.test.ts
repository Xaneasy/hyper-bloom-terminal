import { describe, it, expect } from "vitest";
import { createIpc, toHbtError, type InvokeFn } from "../ipc";
import { isHbtError, type CapabilityStatus, type DataResponse, type HbtError } from "../types";

const provenance = {
  source: "yahoo",
  fetched_at: "2026-11-29T12:00:00Z",
  as_of: null,
  delay: { kind: "delayed" as const, minutes: 15 },
  cache_hit: false,
};

function fakeInvoke(result: () => Promise<unknown>) {
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  const invoke = ((cmd: string, args?: Record<string, unknown>) => {
    calls.push({ cmd, args });
    return result();
  }) as InvokeFn;
  return { invoke, calls };
}

describe("isHbtError", () => {
  it("accepts a well-formed error", () => {
    expect(isHbtError({ kind: "network", message: "x", retryable: true })).toBe(true);
  });

  it.each([
    null,
    "boom",
    { kind: "network", message: "x" },
    { kind: "bogus", message: "x", retryable: false },
    { kind: "network", message: 1, retryable: false },
  ])("rejects %j", (x) => {
    expect(isHbtError(x)).toBe(false);
  });
});

describe("toHbtError", () => {
  it("passes an HbtError through unchanged", () => {
    const err: HbtError = { kind: "rate_limited", message: "slow down", retryable: true };
    expect(toHbtError(err)).toBe(err);
  });

  it.each<[unknown, string]>([
    ["plain string", "plain string"],
    [new Error("thrown"), "thrown"],
    [{ message: "object with message" }, "object with message"],
    [{ code: 7 }, '{"code":7}'],
    [{ kind: "unknown_kind", message: "odd", retryable: true }, "odd"],
    [undefined, "Unknown error"],
    ["", "Unknown error"],
    [42, "42"],
  ])("normalizes %j to internal", (input, message) => {
    expect(toHbtError(input)).toEqual({ kind: "internal", message, retryable: false });
  });
});

describe("createIpc", () => {
  it("query calls the query command with { req }", async () => {
    const response: DataResponse = {
      kind: "quote",
      data: {
        symbol: "AAPL",
        name: "Apple Inc.",
        price: 190,
        prev_close: 188,
        change: 2,
        change_pct: 1.06,
        open: 189,
        day_high: 191,
        day_low: 187.5,
        volume: 1000,
        currency: "USD",
        exchange: "NMS",
        market_time: "2026-11-29T11:45:00Z",
      },
      provenance,
    };
    const { invoke, calls } = fakeInvoke(() => Promise.resolve(response));
    const ipc = createIpc(invoke);

    const res = await ipc.query({ kind: "quote", symbol: "AAPL" });

    expect(calls).toEqual([{ cmd: "query", args: { req: { kind: "quote", symbol: "AAPL" } } }]);
    expect(res.data.symbol).toBe("AAPL");
  });

  it("query forwards bars requests verbatim", async () => {
    const { invoke, calls } = fakeInvoke(() =>
      Promise.resolve({
        kind: "bars",
        data: { symbol: "MSFT", interval: "1d", bars: [] },
        provenance,
      }),
    );
    const req = {
      kind: "bars" as const,
      symbol: "MSFT",
      interval: "1d" as const,
      span: { kind: "range" as const, range: "1y" as const },
    };
    const res = await createIpc(invoke).query(req);
    expect(calls[0]).toEqual({ cmd: "query", args: { req } });
    expect(res.data.bars).toEqual([]);
  });

  it("listCapabilities calls list_capabilities with no args", async () => {
    const caps: CapabilityStatus[] = [
      {
        capability: "quote",
        available: true,
        providers: [{ id: "yahoo", name: "Yahoo Finance", needs_key: null, key_present: false }],
      },
    ];
    const { invoke, calls } = fakeInvoke(() => Promise.resolve(caps));
    await expect(createIpc(invoke).listCapabilities()).resolves.toEqual(caps);
    expect(calls).toEqual([{ cmd: "list_capabilities", args: undefined }]);
  });

  it("rethrows backend HbtErrors as-is", async () => {
    const err: HbtError = { kind: "not_found", message: "no such symbol", retryable: false };
    const { invoke } = fakeInvoke(() => Promise.reject(err));
    await expect(createIpc(invoke).query({ kind: "quote", symbol: "ZZZZ" })).rejects.toBe(err);
  });

  it("normalizes string rejections to internal errors", async () => {
    const { invoke } = fakeInvoke(() => Promise.reject("command query not found"));
    await expect(createIpc(invoke).listCapabilities()).rejects.toEqual({
      kind: "internal",
      message: "command query not found",
      retryable: false,
    });
  });

  it("normalizes synchronous throws too", async () => {
    const invoke = (() => {
      throw new TypeError("window.__TAURI_INTERNALS__ is undefined");
    }) as InvokeFn;
    await expect(createIpc(invoke).listCapabilities()).rejects.toEqual({
      kind: "internal",
      message: "window.__TAURI_INTERNALS__ is undefined",
      retryable: false,
    });
  });
});
