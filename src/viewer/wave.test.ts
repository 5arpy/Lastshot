import { afterEach, describe, expect, it, vi } from "vitest";
import { LOUD_PREROLL, barHeight, shapeOf, firstUnread, forgetWave, level, loadWave, streamWave, loudFrom, nextLoud, waveBars, waveColumns, waveNow, type Wave } from "./wave";

const w = (data: number[], rate = 10): Wave => ({ rate, data });

describe("the seek bar's sound wave", () => {
  it("the body is the loudness, the outline the loudest peak; the file's loudest part reaches the top", () => {
    const x: Wave = { rate: 10, data: [0, 255, 0, 0, 8, 8, 0, 0, 0, 0], rms: [0, 200, 0, 0, 4, 4, 0, 0, 0, 0] };
    const { body, peak } = waveBars(x, 0, 1, 5);
    expect(body.length).toBe(5);
    expect(peak[0]).toBe(1);
    expect(body[0]).toBeLessThanOrEqual(peak[0]);
    expect(body[1]).toBe(0); // silence stays flat
    expect(peak[2]).toBeGreaterThan(0); // a quiet sound still shows a sliver
    expect(peak[2]).toBeLessThan(0.2);
    expect(waveColumns(x, 0, 1, 5)).toEqual(body);
    expect(level(0)).toBe(0);
    expect(level(1)).toBe(1);
  });

  it("loud mastered audio is not a block: quiet parts look quiet, and the body stays under the outline", () => {
    // Game/music: peaks near full scale everywhere, loudness mostly 20 with loud stretches at 120.
    const peaks = Array.from({ length: 1000 }, (_, i) => 235 + ((i * 7) % 20));
    const rms = Array.from({ length: 1000 }, (_, i) => (Math.floor(i / 100) % 5 === 4 ? 120 : 20) + ((i * 13) % 10));
    const { body, peak } = waveBars({ rate: 100, data: peaks, rms }, 0, 10, 100);
    expect([...body].filter((c) => c > 0.9).length).toBeLessThan(25);
    expect([...body].filter((c) => c < 0.35).length).toBeGreaterThan(60);
    for (let i = 0; i < 100; i++) expect(body[i]).toBeLessThanOrEqual(peak[i]);
  });

  it("old waves without loudness still draw (the body is estimated from the peaks)", () => {
    const data = Array.from({ length: 200 }, (_, i) => 40 + (i % 100) * 2);
    const { body, peak } = waveBars(w(data, 20), 0, 10, 50);
    expect(Math.max(...body)).toBeGreaterThan(0.3);
    expect(Math.max(...peak)).toBe(1);
    expect([...body].every((c, i) => c <= peak[i])).toBe(true);
  });

  it("a track's volume scales the bars, and the same file always shapes the same", () => {
    const data = Array.from({ length: 200 }, (_, i) => 60 + (i % 100));
    const s = shapeOf(data);
    expect(barHeight(80, s, 0.25)).toBeLessThan(barHeight(80, s, 1));
    expect(shapeOf(data)).toBe(s);
    expect(barHeight(0, s)).toBe(0);
  });

  it("more columns than buckets repeat a bucket instead of leaving holes", () => {
    const cols = waveColumns(w([255, 255], 1), 0, 2, 8);
    expect([...cols].every((c) => c > 0.9)).toBe(true);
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

  it("a wave that is still being read draws an empty lane for the parts not here yet, and keeps its scale", () => {
    const have = new Uint8Array(100);
    const data = new Uint8Array(100);
    have.fill(1, 0, 30);
    data.fill(100, 0, 30);
    const part: Wave = { rate: 10, data, rms: data, have, shape: { ref: 100, refRms: 100 } };
    const { body, pending } = waveBars(part, 0, 10, 10);
    expect([...pending]).toEqual([0, 0, 0, 1, 1, 1, 1, 1, 1, 1]);
    expect(body[0]).toBeGreaterThan(0.9);
    expect(body[5]).toBe(0);
    // The whole thing has no pending columns.
    const full = waveBars({ rate: 10, data: Array.from(data) }, 0, 10, 10);
    expect([...full.pending].every((c) => c === 0)).toBe(true);
  });
});

describe("reading ahead", () => {
  it("finds the first unread bucket either way, and none in a whole wave", () => {
    const have = new Uint8Array(10);
    have.fill(1, 0, 4);
    have.fill(1, 7, 10);
    const w: Wave = { rate: 1, data: new Uint8Array(10), have };
    expect(firstUnread(w, 0, 1)).toBe(4);
    expect(firstUnread(w, 7, 1)).toBeNull();
    expect(firstUnread(w, 9, -1)).toBe(6);
    expect(firstUnread(w, 3, -1)).toBeNull();
    expect(firstUnread({ rate: 1, data: [1, 2] }, 0)).toBeNull();
  });
});

describe("the wave stream", () => {
  const w0 = (globalThis as { window?: unknown }).window;
  afterEach(() => {
    (globalThis as { window?: unknown }).window = w0;
    delete (globalThis as { __TAURI__?: unknown }).__TAURI__;
    vi.useRealTimers();
    forgetWave();
  });

  it("starts as an empty lane, fills as parts arrive, never shrinks the scale, and ends with the whole wave", async () => {
    vi.useFakeTimers();
    let send: (m: unknown) => void = () => undefined;
    let finish: () => void = () => undefined;
    const g = globalThis as unknown as { window: unknown };
    g.window = Object.assign(globalThis, {
      __TAURI__: {
        core: {
          Channel: class {
            set onmessage(f: (m: unknown) => void) {
              send = f;
            }
          },
          invoke: () => new Promise<void>((r) => (finish = r)),
        },
      },
    });
    const seen: Wave[] = [];
    const p = streamWave("C:/x.mp4", { ticket: 1, background: true, onSnapshot: (x) => seen.push(x) });
    send({ kind: "start", rate: 10, total: 6 });
    expect(seen.length).toBe(1);
    expect(seen[0].have && [...seen[0].have].every((v) => v === 0)).toBe(true);
    send({ kind: "part", at: 0, data: [200, 200], rms: [100, 100] });
    send({ kind: "part", at: 2, data: [250, 250], rms: [120, 120] });
    vi.advanceTimersByTime(200);
    expect(seen.length).toBe(2); // two parts in one tick: one snapshot
    expect([...seen[1].have!]).toEqual([1, 1, 1, 1, 0, 0]);
    const ref1 = seen[1].shape!.ref;
    send({ kind: "part", at: 4, data: [10, 10], rms: [5, 5] });
    vi.advanceTimersByTime(200);
    expect(seen[2].shape!.ref).toBeGreaterThanOrEqual(ref1);
    expect(seen[2].progress).toBeCloseTo(1);
    send({ kind: "done", cached: false });
    finish();
    const full = await p;
    expect(full).not.toBe("none");
    if (full !== "none") {
      expect(full.have).toBeUndefined();
      // The scale of the last picture is the one the read ended on: nothing jumps at the end.
      expect(full.shape!.ref).toBeGreaterThanOrEqual(seen[2].shape!.ref);
      expect(Array.from(full.data)).toEqual([200, 200, 250, 250, 10, 10]);
    }
  });

  it("a silent file resolves none", async () => {
    let send: (m: unknown) => void = () => undefined;
    (globalThis as unknown as { window: unknown }).window = Object.assign(globalThis, {
      __TAURI__: {
        core: {
          Channel: class {
            set onmessage(f: (m: unknown) => void) {
              send = f;
            }
          },
          invoke: () => Promise.resolve(),
        },
      },
    });
    const p = streamWave("C:/s.mp4", { ticket: 2, background: true });
    send({ kind: "silent" });
    expect(await p).toBe("none");
  });
});
