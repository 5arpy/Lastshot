import { describe, expect, it } from "vitest";
import { keyLabel } from "./shortcuts";
import { UI_SCALE_STEPS, uiScaleShown } from "./uiScale";

describe("interface size list", () => {
  it("shows a key-stepped size (175%) as that option", () => {
    expect(uiScaleShown(1.75)).toBe(1.75);
    expect(uiScaleShown(undefined)).toBe(1);
    expect(UI_SCALE_STEPS).toContain(0.5);
  });
  it("key labels show what is pressed", () => {
    expect(keyLabel("Ctrl++")).toBe("Ctrl+Shift+=");
    expect(keyLabel("Ctrl+_")).toBe("Ctrl+Shift+-");
    expect(keyLabel("Ctrl+W")).toBe("Ctrl+W");
  });
});
