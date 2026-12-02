import { describe, expect, it } from "vitest";
import { fineGrid, scrubValue, arcPath, knobAngle, polar, clamp, doubleClickValue, dragValue, evalMath, formatValue, fromNorm, keyValue, parseValue, dbText, fromDb, toDb, savedDefault, setSavedDefault, snap, toNorm, wheelAllowed } from "./valueControl";

const o = { min: 0, max: 100, step: 1 };

describe("curve and snap", () => {
  it("snaps to the grid from min and clamps", () => {
    expect(snap(7.4, 0, 100, 5)).toBe(5);
    expect(snap(1234, 0, 100, 1)).toBe(100);
    expect(snap(0.30000000004, 0, 1, 0.1)).toBe(0.3);
    expect(snap(3, 1, 10, 2)).toBe(3);
  });
  it("norm round-trips, with a curve", () => {
    expect(fromNorm(toNorm(30, 0, 100), 0, 100)).toBeCloseTo(30);
    expect(fromNorm(toNorm(30, 0, 100, 2), 0, 100, 2)).toBeCloseTo(30);
    expect(toNorm(25, 0, 100, 2)).toBeCloseTo(0.5);
  });
});

describe("drag", () => {
  it("moves with the pointer over the travel", () => {
    expect(dragValue(50, 80, 160, o)).toBe(100);
    expect(dragValue(50, -40, 160, o)).toBe(25);
  });
  it("shift is ten times finer", () => {
    expect(dragValue(50, 80, 160, { ...o, step: 0.1 }, { shift: true })).toBe(55);
    expect(dragValue(5000, 8, 160, { min: 0, max: 100000, step: 1000 }, { shift: true })).toBe(5500);
  });
  it("ctrl is coarse: snaps to ten steps", () => {
    expect(dragValue(50, 7, 160, o, { ctrl: true })).toBe(50);
    expect(dragValue(50, 20, 160, o, { ctrl: true })).toBe(60);
  });
  it("never leaves the range and survives a zero travel", () => {
    expect(dragValue(90, 9999, 100, o)).toBe(100);
    expect(dragValue(10, -9999, 100, o)).toBe(0);
    expect(dragValue(10, 5, 0, o)).toBe(10);
  });
});

describe("keys", () => {
  it("arrows, shift, ctrl, page, home, end", () => {
    expect(keyValue("ArrowUp", 50, o)).toBe(51);
    expect(keyValue("ArrowDown", 50, { ...o, step: 0.5 }, { shift: true })).toBeCloseTo(49.95);
    expect(keyValue("ArrowDown", 50, { ...o, step: 1000, max: 1e5 }, { shift: true })).toBe(0);
    expect(keyValue("ArrowDown", 5000, { min: 0, max: 1e5, step: 1000 }, { shift: true })).toBe(4900);
    expect(keyValue("ArrowDown", 50, o, { shift: true })).toBe(49);
    expect(keyValue("ArrowUp", 50, o, { ctrl: true })).toBe(60);
    expect(keyValue("PageDown", 50, o)).toBe(40);
    expect(keyValue("Home", 50, o)).toBe(0);
    expect(keyValue("End", 50, o)).toBe(100);
    expect(keyValue("a", 50, o)).toBeNull();
  });
  it("clamps at the ends", () => {
    expect(keyValue("ArrowUp", 100, o)).toBe(100);
    expect(keyValue("PageDown", 3, o)).toBe(0);
  });
});

describe("typed values", () => {
  it("plain numbers, commas, signs", () => {
    expect(parseValue("42")).toBe(42);
    expect(parseValue("0,5")).toBe(0.5);
    expect(parseValue("-3.5")).toBe(-3.5);
    expect(parseValue("abc")).toBeNull();
    expect(parseValue("")).toBeNull();
  });
  it("arithmetic", () => {
    expect(evalMath("(10+5)*2")).toBe(30);
    expect(evalMath("2^3")).toBe(8);
    expect(evalMath("10/4")).toBe(2.5);
    expect(evalMath("--4")).toBe(4);
    expect(evalMath("1/0")).toBeNaN();
    expect(evalMath("2+")).toBeNaN();
    expect(parseValue("60*2")).toBe(120);
  });
  it("units: the control's own, and the same family", () => {
    expect(parseValue("50%", "%")).toBe(50);
    expect(parseValue("1.5 s", " s")).toBe(1.5);
    expect(parseValue("2000ms", " s")).toBe(2);
    expect(parseValue("2 min", " s")).toBe(120);
    expect(parseValue("8 mbps", " kbps")).toBe(8000);
    expect(parseValue("2 mb", " GB")).toBeCloseTo(2 / 1024);
    expect(parseValue("-6 dB", " dB")).toBe(-6);
  });
  it("a unit from another family is refused", () => {
    expect(parseValue("5 gb", " s")).toBeNull();
  });
  it("formats without trailing zeros", () => {
    expect(formatValue(1.5, 2, " s")).toBe("1.5 s");
    expect(formatValue(3, 2)).toBe("3");
    expect(formatValue(1 / 3, 2, "%")).toBe("0.33%");
  });
});

describe("double-click", () => {
  it("resets to default, then off, then back", () => {
    expect(doubleClickValue(30, 100, undefined)).toBe(100);
    expect(doubleClickValue(100, 100, undefined)).toBeNull();
    expect(doubleClickValue(100, 100, 0)).toBe(0);
    expect(doubleClickValue(0, 100, 0)).toBe(100);
    expect(doubleClickValue(5, undefined, undefined)).toBeNull();
  });
});

describe("saved defaults", () => {
  const mem = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  };
  it("stores and clears per id", () => {
    const s = mem();
    expect(savedDefault("vol", s)).toBeUndefined();
    setSavedDefault("vol", 70, s);
    setSavedDefault("q", 5, s);
    expect(savedDefault("vol", s)).toBe(70);
    setSavedDefault("vol", undefined, s);
    expect(savedDefault("vol", s)).toBeUndefined();
    expect(savedDefault("q", s)).toBe(5);
    expect(savedDefault(undefined, s)).toBeUndefined();
  });
  it("survives junk and a missing store", () => {
    expect(savedDefault("x", { getItem: () => "{nope", setItem: () => undefined })).toBeUndefined();
    expect(() => setSavedDefault("x", 1, null)).not.toThrow();
  });
});

describe("wheel focus rule", () => {
  it("only when focused or Alt", () => {
    expect(wheelAllowed(false, false)).toBe(false);
    expect(wheelAllowed(true, false)).toBe(true);
    expect(wheelAllowed(false, true)).toBe(true);
  });
});
it("clamp", () => expect(clamp(5, 0, 3)).toBe(3));

describe("knob drawing", () => {
  it("angles and arcs", () => {
    expect(knobAngle(0)).toBe(-135);
    expect(knobAngle(0.5)).toBe(0);
    expect(knobAngle(1)).toBe(135);
    expect(polar(10, 10, 5, 0)).toEqual([10, 5]);
    expect(arcPath(10, 10, 5, 0, 0)).toBe("");
    expect(arcPath(10, 10, 5, -135, 135)).toContain(" 1 1 ");
  });
});

it("fine grid", () => {
  expect(fineGrid(0.5)).toBe(0.05);
  expect(fineGrid(1)).toBe(1);
  expect(fineGrid(5)).toBe(1);
  expect(fineGrid(1000)).toBe(100);
  expect(fineGrid(2.5)).toBe(0.25);
});

describe("scrub and clock", () => {
  it("scrubs a step per few pixels", () => {
    expect(scrubValue(10, 12, { min: 0, max: 100, step: 1 })).toBe(13);
    expect(scrubValue(10, -12, { min: 0, max: 100, step: 1 })).toBe(7);
    expect(scrubValue(10, 8, { min: 0, max: 100, step: 5 }, { ctrl: true })).toBe(110 > 100 ? 100 : 110);
    expect(scrubValue(10, 8, { min: 0, max: 100, step: 5 }, { shift: true })).toBe(12);
    expect(scrubValue(1, -40, { min: 0, max: 5, step: 1 })).toBe(0);
  });
  it("reads clock times as seconds", () => {
    expect(parseValue("1:30", " s")).toBe(90);
    expect(parseValue("1:02:03", "s")).toBe(3723);
    expect(parseValue("1:30", "")).toBe(90);
    expect(parseValue("1:30", "%")).toBeNull();
  });
});

describe("loudness: one model, dB typed and shown", () => {
  it("100 % and 1.0 are 0 dB, half is about -6 dB, nothing is -inf", () => {
    expect(toDb(100, "percent")).toBeCloseTo(0, 6);
    expect(toDb(1, "linear")).toBeCloseTo(0, 6);
    expect(toDb(50, "percent")).toBeCloseTo(-6.02, 2);
    expect(toDb(0, "percent")).toBe(-Infinity);
    expect(fromDb(-6.0206, "percent")).toBeCloseTo(50, 2);
    expect(fromDb(20, "linear")).toBeCloseTo(10, 6);
  });
  it("shows the dB the way the app already does", () => {
    expect(dbText(100, "percent")).toBe("0 dB");
    expect(dbText(200, "percent")).toBe("+6.0 dB");
    expect(dbText(50, "percent")).toBe("-6.0 dB");
    expect(dbText(0, "percent")).toBe("-inf dB");
  });
  it("takes dB typed into a percentage or a linear control", () => {
    expect(parseValue("-6 dB", "%", "percent")).toBeCloseTo(50.1, 1);
    expect(parseValue("0db", "%", "percent")).toBeCloseTo(100, 6);
    expect(parseValue("+3 dB", " %", "percent")).toBeCloseTo(141.25, 1);
    expect(parseValue("-6 dB", "", "linear")).toBeCloseTo(0.501, 3);
    expect(parseValue("(-3-3) dB", "%", "percent")).toBeCloseTo(50.1, 1);
    expect(parseValue("-inf", "%", "percent")).toBe(0);
    expect(parseValue("mute", "%", "percent")).toBe(0);
  });
  it("a linear control reads 50% as 0.5, a percent control reads it as 50", () => {
    expect(parseValue("50%", "", "linear")).toBe(0.5);
    expect(parseValue("50%", "%", "percent")).toBe(50);
    expect(parseValue("50", "%", "percent")).toBe(50);
  });
  it("without a loudness control, dB is just the unit", () => {
    expect(parseValue("-6 dB", " dB")).toBe(-6);
    expect(parseValue("-6 dB", "%")).toBe(-6);
  });
});
