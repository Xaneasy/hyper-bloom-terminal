import { Component, type ReactNode } from "react";
import type { HbtError } from "../lib/types";
import { Bubble, BubbleBody } from "./Bubble";
import { ErrorState } from "./ErrorState";
import { PanelHeader } from "./PanelHeader";

export interface PanelErrorBoundaryProps {
  /** Panel title for the fallback header and message. */
  title: string;
  mnemonic?: string;
  /** Wraps the fallback, for hosts whose panel normally sits inside extra chrome. */
  frame?: (fallback: ReactNode) => ReactNode;
  children: ReactNode;
}

interface PanelErrorBoundaryState {
  /** Whatever was thrown; `failed` is separate because a thrown value can be undefined. */
  failed: boolean;
  cause: unknown;
}

/** The error a failed render is shown as. */
export function panelRenderError(title: string, cause: unknown): HbtError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return {
    kind: "internal",
    message: `${title} panel failed to render: ${detail}`,
    // A remount often succeeds once the data or params that tripped it have changed.
    retryable: true,
  };
}

/**
 * Contains a render error to the one panel that threw. Without it React unmounts the whole
 * root, so a single bad panel blanks the entire window. React still reports the caught error
 * to the console.
 */
export class PanelErrorBoundary extends Component<
  PanelErrorBoundaryProps,
  PanelErrorBoundaryState
> {
  state: PanelErrorBoundaryState = { failed: false, cause: undefined };

  static getDerivedStateFromError(cause: unknown): PanelErrorBoundaryState {
    return { failed: true, cause };
  }

  private retry = () => this.setState({ failed: false, cause: undefined });

  render() {
    const { title, mnemonic, frame, children } = this.props;
    if (!this.state.failed) return children;
    const fallback = (
      <Bubble aria-label={title}>
        <PanelHeader title={title} mnemonic={mnemonic} />
        <BubbleBody>
          <ErrorState error={panelRenderError(title, this.state.cause)} onRetry={this.retry} />
        </BubbleBody>
      </Bubble>
    );
    return frame ? frame(fallback) : fallback;
  }
}
