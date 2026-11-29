import { describe, expect, it } from "vitest";
import { defaultSavePath, dirOf, imageFormat, safeStem } from "./snipSave";

describe("Save as", () => {
  it("the format follows the extension", () => {
    expect(imageFormat("C:\a\shot.PNG")).toBe("png");
    expect(imageFormat("x.jpeg")).toBe("jpg");
    expect(imageFormat("x.jpg")).toBe("jpg");
    expect(imageFormat("x.gif")).toBeNull();
    expect(imageFormat("noext")).toBeNull();
    expect(imageFormat("D:\\Shots\\.png")).toBeNull(); // no name: Rust refuses it too
    expect(imageFormat("a.png ")).toBeNull();
  });
  it("starts in the last folder, with a safe name", () => {
    expect(defaultSavePath("D:\\Shots\\", "Shot", "png")).toBe("D:\\Shots\\Shot.png");
    expect(defaultSavePath(null, "a:b?", "jpg")).toBe("a_b_.jpg");
    expect(safeStem("  ")).toBe("Screenshot");
    expect(safeStem("end.")).toBe("end");
  });
  it("finds the folder of a chosen path", () => {
    expect(dirOf("D:\\Shots\\a.png")).toBe("D:\\Shots");
    expect(dirOf("D:/Shots/a.png")).toBe("D:/Shots");
    expect(dirOf("a.png")).toBe("");
  });
});
