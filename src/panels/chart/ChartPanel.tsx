import { useState } from "react";
import {
  Bubble,
  BubbleBody,
  EmptyState,
  ErrorState,
  PanelHeader,
  ProvenanceBadge,
} from "../../components";
import { useDataQuery, type UseDataQueryResult } from "../../lib/useDataQuery";
import type { HbtError, Interval, RangeKey } from "../../lib/types";
import { normalizeSymbol, resolveSymbolDraft } from "../quote/params";
import type { PanelProps } from "../registry";
import { chartViewKey } from "./chartData";
import { ChartView } from "./ChartView";
import {
  allowedIntervals,
  chartRequest,
  coerceInterval,
  hasIndicator,
  INDICATOR_PRESETS,
  indicatorId,
  indicatorLabel,
  isIntraday,
  isValidCombo,
  RANGES,
  toggleIndicator,
  type ChartParams,
} from "./params";
import "./Chart.css";

// Intraday bars change through the session; one poll a minute stays inside Yahoo's rate limits.
// Daily and coarser bars barely move, so they load once and refresh on demand.
const INTRADAY_REFRESH_MS = 60_000;

const RANGE_LABELS: Record<RangeKey, string> = {
  "1d": "1D",
  "5d": "5D",
  "1mo": "1M",
  "3mo": "3M",
  "6mo": "6M",
  ytd: "YTD",
  "1y": "1Y",
  "2y": "2Y",
  "5y": "5Y",
  "10y": "10Y",
  max: "Max",
};

const INTERVAL_LABELS: Record<Interval, string> = {
  "1m": "1 min",
  "5m": "5 min",
  "15m": "15 min",
  "30m": "30 min",
  "1h": "1 hour",
  "1d": "Daily",
  "1wk": "Weekly",
  "1mo": "Monthly",
};

/**
 * The served interval comes from the backend and isn't checked against Interval at runtime, so
 * an unknown one shows as-is instead of throwing during render.
 */
export function intervalLabel(interval: string): string {
  return Object.prototype.hasOwnProperty.call(INTERVAL_LABELS, interval)
    ? INTERVAL_LABELS[interval as Interval]
    : interval;
}

const PURPOSE = "Price chart with indicators";

export function ChartPanel({ params, onParamsChange }: PanelProps<ChartParams>) {
  const query = useDataQuery(chartRequest(params), {
    refreshMs: isIntraday(params.interval) ? INTRADAY_REFRESH_MS : undefined,
  });
  // Tagged with the symbol it was raised against, so a change from outside (a link group)
  // clears it along with the draft.
  const [rejected, setRejected] = useState<{ symbol: string; error: HbtError } | null>(null);
  const inputError = rejected?.symbol === params.symbol ? rejected.error : null;
  const setInputError = (error: HbtError | null) =>
    setRejected(error ? { symbol: params.symbol, error } : null);

  return (
    <Bubble aria-label={`Chart ${params.symbol}`}>
      <PanelHeader
        title="Chart"
        mnemonic="GP"
        actions={
          // Keyed by symbol so the draft resets whenever the symbol changes from outside.
          <SymbolInput
            key={params.symbol}
            symbol={params.symbol}
            onSubmit={(symbol) => onParamsChange({ ...params, symbol })}
            onInputError={setInputError}
          />
        }
      />
      <ChartToolbar params={params} onParamsChange={onParamsChange} />
      <BubbleBody className="hbt-chart__body">
        {inputError && <ErrorState error={inputError} />}
        <ChartBody params={params} query={query} />
      </BubbleBody>
    </Bubble>
  );
}

export interface ChartBodyProps {
  params: ChartParams;
  query: Pick<UseDataQueryResult, "status" | "data" | "error" | "refetch">;
}

/** State machine for the panel body, split out so each state renders testably. */
export function ChartBody({ params, query }: ChartBodyProps) {
  const { status, data, error, refetch } = query;
  const symbol = normalizeSymbol(params.symbol);

  if (data && data.kind !== "bars") {
    return (
      <ErrorState
        error={{
          kind: "internal",
          message: `Expected a bars response, got "${data.kind}"`,
          retryable: false,
        }}
      />
    );
  }

  if (data) {
    const { bars, interval, symbol: served } = data.data;
    if (bars.length === 0) {
      return (
        <>
          {status === "error" && error && <ErrorState error={error} onRetry={refetch} />}
          <EmptyState
            title="No bars"
            purpose={PURPOSE}
            needs={`${data.provenance.source} returned no ${intervalLabel(interval).toLowerCase()} bars for ${served} over ${RANGE_LABELS[params.range]}. Try a longer range or another symbol.`}
          />
        </>
      );
    }
    return (
      <>
        {/* A failed refresh keeps the last good chart visible; its badge shows how old it is. */}
        {status === "error" && error && <ErrorState error={error} onRetry={refetch} />}
        <ChartView
          bars={bars}
          interval={interval}
          indicators={params.indicators}
          viewKey={chartViewKey(served, params.range, interval)}
        />
        <div className="hbt-chart__footer">
          {data.provenance.cache_hit && (
            <span className="hbt-chart__cached" title="Served from the local store">
              Cached
            </span>
          )}
          <ProvenanceBadge provenance={data.provenance} />
        </div>
      </>
    );
  }

  if (status === "error" && error) return <ErrorState error={error} onRetry={refetch} />;

  if (symbol === null) {
    return <p className="hbt-chart__loading">Enter a symbol to load a chart.</p>;
  }

  if (!isValidCombo(params.range, params.interval)) {
    return (
      <EmptyState
        title="Unsupported interval"
        purpose={PURPOSE}
        needs={`${INTERVAL_LABELS[params.interval]} bars aren't available over ${RANGE_LABELS[params.range]}. Pick another interval.`}
      />
    );
  }

  return (
    <div className="hbt-chart__loading" role="status" aria-busy="true">
      <span className="hbt-chart__skeleton" aria-hidden="true" />
      <span>Loading {symbol}…</span>
    </div>
  );
}

function ChartToolbar({ params, onParamsChange }: PanelProps<ChartParams>) {
  const intervals = allowedIntervals(params.range);

  return (
    <div className="hbt-chart__toolbar">
      <div className="hbt-chart__group" role="group" aria-label="Range">
        {RANGES.map((range) => (
          <button
            key={range}
            type="button"
            className="hbt-chart__btn"
            aria-pressed={range === params.range}
            onClick={() =>
              onParamsChange({
                ...params,
                range,
                interval: coerceInterval(range, params.interval),
              })
            }
          >
            {RANGE_LABELS[range]}
          </button>
        ))}
      </div>
      <select
        className="hbt-chart__select"
        aria-label="Interval"
        value={params.interval}
        onChange={(e) => onParamsChange({ ...params, interval: e.currentTarget.value as Interval })}
      >
        {/* Only valid combos are offered; a stale invalid one still shows so the select isn't blank. */}
        {!intervals.includes(params.interval) && (
          <option value={params.interval} disabled>
            {INTERVAL_LABELS[params.interval]}
          </option>
        )}
        {intervals.map((interval) => (
          <option key={interval} value={interval}>
            {INTERVAL_LABELS[interval]}
          </option>
        ))}
      </select>
      <div className="hbt-chart__group" role="group" aria-label="Indicators">
        {INDICATOR_PRESETS.map((spec) => (
          <button
            key={indicatorId(spec)}
            type="button"
            className="hbt-chart__btn"
            aria-pressed={hasIndicator(params.indicators, spec)}
            onClick={() =>
              onParamsChange({ ...params, indicators: toggleIndicator(params.indicators, spec) })
            }
          >
            {indicatorLabel(spec)}
          </button>
        ))}
      </div>
    </div>
  );
}

interface SymbolInputProps {
  symbol: string;
  onSubmit: (symbol: string) => void;
  /** Reports input Rust would reject, or null once it is cleared. */
  onInputError: (error: HbtError | null) => void;
}

// Mirrors the Quote panel's input; a shared component is a candidate refactor once a third panel needs it.
function SymbolInput({ symbol, onSubmit, onInputError }: SymbolInputProps) {
  const [draft, setDraft] = useState(symbol);

  return (
    <form
      className="hbt-chart__symbol-form"
      onSubmit={(e) => {
        e.preventDefault();
        const result = resolveSymbolDraft(draft, symbol);
        setDraft(result.draft);
        onInputError(result.error);
        if (result.submit !== null) onSubmit(result.submit);
      }}
    >
      <input
        className="hbt-chart__symbol-input num"
        aria-label="Symbol"
        value={draft}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="characters"
        onChange={(e) => {
          setDraft(e.currentTarget.value.toUpperCase());
          onInputError(null);
        }}
      />
    </form>
  );
}
