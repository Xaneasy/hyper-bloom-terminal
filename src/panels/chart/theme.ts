/**
 * The chart draws on a canvas, which can't resolve CSS variables, so the tokens are read
 * from the container's computed style. Fallbacks mirror tokens.css and only apply if a
 * token is missing (e.g. the stylesheet failed to load).
 */
export interface ChartTheme {
  background: string;
  text: string;
  grid: string;
  border: string;
  fontFamily: string;
  up: string;
  down: string;
  upVolume: string;
  downVolume: string;
  /** Indicator line colours, cycled in toggle order. */
  lines: string[];
  band: string;
}

const TOKENS = {
  background: ["--bg-1", "#15181c"],
  text: ["--text-secondary", "#a9b0b9"],
  grid: ["--border-subtle", "rgba(200, 208, 218, 0.07)"],
  border: ["--border", "rgba(200, 208, 218, 0.12)"],
  fontFamily: ["--font-ui", "system-ui, sans-serif"],
  up: ["--up", "#5fb38a"],
  down: ["--down", "#d9706b"],
  band: ["--silver-3", "#8a929c"],
} as const;

const LINE_TOKENS: ReadonlyArray<readonly [string, string]> = [
  ["--link-blue", "#6b8fc5"],
  ["--link-yellow", "#c9b16a"],
  ["--silver-1", "#e4e8ed"],
  ["--status-delayed", "#d1a65a"],
  ["--link-red", "#c56b6b"],
];

// Volume columns sit behind the candles, so they're drawn translucent.
const VOLUME_ALPHA = 0.45;

/** "#rrggbb" or "#rgb" with an alpha; any other format is returned unchanged. */
export function withAlpha(color: string, alpha: number): string {
  const hex = color.trim().replace(/^#/, "");
  const full = /^[0-9a-f]{3}$/i.test(hex)
    ? [...hex].map((c) => c + c).join("")
    : /^[0-9a-f]{6}$/i.test(hex)
      ? hex
      : null;
  if (full === null) return color;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function readChartTheme(read: (token: string) => string): ChartTheme {
  const get = ([token, fallback]: readonly [string, string]) => read(token).trim() || fallback;
  const up = get(TOKENS.up);
  const down = get(TOKENS.down);
  return {
    background: get(TOKENS.background),
    text: get(TOKENS.text),
    grid: get(TOKENS.grid),
    border: get(TOKENS.border),
    fontFamily: get(TOKENS.fontFamily),
    up,
    down,
    upVolume: withAlpha(up, VOLUME_ALPHA),
    downVolume: withAlpha(down, VOLUME_ALPHA),
    lines: LINE_TOKENS.map(get),
    band: get(TOKENS.band),
  };
}

export function themeFromElement(el: Element): ChartTheme {
  const style = getComputedStyle(el);
  return readChartTheme((token) => style.getPropertyValue(token));
}
