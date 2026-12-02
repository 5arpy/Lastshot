import { describe, expect, it } from "vitest";
import { listenSeek, requestSeek } from "./seekBus";

describe("seek bus", () => {
  it("hands a waiting request to the viewer that opens, once", async () => {
    requestSeek("D:/Clips/a.mp4", 102);
    const got: number[] = [];
    const off = listenSeek("d:\\clips\\A.mp4", (t) => got.push(t));
    await Promise.resolve();
    expect(got).toEqual([102]);
    off();
    const again: number[] = [];
    listenSeek("D:\\Clips\\a.mp4", (t) => again.push(t))();
    await Promise.resolve();
    expect(again).toEqual([]);
  });

  it("reaches an open viewer at once", () => {
    const got: number[] = [];
    const off = listenSeek("D:\\x.mp4", (t) => got.push(t));
    requestSeek("D:\\x.mp4", 5);
    requestSeek("D:\\x.mp4", 9);
    off();
    requestSeek("D:\\x.mp4", 11);
    expect(got).toEqual([5, 9]);
  });
});
