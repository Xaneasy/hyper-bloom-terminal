import { describe, expect, it } from "vitest";
import { migrateLayout } from "../layoutSchema";
import { quoteLayout } from "./fixtures";

type Path = (string | number)[];
type Node = Record<string | number, unknown>;

/** A JSON copy of the fixture with the value at `path` replaced (or removed when `value` is REMOVE). */
const REMOVE = Symbol("remove");
function edit(path: Path, value: unknown): unknown {
  const root = JSON.parse(JSON.stringify(quoteLayout())) as Node;
  let node = root;
  for (const key of path.slice(0, -1)) node = node[key] as Node;
  const last = path[path.length - 1];
  if (value === REMOVE) delete node[last];
  else node[last] = value;
  return root;
}

function nest(depth: number): unknown {
  let node: unknown = { type: "leaf", data: { views: ["q1"], id: "1" } };
  for (let i = 0; i < depth; i++) node = { type: "branch", data: [node] };
  return node;
}

const LEAF = ["dockview", "grid", "root", "data", 0, "data"];
const PANEL = ["dockview", "panels", "q1"];

describe("migrateLayout accepts", () => {
  it("a valid v1 layout unchanged", () => {
    expect(migrateLayout(quoteLayout())).toEqual(quoteLayout());
  });

  it("a layout after a JSON round trip, as plugin-store returns it", () => {
    expect(migrateLayout(JSON.parse(JSON.stringify(quoteLayout())))).toEqual(quoteLayout());
  });

  it("a missing popouts list as empty", () => {
    expect(migrateLayout(edit(["popouts"], REMOVE))?.popouts).toEqual([]);
  });

  it("valid popout entries", () => {
    const entry = {
      instanceId: "p1",
      panelId: "quote",
      panelParams: { symbol: "MSFT" },
      linkGroup: null,
    };
    expect(migrateLayout(edit(["popouts"], [entry]))?.popouts).toEqual([entry]);
  });

  it("an empty dock", () => {
    const empty = edit(["dockview", "grid", "root"], { type: "branch", data: [] }) as Node;
    (empty.dockview as Node).panels = {};
    expect(migrateLayout(empty)).not.toBeNull();
  });

  it("a panel without a link group", () => {
    expect(migrateLayout(edit([...PANEL, "params", "linkGroup"], REMOVE))).not.toBeNull();
  });
});

describe("migrateLayout rejects", () => {
  const cases: [string, unknown][] = [
    ["undefined", undefined],
    ["null", null],
    ["a string", "garbage"],
    ["a number", 42],
    ["an array", [quoteLayout()]],
    ["a missing version", edit(["version"], REMOVE)],
    ["version 0", edit(["version"], 0)],
    ["a future version", edit(["version"], 2)],
    ["a string version", edit(["version"], "1")],
    ["a missing dockview", edit(["dockview"], REMOVE)],
    ["a dockview that is not an object", edit(["dockview"], "x")],
    ["a missing grid", edit(["dockview", "grid"], REMOVE)],
    ["an unknown orientation", edit(["dockview", "grid", "orientation"], "DIAGONAL")],
    ["a non-numeric width", edit(["dockview", "grid", "width"], "800")],
    ["an unknown node type", edit(["dockview", "grid", "root", "type"], "twig")],
    ["branch data that is not an array", edit(["dockview", "grid", "root", "data"], {})],
    ["a leaf without views", edit([...LEAF, "views"], REMOVE)],
    ["a view id with no panel", edit([...LEAF, "views"], ["q1", "ghost"])],
    ["a grid nested too deep", edit(["dockview", "grid", "root"], nest(40))],
    ["panels that are not an object", edit(["dockview", "panels"], [])],
    ["a panel whose id mismatches its key", edit([...PANEL, "id"], "q2")],
    ["a panel from another component", edit([...PANEL, "contentComponent"], "legacy")],
    ["a panel without params", edit([...PANEL, "params"], REMOVE)],
    ["a panel without a panelId", edit([...PANEL, "params", "panelId"], REMOVE)],
    ["an unknown link group", edit([...PANEL, "params", "linkGroup"], "purple")],
    ["floating groups that are not a list", edit(["dockview", "floatingGroups"], {})],
    ["popouts that are not a list", edit(["popouts"], {})],
    [
      "a popout without an instance id",
      edit(["popouts"], [{ panelId: "quote", panelParams: {}, linkGroup: null }]),
    ],
    [
      "a popout with an unknown link group",
      edit(
        ["popouts"],
        [{ instanceId: "p", panelId: "quote", panelParams: {}, linkGroup: "pink" }],
      ),
    ],
  ];

  it.each(cases)("%s", (_label, raw) => {
    expect(migrateLayout(raw)).toBeNull();
  });
});
