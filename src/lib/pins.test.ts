import { beforeEach, describe, expect, it } from "vitest";

// The node test environment has no storage: a minimal stand-in.
const mem = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  },
});

const P = await import("./pins");

describe("pins and sections", () => {
  beforeEach(() => mem.clear());

  it("keeps the pinned folders of the first version", () => {
    mem.set("lastshot.explorer.pins", JSON.stringify([{ path: "D:\\Clips\\CS2", name: "CS2" }, { path: "E:\\OBS" }]));
    const s = P.loadStore();
    expect(s.sections.map((x) => x.id)).toEqual(["pinned"]);
    expect(s.sections[0].pins.map((p) => p.name)).toEqual(["CS2", "OBS"]);
    expect(s.order).toEqual(["places", "pinned", "clips", "linked", "tags", "pc"]);
  });

  it("pins, reorders, moves between sections and unpins", () => {
    P.addPin("C:\\A");
    P.addPin("C:\\B");
    P.addPin("lastshot://clips/starred");
    expect(P.loadPins().map((p) => p.name)).toEqual(["A", "B", "Starred"]);
    P.movePin("C:\\B", "pinned", "C:\\A");
    expect(P.loadPins().map((p) => p.name)).toEqual(["B", "A", "Starred"]);
    const games = P.addSection("Games", "pinned");
    P.movePin("C:\\A", games);
    const s = P.loadStore();
    expect(s.order.indexOf(games)).toBe(s.order.indexOf("pinned") + 1);
    expect(s.sections.find((x) => x.id === games)!.pins.map((p) => p.path)).toEqual(["C:\\A"]);
    expect(P.togglePin("c:\\a")).toBe(false);
    expect(P.isPinned("C:\\A")).toBe(false);
  });

  it("a deleted section gives its pins to the one above; nothing is lost", () => {
    P.addPin("C:\\A");
    const x = P.addSection("Work", "pinned");
    P.addPin("C:\\W", x);
    P.deleteSection(x);
    const s = P.loadStore();
    expect(s.sections.map((y) => y.id)).toEqual(["pinned"]);
    expect(s.sections[0].pins.map((p) => p.path)).toEqual(["C:\\A", "C:\\W"]);
    P.deleteSection("pinned");
    expect(P.loadStore().sections.length).toBe(1);
  });

  it("built-in sections can be moved, folded and hidden, and come back after bad data", () => {
    P.moveSection("pc", "places");
    P.setSectionState("tags", "hidden");
    let s = P.loadStore();
    expect(s.order[0]).toBe("pc");
    expect(s.state.tags).toBe("hidden");
    P.stepSection("pc", 1);
    expect(P.loadStore().order.slice(0, 2)).toEqual(["places", "pc"]);
    s = P.normalize({ sections: [{ id: "places", name: "x", pins: [] }], order: ["nope"], state: { pc: "weird" } });
    expect(s.sections.map((y) => y.id)).toEqual(["pinned"]);
    expect([...s.order].sort()).toEqual(["clips", "linked", "pc", "pinned", "places", "tags"]);
    expect(s.state).toEqual({});
  });

  it("the bookmarks bar shows the sections marked for it; renames follow the folder", () => {
    P.addPin("C:\\A");
    const x = P.addSection("Games");
    P.addPin("C:\\G", x);
    expect(P.barPins(P.loadStore()).map((p) => p.path)).toEqual(["C:\\A"]);
    P.setOnBar(x, true);
    expect(P.barPins(P.loadStore()).map((p) => p.path)).toEqual(["C:\\A", "C:\\G"]);
    P.repointPin("C:\\G", "C:\\Games");
    expect(P.loadPins().find((p) => p.path === "C:\\Games")?.name).toBe("Games");
    P.renamePin("C:\\Games", "My games");
    P.repointPin("C:\\Games", "D:\\Games");
    expect(P.loadPins().find((p) => p.path === "D:\\Games")?.name).toBe("My games");
  });
});
