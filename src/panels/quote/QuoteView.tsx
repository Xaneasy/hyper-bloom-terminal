import { ProvenanceBadge } from "../../components";
import {
  formatChange,
  formatPct,
  formatPrice,
  formatTime,
  formatVolume,
  MISSING,
} from "../../lib/format";
import type { Provenance, Quote } from "../../lib/types";
import "./Quote.css";

export interface QuoteViewProps {
  quote: Quote;
  provenance: Provenance;
  /** Reference time for the provenance tooltip; defaults to render time. */
  now?: Date | number;
}

type Direction = "up" | "down" | "flat";

/** Falls back to change_pct when the source omits the absolute change. */
export function direction(quote: Quote): Direction {
  const move = quote.change ?? quote.change_pct;
  if (move === null || !Number.isFinite(move) || move === 0) return "flat";
  return move > 0 ? "up" : "down";
}

export function QuoteView({ quote, provenance, now }: QuoteViewProps) {
  const dir = direction(quote);
  const rows: Array<[string, string, boolean]> = [
    ["Open", formatPrice(quote.open, quote.currency), true],
    ["Day high", formatPrice(quote.day_high, quote.currency), true],
    ["Day low", formatPrice(quote.day_low, quote.currency), true],
    ["Prev close", formatPrice(quote.prev_close, quote.currency), true],
    ["Volume", formatVolume(quote.volume), true],
    ["Exchange", quote.exchange ?? MISSING, false],
    ["Market time", formatTime(quote.market_time), true],
  ];

  return (
    <div className="hbt-quote">
      <div className="hbt-quote__id">
        <span className="hbt-quote__symbol">{quote.symbol}</span>
        <span className="hbt-quote__name">{quote.name ?? MISSING}</span>
      </div>
      <div className="hbt-quote__headline">
        <span className="hbt-quote__price num">{formatPrice(quote.price, quote.currency)}</span>
        <span className={`hbt-quote__change num ${dir}`} data-direction={dir}>
          <span>{formatChange(quote.change)}</span>
          <span>({formatPct(quote.change_pct)})</span>
        </span>
      </div>
      <dl className="hbt-quote__grid">
        {rows.map(([label, value, numeric]) => (
          <div className="hbt-quote__cell" key={label}>
            <dt>{label}</dt>
            <dd className={numeric ? "num" : undefined}>{value}</dd>
          </div>
        ))}
      </dl>
      <div className="hbt-quote__footer">
        <ProvenanceBadge provenance={provenance} now={now} />
      </div>
    </div>
  );
}
