import { beforeEach, describe, it, expect, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  closeMainWindow,
  closePopout,
  getPopoutState,
  parseBootMode,
  parsePopoutEntry,
  parsePopoutSnapshot,
  parsePopoutStateEvent,
  updatePopoutState,
} from "../popout";

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn(),
}));

const invokeMock = vi.mocked(invoke);

const entry = { instanceId: "i1", panelId: "quote", panelParams: {}, linkGroup: null };

describe("parsePopoutSnapshot", () => {
  it("accepts Rust's { state, seq }", () => {
    expect(parsePopoutSnapshot({ state: entry, seq: 3 })).toEqual({ entry, seq: 3 });
    expect(parsePopoutSnapshot({ state: entry, seq: 0 })).toEqual({ entry, seq: 0 });
  });

  it.each([
    null,
    entry,
    { state: entry },
    { state: entry, seq: -1 },
    { state: entry, seq: 1.5 },
    { state: entry, seq: "1" },
    { state: { panelId: "quote" }, seq: 1 },
  ])("rejects %j", (raw) => {
    expect(parsePopoutSnapshot(raw)).toBeNull();
  });
});

describe("window commands", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("reads the entry out of the snapshot for main", async () => {
    invokeMock.mockResolvedValue({ state: entry, seq: 7 });
    await expect(getPopoutState("panel-1")).resolves.toEqual(entry);
    expect(invokeMock).toHaveBeenCalledWith("get_popout_state", { label: "panel-1" });
  });

  it("sends the seq with every update", async () => {
    invokeMock.mockResolvedValue(undefined);
    await updatePopoutState("panel-1", entry, 4);
    expect(invokeMock).toHaveBeenCalledWith("update_popout_state", {
      label: "panel-1",
      seq: 4,
      stateJson: JSON.stringify(entry),
    });
  });

  it("closes pop-outs and main through Rust", async () => {
    invokeMock.mockResolvedValue(undefined);
    await closePopout("panel-1");
    await closeMainWindow();
    expect(invokeMock.mock.calls).toEqual([
      ["close_popout", { label: "panel-1" }],
      ["close_main_window", undefined],
    ]);
  });

  it("treats a pop-out that is already gone as closed", async () => {
    invokeMock.mockRejectedValue({ kind: "not_found", message: "gone", retryable: false });
    await expect(closePopout("panel-1")).resolves.toBeUndefined();
  });

  it("rejects other close failures", async () => {
    const refused = { kind: "invalid_request", message: "only main", retryable: false };
    invokeMock.mockRejectedValue(refused);
    await expect(closePopout("panel-1")).rejects.toEqual(refused);
  });
});

describe("parseBootMode", () => {
  it.each([
    ["", { mode: "main" }],
    ["?", { mode: "main" }],
    ["?mode=main", { mode: "main" }],
    ["?mode=POPOUT&id=panel-1", { mode: "main" }],
    ["?id=panel-1", { mode: "main" }],
    ["?mode=popout&id=panel-0123abcd", { mode: "popout", id: "panel-0123abcd" }],
    ["mode=popout&id=panel-1", { mode: "popout", id: "panel-1" }],
    ["?id=panel-2&mode=popout&extra=1", { mode: "popout", id: "panel-2" }],
    ["?mode=popout&id=%20panel-3%20", { mode: "popout", id: "panel-3" }],
    // Still a pop-out, so the window shows an error rather than a second main workspace.
    ["?mode=popout", { mode: "popout", id: "" }],
    ["?mode=popout&id=", { mode: "popout", id: "" }],
  ])("%j -> %j", (search, expected) => {
    expect(parseBootMode(search)).toEqual(expected);
  });
});

describe("parsePopoutEntry", () => {
  const valid = {
    instanceId: "i1",
    panelId: "quote",
    panelParams: { symbol: "AAPL" },
    linkGroup: "red",
  };

  it("accepts a full entry", () => {
    expect(parsePopoutEntry(valid)).toEqual(valid);
  });

  it("defaults a missing link group and params to null", () => {
    expect(parsePopoutEntry({ instanceId: "i1", panelId: "quote" })).toEqual({
      instanceId: "i1",
      panelId: "quote",
      panelParams: null,
      linkGroup: null,
    });
  });

  it.each([
    null,
    "x",
    { ...valid, instanceId: "" },
    { ...valid, panelId: 3 },
    { ...valid, linkGroup: "purple" },
  ])("rejects %j", (raw) => {
    expect(parsePopoutEntry(raw)).toBeNull();
  });
});

describe("parsePopoutStateEvent", () => {
  it("parses the Rust payload", () => {
    expect(
      parsePopoutStateEvent({
        label: "panel-1",
        state: { instanceId: "i1", panelId: "quote", panelParams: {}, linkGroup: null },
      }),
    ).toEqual({
      label: "panel-1",
      state: { instanceId: "i1", panelId: "quote", panelParams: {}, linkGroup: null },
    });
  });

  it("keeps the label but nulls an unusable state, so main can still forget the window", () => {
    expect(parsePopoutStateEvent({ label: "panel-1", state: 42 })).toEqual({
      label: "panel-1",
      state: null,
    });
  });

  it("rejects a payload without a label", () => {
    expect(parsePopoutStateEvent({ state: {} })).toBeNull();
  });
});
