import { describe, expect, it } from "vitest";
import { findMoved, movedPath } from "./identity";

describe("following a renamed or moved file", () => {
  const was = { path: "D:\\Clips\\a.mp4", id: "v-1", size: 1000, modifiedMs: 5000 };

  it("finds it by file id, and never takes a same-size copy when ids are readable", () => {
    expect(findMoved(was, [{ path: "D:\\Clips\\x.mp4", size: 1000, modifiedMs: 5000, id: "v-2" }, { path: "D:\\Clips\\b.mp4", size: 3, modifiedMs: 0, id: "v-1" }])).toEqual({ path: "D:\\Clips\\b.mp4", by: "id" });
    expect(findMoved(was, [{ path: "D:\\Clips\\x.mp4", size: 1000, modifiedMs: 5000, id: "v-2" }])).toBeNull();
  });

  it("without ids (a USB stick) takes the one file of the same kind, size and time, never a guess between two", () => {
    const fat = { ...was, id: null };
    expect(findMoved(fat, [{ path: "E:\\b.mp4", size: 1000, modifiedMs: 5400 }, { path: "E:\\c.mkv", size: 1000, modifiedMs: 5000 }])).toEqual({ path: "E:\\b.mp4", by: "facts" });
    expect(findMoved(fat, [{ path: "E:\\b.mp4", size: 1000, modifiedMs: 5000 }, { path: "E:\\c.mp4", size: 1000, modifiedMs: 5000 }])).toBeNull();
    expect(findMoved(fat, [{ path: "E:\\b.mp4", size: 999, modifiedMs: 5000 }])).toBeNull();
  });

  it("never falls back to size and date when the drive has ids but ours is unknown (R10)", () => {
    const unknown = { ...was, id: null };
    expect(findMoved(unknown, [{ path: "D:\\Clips\\copy.mp4", size: 1000, modifiedMs: 5000, id: "v-9" }])).toBeNull();
  });

  it("maps the file itself or anything inside a moved folder", () => {
    expect(movedPath("D:\\Clips\\a.mp4", "d:\\clips\\A.mp4", "D:\\Clips\\b.mp4")).toBe("D:\\Clips\\b.mp4");
    expect(movedPath("D:\\Clips\\Val\\a.mp4", "D:\\Clips\\Val", "D:\\Clips\\Valorant")).toBe("D:\\Clips\\Valorant\\a.mp4");
    expect(movedPath("D:\\Clips\\Valorant2\\a.mp4", "D:\\Clips\\Valorant", "D:\\X")).toBeNull();
    expect(movedPath("D:\\Other.mp4", "D:\\Clips\\a.mp4", "D:\\Clips\\b.mp4")).toBeNull();
  });
});
