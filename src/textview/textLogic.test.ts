import { describe, expect, it } from "vitest";
import { findAll, gutterText, lineCol, lineCount, lineStart, stepMatch } from "./textLogic";

describe("find", () => {
  it("finds every match, case-insensitive by default", () => {
    expect(findAll("Foo foo FOO", "foo", false)).toEqual([0, 4, 8]);
    expect(findAll("Foo foo FOO", "foo", true)).toEqual([4]);
    expect(findAll("aaaa", "aa", false)).toEqual([0, 2]);
    expect(findAll("abc", "", false)).toEqual([]);
  });
  it("is capped", () => {
    expect(findAll("a".repeat(100), "a", false, 10)).toHaveLength(10);
  });
  it("steps forward and back, and wraps", () => {
    const m = [3, 10, 20];
    expect(stepMatch(m, 0, 1)).toBe(0);
    expect(stepMatch(m, 11, 1)).toBe(2);
    expect(stepMatch(m, 21, 1)).toBe(0);
    expect(stepMatch(m, 0, 1, 0)).toBe(1);
    expect(stepMatch(m, 0, 1, 2)).toBe(0);
    expect(stepMatch(m, 5, -1)).toBe(0);
    expect(stepMatch(m, 0, -1)).toBe(2);
    expect(stepMatch(m, 0, -1, 0)).toBe(2);
    expect(stepMatch([], 0, 1)).toBe(-1);
  });
});

describe("lines", () => {
  it("counts lines and places the caret", () => {
    expect(lineCount("")).toBe(1);
    expect(lineCount("a\nb\nc")).toBe(3);
    expect(lineCount("a\n")).toBe(2);
    expect(lineCol("ab\ncd", 0)).toEqual({ line: 1, col: 1 });
    expect(lineCol("ab\ncd", 4)).toEqual({ line: 2, col: 2 });
    expect(lineCol("ab\ncd", 99)).toEqual({ line: 2, col: 3 });
    expect(lineStart("ab\ncd\nef", 3)).toBe(6);
    expect(lineStart("ab\ncd", 9)).toBe(5);
  });
  it("makes the gutter, with room under wrapped lines", () => {
    expect(gutterText(3)).toBe("1\n2\n3");
    expect(gutterText(3, [1, 3, 1])).toBe("1\n2\n\n\n3");
  });
});
