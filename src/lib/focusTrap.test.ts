import { describe, expect, it } from "vitest";
import { cycleTarget, escOwner, layerPop, layerPush, topModal, type Layer } from "./focusTrap";

describe("cycleTarget (Tab stays inside a dialog)", () => {
  const list = ["a", "b", "c"];
  it("wraps from the last to the first and the reverse", () => {
    expect(cycleTarget(list, "c", false)).toBe("a");
    expect(cycleTarget(list, "a", true)).toBe("c");
  });
  it("lets the browser move inside the dialog", () => {
    expect(cycleTarget(list, "b", false)).toBeNull();
    expect(cycleTarget(list, "b", true)).toBeNull();
  });
  it("pulls focus in when it is on the panel or outside", () => {
    expect(cycleTarget(list, null, false)).toBe("a");
    expect(cycleTarget(list, "zzz", true)).toBe("c");
  });
  it("does nothing for an empty list", () => expect(cycleTarget([], null, false)).toBeNull());
});

describe("the Esc stack", () => {
  const mk = (modal: boolean, focusIn: boolean): Layer => ({ modal, focusIn: () => focusIn });
  it("the topmost modal owns Esc, wherever focus is", () => {
    const bottom = mk(true, true);
    const top = mk(true, false);
    layerPush(bottom);
    layerPush(top);
    expect(escOwner()).toBe(top);
    expect(topModal()).toBe(top);
    layerPop(top);
    expect(escOwner()).toBe(bottom);
    layerPop(bottom);
    expect(escOwner()).toBeUndefined();
  });
  it("a popover with focus elsewhere does not take Esc from the modal under it", () => {
    const modal = mk(true, false);
    const pop = mk(false, false);
    layerPush(modal);
    layerPush(pop);
    expect(escOwner()).toBe(modal);
    layerPop(pop);
    layerPop(modal);
  });
  it("a popover with focus inside takes Esc before the modal under it", () => {
    const modal = mk(true, false);
    const pop = mk(false, true);
    layerPush(modal);
    layerPush(pop);
    expect(escOwner()).toBe(pop);
    layerPop(pop);
    layerPop(modal);
  });
});

import { afterEach, vi } from "vitest";
import { escClearsField, mayFocus } from "./focusTrap";

const field = (attr: boolean, value: string) => ({ getAttribute: (n: string) => (attr && n === "data-esc-clears" ? "" : null), value });

describe("Esc in a field (the hub dead end)", () => {
  it("only the marked hub search holding text clears first", () => {
    expect(escClearsField(field(true, "cat"))).toBe(true);
    expect(escClearsField(field(true, ""))).toBe(false);
  });
  it("a range, number or checkbox (always has a value) never swallows Esc", () => {
    expect(escClearsField(field(false, "60"))).toBe(false);
    expect(escClearsField(field(false, "on"))).toBe(false);
    expect(escClearsField(null)).toBe(false);
  });
});

describe("the focus guard", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("moves focus only while the window is the active one", () => {
    vi.stubGlobal("document", { hasFocus: () => false });
    expect(mayFocus()).toBe(false);
    vi.stubGlobal("document", { hasFocus: () => true });
    expect(mayFocus()).toBe(true);
  });
});
