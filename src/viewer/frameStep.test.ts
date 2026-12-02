import { afterEach, describe, expect, it, vi } from "vitest";
import { FrameStepper, holdStep } from "./frameStep";
import { stepTime } from "./math";
import { frameIndexAt } from "./frameCache";

const FPS = 60;
const DUR = 10;

/** A fake video with a slow seek (one at a time, newest wins) and a pre-render holding frames lo..hi. */
function rig(lo: number, hi: number, lag: number) {
  let heldT: number | null = null;
  let presented = 0; // the frame the video shows (index)
  let cur = 0; // the video's clock (index of the last landed target)
  let flight: { to: number; left: number } | null = null;
  let want: number | null = null;
  const idx = (t: number) => Math.floor(t * FPS + 1e-4);
  const st: FrameStepper = new FrameStepper({
    fps: () => FPS,
    duration: () => DUR,
    videoTime: () => cur / FPS + 0.5 / FPS,
    neighbour: (t, n) => {
      const j = idx(t) + n;
      return j >= lo && j <= hi ? j / FPS : null;
    },
    has: (t) => idx(t) >= lo && idx(t) <= hi,
    seek: (t) => {
      want = t;
      if (!flight) {
        flight = { to: want, left: lag };
        want = null;
      }
    },
    idle: () => !flight && want === null,
    hold: (t) => (heldT = t),
    held: () => heldT,
    fallback: (t, n) => stepTime(t, n, FPS, DUR),
  });
  /** One tick of time: the seek in flight progresses. */
  const tick = () => {
    if (!flight) return;
    if (--flight.left > 0) return;
    presented = idx(flight.to);
    cur = presented;
    flight = null;
    if (heldT === null) st.landed();
    if (want !== null) {
      flight = { to: want, left: lag };
      want = null;
    }
  };
  /** The frame index on screen right now (what Viewer.draw would paint). */
  const onScreen = () => {
    const p = st.picture();
    return p !== null ? idx(p) : presented;
  };
  return { st, heldNow: () => heldT, hold: (t: number | null) => (heldT = t), seekBar: (t: number) => { st.reset(true); const prev = heldT; heldT = t >= lo / FPS && t <= hi / FPS ? t : null; if (heldT !== null) st.reset(); else if (prev !== null) st.handover(prev, !!flight); want = t; if (!flight) { flight = { to: want, left: lag }; want = null; } }, tick, onScreen, setStart: (i: number) => ((presented = cur = i), (st.at = null)) };
}

describe("held frame step", () => {
  it("held . never shows a frame from behind, across the pre-render window edge", () => {
    const r = rig(100, 130, 4);
    r.setStart(110);
    const seen: number[] = [];
    for (let k = 0; k < 120; k++) {
      r.st.step(1, k > 0);
      seen.push(r.onScreen());
      r.tick();
      seen.push(r.onScreen());
    }
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]);
    expect(seen[seen.length - 1]).toBeGreaterThan(130); // it crossed the edge
  });
  it("held , never shows a later frame, across the window edge and a cold start", () => {
    for (const [lo, hi] of [
      [100, 130],
      [500, 400], // nothing pre-rendered
    ]) {
      const r = rig(lo, hi, 5);
      r.setStart(120);
      const seen: number[] = [];
      for (let k = 0; k < 90; k++) {
        r.st.step(-1, k > 0);
        seen.push(r.onScreen());
        r.tick();
        seen.push(r.onScreen());
      }
      for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeLessThanOrEqual(seen[i - 1]);
    }
  });
  it("fast taps (not repeats) across the window edge, forward and back, never show a wrong-side frame", () => {
    for (const dir of [1, -1]) {
      const r = rig(100, 130, 6);
      r.setStart(dir > 0 ? 125 : 105);
      const seen: number[] = [];
      for (let k = 0; k < 80; k++) {
        r.st.step(dir, false);
        seen.push(r.onScreen());
        r.tick();
        seen.push(r.onScreen());
      }
      for (let i = 1; i < seen.length; i++) expect((seen[i] - seen[i - 1]) * dir).toBeGreaterThanOrEqual(0);
    }
  });
  it("a tap is exactly one frame, three on and three back return", () => {
    const r = rig(500, 400, 3);
    r.setStart(200);
    for (const n of [1, 1, 1, -1, -1, -1]) {
      r.st.step(n, false);
      for (let k = 0; k < 4; k++) r.tick();
    }
    expect(r.onScreen()).toBe(200);
    r.st.step(1, false);
    for (let k = 0; k < 4; k++) r.tick();
    expect(r.onScreen()).toBe(201);
  });
  it("changing direction while holding shows no frame of the old direction afterwards", () => {
    const r = rig(100, 130, 4);
    r.setStart(115);
    for (let k = 0; k < 6; k++) {
      r.st.step(1, k > 0);
      r.tick();
    }
    const turn = r.onScreen();
    let prev = turn;
    for (let k = 0; k < 30; k++) {
      r.st.step(-1, true);
      r.tick();
      const now = r.onScreen();
      expect(now).toBeLessThanOrEqual(Math.max(prev, turn));
      prev = now;
    }
    expect(prev).toBeLessThan(turn);
  });
  it("stops at the last and the first frame, no wrap", () => {
    const r = rig(500, 400, 2);
    r.setStart(DUR * FPS - 3);
    for (let k = 0; k < 20; k++) {
      r.st.step(1, false);
      for (let j = 0; j < 3; j++) r.tick();
    }
    expect(r.onScreen()).toBe(DUR * FPS - 1);
    r.setStart(2);
    for (let k = 0; k < 20; k++) {
      r.st.step(-1, false);
      for (let j = 0; j < 3; j++) r.tick();
    }
    expect(r.onScreen()).toBe(0);
  });
  it("repeats wait for the seek in flight (a lower rate, no skipped frames); taps queue", () => {
    const r = rig(500, 400, 6);
    r.setStart(200);
    expect(r.st.step(1, false)).not.toBeNull();
    expect(r.st.step(1, true)).toBeNull();
    expect(r.st.step(1, true)).toBeNull();
    for (let k = 0; k < 6; k++) r.tick();
    expect(r.onScreen()).toBe(201);
  });
  it("a slow seek-bar drag across the window edge never shows a frame from behind the pointer's direction", () => {
    for (const dir of [1, -1]) {
      const r = rig(100, 130, 5);
      let at = dir > 0 ? 115 : 115;
      r.setStart(at);
      const seen: number[] = [];
      for (let k = 0; k < 120; k++) {
        at += dir;
        r.seekBar((at + 0.5) / FPS);
        seen.push(r.onScreen());
        r.tick();
        seen.push(r.onScreen());
      }
      for (let i = 1; i < seen.length; i++) expect((seen[i] - seen[i - 1]) * dir).toBeGreaterThanOrEqual(0);
    }
  });
  it("with the file's real frame times (VFR), ten taps land on the tenth real frame", () => {
    // 29.97-ish with jitter and a dropped-frame gap: a fixed fps would drift off these.
    const pts: number[] = [];
    let t = 0;
    for (let i = 0; i < 300; i++) {
      pts.push(t);
      t += i % 37 === 0 ? 0.05 : 0.0334;
    }
    let landed = 0;
    let pos = pts[100] + 0.3 / 30;
    const st = new FrameStepper({
      fps: () => 30,
      duration: () => t,
      videoTime: () => pos,
      neighbour: () => null,
      has: () => false,
      seek: (x) => (pos = x),
      idle: () => true,
      hold: () => undefined,
      held: () => null,
      fallback: (x, n) => pts[Math.max(0, Math.min(pts.length - 1, frameIndexAt(pts, x) + n))] + 0.01,
    });
    for (let i = 0; i < 10; i++) st.step(1, false);
    landed = frameIndexAt(pts, pos);
    expect(landed).toBe(110);
  });
});

describe("held step button", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  function setup() {
    vi.useFakeTimers();
    const win = Object.assign(new EventTarget(), {
      setTimeout: (f: () => void, ms: number) => setTimeout(f, ms),
      clearTimeout: (id: number) => clearTimeout(id),
      setInterval: (f: () => void, ms: number) => setInterval(f, ms),
      clearInterval: (id: number) => clearInterval(id),
    });
    const doc = new EventTarget();
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    let runs = 0;
    const h = holdStep(() => runs++);
    h.onPointerDown({ button: 0, stopPropagation: () => {} });
    return { win, doc, h, count: () => runs };
  }
  it("repeats while held and stops on pointer up", () => {
    const s = setup();
    vi.advanceTimersByTime(350 + 33 * 5);
    expect(s.count()).toBeGreaterThan(3);
    s.h.onPointerUp();
    const n = s.count();
    vi.advanceTimersByTime(1000);
    expect(s.count()).toBe(n);
  });
  for (const lost of ["blur", "pointerup outside", "hidden tab"] as const) {
    it(`stops when the pointer up is lost (${lost})`, () => {
      const s = setup();
      vi.advanceTimersByTime(400);
      if (lost === "blur") s.win.dispatchEvent(new Event("blur"));
      else if (lost === "pointerup outside") s.win.dispatchEvent(new Event("pointerup"));
      else s.doc.dispatchEvent(new Event("visibilitychange"));
      const n = s.count();
      vi.advanceTimersByTime(2000);
      expect(s.count()).toBe(n);
    });
  }
});
