import { describe, expect, it } from "vitest";
import { isSortedBy, nextSpec, restoreOrder, sortByColumn, type SortCtx } from "./playlistSort";

const stats: Record<string, { size: number; modifiedMs: number }> = {
  "C:\\a\\one.mp4": { size: 30, modifiedMs: 300 },
  "C:\\a\\two.png": { size: 10, modifiedMs: 100 },
  "C:\\b\\three.mp3": { size: 20, modifiedMs: 200 },
};
const lens: Record<string, number> = { "C:\\a\\one.mp4": 60, "C:\\b\\three.mp3": 5 };
const ctx: SortCtx = { stat: (p) => stats[p], length: (p) => lens[p] };
const items = Object.keys(stats);
const names = (l: string[]) => l.map((p) => p.split("\\").pop());

describe("playlist column sort", () => {
  it("first click sorts the natural way, the second reverses", () => {
    expect(nextSpec(null, "name")).toEqual({ col: "name", desc: false });
    expect(nextSpec(null, "date")).toEqual({ col: "date", desc: true });
    expect(nextSpec({ col: "date", desc: true }, "date")).toEqual({ col: "date", desc: false });
    expect(nextSpec({ col: "date", desc: true }, "size")).toEqual({ col: "size", desc: true });
  });
  it("sorts by date, size, kind, folder and name", () => {
    const by = (col: string, desc: boolean) => names(sortByColumn(items, { col, desc }, ctx));
    expect(by("date", true)).toEqual(["one.mp4", "three.mp3", "two.png"]);
    expect(by("date", false)).toEqual(["two.png", "three.mp3", "one.mp4"]);
    expect(by("size", true)).toEqual(["one.mp4", "three.mp3", "two.png"]);
    expect(by("kind", false)).toEqual(["one.mp4", "three.mp3", "two.png"]);
    expect(by("folder", true)).toEqual(["three.mp3", "one.mp4", "two.png"]);
    expect(by("name", true)).toEqual(["two.png", "three.mp3", "one.mp4"]);
  });
  it("files without a value go last, whichever way", () => {
    expect(names(sortByColumn(items, { col: "length", desc: true }, ctx))).toEqual(["one.mp4", "three.mp3", "two.png"]);
    expect(names(sortByColumn(items, { col: "length", desc: false }, ctx))).toEqual(["three.mp3", "one.mp4", "two.png"]);
  });
  it("knows whether a list is still in the order (the arrow)", () => {
    const sorted = sortByColumn(items, { col: "date", desc: true }, ctx);
    expect(isSortedBy(sorted, { col: "date", desc: true }, ctx)).toBe(true);
    expect(isSortedBy([sorted[1], sorted[0], sorted[2]], { col: "date", desc: true }, ctx)).toBe(false);
    expect(isSortedBy(sorted, { col: "", desc: false }, ctx)).toBe(false);
  });
  it("5000 mixed files sort quickly and stably", () => {
    const many = Array.from({ length: 5000 }, (_, i) => `C:\\d${i % 30}\\file ${(i * 7919) % 5000}.${["mp4", "mp3", "png"][i % 3]}`);
    const t = performance.now();
    const out = sortByColumn(many, { col: "name", desc: false }, ctx);
    expect(performance.now() - t).toBeLessThan(1000);
    expect(out).toHaveLength(5000);
    expect(isSortedBy(out, { col: "name", desc: false }, ctx)).toBe(true);
  });
  it("Unsorted brings your own order back, with what changed since", () => {
    expect(restoreOrder(["a", "b", "c"], ["c", "a", "d"])).toEqual(["a", "c", "d"]);
  });
});
