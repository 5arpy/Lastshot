import { describe, expect, it } from "vitest";
import { previewSnipName } from "./snipName";

describe("the screenshot name example", () => {
  it("shows today's default for an empty template", () => {
    expect(previewSnipName("")).toBe("Roblox 2026-12-01 14-05-33.png");
  });
  it("fills the tokens and the app", () => {
    expect(previewSnipName("{app}_{stamp}_{w}x{h}_{n}")).toBe("Roblox_2026-12-01_14-05-33_1920x1080_001.png");
  });
  it("leaves a typo in the name", () => {
    expect(previewSnipName("{app} {oops}")).toBe("Roblox {oops}.png");
  });
});
