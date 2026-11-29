import { describe, expect, it, vi } from "vitest";
import { createSettingsIpc, parseKeyStatuses, parseSettings, redactSecret } from "../settingsIpc";
import {
  checkKeyValue,
  contactPatch,
  createLatestGate,
  keyRows,
  keyUnlocks,
  safeHelpUrl,
} from "../settingsModel";
import type { CapabilityStatus } from "../../../lib/types";

const status = (name: string, present: boolean, help = "https://finnhub.io/register") => ({
  name,
  label: `Label ${name}`,
  help_url: help,
  present,
});

const capabilities: CapabilityStatus[] = [
  {
    capability: "quote",
    available: true,
    providers: [
      { id: "yahoo", name: "Yahoo", needs_key: null, key_present: false },
      { id: "finnhub", name: "Finnhub", needs_key: "finnhub", key_present: false },
    ],
  },
  { capability: "bars", available: true, providers: [] },
];

describe("parseKeyStatuses", () => {
  it("copies only the contract fields (a stray value field is dropped)", () => {
    const [row] = parseKeyStatuses([{ ...status("finnhub", true), value: "SECRET" }]);
    expect(row).toEqual(status("finnhub", true));
    expect(JSON.stringify(row)).not.toContain("SECRET");
  });

  it.each([
    ["non-array", {}],
    ["unknown key name", [status("bogus", true)]],
    ["non-boolean present", [{ ...status("fred", true), present: "yes" }]],
  ])("throws a parse error for %s", (_, raw) => {
    expect(() => parseKeyStatuses(raw)).toThrow(expect.objectContaining({ kind: "parse" }));
  });
});

describe("parseSettings", () => {
  it("accepts a string or null contact", () => {
    expect(parseSettings({ edgar_contact: "a@b.co" })).toEqual({ edgar_contact: "a@b.co" });
    expect(parseSettings({})).toEqual({ edgar_contact: null });
  });
  it("rejects other shapes", () => {
    expect(() => parseSettings(null)).toThrow();
    expect(() => parseSettings({ edgar_contact: 5 })).toThrow();
  });
});

describe("redactSecret", () => {
  it("removes every occurrence of the secret from the message", () => {
    const err = { kind: "internal", message: "bad key abc123 / abc123", retryable: false } as const;
    expect(redactSecret(err, "abc123").message).toBe("bad key [redacted] / [redacted]");
  });
  it("leaves unrelated errors and empty secrets alone", () => {
    const err = { kind: "network", message: "offline", retryable: true } as const;
    expect(redactSecret(err, "abc123")).toBe(err);
    expect(redactSecret(err, "")).toBe(err);
  });
});

describe("createSettingsIpc", () => {
  it("sends the command contract and redacts the key from a rejection", async () => {
    const invoke = vi.fn().mockRejectedValue("keychain said no to hunter2");
    const ipc = createSettingsIpc(invoke);
    await expect(ipc.setApiKey("finnhub", "hunter2")).rejects.toMatchObject({
      message: "keychain said no to [redacted]",
    });
    expect(invoke).toHaveBeenCalledWith("set_api_key", { name: "finnhub", value: "hunter2" });
  });

  it("uses the documented command names", async () => {
    const invoke = vi.fn().mockResolvedValue([]);
    const ipc = createSettingsIpc(invoke);
    await ipc.keyStatus();
    await ipc.deleteApiKey("fred");
    expect(invoke).toHaveBeenCalledWith("key_status", undefined);
    expect(invoke).toHaveBeenCalledWith("delete_api_key", { name: "fred" });
  });
});

describe("keyRows", () => {
  it("reports set / not set and what each key unlocks", () => {
    const rows = keyRows(
      [
        { name: "finnhub", label: "Finnhub", help_url: "https://finnhub.io", present: true },
        { name: "fred", label: "FRED", help_url: "https://fred.stlouisfed.org", present: false },
      ],
      capabilities,
    );
    expect(rows[0]).toMatchObject({ statusText: "Saved in Keychain", unlocks: ["quote"] });
    expect(rows[1]).toMatchObject({ statusText: "Not set", unlocks: [] });
  });

  it("has no unlocks before capabilities load", () => {
    expect(keyUnlocks("finnhub", undefined)).toEqual([]);
  });
});

describe("safeHelpUrl", () => {
  it("only passes https links", () => {
    expect(safeHelpUrl("https://finnhub.io/register")).toBe("https://finnhub.io/register");
    expect(safeHelpUrl("http://x.io")).toBeNull();
    expect(safeHelpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHelpUrl("not a url")).toBeNull();
  });
});

describe("checkKeyValue / contactPatch", () => {
  it("trims a pasted key and rejects blank without echoing input", () => {
    expect(checkKeyValue("  abc\n")).toEqual({ ok: true, value: "abc" });
    const blank = checkKeyValue("   ");
    expect(blank.ok).toBe(false);
  });

  it("blank contact clears, a non-email is rejected, an email is patched", () => {
    expect(contactPatch("  ")).toEqual({ ok: true, patch: { edgar_contact: null } });
    expect(contactPatch("nope").ok).toBe(false);
    expect(contactPatch(" me@x.io ")).toEqual({ ok: true, patch: { edgar_contact: "me@x.io" } });
  });
});

describe("createLatestGate", () => {
  it("accepts only the newest request", () => {
    const gate = createLatestGate();
    const first = gate.begin();
    const second = gate.begin();
    expect(gate.accept(first)).toBe(false);
    expect(gate.accept(second)).toBe(true);
  });

  it("accepts a lone request", () => {
    const gate = createLatestGate();
    expect(gate.accept(gate.begin())).toBe(true);
  });
});
