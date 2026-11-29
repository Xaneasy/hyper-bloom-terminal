import type { PanelDef } from "../registry";
import {
  DEFAULT_QUOTE_PARAMS,
  parseQuoteParams,
  quotePython,
  quoteRequest,
  type QuoteParams,
} from "./params";
import { QuotePanel } from "./QuotePanel";

export const quotePanel: PanelDef<QuoteParams> = {
  id: "quote",
  title: "Quote",
  mnemonics: ["DES", "Q"],
  category: "market",
  requiredCapabilities: ["quote"],
  emptyState: {
    purpose: "Quote and description for a ticker",
    needs: "Needs a quote provider (Yahoo, keyless).",
  },
  component: QuotePanel,
  defaultParams: DEFAULT_QUOTE_PARAMS,
  parseParams: parseQuoteParams,
  linkable: true,
  toRequest: quoteRequest,
  toPython: quotePython,
};

export { QuotePanel, QuoteBody } from "./QuotePanel";
export { QuoteView, direction } from "./QuoteView";
export type { QuoteParams, SymbolCheck, SymbolDraftResult } from "./params";
export {
  checkSymbol,
  DEFAULT_QUOTE_PARAMS,
  MAX_SYMBOL_LEN,
  normalizeSymbol,
  parseQuoteParams,
  quotePython,
  quoteRequest,
  resolveSymbolDraft,
} from "./params";
