import { useCallback, useEffect, useMemo, useState } from "react";
import { Command } from "cmdk";
import type { PanelRegistry } from "../panels/registry";
import { executeTarget, type PaletteHost } from "./execute";
import { actionKey, actionLabel, parseQuery, toTarget, type PaletteTarget } from "./parse";
import { addRecent, loadRecents, saveRecents } from "./recents";
import "./CommandPalette.css";

export interface CommandPaletteProps {
  /** Read on every keystroke, so panels registered later are found. */
  registry: Pick<PanelRegistry, "get" | "list">;
  /** Null while the workspace is still loading. */
  getHost(): PaletteHost | null;
  onError(error: Error): void;
}

export function isPaletteHotkey(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">) {
  return (e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k";
}

interface Row {
  key: string;
  target: PaletteTarget;
  label: string;
}

// Absent when rendered outside a browser (tests render the shell on the server side).
function storage(): Storage {
  return globalThis.localStorage ?? { getItem: () => null, setItem: () => undefined };
}

export function CommandPalette({ registry, getHost, onError }: CommandPaletteProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [recents, setRecents] = useState<PaletteTarget[]>(() => loadRecents(storage()));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isPaletteHotkey(e)) {
        e.preventDefault();
        setQuery("");
        setOpen((o) => !o);
      } else if (e.key === "Escape") {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const rows = useMemo<Row[]>(() => {
    const defs = registry.list();
    if (query.trim() === "") {
      return recents
        .filter((t) => t.kind === "set_symbol" || registry.get(t.panelId))
        .map((target) => ({ key: actionKey(target), target, label: actionLabel(target, defs) }));
    }
    return parseQuery(query, defs).map((a) => ({
      key: actionKey(toTarget(a)),
      target: toTarget(a),
      label: a.label,
    }));
  }, [query, recents, registry]);

  const run = useCallback(
    (target: PaletteTarget) => {
      const host = getHost();
      if (!host) {
        onError(new Error("The workspace is still loading."));
        return;
      }
      try {
        executeTarget(target, host, registry);
      } catch (e) {
        onError(e instanceof Error ? e : new Error(String(e)));
        return;
      }
      setOpen(false);
      setQuery("");
      const next = addRecent(recents, target);
      setRecents(next);
      try {
        saveRecents(storage(), next);
      } catch (e) {
        onError(new Error(`Could not save recent commands: ${String(e)}`));
      }
    },
    [getHost, registry, recents, onError],
  );

  if (!open) return null;

  return (
    <div
      className="hbt-palette__overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          setOpen(false);
          setQuery("");
        }
      }}
    >
      <Command className="hbt-palette" label="Command palette" shouldFilter={false} loop>
        <Command.Input
          className="hbt-palette__input"
          placeholder="Type a ticker or panel: AAPL chart, AAPL US Equity DES…"
          value={query}
          onValueChange={setQuery}
          autoFocus
        />
        <Command.List className="hbt-palette__list">
          {rows.length === 0 && (
            <Command.Empty className="hbt-palette__empty">
              {query.trim() === ""
                ? "No recent commands yet. Try “AAPL chart” or “settings”."
                : "Nothing matches. Try a ticker (AAPL) with a panel (chart, DES, GP)."}
            </Command.Empty>
          )}
          {rows.length > 0 && (
            <Command.Group heading={query.trim() === "" ? "Recent" : "Actions"}>
              {rows.map((row) => (
                <Command.Item
                  key={row.key}
                  value={row.key}
                  className="hbt-palette__item"
                  onSelect={() => run(row.target)}
                >
                  {row.label}
                </Command.Item>
              ))}
            </Command.Group>
          )}
        </Command.List>
        <div className="hbt-palette__hint">Enter to run · Esc to close</div>
      </Command>
    </div>
  );
}
