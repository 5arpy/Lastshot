import { afterEach, describe, expect, it } from "vitest";
import { setStreamerMode, shownPath } from "./pathDisplay";

afterEach(() => setStreamerMode(false));

describe("shownPath", () => {
  it("shows everything when streamer mode is off", () => {
    expect(shownPath("C:\\Users\\bob\\Videos")).toBe("C:\\Users\\bob\\Videos");
  });
  it("shows the last folder in streamer mode", () => {
    setStreamerMode(true);
    expect(shownPath("C:\\Users\\bob\\Videos")).toBe("…\\Videos");
  });
  it("never shows the Windows user name (P-03)", () => {
    setStreamerMode(true);
    expect(shownPath("C:\\Users\\bob")).not.toContain("bob");
    expect(shownPath("C:/Users/bob/")).not.toContain("bob");
  });
});
