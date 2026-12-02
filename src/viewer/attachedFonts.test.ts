import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseFontNames } from "./attachedFonts";

const ARIAL = "C:/Windows/Fonts/arial.ttf";
describe("attached font names", () => {
  it.skipIf(!existsSync(ARIAL))("reads the family and weight of a TrueType font", () => {
    const b = readFileSync(ARIAL);
    const n = parseFontNames(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer)!;
    expect(n.families).toContain("Arial");
    expect(n.weight).toBe(400);
    expect(n.italic).toBe(false);
  });
  it("gives up on garbage", () => {
    expect(parseFontNames(new ArrayBuffer(8))).toBeNull();
  });
});
