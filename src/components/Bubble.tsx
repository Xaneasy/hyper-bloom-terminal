import type { ReactNode } from "react";
import { cx } from "./cx";
import "./Bubble.css";

export interface BubbleProps {
  children?: ReactNode;
  className?: string;
  "aria-label"?: string;
}

/** Rounded panel container. Put a PanelHeader first and content in BubbleBody. */
export function Bubble({ children, className, "aria-label": ariaLabel }: BubbleProps) {
  return (
    <section className={cx("hbt-bubble", className)} aria-label={ariaLabel}>
      {children}
    </section>
  );
}

export interface BubbleBodyProps {
  children?: ReactNode;
  className?: string;
}

/** Scrollable padded content area that fills the rest of the bubble. */
export function BubbleBody({ children, className }: BubbleBodyProps) {
  return <div className={cx("hbt-bubble__body", className)}>{children}</div>;
}
