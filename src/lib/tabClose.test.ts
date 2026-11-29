import { describe, expect, it } from "vitest";
import { closeOutcome, isClosable } from "./tabClose";

describe("closing a tab", () => {
  it("the last tab closes the window, like a browser", () => {
    expect(closeOutcome({ pinned: false, tabsInWindow: 1 })).toBe("closes-window");
    expect(closeOutcome({ pinned: false, tabsInWindow: 0 })).toBe("closes-window");
  });
  it("other tabs just close", () => {
    expect(closeOutcome({ pinned: false, tabsInWindow: 2 })).toBe("closes-tab");
  });
  it("a pinned tab is refused, even when it is the last", () => {
    expect(closeOutcome({ pinned: true, tabsInWindow: 1 })).toBe("refused-pinned");
    expect(isClosable({ pinned: true })).toBe(false);
    expect(isClosable({ pinned: false })).toBe(true);
  });
});
