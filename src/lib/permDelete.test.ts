import { describe, expect, it } from "vitest";
import { describeDelete, itemsLabel, namesPreview, baseOf } from "./permDelete";

describe("permanent delete wording", () => {
  it("names one item and counts many", () => {
    expect(itemsLabel(1, "a.mp4")).toBe("a.mp4");
    expect(itemsLabel(4, "a.mp4")).toBe("4 items");
  });
  it("lists the first few names", () => {
    const n = ["a", "b", "c", "d", "e", "f", "g"];
    expect(namesPreview(n)).toEqual({ shown: ["a", "b", "c", "d", "e"], more: 2 });
    expect(namesPreview(["a"]).more).toBe(0);
  });
  it("takes the last path part", () => {
    expect(baseOf("C:\\x\\y\\clip.mp4")).toBe("clip.mp4");
    expect(baseOf("C:\\x\\folder\\")).toBe("folder");
    expect(baseOf("D:/v/a.mp4")).toBe("a.mp4");
  });
  it("says it all went", () => {
    const d = describeDelete(2, { deleted: 2, failed: [] });
    expect(d.tone).toBe("ok");
    expect(d.title).toBe("Deleted 2 items permanently");
  });
  it("names every failure and the partial result", () => {
    const d = describeDelete(5, {
      deleted: 1,
      failed: ["a", "b", "c", "d"].map((n) => ({ path: `D:/v/${n}.mp4`, error: "It is open in another program (close it first)." })),
    });
    expect(d.tone).toBe("warn");
    expect(d.title).toBe("Deleted 1 of 5 items; 4 could not be deleted");
    expect(d.body).toContain("a.mp4: It is open in another program");
    expect(d.body).toContain("and 1 more not deleted");
  });
  it("is an error when nothing went", () => {
    const d = describeDelete(1, { deleted: 0, failed: [{ path: "D:/v/a.mp4", error: "Access denied (no permission)." }] });
    expect(d.tone).toBe("err");
    expect(d.title).toBe("Could not delete a.mp4");
  });
});
