import { describe, it, expect } from "vitest";
import { bollinger, ema, rsi, sma, type Series } from "../indicators";

function expectSeries(actual: Series, expected: Series) {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((e, i) => {
    if (e === null) expect(actual[i], `index ${i}`).toBeNull();
    else expect(actual[i], `index ${i}`).toBeCloseTo(e, 10);
  });
}

function expectNoNaN(s: Series) {
  for (const v of s) if (v !== null) expect(Number.isFinite(v)).toBe(true);
}

describe("sma", () => {
  it("averages each trailing window", () => {
    expectSeries(sma([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
    expectSeries(sma([10, 20, 60], 2), [null, 15, 40]);
  });

  it("is the input itself for period 1", () => {
    expectSeries(sma([3, 1, 4], 1), [3, 1, 4]);
  });

  it("is all warm-up when the period exceeds the data", () => {
    expectSeries(sma([1, 2], 3), [null, null]);
    expect(sma([], 3)).toEqual([]);
  });

  it("rejects non-positive or fractional periods", () => {
    expect(() => sma([1, 2, 3], 0)).toThrow(RangeError);
    expect(() => sma([1, 2, 3], -2)).toThrow(RangeError);
    expect(() => sma([1, 2, 3], 1.5)).toThrow(RangeError);
  });

  it("rejects non-finite input rather than emitting NaN", () => {
    expect(() => sma([1, Number.NaN, 3], 2)).toThrow(/index 1/);
    expect(() => sma([1, Infinity], 1)).toThrow(RangeError);
  });
});

describe("ema", () => {
  it("seeds with the SMA and then smooths with alpha 2/(n+1)", () => {
    // alpha = 2/3; seed = (2+4)/2 = 3; 2/3*6+1/3*3 = 5; 2/3*8+5/3 = 7; 2/3*20+7/3 = 47/3.
    expectSeries(ema([2, 4, 6, 8, 20], 2), [null, 3, 5, 7, 47 / 3]);
  });

  it("tracks a constant series exactly", () => {
    expectSeries(ema([5, 5, 5, 5], 3), [null, null, 5, 5]);
  });

  it("is all warm-up when the period exceeds the data", () => {
    expectSeries(ema([1, 2], 5), [null, null]);
  });

  it("rejects bad periods", () => {
    expect(() => ema([1, 2], 0)).toThrow(RangeError);
  });
});

describe("rsi", () => {
  it("uses Wilder smoothing after the first n changes", () => {
    // Changes: +1, -1, +1, +1. Seed gain 0.5 / loss 0.5 -> 50.
    // Then gain (0.5+1)/2=0.75, loss 0.25 -> RS 3 -> 75; gain 0.875, loss 0.125 -> RS 7 -> 87.5.
    expectSeries(rsi([1, 2, 1, 2, 3], 2), [null, null, 50, 75, 87.5]);
  });

  it("is 100 for only gains and 0 for only losses", () => {
    expectSeries(rsi([1, 2, 3, 4], 2), [null, null, 100, 100]);
    expectSeries(rsi([4, 3, 2, 1], 2), [null, null, 0, 0]);
  });

  it("reads a flat series as neutral 50, never NaN", () => {
    const out = rsi([7, 7, 7, 7, 7], 2);
    expectSeries(out, [null, null, 50, 50, 50]);
    expectNoNaN(out);
  });

  it("needs n + 1 values and defaults to 14", () => {
    expectSeries(rsi([1, 2, 3], 3), [null, null, null]);
    const values = Array.from({ length: 16 }, (_, i) => i);
    const out = rsi(values);
    expect(out.slice(0, 14).every((v) => v === null)).toBe(true);
    expect(out[14]).toBe(100);
  });

  it("rejects bad periods", () => {
    expect(() => rsi([1, 2, 3], 0)).toThrow(RangeError);
  });
});

describe("bollinger", () => {
  it("puts bands k population standard deviations from the SMA", () => {
    const { mid, upper, lower } = bollinger([1, 2, 3, 4, 5], 3, 2);
    // Each window is x-1, x, x+1: population sd = sqrt(2/3).
    const w = 2 * Math.sqrt(2 / 3);
    expectSeries(mid, [null, null, 2, 3, 4]);
    expectSeries(upper, [null, null, 2 + w, 3 + w, 4 + w]);
    expectSeries(lower, [null, null, 2 - w, 3 - w, 4 - w]);
  });

  it("collapses onto the mid for a constant series", () => {
    const { mid, upper, lower } = bollinger([3, 3, 3], 2, 2);
    expectSeries(upper, mid);
    expectSeries(lower, mid);
    expectNoNaN(upper);
  });

  it("defaults to 20 periods and 2 deviations", () => {
    const values = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 9 : 11));
    const { mid, upper, lower } = bollinger(values);
    expect(mid[18]).toBeNull();
    expect(mid[19]).toBeCloseTo(10, 10);
    expect(upper[19]).toBeCloseTo(12, 10);
    expect(lower[19]).toBeCloseTo(8, 10);
  });

  it("is all warm-up when the period exceeds the data", () => {
    const { mid, upper, lower } = bollinger([1, 2], 5);
    for (const s of [mid, upper, lower]) expectSeries(s, [null, null]);
  });

  it("rejects bad periods and widths", () => {
    expect(() => bollinger([1, 2, 3], 0)).toThrow(RangeError);
    expect(() => bollinger([1, 2, 3], 2, -1)).toThrow(RangeError);
    expect(() => bollinger([1, 2, 3], 2, Number.NaN)).toThrow(RangeError);
  });
});
