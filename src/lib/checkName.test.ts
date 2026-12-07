import { describe, expect, it } from "vitest";
import { checkName, offerName } from "./checkName";

const why = (t: string, r = {}) => {
  const c = checkName(t, r);
  return c.ok ? null : c.why;
};

describe("checkName (card T20)", () => {
  it("trims and accepts a plain name", () => {
    expect(checkName("  Ace 1  ")).toEqual({ ok: true, value: "Ace 1" });
  });
  it("refuses empty, illegal, reserved, ending dot, too long", () => {
    expect(why("   ")).toMatch(/empty/);
    expect(why("a/b")).toMatch(/"\/"/);
    expect(why("a?b")).toMatch(/"\?"/);
    expect(why("CON")).toMatch(/Windows keeps/);
    expect(why("nul.txt")).toMatch(/Windows keeps/);
    expect(why("a.")).toMatch(/dot or a space/);
    expect(why("x".repeat(130))).toMatch(/Too long/);
  });
  it("says a taken name and offers (2), then (3)", () => {
    expect(why("Ace", { taken: ["ace"] })).toMatch(/Try "Ace \(2\)"/);
    expect(offerName("Ace", ["Ace", "Ace (2)"])).toBe("Ace (3)");
    expect(offerName("a.mp4", ["a.mp4"])).toBe("a (2).mp4");
    expect(offerName("a (2).mp4", ["a (2).mp4"])).toBe("a (3).mp4");
  });
  it("lets the current name stay, and a free name hold any character", () => {
    expect(checkName("ace", { taken: ["Ace"], current: "Ace" }).ok).toBe(true);
    expect(checkName("a/b", { free: true }).ok).toBe(true);
  });
});
