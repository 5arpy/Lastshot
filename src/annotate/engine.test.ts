import { describe, expect, it } from "vitest";
import { type Shape, bindEnds, cloneShapes, distribute, followBinds, groupShapes, ungroupShapes, withGroups } from "./shapes";
import { NO_OPS, cleanShapes, makeScene, outSize, parseScene } from "./scene";
import { cropEdit, mirrorEdit, turnEdit } from "./picture";
import { dragHandle, fitInside, shapeBox } from "./CropBox";
import { placePaste } from "./clipboard";

const box = (id: string, x: number, y: number, w = 40, h = 30, over: Partial<Shape> = {}): Shape => ({ id, kind: "rect", x, y, w, h, rot: 0, color: "#f00", width: 4, opacity: 1, ...over });
const arrow = (id: string, a: [number, number], b: [number, number]): Shape => ({
  id,
  kind: "arrow",
  x: Math.min(a[0], b[0]),
  y: Math.min(a[1], b[1]),
  w: Math.abs(b[0] - a[0]),
  h: Math.abs(b[1] - a[1]),
  rot: 0,
  color: "#f00",
  width: 4,
  opacity: 1,
  pts: [a, b],
});

describe("arrow ties", () => {
  it("ties an end dropped on an object and follows it when it moves", () => {
    const r = box("r", 200, 100, 100, 80);
    const line = bindEnds([r], arrow("l", [0, 0], [250, 140]), 6, ["b"]);
    expect(line.bind?.b?.id).toBe("r");
    const moved = { ...r, x: 400 };
    const [follow] = followBinds([r, line], [moved]);
    expect(follow.id).toBe("l");
    // The tied end moved with the box (by its 200 px); the free end stayed.
    expect(follow.pts![0]).toEqual([0, 0]);
    expect(follow.pts![1][0]).toBeGreaterThan(line.pts![1][0] + 150);
  });
  it("copies keep ties inside the copied set and drop the rest", () => {
    const r = box("r", 200, 100);
    const line = { ...arrow("l", [0, 0], [210, 110]), bind: { a: null, b: { id: "r", fx: 0, fy: 0 } } };
    const both = cloneShapes([r, line], 10, 10);
    expect(both[1].bind?.b?.id).toBe(both[0].id);
    const alone = cloneShapes([line]);
    expect(alone[0].bind).toBeUndefined();
  });
});

describe("groups and distribute", () => {
  it("groups, selects the whole group, ungroups", () => {
    const list = [box("a", 0, 0), box("b", 100, 0), box("c", 200, 0)];
    const g = groupShapes(list, ["a", "b"]);
    expect(withGroups(g, ["a"]).sort()).toEqual(["a", "b"]);
    expect(withGroups(ungroupShapes(g, ["a"]), ["a"])).toEqual(["a"]);
  });
  it("spaces three objects evenly", () => {
    const out = distribute([box("a", 0, 0, 10), box("b", 15, 0, 10), box("c", 100, 0, 10)], "x");
    const b = out.find((s) => s.id === "b") ?? box("b", 15, 0, 10);
    expect(b.x).toBeCloseTo(50, 0);
  });
});

describe("scene", () => {
  it("round-trips and refuses foreign or unsafe data", () => {
    const sc = makeScene(800, 600, { ...NO_OPS, turn: 90 }, [box("a", 1, 2)]);
    const back = parseScene(JSON.stringify(sc));
    expect(back?.shapes[0].id).toBe("a");
    expect(back?.ops.turn).toBe(90);
    expect(parseScene("{\"type\":\"excalidraw\"}")).toBeNull();
    expect(parseScene("not json")).toBeNull();
    // Pictures only from data URLs (no file or web addresses in a scene).
    expect(cleanShapes([{ ...box("i", 0, 0), kind: "image", src: "file:///C:/secret.png" }])).toEqual([]);
  });
  it("sizes the result after turn and crop", () => {
    expect(outSize(800, 600, NO_OPS)).toEqual({ w: 800, h: 600 });
    expect(outSize(800, 600, { ...NO_OPS, turn: 90 })).toEqual({ w: 600, h: 800 });
    expect(outSize(800, 600, { ...NO_OPS, turn: 90, crop: { x: 0, y: 0, w: 100, h: 50 } })).toEqual({ w: 100, h: 50 });
  });
});

describe("picture edits keep objects on what they mark", () => {
  it("four right turns are no turn", () => {
    let e = { ops: NO_OPS, shapes: [box("a", 10, 20)] };
    for (let i = 0; i < 4; i++) e = turnEdit(e, 800, 600, 1);
    expect(e.ops.turn).toBe(0);
    expect(e.shapes[0].x).toBeCloseTo(10);
    expect(e.shapes[0].y).toBeCloseTo(20);
  });
  it("a turn moves a box to the turned place", () => {
    const e = turnEdit({ ops: NO_OPS, shapes: [box("a", 0, 0, 40, 30)] }, 800, 600, 1);
    // The top-left corner of an 800×600 picture ends at the top-right of the 600×800 one (the box turns about its centre).
    const s = e.shapes[0];
    expect([s.x + s.w / 2, s.y + s.h / 2]).toEqual([585, 20]);
    expect(((s.rot % 360) + 360) % 360).toBe(90);
  });
  it("mirroring twice is the original", () => {
    const e0 = { ops: NO_OPS, shapes: [box("a", 10, 20)] };
    const e = mirrorEdit(mirrorEdit(e0, 800, 600, "x"), 800, 600, "x");
    expect(e.ops.flipX).toBe(false);
    expect(e.shapes[0].x).toBeCloseTo(10);
  });
  it("a crop shifts objects and undoing it brings them back", () => {
    const e0 = { ops: NO_OPS, shapes: [box("a", 110, 120)] };
    const c = cropEdit(e0, { x: 100, y: 100, w: 300, h: 200 });
    expect([c.shapes[0].x, c.shapes[0].y]).toEqual([10, 20]);
    const back = cropEdit(c, null);
    expect([back.shapes[0].x, back.shapes[0].y]).toEqual([110, 120]);
  });
});

describe("crop box", () => {
  it("keeps the box inside the picture", () => {
    expect(fitInside({ x: -10, y: 590, w: 100, h: 50 }, 800, 600)).toEqual({ x: 0, y: 550, w: 100, h: 50 });
  });
  it("sizes from a corner, holds a shape, sizes about the middle", () => {
    const r0 = { x: 100, y: 100, w: 200, h: 100 };
    expect(dragHandle(r0, "se", 50, 20, 800, 600, null)).toEqual({ x: 100, y: 100, w: 250, h: 120 });
    const held = dragHandle(r0, "se", 100, 0, 800, 600, 2);
    expect(held.w / held.h).toBeCloseTo(2);
    const mid = dragHandle(r0, "e", 20, 0, 800, 600, null, true);
    expect([mid.x, mid.w]).toEqual([80, 240]);
  });
  it("a shape preset is the biggest box of that shape", () => {
    const r = shapeBox(1920, 1080, 1, 1, [960, 540]);
    expect([r.w, r.h, r.x, r.y]).toEqual([1080, 1080, 420, 0]);
  });
});

describe("paste", () => {
  it("lands at the same place, steps when a copy is already there, fits inside", () => {
    const a = box("a", 10, 10);
    const first = placePaste([a], { w: 800, h: 600 }, []);
    expect([first[0].x, first[0].y]).toEqual([10, 10]);
    expect(first[0].id).not.toBe("a");
    const second = placePaste([a], { w: 800, h: 600 }, [a]);
    expect([second[0].x, second[0].y]).toEqual([26, 26]);
    const far = placePaste([box("f", 900, 700)], { w: 800, h: 600 }, []);
    expect(far[0].x + far[0].w).toBeLessThanOrEqual(800);
    expect(far[0].y + far[0].h).toBeLessThanOrEqual(600);
  });
});

describe("scene crop after a quarter turn", () => {
  it("keeps a crop that is in the turned picture's pixels", () => {
    const s = parseScene({ type: "lastshot.markup", version: 1, w: 400, h: 1000, ops: { turn: 90, crop: { x: 0, y: 0, w: 900, h: 300 } }, shapes: [] });
    expect(s?.ops.crop).toEqual({ x: 0, y: 0, w: 900, h: 300 });
    const t = parseScene({ type: "lastshot.markup", version: 1, w: 400, h: 1000, ops: { turn: 0, crop: { x: 0, y: 0, w: 900, h: 300 } }, shapes: [] });
    expect(t?.ops.crop).toBeNull();
  });
});
