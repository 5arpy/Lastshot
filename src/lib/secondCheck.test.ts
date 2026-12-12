// Second use check (card app-keys-after-click): the shared mechanisms behind findings 1, 2 and 6.
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { keysElsewhere } from "../viewer/viewerGate";
import { VIEWER_PLAIN_KEYS } from "../viewer/clipKeys";

// Finding 2 (one real value history) moved with the history itself: lib/history/record.test.ts (one history per tab, card T5).
describe("finding 1: a list beside the viewer keeps only its own keys", () => {
  const doc = (inSide: boolean) => ({ querySelector: () => null, activeElement: { closest: (s: string) => (inSide && s === "[data-fv-side]" ? {} : null) } }) as never;
  it("Left, Right, Space, J K L , . go to the viewer; Up, Down, Home, End, Enter, Delete, F2, Esc stay with the list", () => {
    for (const k of ["ArrowLeft", "ArrowRight", " ", "j", "k", "l", ",", ".", "m", "f"]) expect(keysElsewhere(doc(true), { key: k }), k).toBe(false);
    for (const k of ["ArrowUp", "ArrowDown", "Home", "End", "Enter", "Delete", "F2", "Escape"]) expect(keysElsewhere(doc(true), { key: k }), k).toBe(true);
    expect(keysElsewhere(doc(true), { key: "a", ctrlKey: true })).toBe(true);
    expect(keysElsewhere(doc(false), { key: "ArrowUp" })).toBe(false);
  });
  it("type-to-find never takes a key the viewer uses", () => {
    for (const k of ["j", "k", "l", ",", ".", "m", "p", "x", "f"]) expect(VIEWER_PLAIN_KEYS.test(k), k).toBe(true);
    expect(VIEWER_PLAIN_KEYS.test("z")).toBe(false);
  });
});

describe("finding 6: cut text is tipped by one rule", () => {
  it("the app installs the rule, and the guard hovers every cut element", () => {
    expect(readFileSync("src/main.tsx", "utf8")).toMatch(/installCutTips\(\)/);
    // The guard script lives in the private workspace, not in this repo: checked only where it exists (not on CI).
    if (existsSync("../progress/tools/guards.mjs")) expect(readFileSync("../progress/tools/guards.mjs", "utf8")).toMatch(/pointerover/);
  });
});
