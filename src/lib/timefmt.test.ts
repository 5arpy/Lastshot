import { describe, expect, it } from "vitest";
import { clock, clockMs } from "./timefmt";

describe("video times", () => {
  it("shows three digits of milliseconds", () => {
    expect(clockMs(0)).toBe("0:00.000");
    expect(clockMs(61.5)).toBe("1:01.500");
    expect(clockMs(10.0049)).toBe("0:10.005");
    expect(clockMs(3725.07)).toBe("1:02:05.070");
    expect(clockMs(-3)).toBe("0:00.000");
    expect(clockMs(NaN)).toBe("0:00.000");
  });
  it("plain clock floors whole seconds", () => {
    expect(clock(59.9996)).toBe("0:59");
    expect(clock(3661)).toBe("1:01:01");
    expect(clock(75)).toBe("1:15");
  });
});
