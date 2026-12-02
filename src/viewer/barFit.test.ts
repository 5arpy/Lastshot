import { describe, expect, it } from "vitest";
import { shedOrder } from "./barFit";

describe("bottom bar shedding order", () => {
  it("hides low priorities first, the rightmost first among equals", () => {
    expect(shedOrder([6, 2, 2, 9, 3])).toEqual([2, 1, 4, 0, 3]);
  });
});
