import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { LayoutFile } from "./layoutSchema";
import { MAX_LAYOUT_NAME_LENGTH, normalizeLayoutName, type LayoutStore } from "./layoutStore";
import "./LayoutMenu.css";

export interface LayoutMenuProps {
  store: Pick<LayoutStore, "listNamed" | "saveNamed" | "loadNamed" | "deleteNamed">;
  getCurrent(): LayoutFile;
  /** Apply a loaded layout. May throw; the error is shown in the menu. */
  onLoad(layout: LayoutFile): void;
  onReset(): void;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Header dropdown for named layouts: load, save as, delete, reset. */
export function LayoutMenu({ store, getCurrent, onLoad, onReset }: LayoutMenuProps) {
  const [open, setOpen] = useState(false);
  const [names, setNames] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    setDraft(null);
    setConfirmDelete(null);
    setError(null);
    setStatus(null);
  }, []);

  // Runs one store action with a shared busy flag, surfacing any failure inline.
  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      await action();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }, []);

  const refresh = useCallback(async () => setNames(await store.listNamed()), [store]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) close();
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open, close]);

  const handlers: LayoutMenuHandlers = {
    onToggle: () => {
      if (open) return close();
      setOpen(true);
      // Re-read on every open: layouts can change from another window.
      void run(refresh);
    },
    onEscape: close,
    onLoad: (name) =>
      void run(async () => {
        const layout = await store.loadNamed(name);
        if (!layout) {
          throw new Error(`Layout "${name}" can't be read (damaged or from a newer version).`);
        }
        onLoad(layout);
        close();
      }),
    onAskDelete: setConfirmDelete,
    onDelete: (name) =>
      void run(async () => {
        await store.deleteNamed(name);
        setConfirmDelete(null);
        await refresh();
        setStatus(`Deleted "${name}".`);
      }),
    onStartSave: () => setDraft(""),
    onDraftChange: setDraft,
    onCancelSave: () => setDraft(null),
    onSave: () =>
      void run(async () => {
        const name = normalizeLayoutName(draft ?? "");
        await store.saveNamed(name, getCurrent());
        setDraft(null);
        await refresh();
        setStatus(`Saved "${name}".`);
      }),
    onReset: () => {
      try {
        onReset();
        close();
      } catch (e) {
        setError(message(e));
      }
    },
  };

  return (
    <div ref={rootRef} className="hbt-layout-menu">
      <LayoutMenuView
        open={open}
        names={names}
        busy={busy}
        error={error}
        status={status}
        draft={draft}
        confirmDelete={confirmDelete}
        {...handlers}
      />
    </div>
  );
}

export interface LayoutMenuHandlers {
  onToggle(): void;
  onEscape(): void;
  onLoad(name: string): void;
  onAskDelete(name: string | null): void;
  onDelete(name: string): void;
  onStartSave(): void;
  onDraftChange(value: string): void;
  onCancelSave(): void;
  onSave(): void;
  onReset(): void;
}

export interface LayoutMenuViewProps extends LayoutMenuHandlers {
  open: boolean;
  /** Null until the first list has loaded. */
  names: string[] | null;
  busy: boolean;
  error: string | null;
  status: string | null;
  /** Null when the "save as" form is closed. */
  draft: string | null;
  /** The layout awaiting a delete confirmation. */
  confirmDelete: string | null;
}

export function LayoutMenuView(props: LayoutMenuViewProps) {
  const { open, names, busy, error, status, draft, confirmDelete } = props;
  const menuId = useId();
  const inputId = useId();
  const trimmed = draft?.trim() ?? "";
  const overwrites = names?.includes(trimmed) ?? false;

  return (
    <>
      <button
        type="button"
        className="hbt-layout-menu__trigger"
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={props.onToggle}
      >
        Layouts
        <span className="hbt-layout-menu__caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div
          id={menuId}
          className="hbt-layout-menu__popover"
          role="dialog"
          aria-label="Layouts"
          aria-busy={busy}
          onKeyDown={(e) => {
            if (e.key === "Escape") props.onEscape();
          }}
        >
          <p className="hbt-layout-menu__heading">Saved layouts</p>
          {names === null ? (
            <p className="hbt-layout-menu__hint">{busy ? "Loading…" : "Could not list layouts."}</p>
          ) : names.length === 0 ? (
            <p className="hbt-layout-menu__hint">No saved layouts yet.</p>
          ) : (
            <ul className="hbt-layout-menu__list">
              {names.map((name) => (
                <li key={name} className="hbt-layout-menu__item">
                  <span className="hbt-layout-menu__name" title={name}>
                    {name}
                  </span>
                  {confirmDelete === name ? (
                    <>
                      <button
                        type="button"
                        className="hbt-layout-menu__action hbt-layout-menu__action--danger"
                        disabled={busy}
                        onClick={() => props.onDelete(name)}
                      >
                        Confirm delete
                      </button>
                      <button
                        type="button"
                        className="hbt-layout-menu__action"
                        onClick={() => props.onAskDelete(null)}
                      >
                        Keep
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="hbt-layout-menu__action"
                        disabled={busy}
                        aria-label={`Load layout ${name}`}
                        onClick={() => props.onLoad(name)}
                      >
                        Load
                      </button>
                      <button
                        type="button"
                        className="hbt-layout-menu__action"
                        disabled={busy}
                        aria-label={`Delete layout ${name}`}
                        onClick={() => props.onAskDelete(name)}
                      >
                        Delete
                      </button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}

          <div className="hbt-layout-menu__divider" />

          {draft === null ? (
            <button
              type="button"
              className="hbt-layout-menu__row-button"
              disabled={busy}
              onClick={props.onStartSave}
            >
              Save current as…
            </button>
          ) : (
            <form
              className="hbt-layout-menu__save"
              onSubmit={(e) => {
                e.preventDefault();
                props.onSave();
              }}
            >
              <label className="hbt-layout-menu__label" htmlFor={inputId}>
                Layout name
              </label>
              <input
                id={inputId}
                className="hbt-layout-menu__input"
                value={draft}
                maxLength={MAX_LAYOUT_NAME_LENGTH}
                autoFocus
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => props.onDraftChange(e.currentTarget.value)}
              />
              <div className="hbt-layout-menu__save-actions">
                <button
                  type="submit"
                  className="hbt-layout-menu__action hbt-layout-menu__action--primary"
                  disabled={busy || trimmed.length === 0}
                >
                  {overwrites ? "Overwrite" : "Save"}
                </button>
                <button
                  type="button"
                  className="hbt-layout-menu__action"
                  onClick={props.onCancelSave}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}

          <button
            type="button"
            className="hbt-layout-menu__row-button"
            disabled={busy}
            onClick={props.onReset}
          >
            Reset to default
          </button>

          {error && (
            <p className="hbt-layout-menu__error" role="alert">
              {error}
            </p>
          )}
          {status && !error && (
            <p className="hbt-layout-menu__status" role="status">
              {status}
            </p>
          )}
        </div>
      )}
    </>
  );
}
