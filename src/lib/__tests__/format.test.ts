import { describe, it, expect } from "vitest";
import {
  delayLabel,
  formatChange,
  formatPct,
  formatPrice,
  formatTime,
  formatVolume,
  MISSING,
  relativeAge,
} from "../format";
import type { Delay } from "../types";

describe("formatPrice", () => {
  it.each([
    [189.5, undefined, "189.50"],
    [1234567.891, undefined, "1,234,567.89"],
    [0.12345, undefined, "0.1235"],
    [-0.5, undefined, "-0.5000"],
    [0, undefined, "0.00"],
    [1, undefined, "1.00"],
    [189.5, "USD", "$189.50"],
    [0.12345, "USD", "$0.1235"],
    [10, "EUR", "€10.00"],
    [123.4, "GBp", "123.40 GBp"],
    [123.4, "usd", "123.40 usd"],
    [5, "XYZ1", "5.00 XYZ1"],
  ])("formatPrice(%s, %s) = %s", (n, cur, expected) => {
    expect(formatPrice(n, cur)).toBe(expected);
  });

  it.each([null, undefined, NaN, Infinity])("returns the missing dash for %s", (n) => {
    expect(formatPrice(n)).toBe(MISSING);
    expect(formatPrice(n, "USD")).toBe(MISSING);
  });
});

describe("formatChange", () => {
  it.each([
    [1.234, "+1.23"],
    [-2.5, "-2.50"],
    [0, "0.00"],
    [0.0012, "+0.0012"],
    [-0.0049, "-0.0049"],
    [0.45, "+0.45"],
    [1500, "+1,500.00"],
  ])("formatChange(%s) = %s", (n, expected) => {
    expect(formatChange(n)).toBe(expected);
  });

  it("is null-safe", () => {
    expect(formatChange(null)).toBe(MISSING);
  });
});

describe("formatPct", () => {
  it.each([
    [1.25, "+1.25%"],
    [-0.5, "-0.50%"],
    [0, "0.00%"],
    [12.3456, "+12.35%"],
  ])("formatPct(%s) = %s", (n, expected) => {
    expect(formatPct(n)).toBe(expected);
  });

  it("is null-safe", () => {
    expect(formatPct(null)).toBe(MISSING);
    expect(formatPct(undefined)).toBe(MISSING);
  });
});

describe("formatVolume", () => {
  it.each([
    [0, "0"],
    [999, "999"],
    [1000, "1.00K"],
    [12_345, "12.35K"],
    [999_999, "1.00M"],
    [1_234_567, "1.23M"],
    [52_100_000, "52.10M"],
    [3_400_000_000, "3.40B"],
    [2_000_000_000_000, "2.00T"],
  ])("formatVolume(%s) = %s", (n, expected) => {
    expect(formatVolume(n)).toBe(expected);
  });

  it("is null-safe", () => {
    expect(formatVolume(null)).toBe(MISSING);
  });
});

describe("formatTime", () => {
  it("renders local HH:MM:SS with zero padding", () => {
    const iso = new Date(2026, 0, 2, 9, 5, 7).toISOString();
    expect(formatTime(iso)).toBe("09:05:07");
  });

  it("uses 24-hour time", () => {
    const iso = new Date(2026, 0, 2, 21, 30, 0).toISOString();
    expect(formatTime(iso)).toBe("21:30:00");
  });

  it.each([null, undefined, "", "not a date"])("returns the missing dash for %s", (iso) => {
    expect(formatTime(iso)).toBe(MISSING);
  });
});

describe("delayLabel", () => {
  it.each<[Delay, string]>([
    [{ kind: "real_time" }, "Real-time"],
    [{ kind: "delayed", minutes: 15 }, "Delayed 15m"],
    [{ kind: "delayed", minutes: null }, "Delayed"],
    [{ kind: "end_of_day" }, "End of day"],
  ])("delayLabel(%j) = %s", (delay, expected) => {
    expect(delayLabel(delay)).toBe(expected);
  });

  it("is null-safe", () => {
    expect(delayLabel(null)).toBe(MISSING);
  });
});

describe("relativeAge", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  it.each([
    ["2026-11-29T12:00:00Z", "just now"],
    ["2026-11-29T11:59:57Z", "just now"],
    ["2026-11-29T11:59:48Z", "12s ago"],
    ["2026-11-29T11:57:00Z", "3m ago"],
    ["2026-11-29T10:00:00Z", "2h ago"],
    ["2026-11-26T12:00:00Z", "3d ago"],
    ["2026-11-29T12:05:00Z", "just now"],
  ])("relativeAge(%s) = %s", (iso, expected) => {
    expect(relativeAge(iso, now)).toBe(expected);
  });

  it("accepts a Date for now", () => {
    expect(relativeAge("2026-11-29T11:59:00Z", new Date(now))).toBe("1m ago");
  });

  it("is null-safe", () => {
    expect(relativeAge(null, now)).toBe(MISSING);
    expect(relativeAge("garbage", now)).toBe(MISSING);
  });
});
