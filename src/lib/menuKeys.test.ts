import { describe, expect, it } from "vitest";
import { menuMove } from "./menuKeys";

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
