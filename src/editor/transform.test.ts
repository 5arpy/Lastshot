import { describe, expect, it } from "vitest";
import type { EdItem } from "./project";
import { angleTo, dragHandle, MIN, picFromBox, resizeTo, snapBox, toCanvas, toLocal } from "./transform";
import { baseBox, boxOf, cornersOf, hitsPlaced, placedBox, placement } from "./compose";

const box = { cx: 960, cy: 540, w: 400, h: 200, angle: 0 };
const close = (a: number, b: number, d = 1e-6) => expect(Math.abs(a - b)).toBeLessThan(d);

describe("sizing by handles", () => {
  it("an edge handle moves one side and keeps the opposite one", () => {
    const b = dragHandle(box, "e", 1260, 540, { lock: false });
    close(b.w, 500);
    close(b.h, 200);
    close(b.cx - b.w / 2, box.cx - box.w / 2); // left side unchanged
    close(b.cy, 540);
  });
  it("a corner handle keeps the opposite corner, free", () => {
    const b = dragHandle(box, "se", 1300, 700, { lock: false });
    close(b.w, 1300 - 760);
    close(b.h, 700 - 440);
    close(b.cx - b.w / 2, 760);
    close(b.cy - b.h / 2, 440);
  });
  it("the ratio lock keeps the proportions on corners and on edges", () => {
    const c = dragHandle(box, "se", 1300, 800, { lock: true });
    close(c.w / c.h, 2);
    const e = dragHandle(box, "e", 1260, 540, { lock: true });
    close(e.w, 500);
    close(e.h, 250);
    close(e.cx - e.w / 2, 760);
    close(e.cy, 540); // the other axis grows about its middle
  });
  it("from the centre both sides move", () => {
    const b = dragHandle(box, "e", 1260, 540, { lock: false, fromCentre: true });
    close(b.w, 600);
    close(b.cx, 960);
  });
  it("never below the minimum, never flips, never above the maximum", () => {
    const small = dragHandle(box, "e", 0, 540, { lock: false });
    expect(small.w).toBe(MIN);
    const big = dragHandle(box, "se", 1e6, 1e6, { lock: true, max: 3000 });
    expect(Math.max(big.w, big.h)).toBeLessThanOrEqual(3000 + 1e-6);
    close(big.w / big.h, 2, 1e-6);
  });
  it("works in the turned frame: an edge of a turned picture sizes along that edge", () => {
    const t = { ...box, angle: 90 };
    const [x, y] = toCanvas(t, 300, 0); // 100 px past the east side
    const b = dragHandle(t, "e", x, y, { lock: false });
    close(b.w, 500, 1e-4);
    close(b.h, 200, 1e-4);
    const w0 = toCanvas(t, -200, 0);
    const w1 = toCanvas(b, -b.w / 2, 0);
    close(w0[0], w1[0], 1e-4);
    close(w0[1], w1[1], 1e-4);
  });
  it("typed sizes keep the chosen anchor", () => {
    const b = resizeTo(box, 800, 400, "tl");
    close(b.cx - b.w / 2, 760);
    close(b.cy - b.h / 2, 440);
    const c = resizeTo(box, 800, 400, "c");
    close(c.cx, 960);
    const br = resizeTo(box, 100, 100, "br");
    close(br.cx + br.w / 2, 1160);
    close(br.cy + br.h / 2, 640);
  });
});

describe("turning and snapping", () => {
  it("points the box's top at the pointer and snaps to steps", () => {
    close(angleTo(box, 960, 100), 0);
    close(angleTo(box, 1500, 540), 90);
    close(Math.abs(angleTo(box, 960, 900)), 180);
    close(angleTo(box, 1500, 580, 15), 90);
  });
  it("snaps the centre and the edges to the frame", () => {
    const s = snapBox({ cx: 963, cy: 537, w: 400, h: 200, angle: 0 }, 1920, 1080, 8);
    expect(s.cx).toBe(960);
    expect(s.cy).toBe(540);
    const e = snapBox({ cx: 203, cy: 300, w: 400, h: 200, angle: 0 }, 1920, 1080, 8);
    expect(e.cx).toBe(200); // left edge on 0
    expect(e.guideX).toBe(0);
    const none = snapBox({ cx: 700, cy: 300, w: 400, h: 200, angle: 0 }, 1920, 1080, 8);
    expect(none.guideX).toBeNull();
  });
  it("to the local frame and back", () => {
    const b = { cx: 500, cy: 300, w: 100, h: 50, angle: 33 };
    const [lx, ly] = toLocal(b, 620, 410);
    const [x, y] = toCanvas(b, lx, ly);
    close(x, 620);
    close(y, 410);
  });
});

describe("the picture fields", () => {
  const it0 = { pic: {} } as EdItem;
  it("a box becomes scale, scaleY and the angle, and the placement gives the box back", () => {
    const base = baseBox(it0, 1920, 1080, 1920, 1080);
    const b = { cx: 480, cy: 270, w: base.w * 0.5, h: base.h * 0.25, angle: 20 };
    const f = picFromBox(b, base, 1920, 1080);
    expect(f.scale).toBe(0.5);
    expect(f.scaleY).toBe(0.25);
    expect(f.angle).toBe(20);
    const back = boxOf(placement({ pic: f } as unknown as EdItem, 1920, 1080, 1920, 1080));
    close(back.w, b.w, 1e-3);
    close(back.h, b.h, 1e-3);
    close(back.cx, 480, 0.1);
    expect(back.angle).toBe(20);
  });
  it("uniform sizes leave scaleY unset", () => {
    const base = baseBox(it0, 1920, 1080, 1920, 1080);
    expect(picFromBox({ cx: 960, cy: 540, w: base.w, h: base.h, angle: 0 }, base, 1920, 1080).scaleY).toBeUndefined();
  });
  it("a turned picture is hit where it is, not where its unturned box was", () => {
    const pl = placement({ pic: { scale: 0.5, angle: 90 } } as EdItem, 1920, 1080, 1920, 1080);
    // a 960x540 box turned 90 degrees: 540 wide, 960 tall around (960, 540)
    expect(hitsPlaced(pl, 960, 540 + 450)).toBe(true);
    expect(hitsPlaced(pl, 960 + 450, 540)).toBe(false);
    const bb = placedBox(pl);
    close(bb.w, 540, 1e-6);
    close(bb.h, 960, 1e-6);
    expect(cornersOf(boxOf(pl)).length).toBe(4);
  });
  it("a quarter turn keeps working with a stretch", () => {
    const pl = placement({ pic: { rot90: 90, scale: 1, scaleY: 0.5 } } as EdItem, 1920, 1080, 1920, 1080);
    const b = boxOf(pl);
    // after the quarter turn the box is 607.5 wide x 1080 tall (it fits the frame); the stretch halves its height
    close(b.w, 607.5, 1e-6);
    close(b.h, 540, 1e-6);
  });
});
