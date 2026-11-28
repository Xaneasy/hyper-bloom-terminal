import type { Delay } from "./types";

/** Shown wherever a value is missing. Never substitute a fake number. */
export const MISSING = "—";

// Fixed locale so the terminal renders the same everywhere and tests are deterministic.
const LOCALE = "en-US";

type Num = number | null | undefined;

function isNum(n: Num): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

/** Sub-dollar instruments (penny stocks, FX, crypto) need more precision to be useful. */
function priceDecimals(n: number): number {
  return Math.abs(n) < 1 && n !== 0 ? 4 : 2;
}

function fixed(n: number, decimals: number): string {
  return n.toLocaleString(LOCALE, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function sign(n: number): string {
  return n > 0 ? "+" : n < 0 ? "-" : "";
}

export function formatPrice(n: Num, currency?: string | null): string {
  if (!isNum(n)) return MISSING;
  const decimals = priceDecimals(n);
  if (!currency) return fixed(n, decimals);
  // Intl matches codes case-insensitively, so "GBp" (pence) would render as pounds: a 100x error.
  // Only strict ISO 4217 codes get a symbol; anything else keeps its raw code.
  if (!/^[A-Z]{3}$/.test(currency)) return `${fixed(n, decimals)} ${currency}`;
  try {
    return n.toLocaleString(LOCALE, {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
  } catch (err) {
    // Well-formed but unknown to this runtime's Intl data: show the code rather than fail.
    if (err instanceof RangeError) return `${fixed(n, decimals)} ${currency}`;
    throw err;
  }
}

/** Absolute change with explicit sign. Tiny moves get 4 dp so they don't round to 0.00. */
export function formatChange(n: Num): string {
  if (!isNum(n)) return MISSING;
  const decimals = Math.abs(n) < 0.01 && n !== 0 ? 4 : 2;
  return `${sign(n)}${fixed(Math.abs(n), decimals)}`;
}

/** Input is already a percent (1.25 means +1.25%), per the Quote contract. */
export function formatPct(n: Num): string {
  if (!isNum(n)) return MISSING;
  return `${sign(n)}${fixed(Math.abs(n), 2)}%`;
}

const VOLUME_UNITS = [
  { div: 1e12, suffix: "T" },
  { div: 1e9, suffix: "B" },
  { div: 1e6, suffix: "M" },
  { div: 1e3, suffix: "K" },
];

export function formatVolume(n: Num): string {
  if (!isNum(n)) return MISSING;
  const abs = Math.abs(n);
  const neg = n < 0 ? "-" : "";
  if (abs < 1000) return `${neg}${Math.round(abs)}`;
  // Walk from the smallest unit up so 999,999 becomes "1.00M" rather than "1000.00K".
  for (let i = VOLUME_UNITS.length - 1; i >= 0; i--) {
    const { div, suffix } = VOLUME_UNITS[i];
    const scaled = Number((abs / div).toFixed(2));
    if (scaled < 1000 || i === 0) return `${neg}${scaled.toFixed(2)}${suffix}`;
  }
  return MISSING;
}

function parseTime(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Local wall-clock time, 24h HH:MM:SS. */
export function formatTime(iso: string | null | undefined): string {
  const d = parseTime(iso);
  if (!d) return MISSING;
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function delayLabel(delay: Delay | null | undefined): string {
  if (!delay) return MISSING;
  switch (delay.kind) {
    case "real_time":
      return "Real-time";
    case "delayed":
      return delay.minutes === null ? "Delayed" : `Delayed ${delay.minutes}m`;
    case "end_of_day":
      return "End of day";
  }
}

/** Compact age like "12s ago". Future times (clock skew) read as "just now". */
export function relativeAge(
  iso: string | null | undefined,
  now: Date | number = Date.now(),
): string {
  const d = parseTime(iso);
  if (!d) return MISSING;
  const nowMs = typeof now === "number" ? now : now.getTime();
  if (!Number.isFinite(nowMs)) return MISSING;
  const secs = Math.floor((nowMs - d.getTime()) / 1000);
  if (secs < 5) return "just now";
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
