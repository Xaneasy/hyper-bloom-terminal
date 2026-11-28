import type { ReactNode } from "react";
import { cx } from "./cx";
import "./EmptyState.css";

export interface EmptyStateProps {
  /** Status line, e.g. "Not connected". */
  title: string;
  /** What the panel is for, e.g. "Level 2 order book". */
  purpose: string;
  /** What it takes to light it up, e.g. "Needs a depth-data provider." */
  needs: string;
  /** Optional call to action, e.g. a button that opens settings. */
  action?: ReactNode;
  className?: string;
}

/** The honest no-data state. Panels show this instead of ever faking numbers. */
export function EmptyState({ title, purpose, needs, action, className }: EmptyStateProps) {
  return (
    <div className={cx("hbt-empty", className)} role="status">
      <p className="hbt-empty__title">{title}</p>
      <p className="hbt-empty__purpose">{purpose}</p>
      <p className="hbt-empty__needs">{needs}</p>
      {action != null && <div className="hbt-empty__action">{action}</div>}
    </div>
  );
}
