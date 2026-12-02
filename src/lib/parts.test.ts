import { describe, expect, it } from "vitest";
import { partCuts, partRanges } from "./parts";

describe("parts from markers", () => {
  it("cuts at the markers and drops ones that would make a part under a second", () => {
    expect(partCuts([20, 5, 5.4, 59.8, 40], 60)).toEqual([5, 20, 40]);
    expect(partCuts([], 60)).toEqual([]);
    expect(partCuts([0.3], 60)).toEqual([]);
  });
  it("makes one part more than there are cuts, covering the whole clip", () => {
    expect(partRanges([5, 20], 60)).toEqual([{ start: 0, end: 5 }, { start: 5, end: 20 }, { start: 20, end: 60 }]);
  });
});
