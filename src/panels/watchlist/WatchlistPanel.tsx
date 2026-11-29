import { useState } from "react";
import {
  Bubble,
  BubbleBody,
  ErrorState,
  PanelHeader,
  ProvenanceBadge,
  provenanceDetail,
} from "../../components";
import type { HbtError } from "../../lib/types";
import { useDataQuery, type UseDataQueryResult } from "../../lib/useDataQuery";
import type { PanelProps } from "../registry";
import { addSymbol, removeSymbol, watchlistRequest, type WatchlistParams } from "./params";
import { buildRows, responseMatches, type WatchRow } from "./rows";
import "./Watchlist.css";

const MIN_REFRESH_MS = 30_000;
const REFRESH_MS_PER_SYMBOL = 1_000;

/**
 * The backend fetches a batch with a few requests in flight under Yahoo's ~2 req/s limit, so a
 * long list takes about a second per symbol; polling faster would pile batches up.
 */
export function refreshIntervalMs(symbolCount: number): number {
  return Math.max(MIN_REFRESH_MS, symbolCount * REFRESH_MS_PER_SYMBOL);
}

export function WatchlistPanel({ params, onParamsChange }: PanelProps<WatchlistParams>) {
  const query = useDataQuery(watchlistRequest(params), {
    refreshMs: refreshIntervalMs(params.symbols.length),
    keepPreviousData: true,
  });
  const [inputError, setInputError] = useState<HbtError | null>(null);
  // Kept-over data from the previous list would label the new list with the wrong age.
  const provenance =
    query.data?.kind === "quotes" && responseMatches(params.symbols, query.data)
      ? query.data.provenance
      : null;

  return (
    <Bubble aria-label="Watchlist">
      <PanelHeader
        title="Watchlist"
        mnemonic="MON"
        actions={
          <>
            {provenance && <ProvenanceBadge provenance={provenance} />}
            <AddSymbol
              onAdd={(raw) => {
                const edit = addSymbol(params.symbols, raw);
                setInputError(edit.ok ? null : edit.error);
                if (edit.ok) onParamsChange({ ...params, symbols: edit.symbols });
                return edit.ok;
              }}
              onEdit={() => setInputError(null)}
            />
          </>
        }
      />
      <BubbleBody>
        {inputError && <ErrorState error={inputError} />}
        <WatchlistBody
          params={params}
          query={query}
          onSelect={(symbol) => onParamsChange({ ...params, symbol })}
          onRemove={(symbol) =>
            onParamsChange({ ...params, symbols: removeSymbol(params.symbols, symbol) })
          }
        />
      </BubbleBody>
    </Bubble>
  );
}

export interface WatchlistBodyProps {
  params: WatchlistParams;
  query: Pick<UseDataQueryResult, "status" | "data" | "error" | "refetch">;
  onSelect: (symbol: string) => void;
  onRemove: (symbol: string) => void;
}

/** State machine for the panel body, split out so each state renders testably. */
export function WatchlistBody({ params, query, onSelect, onRemove }: WatchlistBodyProps) {
  const { status, data, error, refetch } = query;

  if (params.symbols.length === 0) {
    return (
      <p className="hbt-watchlist__empty">
        Your watchlist is empty. Type a symbol above and press Enter to track it.
      </p>
    );
  }

  if (data && data.kind !== "quotes") {
    return (
      <ErrorState
        error={{
          kind: "internal",
          message: `Expected a quotes response, got "${data.kind}"`,
          retryable: false,
        }}
      />
    );
  }

  // A whole-request failure with nothing to show has no rows to attach it to.
  if (!data && status === "error" && error) return <ErrorState error={error} onRetry={refetch} />;

  const rows = buildRows(params.symbols, data, status === "error" ? error : null);
  return (
    <>
      {/* A failed refresh keeps the last good rows on screen; their badge shows how old they are. */}
      {data && status === "error" && error && <ErrorState error={error} onRetry={refetch} />}
      <ul className="hbt-watchlist" aria-label="Watchlist symbols">
        {rows.map((row) => (
          <WatchlistRow
            key={row.symbol}
            row={row}
            selected={row.symbol === params.symbol}
            onSelect={onSelect}
            onRemove={onRemove}
            onRetry={refetch}
          />
        ))}
      </ul>
    </>
  );
}

export interface WatchlistRowProps {
  row: WatchRow;
  selected: boolean;
  onSelect: (symbol: string) => void;
  onRemove: (symbol: string) => void;
  onRetry: () => void;
}

export function WatchlistRow({ row, selected, onSelect, onRemove, onRetry }: WatchlistRowProps) {
  return (
    <li className="hbt-watchlist__row" data-selected={selected} data-state={row.state}>
      <button
        type="button"
        className="hbt-watchlist__select"
        aria-pressed={selected}
        title={row.state === "ok" ? provenanceDetail(row.provenance) : undefined}
        onClick={() => onSelect(row.symbol)}
      >
        <span className="hbt-watchlist__symbol">{row.symbol}</span>
        {row.state === "ok" && (
          <>
            <span className="hbt-watchlist__last num">{row.last}</span>
            <span
              className={`hbt-watchlist__change num ${row.direction}`}
              data-direction={row.direction}
            >
              {row.change}
            </span>
            <span
              className={`hbt-watchlist__change num ${row.direction}`}
              data-direction={row.direction}
            >
              {row.changePct}
            </span>
          </>
        )}
        {row.state === "loading" && (
          <span className="hbt-watchlist__note" role="status">
            Loading…
          </span>
        )}
        {row.state === "error" && (
          <span className="hbt-watchlist__note hbt-watchlist__note--error" role="alert">
            {row.error.kind}: {row.error.message}
          </span>
        )}
      </button>
      {row.state === "error" && row.error.retryable && (
        <button type="button" className="hbt-watchlist__action" onClick={onRetry}>
          Retry
        </button>
      )}
      <button
        type="button"
        className="hbt-watchlist__action"
        aria-label={`Remove ${row.symbol}`}
        onClick={() => onRemove(row.symbol)}
      >
        ×
      </button>
    </li>
  );
}

function AddSymbol({ onAdd, onEdit }: { onAdd: (raw: string) => boolean; onEdit: () => void }) {
  const [draft, setDraft] = useState("");
  return (
    <form
      className="hbt-watchlist__add"
      onSubmit={(e) => {
        e.preventDefault();
        if (draft.trim() === "") return;
        // Cleared only on success, so a rejected symbol stays editable.
        if (onAdd(draft)) setDraft("");
      }}
    >
      <input
        className="hbt-watchlist__input num"
        aria-label="Add symbol"
        placeholder="Add symbol"
        value={draft}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="characters"
        onChange={(e) => {
          setDraft(e.currentTarget.value.toUpperCase());
          onEdit();
        }}
      />
    </form>
  );
}
