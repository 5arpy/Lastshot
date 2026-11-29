import { describe, expect, it } from "vitest";
import { tabLabels } from "./tabLabels";

describe("tabLabels", () => {
  it("adds the folder only to colliding names", () => {
    const a = "C:\\Clips\\Games\\clip.mp4";
    const b = "C:\\Clips\\Desktop\\clip.mp4";
    const c = "C:\\Clips\\other.mp4";
    const m = tabLabels([a, b, c]);
    expect(m.get(a)).toBe("clip.mp4 · Games");
    expect(m.get(b)).toBe("clip.mp4 · Desktop");
    expect(m.get(c)).toBe("other.mp4");
  });
});

import { tabLabelsById } from "./tabLabels";

describe("tabLabelsById", () => {
  it("numbers tabs that share one address", () => {
    const a = "C:\\Clips\\Games\\clip.mp4";
    const m = tabLabelsById([
      { id: "t1", address: a },
      { id: "t2", address: a },
      { id: "t3", address: "C:\\Clips\\other.mp4" },
      { id: "t4", address: a },
    ]);
    expect(m.get("t1")).toBe("clip.mp4 · Games");
    expect(m.get("t2")).toBe("clip.mp4 · Games (2)");
    expect(m.get("t4")).toBe("clip.mp4 · Games (3)");
    expect(m.get("t3")).toBe("other.mp4");
  });
});
