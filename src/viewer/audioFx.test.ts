import { describe, expect, it } from "vitest";
import { DEFAULT_FX, EQ_FREQS, EQ_PRESETS, MAX_BOOST, MAX_DELAY_MS, TAME_HZ, BUTTERWORTH_Q_DB, autoMakeupDb, bandPlan, buildFxGraph, dbToGain, dynamicsPlan, isNeutral, presetOf, readFx, sanitizeFx, tamePlan, writeFx } from "./audioFx";

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

describe("audio effects settings", () => {
  it("start neutral, so a file plays straight to the device until an effect is on", () => {
    expect(isNeutral(DEFAULT_FX)).toBe(true);
    expect(isNeutral({ ...DEFAULT_FX, boost: 1.5 })).toBe(false);
    expect(isNeutral({ ...DEFAULT_FX, mono: true })).toBe(false);
    expect(isNeutral({ ...DEFAULT_FX, delayMs: 40 })).toBe(false);
    // EQ switched on with flat bands changes nothing.
    expect(isNeutral({ ...DEFAULT_FX, eqOn: true })).toBe(true);
    expect(isNeutral({ ...DEFAULT_FX, eqOn: true, bands: [0, 0, 0, 0, 0, 3, 0, 0, 0, 0] })).toBe(false);
  });
  it("keeps stored or typed values inside their ranges", () => {
    const f = sanitizeFx({ boost: 9, delayMs: -50, balance: 4, preamp: 99, bands: [20, -20, 0, 0, 0, 0, 0, 0, 0, 0], eqOn: true });
    expect(f.boost).toBe(MAX_BOOST);
    expect(f.delayMs).toBe(0);
    expect(f.balance).toBe(1);
    expect(f.preamp).toBe(12);
    expect(f.bands[0]).toBe(12);
    expect(f.bands[1]).toBe(-12);
    expect(sanitizeFx({ delayMs: 99999 }).delayMs).toBe(MAX_DELAY_MS);
    expect(sanitizeFx({ bands: [1, 2, 3] }).bands).toHaveLength(10);
    expect(sanitizeFx(null)).toEqual(DEFAULT_FX);
    expect(sanitizeFx({ boost: NaN }).boost).toBe(1);
  });
  it("ten bands: shelves at the ends, peaking between, gains only when the equalizer is on", () => {
    const f = { ...DEFAULT_FX, bands: [3, 0, 0, 0, 0, 0, 0, 0, 0, -3] };
    const off = bandPlan({ ...f, eqOn: false });
    const on = bandPlan({ ...f, eqOn: true });
    expect(on.map((b) => b.freq)).toEqual(EQ_FREQS);
    expect(on[0].type).toBe("lowshelf");
    expect(on[9].type).toBe("highshelf");
    expect(on[4].type).toBe("peaking");
    expect(off.every((b) => b.gain === 0)).toBe(true);
    expect(on[0].gain).toBe(3);
    expect(on[9].gain).toBe(-3);
  });
  it("night mode compresses harder than normalise, and neither is on by default", () => {
    expect(dynamicsPlan(DEFAULT_FX)).toBeNull();
    const n = dynamicsPlan({ ...DEFAULT_FX, normalize: true })!;
    const night = dynamicsPlan({ ...DEFAULT_FX, night: true })!;
    expect(night.ratio).toBeGreaterThan(n.ratio);
    expect(night.threshold).toBeLessThan(n.threshold);
    expect(dynamicsPlan({ ...DEFAULT_FX, normalize: true, night: true })).toEqual(night);
  });
  it("presets are ten bands inside the range and findable by their values", () => {
    for (const p of EQ_PRESETS) {
      expect(p.bands).toHaveLength(10);
      expect(Math.max(...p.bands)).toBeLessThanOrEqual(12);
      expect(Math.min(...p.bands)).toBeGreaterThanOrEqual(-12);
    }
    const bass = EQ_PRESETS.find((p) => p.id === "bass")!;
    expect(presetOf({ ...DEFAULT_FX, eqOn: true, bands: bass.bands, preamp: bass.preamp ?? 0 })).toBe("bass");
    expect(presetOf({ ...DEFAULT_FX, bands: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0] })).toBeNull();
  });
  it("dB to gain", () => {
    expect(dbToGain(0)).toBe(1);
    expect(dbToGain(6)).toBeCloseTo(1.995, 2);
    expect(dbToGain(-20)).toBeCloseTo(0.1, 3);
  });
  it("stores and reads back the settings", () => {
    const s = mem();
    expect(readFx(s)).toEqual(DEFAULT_FX);
    writeFx({ ...DEFAULT_FX, boost: 2, mono: true }, s);
    expect(readFx(s)).toMatchObject({ boost: 2, mono: true, night: false });
  });
});

import { softLimitCurve } from "./audioFx";
describe("soft limiter curve", () => {
  const c = softLimitCurve();
  const at = (x: number) => c[Math.round(((x + 2) / 4) * (c.length - 1))];
  it("is transparent below the knee and never passes full scale", () => {
    expect(at(0.5)).toBeCloseTo(0.5, 3);
    expect(at(-0.7)).toBeCloseTo(-0.7, 3);
    expect(at(2)).toBeLessThanOrEqual(1);
    expect(at(1.2)).toBeGreaterThan(at(0.9));
    expect(at(-1.5)).toBeCloseTo(-at(1.5), 6);
  });
});

import { LIMIT_DB, VOLUME_MAXES, deleteMyPreset, isHot, limiterPlan, readMyPresets, saveMyPreset, volumeCurve } from "./audioFx";
import { fromNorm, toNorm } from "../lib/valueControl";
describe("volume past 200 % and the limiter", () => {
  it("boosts up to 800 % and the volume control keeps 100 % in the middle at every loudest", () => {
    expect(MAX_BOOST).toBe(8);
    expect(sanitizeFx({ boost: 12 }).boost).toBe(8);
    for (const m of VOLUME_MAXES) expect(toNorm(100, 0, m, volumeCurve(m))).toBeCloseTo(0.5, 6);
    // Each doubling is the same distance on the 800 % control (a loudness curve, not a straight line).
    const c = volumeCurve(800);
    const d1 = toNorm(200, 0, 800, c) - toNorm(100, 0, 800, c);
    const d2 = toNorm(400, 0, 800, c) - toNorm(200, 0, 800, c);
    expect(Math.abs(d1 - d2)).toBeLessThan(0.05);
    expect(fromNorm(1, 0, 800, c)).toBe(800);
    expect(volumeCurve(200)).toBe(1);
  });
  it("limits in dB only while something is hot (no added delay otherwise)", () => {
    expect(limiterPlan(DEFAULT_FX)).toBeNull();
    expect(isHot({ ...DEFAULT_FX, eqOn: true, bands: [-6, -6, -4, -2, 0, 0, 0, 0, 0, 0] })).toBe(false);
    const l = limiterPlan({ ...DEFAULT_FX, boost: 4 });
    expect(l).not.toBeNull();
    expect(l!.threshold).toBeLessThanOrEqual(LIMIT_DB);
    expect(l!.ratio).toBeGreaterThanOrEqual(20);
    expect(l!.attack).toBeLessThanOrEqual(0.002);
  });
});

describe("equalizer presets", () => {
  it("has footsteps presets that cut the boom and lift the steps", () => {
    const f = EQ_PRESETS.find((p) => p.id === "footsteps")!;
    expect(f.bands[0]).toBeLessThan(0);
    expect(f.bands[7]).toBeGreaterThan(3); // 4 kHz
    expect(EQ_PRESETS.find((p) => p.id === "footsteps-voice")).toBeTruthy();
    expect(EQ_PRESETS.find((p) => p.id === "less-boom")!.bands.slice(4).every((b) => b === 0)).toBe(true);
  });
  it("keeps your own presets by name, replaces the same name and deletes", () => {
    const s = mem();
    expect(readMyPresets(s)).toEqual([]);
    const fx = { ...DEFAULT_FX, eqOn: true, bands: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], preamp: -3 };
    let list = saveMyPreset("  Valorant  ", fx, s);
    expect(list.map((x) => x.label)).toEqual(["Valorant"]);
    expect(presetOf(fx, list)).toBe("mine:Valorant");
    list = saveMyPreset("valorant", { ...fx, bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 1] }, s);
    expect(list.length).toBe(1);
    expect(list[0].bands[9]).toBe(1);
    expect(deleteMyPreset(list[0].id, s)).toEqual([]);
    expect(saveMyPreset("   ", fx, s)).toEqual([]);
  });
});

describe("tame boom (badly mixed bass)", () => {
  // A stand-in audio context that only records the wiring, so the route can be read without a device.
  const fakeCtx = () => {
    let n = 0;
    const param = () => ({ value: 0, setValueAtTime(v: number) { this.value = v; } });
    const node = (kind: string, extra: Record<string, unknown> = {}) => {
      const me = {
        kind,
        id: n++,
        outs: [] as unknown[],
        channelCount: 2,
        channelCountMode: "max",
        channelInterpretation: "speakers",
        connect(o: { outs: unknown[] }) {
          me.outs.push(o);
          return o;
        },
        disconnect() {
          me.outs = [];
        },
        ...extra,
      };
      return me;
    };
    return {
      currentTime: 0,
      createGain: () => node("gain", { gain: param() }),
      createBiquadFilter: () => node("biquad", { type: "peaking", frequency: param(), Q: param(), gain: param() }),
      createStereoPanner: () => node("pan", { pan: param() }),
      createDynamicsCompressor: () => node("comp", { threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(), reduction: -5 }),
      createWaveShaper: () => node("shaper", { curve: null, oversample: "none" }),
      createDelay: () => node("delay", { delayTime: param() }),
    };
  };
  type N = { kind: string; outs: N[]; type?: string; frequency?: { value: number } };
  const reach = (from: N) => {
    const seen = new Set<N>();
    const walk = (x: N) => {
      if (seen.has(x)) return;
      seen.add(x);
      x.outs.forEach(walk);
    };
    walk(from);
    return [...seen];
  };

  it("is off by default, kept when stored, and counts as an effect", () => {
    expect(DEFAULT_FX.tame).toBe(false);
    expect(sanitizeFx({ tame: true }).tame).toBe(true);
    expect(isNeutral({ ...DEFAULT_FX, tame: true })).toBe(false);
    expect(tamePlan(DEFAULT_FX)).toBeNull();
    expect(tamePlan({ ...DEFAULT_FX, tame: true })?.threshold).toBeLessThan(-12);
    // The browser compressor adds its own makeup gain (measured in Edge: +12 dB at -24 / 6:1); Tame boom takes it back off.
    expect(autoMakeupDb(-24, 0, 6)).toBeCloseTo(12, 5);
  });

  it("knows the makeup gain every browser compressor adds (the spec curve, matched to Edge measurements)", () => {
    // Measured in Edge with OfflineAudioContext, a 1 kHz tone under the threshold.
    expect(autoMakeupDb(-42, 24, 8)).toBeCloseTo(14.93, 1);
    expect(autoMakeupDb(-26, 20, 3)).toBeCloseTo(5.74, 1);
    expect(autoMakeupDb(-2, 0, 20)).toBeCloseTo(1.14, 1);
    expect(autoMakeupDb(-3, 0, 20)).toBeCloseTo(1.71, 1);
  });

  it("splits at the crossover only while on, and reads how far the bass is held down", () => {
    const ctx = fakeCtx();
    const input = ctx.createGain() as unknown as N;
    const dest = ctx.createGain() as unknown as N;
    const g = buildFxGraph(ctx as unknown as BaseAudioContext, input as unknown as AudioNode, dest as unknown as AudioNode, { ...DEFAULT_FX, boost: 2 });
    const lows = () => reach(input).filter((x) => x.type === "lowpass" && x.frequency?.value === TAME_HZ);
    expect(lows()).toHaveLength(0);
    expect(reach(input)).toContain(dest);
    expect(g.tamed()).toBe(0);
    g.apply({ ...DEFAULT_FX, boost: 2, tame: true });
    expect(lows()).toHaveLength(2);
    expect(reach(input).filter((x) => x.type === "highpass")).toHaveLength(2);
    expect(reach(input)).toContain(dest);
    // A fresh compressor reads a false reduction at first: nothing is reported for 0.8 s.
    expect(g.tamed()).toBe(0);
    ctx.currentTime = 1;
    expect(g.tamed()).toBe(-5);
    g.apply({ ...DEFAULT_FX, boost: 2 });
    expect(lows()).toHaveLength(0);
    expect(reach(input)).toContain(dest);
    expect(g.tamed()).toBe(0);
  });

  it("the two bands add back flat (Linkwitz-Riley), so nothing changes while the bass is quiet", () => {
    // The browser's biquads (Audio EQ Cookbook) at 48 kHz, two in a row each side, summed: |H| stays 1 at every frequency.
    const fs = 48000;
    const coef = (hp: boolean) => {
      const w0 = (2 * Math.PI * TAME_HZ) / fs;
      const al = Math.sin(w0) / (2 * Math.pow(10, BUTTERWORTH_Q_DB / 20)); // the node takes Q in dB
      const c = Math.cos(w0);
      const b = hp ? [(1 + c) / 2, -(1 + c), (1 + c) / 2] : [(1 - c) / 2, 1 - c, (1 - c) / 2];
      return { b, a: [1 + al, -2 * c, 1 - al] };
    };
    const at = ({ b, a }: { b: number[]; a: number[] }, w: number): [number, number] => {
      const z = (k: number, xs: number[]) => xs.reduce<[number, number]>((s, v, i) => [s[0] + v * Math.cos(-w * i * k), s[1] + v * Math.sin(-w * i * k)], [0, 0]);
      const [nr, ni] = z(1, b);
      const [dr, di] = z(1, a);
      const d = dr * dr + di * di;
      return [(nr * dr + ni * di) / d, (ni * dr - nr * di) / d];
    };
    const mul = (x: [number, number], y: [number, number]): [number, number] => [x[0] * y[0] - x[1] * y[1], x[0] * y[1] + x[1] * y[0]];
    for (const f of [20, 60, 100, 150, 200, 400, 1000, 4000, 12000]) {
      const w = (2 * Math.PI * f) / fs;
      const l = at(coef(false), w);
      const h = at(coef(true), w);
      const lo = mul(l, l);
      const hi = mul(h, h);
      const mag = Math.hypot(lo[0] + hi[0], lo[1] + hi[1]);
      expect(Math.abs(20 * Math.log10(mag))).toBeLessThan(0.05);
    }
  });
});
