import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  Bubble,
  BubbleBody,
  EmptyState,
  ErrorState,
  PanelHeader,
  ProvenanceBadge,
  provenanceDetail,
} from "..";
import type { Delay, HbtError, Provenance } from "../../lib/types";

const prov = (delay: Delay, extra: Partial<Provenance> = {}): Provenance => ({
  source: "yahoo",
  fetched_at: "2026-11-29T12:00:00Z",
  as_of: "2026-11-29T11:45:00Z",
  delay,
  cache_hit: false,
  ...extra,
});

const noop = () => {};

describe("Bubble", () => {
  it("renders a labelled section with children", () => {
    const html = renderToStaticMarkup(
      <Bubble aria-label="Quote" className="extra">
        <BubbleBody>inside</BubbleBody>
      </Bubble>,
    );
    expect(html).toContain('aria-label="Quote"');
    expect(html).toContain('class="hbt-bubble extra"');
    expect(html).toContain("inside");
  });
});

describe("PanelHeader", () => {
  it("renders title, mnemonic, symbol and actions", () => {
    const html = renderToStaticMarkup(
      <PanelHeader title="Description" mnemonic="DES" symbol="AAPL" actions={<b>act</b>} />,
    );
    expect(html).toContain("Description");
    expect(html).toContain(">DES<");
    expect(html).toContain(">AAPL<");
    expect(html).toContain("<b>act</b>");
  });

  it("omits optional parts when not given", () => {
    const html = renderToStaticMarkup(<PanelHeader title="Quote" />);
    expect(html).not.toContain("hbt-panel-header__mnemonic");
    expect(html).not.toContain("hbt-panel-header__symbol");
    expect(html).not.toContain("hbt-panel-header__actions");
  });
});

describe("ProvenanceBadge", () => {
  it.each<[Delay, string]>([
    [{ kind: "real_time" }, "Real-time"],
    [{ kind: "delayed", minutes: 15 }, "Delayed 15m"],
    [{ kind: "delayed", minutes: null }, "Delayed"],
    [{ kind: "end_of_day" }, "End of day"],
  ])("shows source and delay label for %j", (delay, label) => {
    const html = renderToStaticMarkup(<ProvenanceBadge provenance={prov(delay)} />);
    expect(html).toContain(">yahoo<");
    expect(html).toContain(`>${label}<`);
    expect(html).toContain(`hbt-prov--${delay.kind}`);
  });

  it("puts full detail in the tooltip", () => {
    const now = Date.parse("2026-11-29T12:00:30Z");
    const detail = provenanceDetail(prov({ kind: "real_time" }, { cache_hit: true }), now);
    expect(detail).toContain("Source: yahoo");
    expect(detail).toContain("Delay: Real-time");
    expect(detail).toContain("2026-11-29T11:45:00Z");
    expect(detail).toContain("2026-11-29T12:00:00Z");
    expect(detail).toContain("30s ago");
    expect(detail).toContain("Cache: hit");

    const html = renderToStaticMarkup(
      <ProvenanceBadge provenance={prov({ kind: "real_time" })} now={now} />,
    );
    expect(html).toContain('title="Source: yahoo');
  });

  it("handles a missing as_of", () => {
    const detail = provenanceDetail(prov({ kind: "end_of_day" }, { as_of: null }));
    expect(detail).toContain("As of: —");
  });
});

describe("EmptyState", () => {
  it("shows title, purpose and needs", () => {
    const html = renderToStaticMarkup(
      <EmptyState
        title="Not connected"
        purpose="Level 2 order book"
        needs="Needs a depth-data provider."
      />,
    );
    expect(html).toContain("Not connected");
    expect(html).toContain("Level 2 order book");
    expect(html).toContain("Needs a depth-data provider.");
    expect(html).toContain('role="status"');
    expect(html).not.toContain("hbt-empty__action");
  });

  it("renders an optional action", () => {
    const html = renderToStaticMarkup(
      <EmptyState title="t" purpose="p" needs="n" action={<button>Add key</button>} />,
    );
    expect(html).toContain("<button>Add key</button>");
  });
});

describe("ErrorState", () => {
  const retryable: HbtError = { kind: "network", message: "timed out", retryable: true };
  const fatal: HbtError = { kind: "not_found", message: "no such symbol", retryable: false };

  it("shows message and kind", () => {
    const html = renderToStaticMarkup(<ErrorState error={fatal} />);
    expect(html).toContain("no such symbol");
    expect(html).toContain("Not found");
    expect(html).toContain('data-kind="not_found"');
    expect(html).toContain('role="alert"');
  });

  it("shows Retry when retryable and onRetry is given", () => {
    const html = renderToStaticMarkup(<ErrorState error={retryable} onRetry={noop} />);
    expect(html).toContain(">Retry</button>");
  });

  it("hides Retry when retryable but no onRetry", () => {
    const html = renderToStaticMarkup(<ErrorState error={retryable} />);
    expect(html).not.toContain("<button");
  });

  it("hides Retry when not retryable even with onRetry", () => {
    const html = renderToStaticMarkup(<ErrorState error={fatal} onRetry={noop} />);
    expect(html).not.toContain("<button");
  });
});
