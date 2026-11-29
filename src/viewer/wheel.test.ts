import { describe, expect, it } from "vitest";
import { wheelAction, wheelNotches } from "./wheel";

describe("the viewer's wheel", () => {
  const paused = { video: true, framesMode: true, alt: false };

  it("three Ctrl+wheel notches (or a pinch) on a paused fitted clip zoom three times and never step a frame (B2)", () => {
    let fitted = true;
    const acts = [];
    for (let k = 0; k < 3; k++) {
      const a = wheelAction({ ...paused, fitted, ctrl: true });
      acts.push(a);
      if (a === "zoom") fitted = false; // zooming leaves the fitted view
    }
    expect(acts).toEqual(["zoom", "zoom", "zoom"]);
    // Ctrl+wheel back out stays a zoom too.
    expect(wheelAction({ ...paused, fitted: false, ctrl: true })).toBe("zoom");
  });

  it("the plain wheel steps frames while fitted and zooms once zoomed in", () => {
    expect(wheelAction({ ...paused, fitted: true, ctrl: false })).toBe("frames");
    expect(wheelAction({ ...paused, fitted: false, ctrl: false })).toBe("zoom");
  });

  it("playing (or the setting off) keeps the picture's rules: wheel zooms, Ctrl+wheel frames, Alt turns", () => {
    const playing = { video: true, framesMode: false, fitted: true, alt: false };
    expect(wheelAction({ ...playing, ctrl: false })).toBe("zoom");
    expect(wheelAction({ ...playing, ctrl: true })).toBe("frames");
    expect(wheelAction({ ...playing, ctrl: false, alt: true })).toBe("turn");
    expect(wheelAction({ video: false, framesMode: false, fitted: true, ctrl: true, alt: false })).toBe("zoom");
  });

  it("a mouse notch is one step; touchpad deltas add up (R13)", () => {
    const n = wheelNotches(40, 300);
    expect(n(100, 0, 0)).toBe(1);
    expect(n(-120, 0, 10)).toBe(-1);
    expect(n(3, 1, 20)).toBe(1); // lines
    // A light swipe: 30 events of 4 px = 120 px = 3 steps, not 30.
    const t = wheelNotches(40, 300);
    let steps = 0;
    for (let k = 0; k < 30; k++) steps += t(4, 0, 1000 + k * 8);
    expect(steps).toBe(3);
    // A pause forgets the rest.
    const u = wheelNotches(40, 300);
    u(30, 0, 0);
    expect(u(30, 0, 1000)).toBe(0);
  });
});
