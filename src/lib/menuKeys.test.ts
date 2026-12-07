import { describe, expect, it } from "vitest";
import { menuMove, typeAhead } from "./menuKeys";

describe("menuMove", () => {
  it("wraps down and up", () => {
    expect(menuMove(3, 2, "ArrowDown")).toBe(0);
    expect(menuMove(3, 0, "ArrowUp")).toBe(2);
    expect(menuMove(3, 1, "ArrowDown")).toBe(2);
  });
  it("starts at the ends when nothing is focused", () => {
    expect(menuMove(4, -1, "ArrowDown")).toBe(0);
    expect(menuMove(4, -1, "ArrowUp")).toBe(3);
  });
  it("Home and End jump; other keys and empty menus do nothing", () => {
    expect(menuMove(5, 2, "Home")).toBe(0);
    expect(menuMove(5, 2, "End")).toBe(4);
    expect(menuMove(5, 2, "a")).toBeNull();
    expect(menuMove(0, -1, "ArrowDown")).toBeNull();
  });
});

describe("typeAhead (card app-keys-after-click T11: a letter works in an open menu)", () => {
  const rows = ["Copy", "✓ Copy path", "Delete", "Rename...", "Show in folder"];
  it("goes to the next row that starts with the letter, wrapping", () => {
    expect(typeAhead(rows, -1, "d")).toBe(2);
    expect(typeAhead(rows, 2, "d")).toBe(2);
    expect(typeAhead(rows, 0, "c")).toBe(1);
    expect(typeAhead(rows, 1, "c")).toBe(0);
  });
  it("skips the tick and matches a longer prefix", () => {
    expect(typeAhead(rows, -1, "copy p")).toBe(1);
    expect(typeAhead(rows, 0, "sh")).toBe(4);
  });
  it("a repeated letter cycles, an unknown one stays put", () => {
    expect(typeAhead(rows, 0, "cc")).toBe(1);
    expect(typeAhead(rows, 0, "z")).toBeNull();
  });
});
