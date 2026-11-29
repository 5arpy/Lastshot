import { describe, expect, it } from "vitest";
import { comboRest, modGestures } from "./snipMods";

const none = { shift: false, ctrl: false, alt: false };
describe("snip modifier hints", () => {
  it("says nothing with no key held", () => expect(modGestures({ phase: "pick" }, none)).toEqual([]));
  it("lists the box gestures before an area", () => {
    expect(modGestures({ phase: "pick" }, { ...none, shift: true })).toEqual(["Shift+drag: a square box"]);
    expect(modGestures({ phase: "pick" }, { ...none, ctrl: true })).toEqual(["Ctrl+drag: a 16:9 box"]);
    expect(modGestures({ phase: "pick" }, { shift: true, ctrl: true, alt: false })).toEqual(["Ctrl+Shift+drag: a 4:3 box"]);
    expect(modGestures({ phase: "pick" }, { ...none, alt: true })).toEqual(["Alt+drag: from the centre"]);
  });
  it("Shift draws a straight ruler line", () => expect(modGestures({ phase: "pick", pick: "ruler" }, { ...none, shift: true })).toEqual(["Shift+drag: a straight line"]));
  it("Alt is the centre while sizing and pan or move otherwise", () => {
    expect(modGestures({ phase: "mark", zoomed: true }, { ...none, alt: true })[0]).toMatch(/pan/);
    expect(modGestures({ phase: "mark" }, { ...none, alt: true })[0]).toMatch(/move the area/);
    expect(modGestures({ phase: "mark" }, { ...none, alt: true })[0]).toMatch(/from the centre/);
  });
  it("matches combos by the exact modifiers held", () => {
    expect(comboRest("Ctrl+C", { ...none, ctrl: true })).toBe("C");
    expect(comboRest("Ctrl+Shift+C", { ...none, ctrl: true })).toBeNull();
    expect(comboRest("Ctrl+Shift+C", { shift: true, ctrl: true, alt: false })).toBe("C");
    expect(comboRest("Shift+F", { ...none, shift: true })).toBe("F");
    expect(comboRest("F", { ...none, shift: true })).toBeNull();
  });
});
