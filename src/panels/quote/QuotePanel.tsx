import { useState } from "react";
import { Bubble, BubbleBody, ErrorState, PanelHeader } from "../../components";
import { useDataQuery, type UseDataQueryResult } from "../../lib/useDataQuery";
import type { PanelProps } from "../registry";
import { normalizeSymbol, quoteRequest, type QuoteParams } from "./params";
import { QuoteView } from "./QuoteView";
import "./Quote.css";

// Yahoo is unofficial and rate-limits aggressively; 30s keeps us well inside its tolerance.
const REFRESH_MS = 30_000;

export function QuotePanel({ params, onParamsChange }: PanelProps<QuoteParams>) {
  const query = useDataQuery(quoteRequest(params), { refreshMs: REFRESH_MS });

  return (
    <Bubble aria-label={`Quote ${params.symbol}`}>
      <PanelHeader
        title="Quote"
        mnemonic="DES"
        actions={
          // Keyed by symbol so the draft resets whenever the symbol changes from outside.
          <SymbolInput
            key={params.symbol}
            symbol={params.symbol}
            onSubmit={(symbol) => onParamsChange({ ...params, symbol })}
          />
        }
      />
      <BubbleBody>
        <QuoteBody symbol={params.symbol} query={query} />
      </BubbleBody>
    </Bubble>
  );
}

export interface QuoteBodyProps {
  symbol: string;
  query: Pick<UseDataQueryResult, "status" | "data" | "error" | "refetch">;
}

/** State machine for the panel body, split out so each state renders testably. */
export function QuoteBody({ symbol, query }: QuoteBodyProps) {
  const { status, data, error, refetch } = query;

  if (data && data.kind !== "quote") {
    return (
      <ErrorState
        error={{
          kind: "internal",
          message: `Expected a quote response, got "${data.kind}"`,
          retryable: false,
        }}
      />
    );
  }

  if (data) {
    return (
      <>
        {/* A failed refresh keeps the last good quote visible; its badge shows how old it is. */}
        {status === "error" && error && <ErrorState error={error} onRetry={refetch} />}
        <QuoteView quote={data.data} provenance={data.provenance} />
      </>
    );
  }

  if (status === "error" && error) return <ErrorState error={error} onRetry={refetch} />;

  if (status === "idle") {
    return <p className="hbt-quote__loading">Enter a symbol to load a quote.</p>;
  }

  return (
    <div className="hbt-quote__loading" role="status" aria-busy="true">
      <span className="hbt-quote__skeleton" aria-hidden="true" />
      <span>Loading {symbol}…</span>
    </div>
  );
}

interface SymbolInputProps {
  symbol: string;
  onSubmit: (symbol: string) => void;
}

function SymbolInput({ symbol, onSubmit }: SymbolInputProps) {
  const [draft, setDraft] = useState(symbol);

  return (
    <form
      className="hbt-quote__symbol-form"
      onSubmit={(e) => {
        e.preventDefault();
        const next = normalizeSymbol(draft);
        if (next === null) {
          setDraft(symbol);
          return;
        }
        setDraft(next);
        if (next !== symbol) onSubmit(next);
      }}
    >
      <input
        className="hbt-quote__symbol-input num"
        aria-label="Symbol"
        value={draft}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="characters"
        onChange={(e) => setDraft(e.currentTarget.value.toUpperCase())}
      />
    </form>
  );
}
