import { describe, expect, it } from "vitest";
import { clampLength, parseLength } from "./format";

describe("parseLength", () => {
  it("reads seconds, minutes and m:ss", () => {
    expect(parseLength("90")).toBe(90);
    expect(parseLength("45 s")).toBe(45);
    expect(parseLength("1.5m")).toBe(90);
    expect(parseLength("2 min")).toBe(120);
    expect(parseLength("1:30")).toBe(90);
    expect(parseLength("1,5 min")).toBe(90);
    expect(parseLength("1,5")).toBe(2);
    expect(clampLength(3)).toEqual({ seconds: 5, note: "Raised to 5 s, the shortest length" });
    expect(clampLength(4000)).toEqual({ seconds: 3600, note: "Capped at 60 min, the longest length" });
    expect(clampLength(90)).toEqual({ seconds: 90 });
  });
  it("refuses anything else", () => {
    expect(parseLength("")).toBeNull();
    expect(parseLength("abc")).toBeNull();
    expect(parseLength("-5")).toBeNull();
    expect(parseLength("1:75")).toBeNull();
  });
});
