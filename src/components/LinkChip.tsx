import { useId, useState, type FocusEvent, type KeyboardEvent } from "react";
import { LINK_GROUPS, type LinkGroup } from "../state/linkStore";
import { cx } from "./cx";
import "./LinkChip.css";

const GROUP_LABELS: Record<LinkGroup, string> = {
  red: "Red",
  green: "Green",
  blue: "Blue",
  yellow: "Yellow",
};

export function linkChipLabel(group: LinkGroup | null, symbol?: string): string {
  if (!group) return "Not linked. Choose a link group";
  const base = `Linked: ${GROUP_LABELS[group]} group`;
  return symbol ? `${base} (${symbol})` : base;
}

export interface LinkChipProps {
  group: LinkGroup | null;
  onChange: (group: LinkGroup | null) => void;
  /** The group's current symbol, shown in the tooltip. */
  symbol?: string;
  className?: string;
}

/** Coloured dot in a panel header; opens a small menu to pick the link group or unlink. */
export function LinkChip({ group, onChange, symbol, className }: LinkChipProps) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const label = linkChipLabel(group, symbol);

  const choose = (next: LinkGroup | null) => {
    setOpen(false);
    if (next !== group) onChange(next);
  };

  // Close when focus leaves the chip and its menu, so the menu never lingers over the panel.
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") setOpen(false);
  };

  return (
    <div className={cx("hbt-link-chip", className)} onBlur={onBlur} onKeyDown={onKeyDown}>
      <button
        type="button"
        className="hbt-link-chip__button"
        data-group={group ?? "none"}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="hbt-link-chip__dot" aria-hidden="true" />
      </button>
      {open && (
        <div className="hbt-link-chip__menu" role="menu" id={menuId}>
          {LINK_GROUPS.map((g) => (
            <button
              key={g}
              type="button"
              role="menuitemradio"
              aria-checked={g === group}
              className="hbt-link-chip__option"
              data-group={g}
              onClick={() => choose(g)}
            >
              <span className="hbt-link-chip__dot" aria-hidden="true" />
              {GROUP_LABELS[g]}
            </button>
          ))}
          <button
            type="button"
            role="menuitemradio"
            aria-checked={group === null}
            className="hbt-link-chip__option"
            data-group="none"
            onClick={() => choose(null)}
          >
            <span className="hbt-link-chip__dot" aria-hidden="true" />
            Unlinked
          </button>
        </div>
      )}
    </div>
  );
}
