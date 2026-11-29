import { describe, expect, it } from "vitest";
import { createRightClickGuard } from "./rightClick";
import { isPanPress, wheelScrubDelta, wheelScrubStep } from "./gestures";

describe("right-click cancels an open menu", () => {
  it("swallows the contextmenu that follows a right-click outside an open menu", () => {
    let t = 0;
    const g = createRightClickGuard(() => t);
    g.down(2, true, false);
    expect(g.contextmenu()).toBe(true);
    // Spent: the next right-click (menu now closed) opens a menu again.
    g.down(2, false, false);
    expect(g.contextmenu()).toBe(false);
  });
  it("leaves right-clicks alone when no menu was open", () => {
    const g = createRightClickGuard(() => 0);
    g.down(2, false, false);
    expect(g.contextmenu()).toBe(false);
  });
  it("leaves a right-click on the menu itself, and left clicks, alone", () => {
    const g = createRightClickGuard(() => 0);
    g.down(2, true, true);
    expect(g.contextmenu()).toBe(false);
    g.down(0, true, false);
    expect(g.contextmenu()).toBe(false);
  });
  it("a right-click on a different thing moves the menu (not swallowed)", () => {
    const g = createRightClickGuard(() => 0);
    g.down(2, true, false, false);
    expect(g.contextmenu()).toBe(false);
  });
  it("does not carry over a stale mouse-down", () => {
    let t = 0;
    const g = createRightClickGuard(() => t, 1000);
    g.down(2, true, false);
    t = 5000;
    expect(g.contextmenu()).toBe(false);
  });
  it("a left click between cancels the pending swallow", () => {
    const g = createRightClickGuard(() => 0);
    g.down(2, true, false);
    g.down(0, false, false);
    expect(g.contextmenu()).toBe(false);
  });
});

describe("pan gesture", () => {
  it("is Alt+left, the middle button, or the Hand tool; never plain left alone", () => {
    expect(isPanPress({ button: 0, altKey: true })).toBe(true);
    expect(isPanPress({ button: 1, altKey: false })).toBe(true);
    expect(isPanPress({ button: 0, altKey: false })).toBe(false);
    expect(isPanPress({ button: 0, altKey: false }, true)).toBe(true);
    expect(isPanPress({ button: 2, altKey: true })).toBe(false);
  });
});

describe("wheel over the picture", () => {
  it("steps by the timeline zoom, never under a frame", () => {
    expect(wheelScrubStep(40, 60)).toBeCloseTo(1);
    expect(wheelScrubStep(400, 60)).toBeCloseTo(0.1);
    expect(wheelScrubStep(4, 60)).toBeCloseTo(10);
    expect(wheelScrubStep(100000, 60)).toBeCloseTo(1 / 60);
    expect(wheelScrubStep(0, 60)).toBe(1);
  });
  it("one mouse notch is one step, Shift is one frame, a touchpad is proportional", () => {
    expect(wheelScrubDelta(100, 0, false, 1, 60)).toBeCloseTo(1);
    expect(wheelScrubDelta(-100, 0, false, 1, 60)).toBeCloseTo(-1);
    expect(wheelScrubDelta(100, 0, true, 1, 60)).toBeCloseTo(1 / 60);
    expect(wheelScrubDelta(10, 0, false, 1, 60)).toBeCloseTo(0.1);
    expect(wheelScrubDelta(3, 1, false, 2, 60)).toBeCloseTo(2);
  });
});
