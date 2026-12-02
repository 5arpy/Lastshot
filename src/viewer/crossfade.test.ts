import { describe, expect, it } from "vitest";
import { crossfadeStart } from "./crossfade";

describe("crossfade start", () => {
  it("starts the next song a fade-length before the end", () => {
    expect(crossfadeStart(200, 4000)).toBe(196);
    expect(crossfadeStart(200, 0)).toBeNull();
  });
  it("never crossfades a track too short for it", () => {
    expect(crossfadeStart(5, 4000)).toBeNull();
    expect(crossfadeStart(NaN, 4000)).toBeNull();
    expect(crossfadeStart(Infinity, 4000)).toBeNull();
    expect(crossfadeStart(10.1, 4000)).toBe(6.1);
  });
});
