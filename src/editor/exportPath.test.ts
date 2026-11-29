import { describe, expect, it } from "vitest";
import { dirOf, exportDefaultPath } from "./exportPath";

describe("export path", () => {
  it("builds the default name from the folder and the stem", () => {
    expect(exportDefaultPath("D:\\Videos", "My edit")).toBe("D:\\Videos\\My edit.mp4");
    expect(exportDefaultPath("D:\\Videos\\", "x")).toBe("D:\\Videos\\x.mp4");
    expect(exportDefaultPath("", "x")).toBe("x.mp4");
  });
  it("remembers the folder, not the file, for either slash", () => {
    expect(dirOf("D:\\Videos\\a.mp4")).toBe("D:\\Videos");
    expect(dirOf("D:/Videos/a.mp4")).toBe("D:/Videos");
  });
});
