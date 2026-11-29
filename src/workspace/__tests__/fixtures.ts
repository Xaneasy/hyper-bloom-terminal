import type { LayoutFile } from "../layoutSchema";

/**
 * A layout in the shape dockview's toJSON() writes: one group holding one Quote panel.
 * Layout structure only, no market data.
 */
export function quoteLayout(): LayoutFile {
  return {
    version: 1,
    dockview: {
      grid: {
        root: {
          type: "branch",
          data: [
            {
              type: "leaf",
              data: { views: ["q1"], activeView: "q1", id: "1" },
              size: 800,
            },
          ],
          size: 600,
        },
        width: 800,
        height: 600,
        // dockview's Orientation is a string enum; the file stores its plain value.
        orientation: "HORIZONTAL" as unknown as LayoutFile["dockview"]["grid"]["orientation"],
      },
      panels: {
        q1: {
          id: "q1",
          contentComponent: "panel",
          title: "Quote",
          params: { panelId: "quote", panelParams: { symbol: "AAPL" }, linkGroup: "red" },
        },
      },
      activeGroup: "1",
    },
    popouts: [],
  };
}
