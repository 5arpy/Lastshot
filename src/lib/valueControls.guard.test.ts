// The value-control system (S4): one control for every number in the app.
// Part 1 is the guard (A1): a file that draws its own range, number or colour
// input, or its own numeric text box, fails here unless it is listed with a reason.
// Part 2 holds the regression tests for the dead or wrong behaviour (A3, A4, A5, A7).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { savedDefault, controlId, mirrorWheel, reconcileWheel, applyControlPrefs, controlPrefs, controlPrefsChanged, fieldNudge, gestureHint, keyStep, limitNote, needsFloatingType, parseTyped, resetControlPrefs, setWheelPolicy, toShown, wheelMoves, wheelPolicy } from "./valueControl";
import { parseBalance } from "../viewer/audioFx";
import { acrossText, parseAcross, pxPerSecAt, sliderAt } from "../editor/zoomSpan";

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith(".tsx") ? [p] : [];
  });
}
// The private overlay (Plus/Pro) is held to the same rule (A56): the first checkout found is scanned.
const OVERLAY = ["../wt-values-pro/pro/overlay/src", "../lastshot-pro/pro/overlay/src"].find((d) => existsSync(d));
const files = [...sources("src"), ...(OVERLAY ? sources(OVERLAY) : [])];
const base = (p: string) => p.split(/[\\/]/).pop()!;

/** The shared parts: they are the controls, so they may draw inputs. */
const SHARED = new Set(["ValueControl.tsx", "NumberField.tsx", "ColorField.tsx"]);
/** A file that may keep a text box of its own, and why (each one is a text, not a number the shared field can hold). */
const OWN_TEXT_OK: Record<string, string> = {
  "SnipOverlay.tsx": "its hex box (HexField) types a colour, and the time and clock boxes are text; its numbers use NumberField",
};

describe("guard: no control of our own for a number (A1)", () => {
  it("no file draws input type=range, number or color outside the shared parts", () => {
    const bad = files.filter((p) => !SHARED.has(base(p))).filter((p) => /type=\{?["'](range|number|color)["']/.test(readFileSync(p, "utf8")));
    expect(bad).toEqual([]);
  });
  it("no file asks the keyboard for a numeric box (inputMode) outside the shared parts", () => {
    const bad = files.filter((p) => !SHARED.has(base(p))).filter((p) => /inputMode=\{?["'](numeric|decimal)["']/.test(readFileSync(p, "utf8")));
    expect(bad).toEqual([]);
  });
  it("no file reads a number out of its own text box", () => {
    const re = /(Number|parseFloat|parseInt)\(\s*\(?\s*(e|ev|event)\b[\w.()\s]*target[\w.()\s]*value/;
    const bad = files
      .filter((p) => !SHARED.has(base(p)) && !(base(p) in OWN_TEXT_OK))
      .filter((p) => {
        // A select or a preset list reads its value this way too: only an input counts.
        const s = readFileSync(p, "utf8");
        return s
          .split(/<input\b/)
          .slice(1)
          .some((chunk) => re.test(chunk.slice(0, 900)));
      });
    expect(bad).toEqual([]);
  });
  it("every exemption still exists and says why", () => {
    for (const [name, why] of Object.entries(OWN_TEXT_OK)) {
      expect(files.some((p) => base(p) === name)).toBe(true);
      expect(why.length).toBeGreaterThan(10);
    }
  });
});

describe("A3: a control with no number of its own types in a box at the control", () => {
  it("every vertical fader and every bare slider or knob gets the floating type box", () => {
    expect(needsFloatingType("slider", true, undefined)).toBe(true);
    expect(needsFloatingType("slider", true, "side")).toBe(true);
    expect(needsFloatingType("slider", false, "none")).toBe(true);
    expect(needsFloatingType("knob", undefined, "none")).toBe(true);
  });
  it("a control with its own readout types in the readout", () => {
    expect(needsFloatingType("slider", false, "side")).toBe(false);
    expect(needsFloatingType("slider", false, undefined)).toBe(false);
    expect(needsFloatingType("knob", undefined, "below")).toBe(false);
  });
});

describe("A4: a value stored as a factor is typed in percent", () => {
  const brightness = { unit: "%", scale: 100 };
  it("120 and 120% give 1.2", () => {
    expect(parseTyped("120", brightness)).toBeCloseTo(1.2);
    expect(parseTyped("120%", brightness)).toBeCloseTo(1.2);
    expect(parseTyped("120 %", brightness)).toBeCloseTo(1.2);
  });
  it("shows what it stores as percent", () => {
    expect(toShown(1.2, 100)).toBe(120);
    expect(toShown(0.35, 100)).toBe(35);
  });
  it("the wipe and grid opacity use the same scale", () => {
    expect(parseTyped("50", brightness)).toBeCloseTo(0.5);
  });
});

describe("A5: a time stored in ms is typed in the unit it shows", () => {
  const fade = { unit: " s", scale: 0.001 };
  it("Fade 2 s and 2 give 2000 ms; 1500 ms gives 1500", () => {
    expect(parseTyped("2 s", fade)).toBe(2000);
    expect(parseTyped("2", fade)).toBe(2000);
    expect(parseTyped("1500 ms", fade)).toBe(1500);
    expect(parseTyped("1.5", fade)).toBe(1500);
  });
  it("Crossfade 1500 ms shows as 1.5 s", () => {
    expect(toShown(1500, 0.001)).toBe(1.5);
  });
  it("Audio delay shown in ms takes 0.25 s as 250", () => {
    expect(parseTyped("0.25 s", { unit: " ms" })).toBe(250);
    expect(parseTyped("250", { unit: " ms" })).toBe(250);
  });
  it("a typed minute works too", () => {
    expect(parseTyped("0.1 min", fade)).toBe(6000);
  });
});

describe("typed forms of a control (balance, loudness, nonsense)", () => {
  it("Balance understands L 30, R 20 and centre", () => {
    expect(parseBalance("L 30")).toBeCloseTo(-0.3);
    expect(parseBalance("r20%")).toBeCloseTo(0.2);
    expect(parseBalance("centre")).toBe(0);
    expect(parseBalance("0.5")).toBeUndefined();
    expect(parseTyped("L 30", { parse: parseBalance })).toBeCloseTo(-0.3);
    expect(parseTyped("0.5", { parse: parseBalance })).toBe(0.5);
  });
  it("loudness still takes dB on a percent control", () => {
    expect(parseTyped("-6 dB", { loud: "percent", unit: "%" })).toBeCloseTo(50.12, 1);
    expect(parseTyped("mute", { loud: "percent" })).toBe(0);
    expect(parseTyped("50", { loud: "percent", unit: "%" })).toBe(50);
    expect(parseTyped("−6 dB", { loud: "percent", unit: "%" })).toBeCloseTo(50.12, 1);
  });
  it("nonsense is null, a unicode minus works, a comma is a decimal point", () => {
    expect(parseTyped("abc", { unit: "%" })).toBeNull();
    expect(parseTyped("", {})).toBeNull();
    expect(parseTyped("−5", {})).toBe(-5);
    expect(parseTyped("1,5", {})).toBe(1.5);
    expect(parseTyped("60*2", {})).toBe(120);
  });
  it("says what the range is when a value is cut", () => {
    expect(limitNote(250, 0, 200, "%")).toBe("Limited to 0-200 %");
    expect(limitNote(100, 0, 200, "%")).toBeNull();
  });
});

describe("A7: Shift is fine and Ctrl is coarse on number fields, like every control", () => {
  const o = { min: 0, max: 10, step: 0.5 };
  it("an arrow is one step, Shift a tenth of it, Ctrl ten steps", () => {
    expect(fieldNudge(2, 1, o)).toBe(2.5);
    expect(fieldNudge(2, 1, o, { shift: true })).toBe(2.05);
    expect(fieldNudge(2, 1, o, { ctrl: true })).toBe(7);
    expect(fieldNudge(2, -1, o, { page: true })).toBe(0);
  });
  it("it is the same rule as keyStep, which the sliders use", () => {
    expect(keyStep(0.5, { shift: true })).toBeLessThan(keyStep(0.5, {}));
    expect(keyStep(0.5, { ctrl: true })).toBeGreaterThan(keyStep(0.5, {}));
    // Shift never means "ten times bigger" any more.
    expect(fieldNudge(2, 1, o, { shift: true }) - 2).toBeLessThan(0.5);
  });
  it("a whole-number field keeps whole numbers on Shift", () => {
    expect(fieldNudge(5, 1, { min: 0, max: 100, step: 1 }, { shift: true })).toBe(6);
    expect(fieldNudge(5, 1, { min: 0, max: 100, step: 1 }, { ctrl: true })).toBe(15);
  });
  it("it clamps", () => {
    expect(fieldNudge(9.8, 1, o, { ctrl: true })).toBe(10);
  });
});

describe("the wheel setting (A19-A21)", () => {
  it("by default only the volume moves without focus; a page scroll never changes the others", () => {
    expect(wheelMoves("volume", { focused: false, alt: false, alone: true })).toBe(true);
    expect(wheelMoves("volume", { focused: false, alt: false })).toBe(false);
  });
  it("every value under the pointer; never; focus and Alt always work", () => {
    expect(wheelMoves("all", { focused: false, alt: false })).toBe(true);
    expect(wheelMoves("never", { focused: false, alt: false, alone: true })).toBe(false);
    expect(wheelMoves("never", { focused: true, alt: false })).toBe(true);
    expect(wheelMoves("never", { focused: false, alt: true })).toBe(true);
  });
  it("the choice is remembered, and unknown text falls back to the default", () => {
    const mem: Record<string, string> = {};
    const s = { getItem: (k: string) => mem[k] ?? null, setItem: (k: string, v: string) => void (mem[k] = v) };
    expect(wheelPolicy(s)).toBe("volume");
    setWheelPolicy("all", s);
    expect(wheelPolicy(s)).toBe("all");
    mem["lastshot.wheelPolicy"] = "rubbish";
    expect(wheelPolicy(s)).toBe("volume");
  });
});

describe("my defaults and the wheel travel with the settings (A24, C6)", () => {
  const mk = () => {
    const mem: Record<string, string> = {};
    return { getItem: (k: string) => mem[k] ?? null, setItem: (k: string, v: string) => void (mem[k] = v) };
  };
  it("export, import on another PC, restore defaults", () => {
    const a = mk();
    applyControlPrefs({ defaults: { "viewer-volume": 60 } }, a);
    expect(controlPrefsChanged(a)).toBe(true);
    const out = controlPrefs(a);
    const b = mk();
    applyControlPrefs(JSON.parse(JSON.stringify(out)), b);
    expect(controlPrefs(b)).toEqual({ defaults: { "viewer-volume": 60 }, volumeStyle: "knob" });
    resetControlPrefs(b);
    expect(controlPrefsChanged(b)).toBe(false);
    expect(controlPrefs(b)).toEqual({ defaults: {}, volumeStyle: "knob" });
  });
  it("junk in a file is ignored", () => {
    const a = mk();
    applyControlPrefs({ defaults: { x: "no", y: 5 } }, a);
    expect(controlPrefs(a)).toEqual({ defaults: { y: 5 }, volumeStyle: "knob" });
  });
});

describe("tooltips: the same gestures in the same order, only those that work (A8)", () => {
  it("lists drag, fine, coarse, reset, type, wheel, more in one order", () => {
    const t = gestureHint({ hasDefault: true, hasOff: true, wheel: true });
    const order = ["Drag", "Shift: fine", "Ctrl: coarse", "Double-click", "type", "Wheel", "Right-click"];
    const at = order.map((w) => t.indexOf(w));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((x, y) => x - y)).toEqual(at);
  });
  it("does not promise a reset or a wheel that is not there", () => {
    const t = gestureHint({ hasDefault: false });
    expect(t).not.toContain("Double-click");
    expect(t).not.toContain("Wheel");
  });
});

describe("timeline zoom in seconds across the view (A39)", () => {
  it("round-trips and reads in time", () => {
    for (const v of [0, 250, 500, 900, 1000]) expect(Math.abs(sliderAt(pxPerSecAt(v)) - v)).toBeLessThanOrEqual(1);
    expect(acrossText(12)).toBe("12 s");
    expect(acrossText(150)).toBe("2.5 min");
    expect(acrossText(0.5)).toBe("0.5 s");
  });
  it("typed time sets the zoom", () => {
    const v = parseAcross("30 s", 900)!;
    expect(900 / pxPerSecAt(v)).toBeGreaterThan(29);
    expect(900 / pxPerSecAt(v)).toBeLessThan(31);
    expect(parseAcross("2 min", 900)).not.toBeNull();
    expect(parseAcross("nope", 900)).toBeNull();
  });
});

describe("the wheel is a real setting; the page copy follows the file (A20)", () => {
  const mk = (init: Record<string, string> = {}) => {
    const mem: Record<string, string> = { ...init };
    return { mem, getItem: (k: string) => mem[k] ?? null, setItem: (k: string, v: string) => void (mem[k] = v) };
  };
  it("an older page value moves into the file once", () => {
    const s = mk({ "lastshot.wheelPolicy": "all" });
    expect(reconcileWheel("volume", s)).toBe("all");
    expect(reconcileWheel("volume", s)).toBeNull();
    expect(wheelPolicy(s)).toBe("volume");
  });
  it("a file value wins over the page", () => {
    const s = mk({ "lastshot.wheelPolicy": "all" });
    expect(reconcileWheel("never", s)).toBeNull();
    expect(wheelPolicy(s)).toBe("never");
  });
  it("nothing is mirrored before the first load", () => {
    const s = mk({ "lastshot.wheelPolicy": "all" });
    mirrorWheel("volume", s);
    expect(wheelPolicy(s)).toBe("all");
    reconcileWheel("volume", s);
    mirrorWheel("never", s);
    expect(wheelPolicy(s)).toBe("never");
  });
});

describe("stable control ids (A24)", () => {
  it("a label with a number gives no auto id, an explicit id is kept", () => {
    expect(controlId(undefined, "Volume (+0.0 dB)")).toBeUndefined();
    expect(controlId("editor:volume", "Volume (+0.0 dB)", 0, 400)).toBe("editor:volume@0..400");
  });
  it("the scale is part of the id, so two scales never share a default", () => {
    expect(controlId(undefined, "Opacity", 0.1, 1)).not.toBe(controlId(undefined, "Opacity", 0, 100));
  });
});

describe("one id per control in a list (C2/C6)", () => {
  it("a Slider, Knob or NumberField inside a .map never has a fixed id", () => {
    const bad: string[] = [];
    for (const p of files) {
      const src = readFileSync(p, "utf8");
      for (const m of src.matchAll(/<(ValueSlider|Slider|Knob|NumberField|Num)[^>]*?id="([^"]+)"/g)) {
        const before = src.slice(Math.max(0, (m.index ?? 0) - 500), m.index);
        if (/\.map\(\(/.test(before)) bad.push(`${base(p)}: ${m[2]}`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe("saved defaults from before ids carried a range (A67)", () => {
  const mk = (init: Record<string, string>) => {
    const mem: Record<string, string> = { ...init };
    return { mem, getItem: (k: string) => mem[k] ?? null, setItem: (k: string, v: string) => void (mem[k] = v) };
  };
  it("an old value moves to the new id and keeps its value", () => {
    const s = mk({ "lastshot.controlDefaults": JSON.stringify({ "viewer-volume": 60 }) });
    expect(savedDefault("viewer-volume@0..200", s)).toBe(60);
    expect(JSON.parse(s.mem["lastshot.controlDefaults"])).toEqual({ "viewer-volume@0..200": 60 });
  });
  it("never overwrites a newer value", () => {
    const s = mk({ "lastshot.controlDefaults": JSON.stringify({ "viewer-volume": 60, "viewer-volume@0..200": 80 }) });
    expect(savedDefault("viewer-volume@0..200", s)).toBe(80);
  });
  it("the volume look travels with the other prefs", () => {
    const s = mk({});
    applyControlPrefs({ defaults: {}, volumeStyle: "slider" }, s);
    expect(controlPrefs(s).volumeStyle).toBe("slider");
    expect(controlPrefsChanged(s)).toBe(true);
    resetControlPrefs(s);
    expect(controlPrefs(s).volumeStyle).toBe("knob");
  });
});

describe("typed text accepts only what the value allows (every member, one parser)", () => {
  // Every unit any member passes (found in the sources), plus the ones QuickSettings passes by variable.
  const units = new Set<string>(["Mbit/s", "fps", "minutes", "seconds", ""]);
  for (const p of files) for (const m of readFileSync(p, "utf8").matchAll(/\bunit=(?:"([^"]*)"|\{"([^"]*)"\})/g)) units.add(m[1] ?? m[2]);
  it("finds the members' units", () => expect(units.size).toBeGreaterThan(8));
  it.each([...units])("unit %j: a stray word after the number is refused, a plain number is taken", (u) => {
    for (const bad of ["20jj", "20 jj", "jj", "20abc", "1e", "5 5"]) expect(parseTyped(bad, { unit: u }), bad).toBeNull();
    expect(parseTyped("20", { unit: u })).toBe(20);
  });
  it("a known unit word still converts", () => {
    expect(parseTyped("2 min", { unit: "seconds" })).toBe(120);
    expect(parseTyped("8 mbps", { unit: "Mbit/s" })).toBe(8);
    expect(parseTyped("20 fps", { unit: "fps" })).toBe(20);
  });
});
