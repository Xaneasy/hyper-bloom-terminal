import type { HbtError, HbtErrorKind } from "../lib/types";
import { cx } from "./cx";
import "./ErrorState.css";

const KIND_LABELS: Record<HbtErrorKind, string> = {
  network: "Network error",
  rate_limited: "Rate limited",
  not_found: "Not found",
  invalid_request: "Invalid request",
  parse: "Unreadable response",
  provider: "Provider error",
  no_provider: "No provider",
  missing_key: "Missing API key",
  internal: "Internal error",
};

export interface ErrorStateProps {
  error: HbtError;
  /** Shown as a Retry button only when the error is retryable. */
  onRetry?: () => void;
  className?: string;
}

export function ErrorState({ error, onRetry, className }: ErrorStateProps) {
  const canRetry = error.retryable && onRetry !== undefined;
  return (
    <div className={cx("hbt-error", className)} role="alert" data-kind={error.kind}>
      <span className="hbt-error__kind">{KIND_LABELS[error.kind]}</span>
      <p className="hbt-error__message">{error.message}</p>
      {canRetry && (
        <button type="button" className="hbt-error__retry" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}
