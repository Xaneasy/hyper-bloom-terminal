import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { ErrorState } from "./components";
import { LinkChip } from "./components/LinkChip";
import { toHbtError } from "./lib/ipc";
import type { HbtError } from "./lib/types";
import { useCapabilities } from "./lib/useCapabilities";
import { PanelHost, panels } from "./panels";
import {
  applyLinkedSymbol,
  initLinkSync,
  setLinkSymbol,
  useLinkedSymbol,
  type LinkGroup,
} from "./state/linkStore";
import { getPopoutState, updatePopoutState, type PopoutEntry } from "./workspace/popout";
import "./App.css";

type Load =
  | { status: "loading" }
  | { status: "ok"; entry: PopoutEntry }
  | { status: "error"; error: HbtError };

function symbolOf(params: unknown): string | undefined {
  if (typeof params !== "object" || params === null) return undefined;
  const symbol = (params as Record<string, unknown>).symbol;
  return typeof symbol === "string" && symbol ? symbol : undefined;
}

function Shell({ header, children }: { header?: ReactNode; children: ReactNode }) {
  return (
    <div className="hbt-app">
      <header className="hbt-app__bar">{header}</header>
      <main className="hbt-app__workspace">
        <div className="hbt-app__slot">{children}</div>
      </main>
    </div>
  );
}

/** A single panel filling its own native window, kept in sync with main through Rust. */
export default function PopoutRoot({ id }: { id: string }) {
  const [load, setLoad] = useState<Load>(() =>
    id
      ? { status: "loading" }
      : {
          status: "error",
          error: { kind: "invalid_request", message: "Pop-out window has no id", retryable: false },
        },
  );
  // Sync failures don't replace the panel (its data still loads); they show as a banner.
  const [syncError, setSyncError] = useState<HbtError | null>(null);
  const capabilities = useCapabilities();

  useEffect(() => {
    if (!id) return;
    let active = true;
    getPopoutState(id).then(
      (entry) => {
        if (active) setLoad({ status: "ok", entry });
      },
      (error: HbtError) => {
        if (active) setLoad({ status: "error", error });
      },
    );
    return () => {
      active = false;
    };
  }, [id]);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    initLinkSync().then(
      (u) => {
        if (disposed) u();
        else unlisten = u;
      },
      (error: HbtError) => {
        if (!disposed) setSyncError(error);
      },
    );
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const entry = load.status === "ok" ? load.entry : null;
  const linkGroup = entry?.linkGroup ?? null;
  const linkedSymbol = useLinkedSymbol(linkGroup);
  const def = entry ? panels.get(entry.panelId) : undefined;
  const followsLink = Boolean(def?.linkable && linkGroup);

  const params = useMemo(
    () =>
      entry && followsLink
        ? applyLinkedSymbol(entry.panelParams, linkedSymbol)
        : entry?.panelParams,
    [entry, followsLink, linkedSymbol],
  );

  const commit = useCallback(
    (next: PopoutEntry) => {
      setLoad({ status: "ok", entry: next });
      updatePopoutState(id, next).catch((err: unknown) => setSyncError(toHbtError(err)));
    },
    [id],
  );

  const onParamsChange = useCallback(
    (panelParams: unknown) => {
      if (!entry) return;
      commit({ ...entry, panelParams });
      // A symbol picked inside a linked panel drives the whole group, as in the main window.
      const symbol = symbolOf(panelParams);
      if (followsLink && linkGroup && symbol && symbol !== linkedSymbol) {
        setLinkSymbol(linkGroup, symbol).catch((err: unknown) => setSyncError(toHbtError(err)));
      }
    },
    [entry, commit, followsLink, linkGroup, linkedSymbol],
  );

  const onLinkChange = useCallback(
    (group: LinkGroup | null) => {
      if (entry) commit({ ...entry, linkGroup: group });
    },
    [entry, commit],
  );

  if (load.status === "loading") {
    return (
      <Shell>
        <div aria-busy="true" />
      </Shell>
    );
  }
  if (load.status === "error") {
    return (
      <Shell>
        <ErrorState error={load.error} />
      </Shell>
    );
  }
  if (!def) {
    return (
      <Shell>
        <ErrorState
          error={{
            kind: "not_found",
            message: `Panel "${load.entry.panelId}" is not available in this version`,
            retryable: false,
          }}
        />
      </Shell>
    );
  }

  const warning = syncError
    ? `Sync with the main window failed: ${syncError.message}`
    : capabilities.status === "error"
      ? `Could not load provider status: ${capabilities.error.message}`
      : null;

  return (
    <Shell
      header={
        <>
          <span className="hbt-app__brand metal-text">{def.title}</span>
          {def.linkable && (
            <LinkChip group={linkGroup} symbol={linkedSymbol} onChange={onLinkChange} />
          )}
          {warning && (
            <span className="hbt-app__warning" role="alert" title={warning}>
              {warning}
            </span>
          )}
        </>
      }
    >
      <PanelHost
        def={def}
        params={params}
        onParamsChange={onParamsChange}
        capabilities={capabilities.status === "ok" ? capabilities.data : undefined}
      />
    </Shell>
  );
}
