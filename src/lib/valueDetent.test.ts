// The stop at 100 %: a volume that can go loud does not go loud by a slip (drag, wheel, keys, a click on the track).
import { describe, expect, it } from "vitest";
import { ARM_MS, autoDetent, clickTarget, detentMap, detentStart, dragDetent, gestureHint, heat, keyThroughDetent, wheelPixels, wheelThroughDetent } from "./valueControl";
import { volumeCurve } from "../viewer/audioFx";

const o800 = { min: 0, max: 800, step: 1, curve: volumeCurve(800), detent: 100 };
const TRAVEL = 300;

describe("detent: where a loudness control gets one", () => {
  it("at unity when it can go above it", () => {
    expect(autoDetent("percent", 0, 800)).toBe(100);
    expect(autoDetent("percent", 0, 200)).toBe(100);
    expect(autoDetent("linear", 0, 4)).toBe(1);
  });
  it("not when it tops out at unity, or is not a loudness", () => {
    expect(autoDetent("percent", 0, 100)).toBeUndefined();
    expect(autoDetent(undefined, 0, 800)).toBeUndefined();
    expect(autoDetent("percent", 100, 200)).toBeUndefined();
  });
});

describe("detent: drag", () => {
  it("a grab above the stop does not jump", () => {
    expect(dragDetent(250, 0, TRAVEL, o800)).toBe(250);
    expect(dragDetent(60, 0, TRAVEL, o800)).toBe(60);
  });
  it("a short pull up from 100 stays at 100", () => {
    for (const px of [1, 5, 10, 17]) expect(dragDetent(100, px, TRAVEL, o800)).toBe(100);
  });
  it("a deliberate pull passes, and then follows the pointer", () => {
    const a = dragDetent(100, 40, TRAVEL, o800);
    const b = dragDetent(100, 60, TRAVEL, o800);
    expect(a).toBeGreaterThan(100);
    expect(b).toBeGreaterThan(a);
    // 20 px of the first 40 are the stop: the knob is not 800 % after a 100 px pull
    expect(dragDetent(100, 100, TRAVEL, o800)).toBeLessThan(400);
  });
  it("a slip of 30 px from 100 is a small boost, not a loud one", () => {
    expect(dragDetent(100, 30, TRAVEL, o800)).toBeLessThan(125);
  });
  it("coming down from a boost stops on 100 as well", () => {
    expect(dragDetent(130, -25, TRAVEL, o800)).toBe(100);
    expect(dragDetent(130, -70, TRAVEL, o800)).toBeLessThan(100);
  });
  it("below 100 it is smooth up to the stop", () => {
    expect(dragDetent(50, 10, TRAVEL, o800)).toBeGreaterThan(50);
    expect(dragDetent(50, 10, TRAVEL, o800)).toBeLessThan(100);
  });
  it("Shift (fine) goes through the stop", () => {
    expect(dragDetent(100, 5, TRAVEL, o800, { shift: true })).not.toBe(100);
  });
  it("the map and its start are inverses", () => {
    const w = 24 / TRAVEL;
    for (const n of [0, 0.2, 0.5, 0.51, 0.8, 1]) expect(detentMap(detentStart(n, 0.5, w), 0.5, w)).toBeCloseTo(n, 9);
  });
  it("the top is still reachable", () => {
    expect(dragDetent(100, 400, TRAVEL, o800)).toBe(800);
  });
  it("at 0 the knob goes to 0", () => {
    expect(dragDetent(100, -400, TRAVEL, o800)).toBe(0);
  });
});

describe("detent: wheel", () => {
  const st = () => ({ armedUntil: 0 });
  it("a notch up from 95 lands on 100, not past", () => {
    expect(wheelThroughDetent(98, 103, 100, st(), 0)).toEqual({ value: 100, blocked: false });
  });
  it("at 100 the first notch up does nothing and says why, the second within the time goes on", () => {
    const s = st();
    expect(wheelThroughDetent(100, 105, 100, s, 1000)).toEqual({ value: 100, blocked: true });
    expect(wheelThroughDetent(100, 105, 100, s, 1000 + ARM_MS - 1)).toEqual({ value: 105, blocked: false });
  });
  it("a second notch after the time starts again", () => {
    const s = st();
    wheelThroughDetent(100, 105, 100, s, 0);
    expect(wheelThroughDetent(100, 105, 100, s, ARM_MS + 5).blocked).toBe(true);
  });
  it("down from 100 and above it is free; from a boost it stops on 100", () => {
    expect(wheelThroughDetent(100, 95, 100, st(), 0).value).toBe(95);
    expect(wheelThroughDetent(103, 98, 100, st(), 0).value).toBe(100);
    expect(wheelThroughDetent(300, 295, 100, st(), 0).value).toBe(295);
  });
  it("no stop without a detent", () => {
    expect(wheelThroughDetent(100, 105, undefined, st(), 0).value).toBe(105);
  });
  it("a mouse notch is a step, a touchpad adds up", () => {
    expect(wheelPixels(100, 0)).toBe(100);
    expect(wheelPixels(3, 1)).toBe(99);
  });
});

describe("detent: keys and clicks", () => {
  it("Page Up and End from below stop on 100, Home still goes to 0", () => {
    expect(keyThroughDetent(95, 145, 100, "PageUp")).toBe(100);
    expect(keyThroughDetent(40, 800, 100, "End")).toBe(100);
    expect(keyThroughDetent(300, 0, 100, "Home")).toBe(0);
  });
  it("from 100 the next press goes on", () => {
    expect(keyThroughDetent(100, 101, 100, "ArrowUp")).toBe(101);
    expect(keyThroughDetent(100, 800, 100, "End")).toBe(800);
  });
  it("a click on the track never jumps louder than the stop or than it was", () => {
    expect(clickTarget(40, 600, 100)).toBe(100);
    expect(clickTarget(250, 600, 100)).toBe(250);
    expect(clickTarget(250, 60, 100)).toBe(60);
    expect(clickTarget(40, 60, 100)).toBe(60);
    expect(clickTarget(40, 600, undefined)).toBe(600);
  });
});

describe("detent: the look", () => {
  it("normal up to 100, amber above, red from 300", () => {
    expect(heat(100, 100)).toBe(0);
    expect(heat(101, 100)).toBe(1);
    expect(heat(299, 100)).toBe(1);
    expect(heat(300, 100)).toBe(2);
    expect(heat(800, undefined)).toBe(0);
  });
  it("the tooltip names the stop only when there is one", () => {
    expect(gestureHint({ hasDefault: true, detent: true })).toContain("Stops at 100%");
    expect(gestureHint({ hasDefault: true })).not.toContain("Stops");
  });
});

import { scrubDetent } from "./valueControl";
describe("detent: scrubbing a number", () => {
  const o = { min: 0, max: 400, step: 1 };
  it("a grab does not move it", () => {
    expect(scrubDetent(250, 0, o, {}, 100)).toBe(250);
    expect(scrubDetent(60, 0, o, {}, 100)).toBe(60);
  });
  it("rests on 100 on the way up, from below and from 100", () => {
    expect(scrubDetent(90, 40, o, {}, 100)).toBe(100);
    expect(scrubDetent(100, 20, o, {}, 100)).toBe(100);
    expect(scrubDetent(100, 120, o, {}, 100)).toBeGreaterThan(100);
  });
  it("rests on 100 on the way down from a boost", () => {
    expect(scrubDetent(110, -50, o, {}, 100)).toBe(100);
    expect(scrubDetent(110, -150, o, {}, 100)).toBeLessThan(100);
  });
  it("Shift passes; no detent is plain scrubbing", () => {
    expect(scrubDetent(100, 12, o, { shift: true }, 100)).not.toBe(100);
    expect(scrubDetent(100, 12, o, {}, undefined)).toBe(103);
  });
});
