import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { ErrorState } from "./components";
import { LinkChip } from "./components/LinkChip";
import { PanelErrorBoundary } from "./components/PanelErrorBoundary";
import { toHbtError } from "./lib/ipc";
import type { CapabilityStatus, HbtError } from "./lib/types";
import { useCapabilities } from "./lib/useCapabilities";
import { PanelHost, panels, type AnyPanelDef } from "./panels";
import { initLinkSync, type LinkGroup } from "./state/linkStore";
import { changeLinkGroup, useLinkedPanel } from "./workspace/linkedPanel";
import { getPopoutSnapshot, updatePopoutState, type PopoutEntry } from "./workspace/popout";
import "./App.css";

type Load =
  | { status: "loading" }
  | { status: "ok"; entry: PopoutEntry }
  | { status: "error"; error: HbtError };

type EntryPatch = Partial<Pick<PopoutEntry, "panelParams" | "linkGroup">>;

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

const inShell = (fallback: ReactNode) => <Shell>{fallback}</Shell>;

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
  // The latest entry, so back-to-back commits (a link change, then the write-back of the
  // group's symbol) each build on the previous one instead of a stale render's copy.
  const entryRef = useRef<PopoutEntry | null>(null);
  // Numbers this window's updates so Rust can drop one that lands after a newer one. Starts
  // from Rust's last applied seq, so it keeps increasing across a webview reload.
  const seqRef = useRef(0);

  useEffect(() => {
    if (!id) return;
    let active = true;
    getPopoutSnapshot(id).then(
      ({ entry, seq }) => {
        if (!active) return;
        entryRef.current = entry;
        seqRef.current = seq;
        setLoad({ status: "ok", entry });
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

  const commit = useCallback(
    (patch: EntryPatch) => {
      const current = entryRef.current;
      if (!current) return;
      const next = { ...current, ...patch };
      entryRef.current = next;
      setLoad({ status: "ok", entry: next });
      seqRef.current += 1;
      updatePopoutState(id, next, seqRef.current).catch((err: unknown) =>
        setSyncError(toHbtError(err)),
      );
    },
    [id],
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
  const def = panels.get(load.entry.panelId);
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
    // Outside PanelHost's own boundary too, so a throw in the link hook or header is contained.
    <PanelErrorBoundary title={def.title} mnemonic={def.mnemonics[0]} frame={inShell}>
      <PopoutPanel
        def={def}
        entry={load.entry}
        capabilities={capabilities.status === "ok" ? capabilities.data : undefined}
        warning={warning}
        commit={commit}
        onError={setSyncError}
      />
    </PanelErrorBoundary>
  );
}

interface PopoutPanelProps {
  def: AnyPanelDef;
  entry: PopoutEntry;
  capabilities: readonly CapabilityStatus[] | undefined;
  warning: string | null;
  commit(patch: EntryPatch): void;
  onError(error: HbtError): void;
}

/** The pop-out's panel, linked exactly like a docked one: same hook, same chip handler. */
function PopoutPanel({ def, entry, capabilities, warning, commit, onError }: PopoutPanelProps) {
  const onPanelParamsChange = useCallback(
    (panelParams: unknown) => commit({ panelParams }),
    [commit],
  );
  const linked = useLinkedPanel({
    def,
    panelParams: entry.panelParams,
    linkGroup: entry.linkGroup,
    onPanelParamsChange,
    onLinkError: onError,
  });
  const onLinkChange = (group: LinkGroup | null) =>
    changeLinkGroup(group, linked.params, (linkGroup) => commit({ linkGroup }), onError);

  return (
    <Shell
      header={
        <>
          <span className="hbt-app__brand metal-text">{def.title}</span>
          {def.linkable && (
            <LinkChip
              group={entry.linkGroup}
              symbol={linked.linkedSymbol}
              onChange={onLinkChange}
            />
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
        params={linked.params}
        onParamsChange={linked.onParamsChange}
        capabilities={capabilities}
      />
    </Shell>
  );
}
