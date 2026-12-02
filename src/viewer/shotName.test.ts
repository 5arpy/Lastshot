import { describe, expect, it } from "vitest";
import { DEFAULT_SHOT_NAME, previewShotName, renderShotName, safeFileName, timeToken, usesCounter } from "./shotName";

const now = new Date(2026, 10, 30, 14, 5, 33);

describe("frame names from a template", () => {
  it("the default is what the viewer always named a frame", () => {
    expect(renderShotName(DEFAULT_SHOT_NAME, { name: "Round 3.mp4", frame: 120, now })).toBe("Round 3_f120_2026-11-30_14-05-33");
    // A picture has no frame: no double underscore, nothing missing.
    expect(renderShotName(DEFAULT_SHOT_NAME, { name: "cat.png", now })).toBe("cat_2026-11-30_14-05-33");
  });
  it("fills every token", () => {
    const r = renderShotName("{name} {time} {ms} {frame} {w}x{h} {n} {date} {clock}", { name: "a.mp4", frame: 7, timeS: 3723.5, w: 1920, h: 1080, n: 4, now });
    expect(r).toBe("a 01-02-03 01-02-03.500 7 1920x1080 004 2026-11-30 14-05-33");
  });
  it("leaves a token it does not know, so a typo shows", () => {
    expect(renderShotName("{name}-{nmae}", { name: "x", now })).toBe("x-{nmae}");
  });
  it("never gives a name Windows rejects", () => {
    expect(safeFileName('a/b:c*d?"e<f>g|h')).toBe("a_b_c_d_e_f_g_h");
    expect(safeFileName("CON")).toBe("_CON");
    expect(safeFileName("  ...  ")).toBe("Lastshot");
    expect(safeFileName("x".repeat(400)).length).toBeLessThanOrEqual(150);
    expect(renderShotName("", { name: "q", now })).toContain("q");
    expect(renderShotName("///", { name: "q", now })).toBe("Lastshot");
  });
  it("counts and previews", () => {
    expect(usesCounter("{name}_{n}")).toBe(true);
    expect(usesCounter("{name}")).toBe(false);
    expect(timeToken(59.9999)).toBe("00-00-59");
    expect(previewShotName("{name}_{n}")).toBe("Clutch round_007.png");
  });
});
