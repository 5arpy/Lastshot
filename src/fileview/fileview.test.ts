import { beforeEach, describe, expect, it } from "vitest";
import { emptyColumnPrefs, gridTemplate, minRowWidth, moveColumn, nextSort, parseColumnPrefs, setWidth, sortRows, toggleColumn, visibleColumns, type ColumnDef } from "./columns";
import { middleCut } from "./NameCell";
import { DEFAULT_MODULE_PREFS, modulePrefs, parseModulePrefs, rowHeight } from "./prefs";
import { returnToFile, takeReturnFile } from "./returnTo";

interface Row {
  name: string;
  size: number | null;
  dir?: boolean;
}
const DEFS: ColumnDef<Row>[] = [
  { id: "name", label: "Name", width: 200, min: 100, fixed: true, sortValue: (r) => r.name },
  { id: "size", label: "Size", width: 80, min: 50, max: 200, descFirst: true, sortValue: (r) => r.size },
  { id: "date", label: "Date", width: 120 },
  { id: "res", label: "Resolution", width: 90, hiddenByDefault: true },
];

describe("columns", () => {
  it("shows the defaults: name first, hidden-by-default columns left out", () => {
    expect(visibleColumns(DEFS, emptyColumnPrefs()).map((c) => c.def.id)).toEqual(["name", "size", "date"]);
  });
  it("toggles a normal column and a hidden-by-default one; the name never hides", () => {
    let p = toggleColumn(DEFS, emptyColumnPrefs(), "size");
    p = toggleColumn(DEFS, p, "res");
    p = toggleColumn(DEFS, p, "name");
    expect(visibleColumns(DEFS, p).map((c) => c.def.id)).toEqual(["name", "date", "res"]);
    p = toggleColumn(DEFS, p, "size");
    expect(visibleColumns(DEFS, p).map((c) => c.def.id)).toEqual(["name", "size", "date", "res"]);
  });
  it("moves columns but keeps the name first", () => {
    let p = moveColumn(DEFS, emptyColumnPrefs(), "date", "size");
    expect(visibleColumns(DEFS, p).map((c) => c.def.id)).toEqual(["name", "date", "size"]);
    p = moveColumn(DEFS, p, "date", null);
    expect(visibleColumns(DEFS, p).map((c) => c.def.id)).toEqual(["name", "size", "date"]);
    p = moveColumn(DEFS, p, "size", "name");
    expect(visibleColumns(DEFS, p)[0].def.id).toBe("name");
  });
  it("clamps widths and builds a template where the name takes the rest", () => {
    const p = setWidth(DEFS, emptyColumnPrefs(), "size", 5000);
    const cols = visibleColumns(DEFS, p);
    expect(cols.find((c) => c.def.id === "size")!.width).toBe(200);
    expect(gridTemplate(cols)).toBe("minmax(200px, 1fr) 200px 120px");
    expect(minRowWidth(cols, 12, 16)).toBe(200 + 200 + 120 + 24 + 16);
  });
  it("a name column the user resized keeps its width instead of taking the rest (card T29)", () => {
    const p = setWidth(DEFS, emptyColumnPrefs(), "name", 260);
    const cols = visibleColumns(DEFS, p);
    expect(cols[0].set).toBe(true);
    expect(gridTemplate(cols).startsWith("260px ")).toBe(true);
  });
  it("sorts naturally, missing values last, ties by name", () => {
    const rows: Row[] = [
      { name: "clip 10", size: 5 },
      { name: "clip 2", size: null },
      { name: "Clip 1", size: 5 },
      { name: "a", size: 9 },
    ];
    expect(sortRows(rows, DEFS, { col: "name", desc: false }, (r) => r.name).map((r) => r.name)).toEqual(["a", "Clip 1", "clip 2", "clip 10"]);
    expect(sortRows(rows, DEFS, { col: "size", desc: true }, (r) => r.name).map((r) => r.name)).toEqual(["a", "Clip 1", "clip 10", "clip 2"]);
  });
  it("puts folders first when asked", () => {
    const rows: Row[] = [{ name: "b", size: 1 }, { name: "z", size: 1, dir: true }];
    expect(sortRows(rows, DEFS, { col: "name", desc: false }, (r) => r.name, (r) => !!r.dir)[0].name).toBe("z");
  });
  it("flips on the same column, starts big-first on sizes", () => {
    expect(nextSort(DEFS, { col: "name", desc: false }, "name")).toEqual({ col: "name", desc: true });
    expect(nextSort(DEFS, { col: "name", desc: false }, "size")).toEqual({ col: "size", desc: true });
  });
  it("reads odd saved prefs as defaults", () => {
    expect(parseColumnPrefs("x")).toEqual(emptyColumnPrefs());
    expect(parseColumnPrefs({ order: ["a", 3], widths: { a: 10, b: "x" } })).toEqual({ order: ["a"], hidden: [], shown: [], widths: { a: 10 } });
  });
});

describe("middle cut", () => {
  const m = (s: string) => s.length * 7;
  it("keeps short names whole", () => {
    expect(middleCut("short.mp4", 200, m)).toBe("short.mp4");
  });
  it("keeps both ends of a long name, more of the end", () => {
    const name = "Valorant 2026-11-28 14-03-22 ace clutch.mp4";
    const cut = middleCut(name, 140, m);
    expect(cut.length * 7).toBeLessThanOrEqual(140);
    expect(cut).toContain("…");
    const [head, tail] = cut.split("…");
    expect(name.startsWith(head)).toBe(true);
    expect(name.endsWith(tail)).toBe(true);
    expect(tail.length).toBeGreaterThanOrEqual(head.length);
  });
  it("gives just the dots when nothing fits", () => {
    expect(middleCut("abcdef", 3, m)).toBe("…");
  });
});

describe("module prefs", () => {
  beforeEach(() => {
    try {
      localStorage.clear();
    } catch {
      /* no storage in this runner */
    }
    modulePrefs._drop();
  });
  it("defaults: pictures on rows, middle cut, side panel open on the folder, open in place", () => {
    const p = parseModulePrefs(null);
    expect(p).toEqual(DEFAULT_MODULE_PREFS);
    expect(p.lists.browse.thumbs).toBe("always");
    expect(p.lists.queue.names).toBe("middle");
    expect(p.side).toMatchObject({ open: true, tab: "folder", dock: "right", follow: true });
    expect(p.openInPlace).toBe(true);
  });
  it("clamps and drops bad values", () => {
    const p = parseModulePrefs({ side: { width: 99999, dock: "top" }, lists: { queue: { thumbSize: 2, names: "x", density: "compact" } } });
    expect(p.side.width).toBe(900);
    expect(p.side.dock).toBe("right");
    expect(p.lists.queue.thumbSize).toBe(16);
    expect(p.lists.queue.names).toBe("middle");
    expect(p.lists.queue.density).toBe("compact");
  });
  it("row height follows density and the picture size", () => {
    const l = DEFAULT_MODULE_PREFS.lists.queue;
    expect(rowHeight({ ...l, thumbs: "off", density: "compact" })).toBe(24);
    expect(rowHeight({ ...l, thumbs: "off", density: "comfortable" })).toBe(30);
    expect(rowHeight({ ...l, thumbs: "always", thumbSize: 60 })).toBe(66);
  });
  it("setList / setSide / reset notify and persist in memory", () => {
    let n = 0;
    const off = modulePrefs.subscribe(() => n++);
    modulePrefs.setList("queue", { names: "start" });
    modulePrefs.setSide({ width: 400 });
    expect(modulePrefs.get().lists.queue.names).toBe("start");
    expect(modulePrefs.get().side.width).toBe(400);
    modulePrefs.resetList("queue");
    expect(modulePrefs.get().lists.queue.names).toBe("middle");
    modulePrefs.resetAll();
    expect(modulePrefs.get().side.width).toBe(340);
    expect(n).toBe(4);
    off();
  });
});

describe("return to Files", () => {
  it("hands the last file over once", () => {
    returnToFile("C:/a/b.mp4");
    expect(takeReturnFile()).toBe("C:/a/b.mp4");
    expect(takeReturnFile()).toBeNull();
  });
});
