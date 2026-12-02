import { describe, expect, it } from "vitest";
import { DEFAULT_FX, EQ_FREQS, EQ_PRESETS, MAX_BOOST, MAX_DELAY_MS, bandPlan, dbToGain, dynamicsPlan, isNeutral, presetOf, readFx, sanitizeFx, writeFx } from "./audioFx";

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
