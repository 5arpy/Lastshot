import { describe, expect, it } from "vitest";
import { barLengths, parseLength } from "./QuickBar";

describe("quick bar lengths", () => {
  it("reads the ways people type a length", () => {
    expect(parseLength("45")).toBe(45);
    expect(parseLength("90s")).toBe(90);
    expect(parseLength(" 2m ")).toBe(120);
    expect(parseLength("1.5 min")).toBe(90);
    expect(parseLength("1,5m")).toBe(90);
    expect(parseLength("1:30")).toBe(90);
    expect(parseLength("abc")).toBeNull();
    expect(parseLength("")).toBeNull();
  });

  it("offers the ready lengths shorter than the buffer, then all of it", () => {
    expect(barLengths(60).map((l) => l.seconds)).toEqual([15, 30, null]);
    expect(barLengths(120).map((l) => l.seconds)).toEqual([15, 30, 60, null]);
    expect(barLengths(600).map((l) => l.seconds)).toEqual([30, 60, 120, 300, null]);
    expect(barLengths(10).map((l) => l.seconds)).toEqual([null]);
    expect(barLengths(60).at(-1)?.label).toMatch(/^All /);
  });
});
