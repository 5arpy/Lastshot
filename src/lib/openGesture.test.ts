import { describe, expect, it } from "vitest";
import { openHowOf } from "./openGesture";
import { instanceKey, tabShowing } from "./instanceKey";
import type { ShellLayout } from "./shell";

const m = (o: Partial<{ button: number; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }>) => ({ ctrlKey: false, shiftKey: false, ...o });

describe("openHowOf", () => {
  it("is a browser's rule", () => {
    expect(openHowOf(m({ button: 0 }))).toBeNull();
    expect(openHowOf(m({ button: 0, ctrlKey: true }))).toBe("background");
    expect(openHowOf(m({ button: 0, metaKey: true }))).toBe("background");
    expect(openHowOf(m({ button: 0, ctrlKey: true, shiftKey: true }))).toBe("front");
    expect(openHowOf(m({ button: 0, shiftKey: true }))).toBe("window");
    expect(openHowOf(m({ button: 0, altKey: true, ctrlKey: true }))).toBeNull();
    expect(openHowOf(m({ button: 2, ctrlKey: true }))).toBeNull();
  });
  it("middle-click is a background tab, Shift+middle a front one", () => {
    expect(openHowOf(m({ button: 1 }), "aux")).toBe("background");
    expect(openHowOf(m({ button: 1, shiftKey: true }), "aux")).toBe("front");
    expect(openHowOf(m({ button: 2 }), "aux")).toBeNull();
  });
  it("Enter has no button and works with the same modifiers", () => {
    expect(openHowOf({ ctrlKey: true, shiftKey: false })).toBe("background");
    expect(openHowOf({ ctrlKey: false, shiftKey: false })).toBeNull();
  });
});

describe("instanceKey (twin of shell.rs)", () => {
  it("matches the Rust cases", () => {
    expect(instanceKey("lastshot://home")).toBeNull();
    expect(instanceKey("lastshot://settings/sound#mic")).toBe("settings");
    expect(instanceKey("C:/Clips/")).toBe("c:\\clips");
    expect(instanceKey("D:\\x.LSPROJ")).toBe("editor");
    expect(instanceKey("lastshot://clips/recent")).toBe("lastshot://clips/recent");
    expect(instanceKey("lastshot://clips/find/17")).toBeNull();
  });
  it("finds the tab that shows an address", () => {
    const l = {
      windows: [{ label: "main", tabs: ["t1", "t2", "t3"], active: "t1" }],
      pinned: [],
      tabs: {
        t1: { address: "lastshot://home", history: [], at: 0 },
        t2: { address: "lastshot://clips/starred", history: [], at: 0 },
        t3: { address: "C:\\Clips", history: [], at: 0 },
      },
    } as unknown as ShellLayout;
    expect(tabShowing(l, "lastshot://clips")).toBe("t2");
    expect(tabShowing(l, "c:/clips/")).toBe("t3");
    expect(tabShowing(l, "lastshot://home")).toBeNull();
    expect(tabShowing(l, "D:\\other")).toBeNull();
  });
});
