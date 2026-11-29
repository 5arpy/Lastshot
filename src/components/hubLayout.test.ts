import { describe, expect, it } from "vitest";
import { monitorKey, snapWidget } from "./hubLayout";

describe("hub widget layout", () => {
  it("remembers per monitor", () => {
    expect(monitorKey({ x: 0, y: 0, w: 1920, h: 1080 })).not.toBe(monitorKey({ x: 1920, y: 0, w: 1920, h: 1080 }));
    expect(monitorKey({ x: 0.2, y: 0, w: 1920.4, h: 1080 })).toBe("0,0,1920x1080");
  });
  const screen = { w: 1600, h: 900 };
  it("snaps to the screen's edges", () => {
    expect(snapWidget({ x: 6, y: 8, w: 300, h: 200 }, [], screen)).toEqual({ x: 0, y: 0 });
    expect(snapWidget({ x: 1296, y: 700, w: 300, h: 200 }, [], screen)).toEqual({ x: 1300, y: 700 });
  });
  it("snaps beside and flush with other widgets", () => {
    const o = { x: 400, y: 100, w: 300, h: 200 };
    expect(snapWidget({ x: 706, y: 103, w: 250, h: 150 }, [o], screen)).toEqual({ x: 700, y: 100 });
    expect(snapWidget({ x: 150, y: 296, w: 250, h: 150 }, [o], screen).y).toBe(300);
    expect(snapWidget({ x: 500, y: 500, w: 250, h: 150 }, [o], screen)).toEqual({ x: 500, y: 500 });
  });
});
