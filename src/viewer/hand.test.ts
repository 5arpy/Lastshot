import { afterEach, describe, expect, it, vi } from "vitest";
import { onHandChange, readHand, resetHand, setHand } from "./hand";

describe("hand mode", () => {
  afterEach(resetHand);
  it("starts with the setting and keeps what was chosen", () => {
    expect(readHand(false)).toBe(false);
    expect(readHand(true)).toBe(true);
    setHand(false);
    expect(readHand(true)).toBe(false);
  });
  it("has no listeners to tell outside a window", () => {
    const off = onHandChange(vi.fn());
    expect(() => (setHand(true), off())).not.toThrow();
  });
});
