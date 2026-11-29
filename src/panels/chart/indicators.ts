/**
 * Technical indicators over a price series. Every output is aligned to its input:
 * index i describes values[i], and the warm-up indices that lack enough history are null
 * (never a padded or guessed number).
 */

export type Series = Array<number | null>;

export interface BollingerBands {
  mid: Series;
  upper: Series;
  lower: Series;
}

function checkPeriod(n: number, name: string): void {
  if (!Number.isInteger(n) || n <= 0) {
    throw new RangeError(`${name} period must be a positive integer, got ${n}`);
  }
}

function checkValues(values: readonly number[], name: string): void {
  const bad = values.findIndex((v) => !Number.isFinite(v));
  if (bad !== -1) throw new RangeError(`${name} input has a non-finite value at index ${bad}`);
}

function nulls(length: number): Series {
  return new Array<number | null>(length).fill(null);
}

function windowMean(values: readonly number[], end: number, n: number): number {
  let sum = 0;
  for (let j = end - n + 1; j <= end; j++) sum += values[j];
  return sum / n;
}

/** Simple moving average. */
export function sma(values: readonly number[], n: number): Series {
  checkPeriod(n, "SMA");
  checkValues(values, "SMA");
  const out = nulls(values.length);
  // Summing each window afresh (rather than a running sum) avoids drift over long series.
  for (let i = n - 1; i < values.length; i++) out[i] = windowMean(values, i, n);
  return out;
}

/** Exponential moving average, seeded with the SMA of the first n values. */
export function ema(values: readonly number[], n: number): Series {
  checkPeriod(n, "EMA");
  checkValues(values, "EMA");
  const out = nulls(values.length);
  if (values.length < n) return out;
  const alpha = 2 / (n + 1);
  let prev = windowMean(values, n - 1, n);
  out[n - 1] = prev;
  for (let i = n; i < values.length; i++) {
    prev = alpha * values[i] + (1 - alpha) * prev;
    out[i] = prev;
  }
  return out;
}

/**
 * Relative strength index with Wilder smoothing. Needs n price changes, so the first value
 * lands at index n. A window with no movement at all reads 50 (neutral) rather than 0/0.
 */
export function rsi(values: readonly number[], n = 14): Series {
  checkPeriod(n, "RSI");
  checkValues(values, "RSI");
  const out = nulls(values.length);
  if (values.length <= n) return out;

  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / n;
  let avgLoss = loss / n;
  out[n] = rsiValue(avgGain, avgLoss);

  for (let i = n + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    avgGain = (avgGain * (n - 1) + Math.max(d, 0)) / n;
    avgLoss = (avgLoss * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = rsiValue(avgGain, avgLoss);
  }
  return out;
}

function rsiValue(avgGain: number, avgLoss: number): number {
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

/** Bollinger bands: SMA mid with bands k population standard deviations away. */
export function bollinger(values: readonly number[], n = 20, k = 2): BollingerBands {
  checkPeriod(n, "Bollinger");
  if (!Number.isFinite(k) || k < 0) {
    throw new RangeError(`Bollinger width must be a finite number >= 0, got ${k}`);
  }
  const mid = sma(values, n);
  const upper = nulls(values.length);
  const lower = nulls(values.length);
  for (let i = n - 1; i < values.length; i++) {
    const m = mid[i] as number;
    let sq = 0;
    for (let j = i - n + 1; j <= i; j++) sq += (values[j] - m) ** 2;
    const sd = Math.sqrt(sq / n);
    upper[i] = m + k * sd;
    lower[i] = m - k * sd;
  }
  return { mid, upper, lower };
}
