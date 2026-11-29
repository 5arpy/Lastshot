import { describe, expect, it } from "vitest";
import { keepsOwnFocus } from "./explorer";

const el = (hits: string[]) => ({ closest: (s: string) => (hits.some((h) => s.includes(h)) ? {} : null) });

describe("keepsOwnFocus", () => {
  it("keeps focus inside dialogs, menus and fields", () => {
    expect(keepsOwnFocus(el(['role="dialog"']) as unknown as EventTarget)).toBe(true);
    expect(keepsOwnFocus(el(['role="menu"']) as unknown as EventTarget)).toBe(true);
    expect(keepsOwnFocus(el(["input"]) as unknown as EventTarget)).toBe(true);
    expect(keepsOwnFocus(el(["data-keeps-focus"]) as unknown as EventTarget)).toBe(true);
  });
  it("lets the list take focus after a plain toolbar button", () => {
    expect(keepsOwnFocus(el([]) as unknown as EventTarget)).toBe(false);
    expect(keepsOwnFocus(null)).toBe(false);
  });
});
