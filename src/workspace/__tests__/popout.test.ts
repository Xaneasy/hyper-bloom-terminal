import { describe, it, expect } from "vitest";
import { parseBootMode, parsePopoutEntry, parsePopoutStateEvent } from "../popout";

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
