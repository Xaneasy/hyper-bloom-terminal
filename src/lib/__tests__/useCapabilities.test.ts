import { describe, expect, it, vi } from "vitest";
import {
  CAPABILITIES_CHANGED_EVENT,
  watchCapabilities,
  type CapabilitiesState,
  type ListenFn,
} from "../useCapabilities";
import type { CapabilityStatus } from "../types";

const flush = () => new Promise((r) => setTimeout(r, 0));

const list = (available: boolean): CapabilityStatus[] => [
  { capability: "quote", available, providers: [] },
];

/** A fake event bus: `emit` calls the handler registered through `listen`. */
function fakeListen() {
  const handlers: Array<() => void> = [];
  const unlisten = vi.fn();
  const listen: ListenFn = (event, handler) => {
    expect(event).toBe(CAPABILITIES_CHANGED_EVENT);
    handlers.push(() => handler({ payload: undefined as never }));
    return Promise.resolve(unlisten);
  };
  return { listen, emit: () => handlers.forEach((h) => h()), unlisten };
}

describe("watchCapabilities", () => {
  it("loads once the subscription is live, then reloads on each change event", async () => {
    const bus = fakeListen();
    const fetch = vi.fn().mockResolvedValueOnce(list(false)).mockResolvedValueOnce(list(true));
    const states: CapabilitiesState[] = [];
    watchCapabilities({ fetch, listen: bus.listen }, (s) => states.push(s));
    await flush();
    expect(states).toEqual([{ status: "ok", data: list(false) }]);
    bus.emit();
    await flush();
    expect(states[states.length - 1]).toEqual({ status: "ok", data: list(true) });
  });

  it("drops a slow older fetch that resolves after a newer one", async () => {
    const bus = fakeListen();
    let resolveSlow: (v: CapabilityStatus[]) => void = () => {};
    const fetch = vi
      .fn()
      .mockReturnValueOnce(new Promise<CapabilityStatus[]>((r) => (resolveSlow = r)))
      .mockResolvedValueOnce(list(true));
    const states: CapabilitiesState[] = [];
    watchCapabilities({ fetch, listen: bus.listen }, (s) => states.push(s));
    await flush();
    bus.emit();
    await flush();
    resolveSlow(list(false));
    await flush();
    expect(states).toEqual([{ status: "ok", data: list(true) }]);
  });

  it("reports a failed fetch as an error state", async () => {
    const bus = fakeListen();
    const fetch = vi.fn().mockRejectedValue("boom");
    const states: CapabilitiesState[] = [];
    watchCapabilities({ fetch, listen: bus.listen }, (s) => states.push(s));
    await flush();
    expect(states[0]).toMatchObject({ status: "error", error: { message: "boom" } });
  });

  it("surfaces a failed subscription instead of silently going stale", async () => {
    const listen: ListenFn = () => Promise.reject("no events");
    const states: CapabilitiesState[] = [];
    watchCapabilities({ fetch: vi.fn(), listen }, (s) => states.push(s));
    await flush();
    expect(states[0]).toMatchObject({ status: "error" });
    if (states[0].status === "error") {
      expect(states[0].error.message).toContain("Live provider updates unavailable");
    }
  });

  it("unsubscribes on dispose, even before listen resolves, and reports nothing after", async () => {
    const bus = fakeListen();
    const fetch = vi.fn().mockResolvedValue(list(true));
    const states: CapabilitiesState[] = [];
    const stop = watchCapabilities({ fetch, listen: bus.listen }, (s) => states.push(s));
    stop();
    await flush();
    expect(bus.unlisten).toHaveBeenCalledTimes(1);
    expect(states).toEqual([]);
  });
});
