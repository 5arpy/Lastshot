import { beforeEach, describe, expect, it } from "vitest";
import { EMPTY, bounds, clean, earlyBy, endAt, kept, keptSeconds, moveCut, normalize, partAt, parts, playAt, recall, remember, setRange, split, startAt, stops, toggle, type Edit } from "./cutEdit";

const D = 120;
const must = (e: Edit | null): Edit => {
  expect(e).not.toBeNull();
  return e!;
};

describe("quick edit: the parts", () => {
  it("a fresh clip is one kept part", () => {
    expect(parts(EMPTY, D)).toEqual([{ i: 0, a: 0, b: D, off: false }]);
    expect(kept(EMPTY, D)).toEqual([[0, D]]);
  });

  it("splits at the playhead, never too close to a cut or an end", () => {
    const e = must(split(EMPTY, 45, D));
    expect(e).toEqual({ cuts: [45], off: [false, false] });
    expect(split(e, 45.02, D)).toBeNull();
    expect(split(e, 0.01, D)).toBeNull();
    expect(split(e, D - 0.01, D)).toBeNull();
    expect(partAt(e, 44.9)).toBe(0);
    expect(partAt(e, 45)).toBe(1);
  });

  it("the reload in the middle: split twice, remove the middle, put it back", () => {
    let e = must(split(must(split(EMPTY, 45, D)), 47, D));
    e = must(toggle(e, partAt(e, 46), D));
    expect(kept(e, D)).toEqual([[0, 45], [47, D]]);
    expect(keptSeconds(e, D)).toBe(D - 2);
    // Playback jumps over it.
    expect(playAt(e, 46, D)).toBe(47);
    expect(playAt(e, 10, D)).toBeUndefined();
    e = must(toggle(e, 1, D));
    expect(kept(e, D)).toEqual([[0, D]]);
  });

  it("never removes the last kept part", () => {
    expect(toggle(EMPTY, 0, D)).toBeNull();
    const e = must(toggle(must(split(EMPTY, 30, D)), 0, D));
    expect(toggle(e, 1, D)).toBeNull();
  });

  it("removed parts next to each other join into one", () => {
    let e = must(split(must(split(EMPTY, 30, D)), 60, D));
    e = must(toggle(e, 0, D));
    e = must(toggle(e, 1, D));
    expect(e).toEqual({ cuts: [60], off: [true, false] });
  });

  it("start here and end here: in and out as edges of the kept clip", () => {
    let e = must(startAt(EMPTY, 41, D));
    e = must(endAt(e, 51, D));
    expect(kept(e, D)).toEqual([[41, 51]]);
    expect(bounds(e, D)).toEqual({ start: 41, end: 51 });
    // An earlier start brings the removed stretch back, with no stray split left at the old start.
    e = must(startAt(e, 30, D));
    expect(kept(e, D)).toEqual([[30, 51]]);
    expect(e.cuts).toEqual([30, 51]);
    // A later end likewise.
    e = must(endAt(e, 60, D));
    expect(e).toEqual({ cuts: [30, 60], off: [true, false, true] });
    // Start at the very beginning: nothing removed before.
    e = must(startAt(e, 0, D));
    expect(kept(e, D)).toEqual([[0, 60]]);
    // An end before the start is refused.
    expect(endAt(must(startAt(EMPTY, 50, D)), 40, D)).toBeNull();
  });

  it("start here past a removed middle keeps the rest of the edit", () => {
    let e = must(split(must(split(EMPTY, 45, D)), 47, D));
    e = must(toggle(e, 1, D));
    e = must(startAt(e, 20, D));
    expect(kept(e, D)).toEqual([[20, 45], [47, D]]);
    e = must(startAt(e, 50, D));
    expect(kept(e, D)).toEqual([[50, D]]);
  });

  it("dragging a cut stays between its neighbours", () => {
    const e = must(split(must(split(EMPTY, 30, D)), 60, D));
    expect(moveCut(e, 0, 80, D).cuts).toEqual([59.95, 60]);
    expect(moveCut(e, 1, -5, D).cuts).toEqual([30, 30.05]);
    expect(moveCut(e, 1, 75, D).cuts).toEqual([30, 75]);
  });

  it("setRange removes and restores any stretch", () => {
    let e = setRange(EMPTY, 10, 20, true, D);
    expect(kept(e, D)).toEqual([[0, 10], [20, D]]);
    e = setRange(e, 15, 25, true, D);
    expect(kept(e, D)).toEqual([[0, 10], [25, D]]);
    e = setRange(e, 10, 25, false, D);
    expect(e).toEqual(EMPTY);
  });

  it("normalize drops slivers and joins removed neighbours", () => {
    expect(normalize({ cuts: [0.01, 50], off: [true, false, true] }, D)).toEqual({ cuts: [50], off: [false, true] });
    expect(normalize({ cuts: [50, 119.99], off: [false, true, false] }, D)).toEqual({ cuts: [50], off: [false, true] });
    expect(normalize({ cuts: [10, 20], off: [true, true, false] }, D)).toEqual({ cuts: [20], off: [true, false] });
  });

  it("stops are the edges and the cuts", () => {
    expect(stops({ cuts: [30, 60], off: [false, true, false] }, D)).toEqual([0, 30, 60, D]);
  });

  it("a lossless save starts each part at its key frame: how early", () => {
    const keys = [0, 2, 4, 6];
    expect(earlyBy(keys, [[3.5, 5], [6, 8]])).toEqual([1.5, 0]);
    expect(earlyBy([], [[3.5, 5]])).toEqual([0]);
  });

  it("a stored edit is checked against the clip", () => {
    expect(clean({ cuts: [30], off: [false, true] }, D)).toEqual({ cuts: [30], off: [false, true] });
    expect(clean({ cuts: [130], off: [false, true] }, D)).toBeNull();
    expect(clean({ cuts: [30, 20], off: [false, true, false] }, D)).toBeNull();
    expect(clean({ cuts: [], off: [true] }, D)).toBeNull();
    expect(clean("junk", D)).toBeNull();
  });
});

describe("quick edit: memory per file", () => {
  // The tests run without a browser: a small stand-in for the window's storage.
  beforeEach(() => {
    const m = new Map<string, string>();
    (globalThis as unknown as { localStorage: Pick<Storage, "getItem" | "setItem"> }).localStorage = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
  });

  it("keeps the edit of each file and forgets an empty one", () => {
    const e = must(startAt(EMPTY, 41, D));
    remember("a.mp4", e, D);
    expect(recall("a.mp4", D)).toEqual(e);
    expect(recall("b.mp4", D)).toBeNull();
    remember("a.mp4", EMPTY, D);
    expect(recall("a.mp4", D)).toBeNull();
  });

  it("an edit for a file that changed length (overwritten) is not brought back", () => {
    remember("a.mp4", must(startAt(EMPTY, 41, D)), D);
    expect(recall("a.mp4", 10)).toBeNull();
  });

  it("keeps the last 50 files", () => {
    for (let i = 0; i < 55; i++) remember(`f${i}.mp4`, must(startAt(EMPTY, 10, D)), D);
    const all = JSON.parse(localStorage.getItem("lastshot.viewer.quickEdits")!);
    expect(Object.keys(all)).toHaveLength(50);
  });
});
