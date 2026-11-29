import type {
  GroupPanelPartInitParameters,
  IContentRenderer,
  IGroupHeaderProps,
  IHeaderActionsRenderer,
  PanelUpdateEvent,
  Parameters,
} from "dockview";
import { GroupActions } from "./GroupActions";
import { nextPortalKey, type PortalStore } from "./portalStore";
import { isLinkGroup, type WorkspacePanelParams } from "./types";
import { WorkspacePanel, type ParamsSource } from "./WorkspacePanel";

/** Coerces raw dockview params; a missing panelId renders as the "unknown panel" state. */
export function toPanelParams(raw: Parameters | undefined): WorkspacePanelParams {
  const p: Parameters = raw ?? {};
  return {
    panelId: typeof p.panelId === "string" ? p.panelId : "",
    panelParams: p.panelParams,
    linkGroup: isLinkGroup(p.linkGroup) ? p.linkGroup : null,
  };
}

function createElement(className: string): HTMLElement {
  const el = document.createElement("div");
  el.className = className;
  return el;
}

/** Dockview content renderer that hands its DOM node to React as a portal. */
export class PanelContentRenderer implements IContentRenderer {
  readonly element = createElement("hbt-workspace__panel");
  private readonly key = nextPortalKey("panel");
  private readonly portals: PortalStore;
  private readonly listeners = new Set<() => void>();
  private raw: Parameters | undefined;
  private params: WorkspacePanelParams = toPanelParams(undefined);

  private readonly source: ParamsSource = {
    subscribe: (listener) => {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    },
    getSnapshot: () => this.params,
  };

  constructor(portals: PortalStore) {
    this.portals = portals;
  }

  init(parameters: GroupPanelPartInitParameters): void {
    this.setParams(parameters.params);
    const api = parameters.api;
    this.portals.set({
      key: this.key,
      element: this.element,
      node: (
        <WorkspacePanel source={this.source} updateParams={(next) => api.updateParameters(next)} />
      ),
    });
  }

  update(event: PanelUpdateEvent): void {
    this.setParams(event.params);
  }

  dispose(): void {
    this.portals.remove(this.key);
    this.listeners.clear();
  }

  private setParams(raw: Parameters | undefined) {
    // Dockview also calls update after every layout pass with the same object; skip those.
    if (raw === this.raw) return;
    this.raw = raw;
    this.params = toPanelParams(raw);
    for (const listener of this.listeners) listener();
  }
}

/** Renders GroupActions into a group header's right-hand slot. */
export class GroupActionsRenderer implements IHeaderActionsRenderer {
  readonly element = createElement("hbt-group-actions-host");
  private readonly key = nextPortalKey("group-actions");
  private readonly portals: PortalStore;

  constructor(portals: PortalStore) {
    this.portals = portals;
  }

  init(props: IGroupHeaderProps): void {
    this.portals.set({
      key: this.key,
      element: this.element,
      node: <GroupActions group={props.group} containerApi={props.containerApi} />,
    });
  }

  dispose(): void {
    this.portals.remove(this.key);
  }
}
