/**
 * The pre-render follows the playhead (fix/viewer-prerender, 2026-12-06; the user's third report):
 * a step never comes from frames held somewhere else, the nearest group is made first, the far side goes first.
 */
import { describe, expect, it } from "vitest";
import { FrameCache, addRun, cutRun, framesIn, gopsOf, nextGop, spanAt } from "./frameCache";
import { DEFAULT_PREFS, readPrefs } from "./prefs";
const loadPrefsFrom = (o: object) => { const m = new Map([["k", JSON.stringify(o)]]); return readPrefs({ getItem: () => m.get("k") ?? null, setItem: () => undefined } as unknown as Parameters<typeof readPrefs>[0]); };

const bmp = (w = 64, h = 36) => ({ width: w, height: h, close: () => undefined }) as unknown as ImageBitmap;
type Raw = { put: (t: number, b: ImageBitmap) => Promise<void> | void; fpsNow: number; job: AbortController | null; budget: number; exact: boolean; focusAt: number | null };
const raw = (c: FrameCache) => c as unknown as Raw;

/** A cache holding GPU frames at 10 fps for [from, to), as whole groups of 1 s. */
async function held(c: FrameCache, from: number, to: number) {
  const r = raw(c);
  r.fpsNow = 10;
  r.job = new AbortController();
  r.exact = true;
  r.budget = Infinity;
  for (let k = Math.round(from * 10); k < Math.round(to * 10); k++) await r.put(k / 10, bmp());
  for (let g = from; g < to - 1e-9; g += 1) c.groupDone(g, Math.min(to, g + 1), 10);
}

describe("a step never jumps to frames held somewhere else", () => {
  it("the playhead moved past an old pre-rendered spot: , and . go to the video, never back into the old spot", async () => {
    const c = new FrameCache();
    await held(c, 2, 4);
    // Held at 2..4 s; the playhead was moved to 30 s by the bar.
    expect(c.neighbour(30, -1)).toBeNull();
    expect(c.neighbour(30, 1)).toBeNull();
    expect(c.neighbour(1, 1)).toBeNull();
    // Inside: exact, frame by frame.
    expect(c.neighbour(2.55, 1)).toBeCloseTo(2.6);
    expect(c.neighbour(2.05, -1)).toBeNull(); // 1.9 is not held
    expect(c.neighbour(3.95, 1)).toBeNull(); // 4.0 is not held
    expect(c.get(30)).toBeNull();
  });
  it("a group cut short is never used (its frames may miss one)", async () => {
    const c = new FrameCache();
    const r = raw(c);
    r.fpsNow = 10;
    r.job = new AbortController();
    r.exact = true;
    r.budget = Infinity;
    for (const t of [0, 0.1, 0.2, 0.4]) await r.put(t, bmp());
    c.groupDone(0, 0.5, 5); // 0.3 never came
    expect(c.get(0.1)).toBeNull();
    expect(c.neighbour(0.1, 1)).toBeNull();
  });
  it("frames from the player: one step at a time, never across a missing frame", async () => {
    const c = new FrameCache();
    const r = raw(c);
    r.fpsNow = 10;
    r.job = new AbortController();
    c.status = { ...c.status, range: { from: 0, to: 1 } };
    for (const t of [0, 0.1, 0.2, 0.4, 0.5]) await r.put(t, bmp());
    expect(c.neighbour(0.25, 2)).toBeNull(); // would cross the missing 0.3
    expect(c.neighbour(0.45, 1)).toBeCloseTo(0.5);
    expect(c.spans().length).toBe(2);
  });
});

describe("memory full: the far side goes, the playhead's frames stay", () => {
  it("evicts the farthest frame, and refuses a new one farther than everything held", async () => {
    const c = new FrameCache();
    const r = raw(c);
    r.fpsNow = 10;
    r.job = new AbortController();
    r.exact = true;
    r.budget = 64 * 36 * 4 * 10; // ten pictures
    c.aim(5, 1);
    for (let k = 40; k < 60; k++) await r.put(k / 10, bmp());
    expect(c.status.done).toBe(10);
    const sp = c.spans();
    expect(sp.length).toBe(0); // no group was whole yet
    expect(c.status.bytes).toBeLessThanOrEqual(r.budget);
    // Moving forward (dir +1), the frames behind count double: held ones lean ahead of the playhead.
    expect(c.farthest()).not.toBeNull();
    // The playhead jumps to 4.0: the far side (ahead) goes as frames near 4.0 come.
    c.aim(4, -1);
    await r.put(3.9, bmp());
    expect(c.has(3.9)).toBe(false); // not in a whole group (exact mode), but held:
    expect(c.status.done).toBe(10);
  });
  it("a run shortened by an eviction ends where the evicted frame began", () => {
    expect(cutRun([{ from: 0, to: 2 }], 1.9, null)).toEqual([{ from: 0, to: 1.9 }]);
    expect(cutRun([{ from: 0, to: 2 }], 0, 0.1)).toEqual([{ from: 0.1, to: 2 }]);
    expect(cutRun([{ from: 0, to: 0.1 }], 0, null)).toEqual([]);
  });
});

describe("the job starts at the playhead and goes outward", () => {
  // 3 groups of 1 s at 10 fps.
  const samples: [number, number, number, number][] = [];
  for (let k = 0; k < 30; k++) samples.push([k / 10, 100, k % 10 === 0 ? 1 : 0, k * 100]);
  it("cuts the table into key-frame groups with exact ends", () => {
    const g = gopsOf(samples, { from: 0, to: 3 }, 10);
    expect(g.map((x) => [x.from, x.to, x.count])).toEqual([
      [0, 1, 10],
      [1, 2, 10],
      [2, 2.9 + 0.1, 10],
    ]);
    expect(gopsOf(samples, { from: 1.2, to: 1.8 }, 10).length).toBe(1);
  });
  it("the group under the playhead first, then ahead in the way of travel", () => {
    const g = gopsOf(samples, { from: 0, to: 3 }, 10);
    const dist = (f: number, dir: number) => (t: number) => (t >= f ? (t - f) * (dir < 0 ? 2 : 1) : (f - t) * (dir > 0 ? 2 : 1));
    const made = [false, false, false];
    expect(nextGop(g, made, 1.5, dist(1.5, 1)).i).toBe(1);
    made[1] = true;
    expect(nextGop(g, made, 1.5, dist(1.5, 1)).i).toBe(2); // ahead first when stepping forward
    expect(nextGop(g, made, 1.5, dist(1.5, -1)).i).toBe(0); // behind first when stepping back
    // The playhead jumped: the job turns at once (never carries on from the old spot).
    expect(nextGop(g, [false, false, false], 2.5, dist(2.5, 0)).i).toBe(2);
  });
  it("each whole group is steppable on its own, in the order the job makes them (playhead, behind, ahead)", async () => {
    // Before: a group counted as whole only when the next group's key frame was held too, so after a jump and ,
    // the playhead's own group and the ones ahead never joined the runs (the strip stopped short of the playhead).
    const c = new FrameCache();
    const r = raw(c);
    r.fpsNow = 10;
    r.job = new AbortController();
    r.exact = true;
    r.budget = Infinity;
    const group = async (g: number, n = 10) => {
      for (let k = 0; k < n; k++) await r.put(g + k / 10, bmp());
      c.groupDone(g, g + 1, n);
    };
    await group(5); // the playhead's group (playhead 5.4), alone
    expect(c.spans()).toEqual([{ from: 5, to: 6 }]);
    expect(c.neighbour(5.4, -1)).toBeCloseTo(5.3);
    expect(c.neighbour(5.4, 1)).toBeCloseTo(5.5);
    await group(4); // behind
    await group(6); // ahead
    expect(c.spans()).toEqual([{ from: 4, to: 7 }]);
    expect(c.neighbour(6.9, 1)).toBeNull(); // 7.0 is not held
    expect(c.neighbour(4.0, -1)).toBeNull(); // 3.9 is not held
    // A group missing one frame never joins, whichever neighbour is held.
    for (const k of [0, 1, 2, 3, 4, 5, 6, 8, 9]) await r.put(8 + k / 10, bmp());
    await r.put(9, bmp());
    c.groupDone(8, 9, 10);
    expect(spanAt(c.spans(), 8.5)).toBeNull();
    // The last group of the clip (no next key frame), cut by the end of the part.
    await group(10, 4);
    expect(spanAt(c.spans(), 10.3)).not.toBeNull();
  });
  it("framesIn counts [from, to) exactly: a frame at the end belongs to the next group", () => {
    const p = [0, 0.1, 0.2, 0.30000000000000004, 0.4, 0.5];
    expect(framesIn(p, 0, 0.5)).toBe(5);
    expect(framesIn(p, 0.1, 0.3)).toBe(2);
    expect(framesIn(p, 0.10000001, 0.3)).toBe(2); // float noise at the start still counts that frame
    expect(framesIn(p, 0, 9)).toBe(6);
    expect(framesIn([], 0, 1)).toBe(0);
  });
  it("runs join when groups touch, and are found by time", () => {
    let r = addRun([], { from: 1, to: 2 });
    r = addRun(r, { from: 3, to: 4 });
    r = addRun(r, { from: 2, to: 3 });
    expect(r).toEqual([{ from: 1, to: 4 }]);
    expect(spanAt(r, 3.99)).not.toBeNull();
    expect(spanAt(r, 4)).toBeNull();
  });
});

describe("the wheel: up goes forward", () => {
  it("is the default, and a saved old 'wheel up seeks later: off' does not undo it", () => {
    expect(DEFAULT_PREFS.wheelUpForward).toBe(true);
    expect(loadPrefsFrom({ wheelUpLater: false }).wheelUpForward).toBe(true);
    expect(loadPrefsFrom({ wheelUpForward: false }).wheelUpForward).toBe(false);
  });
});
