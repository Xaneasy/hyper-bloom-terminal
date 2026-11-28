import { delayLabel, formatTime, MISSING, relativeAge } from "../lib/format";
import type { Provenance } from "../lib/types";
import { cx } from "./cx";
import "./ProvenanceBadge.css";

export interface ProvenanceBadgeProps {
  provenance: Provenance;
  /** Reference time for the "fetched N ago" tooltip line; defaults to render time. */
  now?: Date | number;
  className?: string;
}

function stamp(iso: string | null): string {
  return iso ? `${formatTime(iso)} (${iso})` : MISSING;
}

/** Full detail for the tooltip, one fact per line. */
export function provenanceDetail(p: Provenance, now: Date | number = Date.now()): string {
  return [
    `Source: ${p.source}`,
    `Delay: ${delayLabel(p.delay)}`,
    `As of: ${stamp(p.as_of)}`,
    `Fetched: ${stamp(p.fetched_at)}, ${relativeAge(p.fetched_at, now)}`,
    `Cache: ${p.cache_hit ? "hit (local store)" : "miss (fetched live)"}`,
  ].join("\n");
}

/**
 * Compact pill: source · delay · fetched time. The delay label is always
 * rendered because every value on screen must say how fresh it is.
 */
export function ProvenanceBadge({ provenance, now, className }: ProvenanceBadgeProps) {
  const label = delayLabel(provenance.delay);
  const detail = provenanceDetail(provenance, now);
  return (
    <span
      className={cx("hbt-prov", `hbt-prov--${provenance.delay.kind}`, className)}
      title={detail}
      aria-label={detail}
      data-delay={provenance.delay.kind}
    >
      <span className="hbt-prov__dot" aria-hidden="true" />
      <span className="hbt-prov__source">{provenance.source}</span>
      <span className="hbt-prov__sep" aria-hidden="true">
        ·
      </span>
      <span className="hbt-prov__delay">{label}</span>
      <span className="hbt-prov__sep" aria-hidden="true">
        ·
      </span>
      <span className="hbt-prov__time num">{formatTime(provenance.fetched_at)}</span>
    </span>
  );
}
