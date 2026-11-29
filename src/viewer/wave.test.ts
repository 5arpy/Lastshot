import { describe, expect, it } from "vitest";
import { LOUD_PREROLL, forgetWave, level, loadWave, loudFrom, nextLoud, waveColumns, waveNow, type Wave } from "./wave";

const w = (data: number[], rate = 10): Wave => ({ rate, data });

describe("the seek bar's sound wave", () => {
  it("each column is the loudest bucket under it, on a 48 dB scale", () => {
    const cols = waveColumns(w([0, 255, 0, 0, 8, 8, 0, 0, 0, 0]), 0, 1, 5);
    expect(cols.length).toBe(5);
    expect(cols[0]).toBe(1); // full scale
    expect(cols[1]).toBe(0);
    expect(cols[2]).toBeGreaterThan(0.3); // -30 dB still shows
    expect(cols[2]).toBeLessThan(0.45);
    expect(level(0)).toBe(0);
    expect(level(1)).toBe(1);
  });

  it("more columns than buckets repeat a bucket instead of leaving holes", () => {
    const cols = waveColumns(w([255, 255], 1), 0, 2, 8);
    expect([...cols].every((c) => c === 1)).toBe(true);
  });

  it("finds the next and the previous loud moment, never the one under the playhead", () => {
    const data = new Array(100).fill(10);
    data[20] = 250;
    data[70] = 240;
    const x = w(data);
    expect(nextLoud(x, 0)).toBeCloseTo(2);
    expect(nextLoud(x, 2)).toBeCloseTo(7); // half a second clear of where it is
    expect(nextLoud(x, 9, -1)).toBeCloseTo(7);
    expect(nextLoud(x, 8)).toBeNull();
    expect(nextLoud(w([0, 0, 0]), 0)).toBeNull();
  });

  it("Next pressed again and again from where the jump landed walks through every moment (B1)", () => {
    const data = new Array(200).fill(10);
    for (const at of [20, 21, 22, 23, 60, 120, 121, 180]) data[at] = 250; // a long shot, then three more
    const x = w(data);
    let pos = 0;
    let last: { t: number; at: number } | null = null;
    const seen: number[] = [];
    for (let k = 0; k < 5; k++) {
      const t = nextLoud(x, loudFrom(last, pos), 1);
      if (t === null) break;
      seen.push(t);
      pos = Math.max(0, t - LOUD_PREROLL);
      last = { t, at: pos };
    }
    expect(seen).toEqual([2, 6, 12, 18]);
    // And back again from the last one.
    const back: number[] = [];
    for (let k = 0; k < 5; k++) {
      const t = nextLoud(x, loudFrom(last, pos), -1);
      if (t === null) break;
      back.push(t);
      pos = Math.max(0, t - LOUD_PREROLL);
      last = { t, at: pos };
    }
    expect(back).toEqual([12, 6, 2]);
    // From the playhead inside a loud stretch, Next skips the rest of it.
    expect(nextLoud(x, 2.2, 1)).toBe(6);
  });

  it("asks once per file, a second ask joins the first, and a silent file is 'none'", async () => {
    forgetWave();
    let asked = 0;
    const read = async () => {
      asked++;
      return w([1, 2, 3]);
    };
    const [a, b] = await Promise.all([loadWave("C:/A.mp3", read), loadWave("c:/a.mp3", read)]);
    expect(asked).toBe(1);
    expect(a).toEqual(b);
    expect(waveNow("C:/A.mp3")?.data).toEqual([1, 2, 3]);
    expect(await loadWave("C:/silent.mp4", async () => w([]))).toBe("none");
    expect(await loadWave("C:/broken.mp4", async () => Promise.reject(new Error("no")))).toBe("none");
    expect(waveNow("C:/silent.mp4")).toBeNull();
  });
});
