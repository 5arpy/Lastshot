import { describe, expect, it } from "vitest";
import { etaLabel, etaSeconds, etaUpdate, type Eta } from "./eta";

/** Feeds a job that moves at `rate` progress per second, updated every `every` ms. */
function run(rate: number, every: number, until: number, from: Eta | null = null, t0 = 0, p0 = 0): { s: Eta | null; t: number } {
  let s = from;
  let t = t0;
  while (t <= until) {
    s = etaUpdate(s, Math.min(1, p0 + ((t - t0) / 1000) * rate), t);
    t += every;
  }
  return { s, t: t - every };
}

describe("time left", () => {
  it("says nothing during the warm-up", () => {
    const { s } = run(0.1, 250, 2500);
    expect(etaSeconds(s, 2500)).toBeNull();
  });

  it("is right for a steady trimmed export once warmed up", () => {
    // 10 s of output at 0.1 per second: at 4 s it is 40 % done and 6 s are left.
    const { s, t } = run(0.1, 250, 4000);
    const left = etaSeconds(s, t)!;
    expect(left).toBeGreaterThan(5.5);
    expect(left).toBeLessThan(6.5);
  });

  it("counts down between updates", () => {
    const { s, t } = run(0.1, 250, 4000);
    const a = etaSeconds(s, t)!;
    const b = etaSeconds(s, t + 1000)!;
    expect(a - b).toBeCloseTo(1, 1);
  });

  it("does not jump when one stretch is slow", () => {
    // Steady 0.1/s for 5 s, then a hiccup (nothing for 1 s, then the same speed).
    let { s, t } = run(0.1, 250, 5000);
    const before = etaSeconds(s, t)!;
    t += 1000;
    s = etaUpdate(s, 0.5 + 0.1 * 0.25, t); // barely moved in a full second
    const after = etaSeconds(s, t)!;
    // The old formula (elapsed x (1-p)/p) would have jumped by over 40 %; this stays near.
    expect(Math.abs(after - before) / before).toBeLessThan(0.45);
  });

  it("restarts for the second pass of a size-target export", () => {
    // Pass 1 runs 0 to 0.99 in 10 s, then pass 2 starts again at 0.
    const first = run(0.1, 250, 10_000);
    const p2 = etaUpdate(first.s, 0.0, 10_250);
    expect(etaSeconds(p2, 10_250)).toBeNull(); // new warm-up, no stale number
    const { s, t } = run(0.1, 250, 14_250, p2, 10_250, 0);
    const left = etaSeconds(s, t)!;
    expect(left).toBeGreaterThan(5);
    expect(left).toBeLessThan(7);
  });

  it("stays silent for a job that is nearly done", () => {
    const s = etaUpdate(etaUpdate(null, 0.5, 0), 1, 5000);
    expect(etaSeconds(s, 5000)).toBeNull();
  });

  it("rounds to calm steps", () => {
    expect(etaLabel(null)).toBe("");
    expect(etaLabel(0.8)).toBe("almost done");
    expect(etaLabel(12.2)).toBe("13 s left");
    expect(etaLabel(41)).toBe("45 s left");
    expect(etaLabel(200)).toBe("4 min left");
  });
});
