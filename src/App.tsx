import { useCallback, useEffect, useRef, useState } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { toHbtError } from "./lib/ipc";
import type { HbtError } from "./lib/types";
import { useCapabilities } from "./lib/useCapabilities";
import { panels } from "./panels";
import { initLinkSync } from "./state/linkStore";
import {
  createAutosaver,
  createLayoutStore,
  createTauriLayoutBackend,
  LayoutMenu,
  resetToDefaultLayout,
  Workspace,
  type LayoutFile,
  type PanelState,
  type PopoutEntry,
  type WorkspaceApi,
} from "./workspace";
import { createPopoutSession } from "./workspace";
import { onPopoutClosed, onPopoutUpdated, popOutPanel } from "./workspace/popout";
import "./App.css";

type LayoutLoad =
  { status: "loading" } | { status: "ready"; layout: LayoutFile | null; autosave: boolean };

function titleOf(panelId: string): string {
  return panels.get(panelId)?.title ?? panelId;
}

function App() {
  const capabilities = useCapabilities();
  const [store] = useState(() => createLayoutStore(createTauriLayoutBackend()));
  const [load, setLoad] = useState<LayoutLoad>({ status: "loading" });
  const [popouts, setPopouts] = useState<PopoutEntry[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const apiRef = useRef<WorkspaceApi | null>(null);

  const report = useCallback((error: HbtError | Error) => setProblem(error.message), []);

  const [autosaver] = useState(() =>
    createAutosaver(store, undefined, (e) => setProblem(`Layout autosave failed: ${e.message}`)),
  );
  const [session] = useState(() =>
    createPopoutSession({ open: popOutPanel, titleOf, onChange: setPopouts, onError: report }),
  );

  useEffect(() => {
    let active = true;
    store.loadCurrent().then(
      (layout) => {
        if (active) setLoad({ status: "ready", layout, autosave: true });
      },
      (e: unknown) => {
        if (!active) return;
        // Autosaving over a layout we failed to read would destroy it, so leave it alone.
        setProblem(`${toHbtError(e).message}. Started from the default layout; autosave is off.`);
        setLoad({ status: "ready", layout: null, autosave: false });
      },
    );
    return () => {
      active = false;
    };
  }, [store]);

  // Rust owns link state; mirror it and the pop-out lifecycle for as long as the window lives.
  useEffect(() => {
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    const keep = (p: Promise<UnlistenFn>) =>
      p.then(
        (u) => (disposed ? u() : unlisteners.push(u)),
        (e: unknown) => !disposed && report(toHbtError(e)),
      );
    keep(initLinkSync());
    keep(onPopoutClosed((e) => session.handleClosed(e)));
    keep(onPopoutUpdated((e) => session.handleUpdated(e)));
    return () => {
      disposed = true;
      unlisteners.forEach((u) => u());
    };
  }, [session, report]);

  // Best effort: the debounce window is short, but don't drop a change made just before quitting.
  useEffect(() => {
    const flush = () => {
      autosaver.flush().catch((e: unknown) => console.error("Layout save on close failed:", e));
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      autosaver.cancel();
    };
  }, [autosaver]);

  const autosave = load.status === "ready" && load.autosave;
  const onLayoutChange = useCallback(
    (layout: LayoutFile) => {
      if (autosave) autosaver.schedule(layout);
    },
    [autosave, autosaver],
  );

  const onReady = useCallback(
    (api: WorkspaceApi) => {
      apiRef.current = api;
      session.attach(api);
      if (load.status === "ready" && load.layout) void session.restore(load.layout.popouts);
    },
    [session, load],
  );

  const onPopOut = useCallback((panel: PanelState) => void session.popOut(panel), [session]);

  const warning =
    problem ??
    (capabilities.status === "error"
      ? `Could not load provider status: ${capabilities.error.message}`
      : null);

  const requireApi = () => {
    const api = apiRef.current;
    if (!api) throw new Error("The workspace is still loading.");
    return api;
  };

  return (
    <div className="hbt-app">
      <header className="hbt-app__bar">
        <span className="hbt-app__brand metal-text">Hyper Bloom Terminal</span>
        {load.status === "ready" && (
          <LayoutMenu
            store={store}
            getCurrent={() => requireApi().toJSON()}
            onLoad={(layout) => {
              requireApi().fromJSON(layout);
              void session.restore(layout.popouts);
            }}
            onReset={() => resetToDefaultLayout(requireApi())}
          />
        )}
        {warning && (
          <span className="hbt-app__warning" role="alert" title={warning}>
            {warning}
          </span>
        )}
      </header>
      <main className="hbt-app__workspace hbt-app__workspace--dock">
        {load.status === "loading" ? (
          <p className="hbt-app__loading" aria-busy="true">
            Loading workspace…
          </p>
        ) : (
          <Workspace
            capabilities={capabilities.status === "ok" ? capabilities.data : undefined}
            initialLayout={load.layout}
            onLayoutChange={onLayoutChange}
            onReady={onReady}
            onPopOut={onPopOut}
            popouts={popouts}
            onLayoutError={(e) =>
              report(new Error(`Saved layout could not be applied: ${e.message}`))
            }
            onError={report}
          />
        )}
      </main>
    </div>
  );
}

export default App;
