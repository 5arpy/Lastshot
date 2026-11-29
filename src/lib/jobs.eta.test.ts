import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetJobs, jobsNow, runJob, secondsLeft, shrinkEvent } from "./jobs";

describe("a job's time left follows the real progress", () => {
  beforeEach(() => {
    _resetJobs();
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => vi.useRealTimers());

  it("warms up, then counts, and a second pass starts over", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const done = runJob({ label: "Shrinking to 10 MB" }, async (j) => {
      const tick = (ms: number, p: number, pass = 1) => {
        vi.setSystemTime(Date.now() + ms);
        shrinkEvent(j, { path: "x", progress: p, pass });
      };
      // First pass: 5 % per second.
      for (let i = 0; i <= 8; i++) tick(i ? 1000 : 0, i * 0.05);
      await Promise.resolve();
      const job = jobsNow()[0];
      expect(job.progress).toBeCloseTo(0.4);
      const left = secondsLeft(job, Date.now())!;
      expect(left).toBeGreaterThan(10);
      expect(left).toBeLessThan(14); // 0.6 left at 0.05 per second = 12 s
      // The size was over: pass 2 begins at 0 and gets its own warm-up.
      tick(100, 0.0, 2);
      const j2 = jobsNow()[0];
      expect(j2.pass).toBe(2);
      expect(secondsLeft(j2, Date.now())).toBeNull();
      await gate;
    });
    release();
    await done;
  });
});
