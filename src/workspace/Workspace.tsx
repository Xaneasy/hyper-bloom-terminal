import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { createDockview, type DockviewTheme } from "dockview";
import "dockview/dist/styles/dockview.css";
import "./dockview.css";
import type { CapabilityStatus, HbtError } from "../lib/types";
import { panels } from "../panels";
import { buildDefaultLayout } from "./defaultLayout";
import type { LayoutFile, PopoutEntry } from "./layoutSchema";
import { createPortalStore } from "./portalStore";
import { GroupActionsRenderer, PanelContentRenderer } from "./renderers";
import type { PopOutHandler, WorkspaceApi } from "./types";
import { WorkspaceContext, type WorkspaceContextValue } from "./WorkspaceContext";
import { createWorkspaceApi } from "./workspaceApi";

/**
 * Stacked on dockview's spaced theme to reuse its rounded, gapped group structure; our class
 * (dockview.css) remaps every colour and radius onto the HBT tokens.
 */
const HBT_THEME: DockviewTheme = {
  name: "hbt",
  className: "dockview-theme-abyss-spaced hbt-dockview",
  colorScheme: "dark",
  gap: 8,
  dndOverlayMounting: "absolute",
  dndPanelOverlay: "group",
  dndTabIndicator: "line",
};

const NO_POPOUTS: PopoutEntry[] = [];

export interface WorkspaceProps {
  /** Undefined while loading or after a failed fetch; panels then render normally. */
  capabilities: readonly CapabilityStatus[] | undefined;
  /** Read once on mount. Null builds the default layout. */
  initialLayout: LayoutFile | null;
  /** Fires on every layout change (move, resize, params); debounce it before saving. */
  onLayoutChange(layout: LayoutFile): void;
  onReady?(api: WorkspaceApi): void;
  /** Shows a pop-out button in each group header when set. */
  onPopOut?: PopOutHandler;
  /** Panels currently in pop-out windows; written into every layout snapshot. */
  popouts?: PopoutEntry[];
  /** `initialLayout` could not be applied; the default layout was loaded instead. */
  onLayoutError?(error: Error): void;
  /** A background action inside a panel or group header failed (e.g. a link broadcast). */
  onError?(error: HbtError): void;
}

function reportUnhandled(error: HbtError) {
  console.error("Workspace action failed:", error);
}

export function Workspace(props: WorkspaceProps) {
  const { capabilities, onPopOut, popouts = NO_POPOUTS, onError = reportUnhandled } = props;
  const hostRef = useRef<HTMLDivElement>(null);
  const [portals] = useState(createPortalStore);
  const entries = useSyncExternalStore(portals.subscribe, portals.getSnapshot);
  const apiRef = useRef<WorkspaceApi | null>(null);

  // Dockview is created once; it reads the latest callbacks through this ref.
  const latest = useRef(props);
  useEffect(() => {
    latest.current = props;
  });

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const dv = createDockview(host, {
      theme: HBT_THEME,
      createComponent: () => new PanelContentRenderer(portals),
      createRightHeaderActionComponent: () => new GroupActionsRenderer(portals),
    });
    const api = createWorkspaceApi(dv, () => latest.current.popouts ?? NO_POPOUTS, panels);

    const initial = latest.current.initialLayout;
    if (initial) {
      try {
        api.fromJSON(initial);
      } catch (e) {
        latest.current.onLayoutError?.(e instanceof Error ? e : new Error(String(e)));
        buildDefaultLayout(api);
      }
    } else {
      buildDefaultLayout(api);
    }

    // Subscribed after the initial restore so loading a layout doesn't immediately re-save it.
    const sub = dv.onDidLayoutChange(() => latest.current.onLayoutChange(api.toJSON()));
    apiRef.current = api;
    latest.current.onReady?.(api);

    return () => {
      apiRef.current = null;
      sub.dispose();
      dv.dispose();
    };
  }, [portals]);

  // Pop-outs live outside dockview, so a change there is a layout change too.
  const prevPopouts = useRef(popouts);
  useEffect(() => {
    if (prevPopouts.current === popouts) return;
    prevPopouts.current = popouts;
    const api = apiRef.current;
    if (api) latest.current.onLayoutChange(api.toJSON());
  }, [popouts]);

  const context = useMemo<WorkspaceContextValue>(
    () => ({ capabilities, onPopOut, onError }),
    [capabilities, onPopOut, onError],
  );

  return (
    <WorkspaceContext.Provider value={context}>
      <div ref={hostRef} className="hbt-workspace" />
      {entries.map((entry) => createPortal(entry.node, entry.element, entry.key))}
    </WorkspaceContext.Provider>
  );
}
