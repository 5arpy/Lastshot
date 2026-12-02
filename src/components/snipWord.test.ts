import { describe, expect, it } from "vitest";
import { wordAt, wordBand } from "./snipText";
import type { OcrResult } from "../lib/types";

const res: OcrResult = {
  language: "en-US",
  lines: [
    {
      text: "Hello brave world",
      words: [
        { text: "Hello", x: 100, y: 50, w: 50, h: 16 },
        { text: "brave", x: 156, y: 50, w: 46, h: 16 },
        { text: "world", x: 208, y: 50, w: 48, h: 16 },
      ],
    },
  ],
};

describe("single word under a click", () => {
  it("finds the word whose box holds the point", () => {
    expect(wordAt(res, 170, 58)?.text).toBe("brave");
    expect(wordAt(res, 101, 51)?.text).toBe("Hello");
  });
  it("finds it from just beside the box, nearest first", () => {
    expect(wordAt(res, 153, 58, 4)?.text).toBeDefined();
    expect(wordAt(res, 154, 58, 4)?.text).toBe("brave");
    expect(wordAt(res, 152, 58, 4)?.text).toBe("Hello");
  });
  it("is null on empty space", () => {
    expect(wordAt(res, 500, 300)).toBeNull();
    expect(wordAt(res, 170, 120)).toBeNull();
  });
  it("reads a band around the click, kept inside the picture", () => {
    const b = wordBand(10, 10, 1, { w: 1920, h: 1080 });
    expect(b.x).toBe(0);
    expect(b.y).toBe(0);
    const c = wordBand(1910, 1075, 1.5, { w: 1920, h: 1080 });
    expect(c.x + c.w).toBeLessThanOrEqual(1920);
    expect(c.y + c.h).toBeLessThanOrEqual(1080);
    expect(wordBand(5, 5, 1, { w: 100, h: 50 })).toEqual({ x: 0, y: 0, w: 100, h: 50 });
  });
});
