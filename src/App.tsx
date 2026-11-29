import { useCallback, useEffect, useRef, useState } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { getAllWindows, getCurrentWindow } from "@tauri-apps/api/window";
import { toHbtError } from "./lib/ipc";
import type { HbtError } from "./lib/types";
import { useCapabilities } from "./lib/useCapabilities";
import { CommandPalette, type PaletteHost } from "./palette";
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
import { flushWithin } from "./workspace/layoutStore";
import {
  closeMainWindow,
  closePopout,
  getPopoutState,
  onPopoutClosed,
  onPopoutUpdated,
  popOutPanel,
} from "./workspace/popout";
import { POPOUT_LABEL_PREFIX, type ExistingPopout } from "./workspace/popoutSession";
import { broadcastLinkSymbol } from "./workspace/linkedPanel";
import { applyLayout } from "./workspace/workspaceApi";
import "./App.css";

type LayoutLoad = { status: "loading" } | { status: "ready"; layout: LayoutFile | null };

// Long enough for a local store write, short enough that quitting never feels stuck.
const CLOSE_FLUSH_TIMEOUT_MS = 1500;

function titleOf(panelId: string): string {
  return panels.get(panelId)?.title ?? panelId;
}

/** Pop-out windows still open from before this page loaded (the main webview reloaded). */
async function findOpenPopouts(): Promise<ExistingPopout[]> {
  const labels = (await getAllWindows())
    .map((w) => w.label)
    .filter((label) => label.startsWith(POPOUT_LABEL_PREFIX));
  return Promise.all(
    labels.map(async (label) => ({
      label,
      state: await getPopoutState(label).catch(() => null),
    })),
  );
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
    createPopoutSession({
      open: popOutPanel,
      close: closePopout,
      titleOf,
      onChange: setPopouts,
      onError: report,
    }),
  );

  useEffect(() => {
    let active = true;
    store.loadCurrent().then(
      (current) => {
        if (!active) return;
        if (current.status === "unreadable") {
          console.warn(`Saved layout was unreadable; kept a copy as "${current.backupKey}".`);
          setProblem(
            `The saved layout couldn't be read (it may be from a newer version). A copy was kept as "${current.backupKey}"; started from the default layout.`,
          );
        }
        setLoad({ status: "ready", layout: current.status === "ok" ? current.layout : null });
      },
      (e: unknown) => {
        if (!active) return;
        // Autosaving over a layout we failed to read (or back up) would destroy it.
        autosaver.pause();
        setProblem(`${toHbtError(e).message}. Started from the default layout; autosave is off.`);
        setLoad({ status: "ready", layout: null });
      },
    );
    return () => {
      active = false;
    };
  }, [store, autosaver]);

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

  // Save the last change before the window goes. Closing waits for the save (bounded, so the
  // app can always quit); pagehide covers a webview reload, which sends no close request.
  useEffect(() => {
    const flushNow = () => {
      autosaver.flush().catch((e: unknown) => console.error("Layout save on close failed:", e));
    };
    window.addEventListener("pagehide", flushNow);

    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    const stopListening = () => {
      unlisten?.();
      unlisten = null;
    };
    // Deferred into the promise so a missing Tauri runtime becomes a rejection, not a crash.
    Promise.resolve()
      .then(() =>
        getCurrentWindow().onCloseRequested(async (event) => {
          event.preventDefault();
          try {
            const saved = await flushWithin(autosaver, CLOSE_FLUSH_TIMEOUT_MS);
            if (!saved) console.error("Layout save on close timed out; closing anyway.");
          } catch (e) {
            console.error("Layout save on close failed:", e);
          }
          try {
            // Through Rust: no webview holds the window destroy permission.
            await closeMainWindow();
          } catch (e) {
            // Stop intercepting so the next close goes through natively instead of trapping the user.
            stopListening();
            report(
              new Error(`Could not close the window: ${toHbtError(e).message}. Close it again.`),
            );
          }
        }),
      )
      .then(
        (u) => {
          // The effect may have been cleaned up before the listener finished registering.
          if (disposed) u();
          else unlisten = u;
        },
        (e: unknown) => {
          if (!disposed) report(new Error(`Layout save on close is off: ${toHbtError(e).message}`));
        },
      );

    return () => {
      disposed = true;
      stopListening();
      window.removeEventListener("pagehide", flushNow);
      flushNow();
    };
  }, [autosaver, report]);

  const onLayoutChange = useCallback(
    (layout: LayoutFile) => autosaver.schedule(layout),
    [autosaver],
  );

  const onLayoutError = useCallback(
    (error: Error) => {
      // The default layout now on screen must not overwrite the stored one before it is copied.
      autosaver.pause();
      store.backupCurrent().then(
        (key) => {
          if (key) console.warn(`Saved layout could not be applied; kept a copy as "${key}".`);
          const kept = key ? ` A copy was kept as "${key}".` : "";
          setProblem(`Saved layout could not be applied: ${error.message}.${kept}`);
          autosaver.resume();
        },
        (e: unknown) =>
          setProblem(
            `Saved layout could not be applied: ${error.message}. ${toHbtError(e).message}; autosave is off.`,
          ),
      );
    },
    [store, autosaver],
  );

  const onReady = useCallback(
    (api: WorkspaceApi) => {
      apiRef.current = api;
      session.attach(api);
      const saved = load.status === "ready" && load.layout ? load.layout.popouts : [];
      // Adopt windows that outlived a reload first, or restore would open a second copy.
      void findOpenPopouts()
        .then(
          (open) => session.adopt(open),
          (e: unknown) => report(toHbtError(e)),
        )
        .then(() => session.restore(saved));
    },
    [session, load, report],
  );

  const onPopOut = useCallback((panel: PanelState) => void session.popOut(panel), [session]);

  const warning =
    problem ??
    (capabilities.status === "error"
      ? `Could not load provider status: ${capabilities.error.message}`
      : null);

  // The palette acts on the live workspace; null until dockview has reported ready.
  const getPaletteHost = useCallback((): PaletteHost | null => {
    const api = apiRef.current;
    if (!api) return null;
    return {
      panels: () => api.listPanels(),
      openPanel: (panelId, params, linkGroup) => void api.addPanel(panelId, params, { linkGroup }),
      setGroupSymbol: (group, symbol) => broadcastLinkSymbol(group, symbol, report),
    };
  }, [report]);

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
              // Applied first: if it throws, the menu shows why and the old pop-outs stay put.
              applyLayout(requireApi(), layout, autosaver);
              void session.reset().then(() => session.restore(layout.popouts));
            }}
            onReset={() => {
              resetToDefaultLayout(requireApi());
              void session.reset();
            }}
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
            onLayoutError={onLayoutError}
            onError={report}
          />
        )}
      </main>
      <CommandPalette registry={panels} getHost={getPaletteHost} onError={report} />
    </div>
  );
}

export default App;
