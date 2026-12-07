import { describe, expect, it } from "vitest";
import { edgeOf, insertAt, listKey, missingRows, parsePasted, positionLine } from "./listKeys";
import { CLIPVIEW_KEYS } from "./clipKeys";

const items = ["C:\\a\\Ace round 14.mp4", "C:\\a\\Clutch 1v3 on Mirage.mp4", "C:\\a\\Funny bug in the lobby.mp4"];
const key = (k: string, o: Partial<{ ctrlKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({ key: k, ctrlKey: false, altKey: false, shiftKey: false, ...o });

describe("list keys (T52-T59)", () => {
  it("T52 edges", () => {
    expect(edgeOf(items, "first")).toBe(items[0]);
    expect(edgeOf(items, "last")).toBe(items[2]);
    expect(edgeOf([], "last")).toBeNull();
  });
  it("T53 position line", () => {
    expect(positionLine(items, items[0])).toBe("1 of 3 \u00B7 Ace round 14.mp4 \u00B7 next: Clutch 1v3 on Mirage.mp4");
    expect(positionLine(items, items[2])).toContain("the last one");
    expect(positionLine(items, items[2], { repeat: "all" })).toContain("next: Ace round 14.mp4");
    expect(positionLine(items, "C:\\z\\x.mp4")).toContain("is not one of them");
  });
  it("T54 paste", () => {
    expect(listKey(key("v", { ctrlKey: true }), { items, sel: 1, cur: 0 })).toEqual({ kind: "paste", after: 1 });
    expect(insertAt(items, 1)).toBe(2);
    expect(insertAt(items, -1)).toBeUndefined();
    expect(parsePasted('"C:\\a\\b.mp4"\r\nfile:///C:/x%20y/z.mp4\nhello')).toEqual(["C:\\a\\b.mp4", "C:\\x y\\z.mp4"]);
  });
  it("T55 save and open", () => {
    expect(listKey(key("s", { ctrlKey: true }), { items, sel: 0, cur: 0 })).toEqual({ kind: "save" });
    expect(listKey(key("o", { ctrlKey: true }), { items, sel: 0, cur: 0 })).toEqual({ kind: "open" });
  });
  it("T56 Shift+Delete asks, Delete alone is not ours", () => {
    expect(listKey(key("Delete", { shiftKey: true }), { items, sel: 2, cur: 0 })).toEqual({ kind: "delete-files", paths: [items[2]] });
    expect(listKey(key("Delete"), { items, sel: 2, cur: 0 })).toBeNull();
    expect(listKey(key("Delete", { shiftKey: true }), { items, sel: -1, cur: 0 })).toBeNull();
  });
  it("T58 missing rows", () => {
    expect(listKey(key("Delete", { ctrlKey: true, shiftKey: true }), { items, sel: 0, cur: 0 })).toEqual({ kind: "remove-missing" });
    expect(missingRows(items, new Set([items[1], "x"]))).toEqual([items[1]]);
  });
  it("T52/T53 keys are declared and clash with nothing", () => {
    const by = (k: string) => CLIPVIEW_KEYS.filter((x) => x.keys === k).map((x) => x.id);
    expect(by("Shift+P")).toEqual(["list-position"]);
    expect(by("Shift+Home")).toEqual(["list-first"]);
    expect(by("Shift+End")).toEqual(["list-last"]);
  });
});

describe("the row tooltip names every key (T59)", () => {
  it("ROW_KEYS carries each list key once", async () => {
    const { ROW_KEYS, LIST_KEY } = await import("./listKeys");
    for (const k of [LIST_KEY.deleteFile, LIST_KEY.paste, LIST_KEY.save, LIST_KEY.open, LIST_KEY.removeMissing, LIST_KEY.first, LIST_KEY.last, LIST_KEY.position]) expect(ROW_KEYS).toContain(k);
  });
});
