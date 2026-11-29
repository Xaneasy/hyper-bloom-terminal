import { useContext, useEffect, useRef, useState } from "react";
import { exportData } from "../lib/ipc";
import { cx } from "./cx";
import {
  EXPORT_ITEMS,
  PanelMenuContext,
  exportDisabledReason,
  runCopyPython,
  runExport,
  type Notice,
} from "./menuLogic";
import "./PanelMenu.css";

const NOTICE_MS = 5000;

/** Header menu for panels that expose a data request: export to a file, or copy Python. */
export function PanelMenu({ initialOpen = false }: { initialOpen?: boolean }) {
  const source = useContext(PanelMenuContext);
  const [open, setOpen] = useState(initialOpen);
  const [notice, setNotice] = useState<Notice | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(t);
  }, [notice]);

  if (!source || (!source.request && !source.python)) return null;
  const { request, python } = source;
  const reason = exportDisabledReason(source);

  const choose = async (run: () => Promise<Notice | null>) => {
    setOpen(false);
    setNotice(null);
    setNotice(await run());
  };

  return (
    <div
      className="hbt-panel-menu"
      ref={root}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          setOpen(false);
          button.current?.focus();
        }
      }}
    >
      <button
        type="button"
        ref={button}
        className="hbt-panel-menu__button"
        aria-label="Panel menu"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          setNotice(null);
          setOpen(!open);
        }}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {open && (
        <div className="hbt-panel-menu__list" role="menu" aria-label="Panel actions">
          {EXPORT_ITEMS.map(({ format, label }) => (
            <button
              key={format}
              type="button"
              role="menuitem"
              className="hbt-panel-menu__item"
              disabled={reason !== null}
              title={reason ?? undefined}
              onClick={() => request && choose(() => runExport(exportData, request, format))}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            role="menuitem"
            className="hbt-panel-menu__item"
            disabled={!python || !request}
            title={!request ? "Nothing to copy yet" : undefined}
            onClick={() =>
              python && choose(() => runCopyPython((t) => navigator.clipboard.writeText(t), python))
            }
          >
            Copy as Python
          </button>
        </div>
      )}
      {notice && (
        <p
          className={cx("hbt-panel-menu__notice", `hbt-panel-menu__notice--${notice.kind}`)}
          role={notice.kind === "error" ? "alert" : "status"}
        >
          {notice.text}
        </p>
      )}
    </div>
  );
}
