/**
 * The viewer's sound effects, on Web Audio: a 10-band equalizer with presets, volume boost
 * above 100 % behind a limiter (no clipping), loudness normalising and a night mode
 * (a compressor), balance, mono and an audio delay.
 *
 * The graph builder works on any BaseAudioContext, so the unit tests render it offline
 * (no sound, no device) and measure the result. Nothing here is created until an
 * effect is switched on: a file plays straight to the device until then.
 *
 * Latency: effects add the graph's own processing (a few ms) and the delay you ask for;
 * nothing is added when everything is off.
 */

export interface AudioFx {
  /** Volume boost as a multiplier on top of the volume slider: 1 = off, up to 3 (300 %). */
  boost: number;
  eqOn: boolean;
  /** Preamp in dB before the bands (lowers headroom when bands are raised). */
  preamp: number;
  /** Ten band gains in dB. */
  bands: number[];
  /** Evens out loudness between files and scenes (gentle compression with make-up gain). */
  normalize: boolean;
  /** Quiet parts louder, loud parts softer: for late evenings (strong compression). */
  night: boolean;
  /** -1 left only, 0 centre, 1 right only. */
  balance: number;
  mono: boolean;
  /** Audio later than the picture, in ms (0 to 5000). */
  delayMs: number;
}

export const EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const EQ_LABELS = ["31", "62", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"];
export const EQ_MIN = -12;
export const EQ_MAX = 12;
export const MAX_BOOST = 3;
export const MAX_DELAY_MS = 5000;

export const FLAT_BANDS = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

export const DEFAULT_FX: AudioFx = {
  boost: 1,
  eqOn: false,
  preamp: 0,
  bands: FLAT_BANDS,
  normalize: false,
  night: false,
  balance: 0,
  mono: false,
  delayMs: 0,
};

/** Equalizer presets (dB per band, 31 Hz to 16 kHz). */
export const EQ_PRESETS: { id: string; label: string; bands: number[]; preamp?: number }[] = [
  { id: "flat", label: "Flat", bands: FLAT_BANDS },
  { id: "bass", label: "Bass boost", bands: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0], preamp: -4 },
  { id: "treble", label: "Treble boost", bands: [0, 0, 0, 0, 0, 1, 2, 4, 5, 6], preamp: -4 },
  { id: "vocal", label: "Voice clarity", bands: [-3, -2, -1, 0, 2, 4, 4, 3, 1, 0], preamp: -3 },
  { id: "loudness", label: "Loudness", bands: [5, 4, 2, 0, -1, -1, 0, 2, 4, 5], preamp: -4 },
  { id: "rock", label: "Rock", bands: [4, 3, 1, -1, -2, -1, 1, 3, 4, 5], preamp: -4 },
  { id: "pop", label: "Pop", bands: [-1, 1, 3, 4, 3, 0, -1, -1, 1, 2], preamp: -3 },
  { id: "electronic", label: "Electronic", bands: [5, 4, 1, 0, -2, 2, 1, 2, 4, 5], preamp: -4 },
  { id: "classical", label: "Classical", bands: [0, 0, 0, 0, 0, 0, -2, -3, -3, -4], preamp: 0 },
  { id: "speech", label: "Speech (cut rumble and hiss)", bands: [-8, -6, -2, 0, 1, 2, 2, 0, -3, -6], preamp: -1 },
];

export const dbToGain = (db: number): number => Math.pow(10, db / 20);
export const clamp = (v: number, lo: number, hi: number): number => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo);

/** Brings any stored or typed values into range. */
export function sanitizeFx(o: Partial<AudioFx> | null | undefined): AudioFx {
  const f = { ...DEFAULT_FX, ...(o ?? {}) };
  const bands = Array.isArray(f.bands) && f.bands.length === 10 ? f.bands.map((b) => clamp(Number(b), EQ_MIN, EQ_MAX)) : FLAT_BANDS;
  return {
    boost: clamp(Number(f.boost), 1, MAX_BOOST),
    eqOn: !!f.eqOn,
    preamp: clamp(Number(f.preamp), -12, 12),
    bands,
    normalize: !!f.normalize,
    night: !!f.night,
    balance: clamp(Number(f.balance), -1, 1),
    mono: !!f.mono,
    delayMs: clamp(Math.round(Number(f.delayMs)), 0, MAX_DELAY_MS),
  };
}

/** Is everything off (so the file can play straight to the device)? */
export function isNeutral(f: AudioFx): boolean {
  return (
    f.boost === 1 &&
    !f.normalize &&
    !f.night &&
    f.balance === 0 &&
    !f.mono &&
    f.delayMs === 0 &&
    (!f.eqOn || (f.preamp === 0 && f.bands.every((b) => b === 0)))
  );
}

/** The band filters for an EQ setting: shelves at the ends, peaking in between. */
export function bandPlan(f: AudioFx): { type: BiquadFilterType; freq: number; gain: number; q: number }[] {
  return EQ_FREQS.map((freq, i) => ({
    type: i === 0 ? "lowshelf" : i === EQ_FREQS.length - 1 ? "highshelf" : "peaking",
    freq,
    gain: f.eqOn ? f.bands[i] : 0,
    q: 1.1,
  }));
}

/** Compressor settings: normalise is gentle, night mode strong, both together follow night. */
export function dynamicsPlan(f: AudioFx): { threshold: number; knee: number; ratio: number; attack: number; release: number; makeup: number } | null {
  if (f.night) return { threshold: -42, knee: 24, ratio: 8, attack: 0.01, release: 0.25, makeup: dbToGain(12) };
  if (f.normalize) return { threshold: -26, knee: 20, ratio: 3, attack: 0.02, release: 0.35, makeup: dbToGain(5) };
  return null;
}

export interface FxGraph {
  /** Sets every node from `fx` (cheap; call on each change). */
  apply: (fx: AudioFx) => void;
  /** Takes the graph apart from the source and the destination. */
  dispose: () => void;
}

/** The soft limiter's transfer curve over -2..2: identity up to the knee (-3 dBFS), then tanh toward full scale. */
export function softLimitCurve(n = 4097, knee = 0.708): Float32Array<ArrayBuffer> {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 4 - 2;
    const a = Math.abs(x);
    c[i] = Math.sign(x) * (a <= knee ? a : knee + (1 - knee) * Math.tanh((a - knee) / (1 - knee)));
  }
  return c;
}

/**
 * Builds the chain `input -> preamp -> bands -> mono -> balance -> dynamics -> boost -> soft limiter -> delay -> dest`.
 * Mono and balance both go through a stereo panner stage, so `input` should be stereo (the browser upmixes).
 */
export function buildFxGraph(ctx: BaseAudioContext, input: AudioNode, dest: AudioNode, fx: AudioFx = DEFAULT_FX): FxGraph {
  const pre = ctx.createGain();
  const bands = EQ_FREQS.map(() => ctx.createBiquadFilter());
  const monoGain = ctx.createGain(); // mono: sums the two channels
  monoGain.channelCount = 1;
  monoGain.channelCountMode = "explicit";
  monoGain.channelInterpretation = "speakers";
  const pan = ctx.createStereoPanner();
  const comp = ctx.createDynamicsCompressor();
  const makeup = ctx.createGain();
  const boost = ctx.createGain();
  // The limiter: a soft clipper (no look-ahead, so no delay and no pumping). Transparent up to -3 dBFS, then a smooth knee that
  // never passes full scale, so a 200 % boost on loud music rounds its peaks instead of clipping the output.
  const preLim = ctx.createGain();
  preLim.gain.value = 1; // 0.5 while the limiter is on (the shaper's input range is -1..1: this makes it cover -2..2
  const limiter = ctx.createWaveShaper();
  limiter.oversample = "none";
  const delay = ctx.createDelay(MAX_DELAY_MS / 1000 + 0.1);

  const softCurve = softLimitCurve();
  const nodes: AudioNode[] = [pre, ...bands, monoGain, pan, comp, makeup, boost, preLim, limiter, delay];
  let prev: AudioNode = input;
  for (const n of nodes) {
    prev.connect(n);
    prev = n;
  }
  prev.connect(dest);

  const apply = (f0: AudioFx) => {
    const f = sanitizeFx(f0);
    const t = ctx.currentTime;
    pre.gain.setValueAtTime(f.eqOn ? dbToGain(f.preamp) : 1, t);
    bandPlan(f).forEach((p, i) => {
      bands[i].type = p.type;
      bands[i].frequency.setValueAtTime(p.freq, t);
      bands[i].Q.setValueAtTime(p.q, t);
      bands[i].gain.setValueAtTime(p.gain, t);
    });
    // Mono: down-mix to one channel and let the stereo panner (at centre) spread it to both sides.
    monoGain.channelCount = f.mono ? 1 : 2;
    pan.pan.setValueAtTime(f.mono ? 0 : f.balance, t);
    const d = dynamicsPlan(f);
    if (d) {
      comp.threshold.setValueAtTime(d.threshold, t);
      comp.knee.setValueAtTime(d.knee, t);
      comp.ratio.setValueAtTime(d.ratio, t);
      comp.attack.setValueAtTime(d.attack, t);
      comp.release.setValueAtTime(d.release, t);
      makeup.gain.setValueAtTime(d.makeup, t);
    } else {
      // Compressor off: threshold at 0 dB and ratio 1 leave the signal alone.
      comp.threshold.setValueAtTime(0, t);
      comp.knee.setValueAtTime(0, t);
      comp.ratio.setValueAtTime(1, t);
      makeup.gain.setValueAtTime(1, t);
    }
    boost.gain.setValueAtTime(f.boost, t);
    // The limiter only works when something can exceed full scale: boost, EQ gain or make-up gain.
    const hot = f.boost > 1 || f.eqOn || !!d;
    limiter.curve = hot ? softCurve : null;
    preLim.gain.setValueAtTime(hot ? 0.5 : 1, t);
    delay.delayTime.setValueAtTime(f.delayMs / 1000, t);
  };
  apply(fx);

  return {
    apply,
    dispose: () => {
      for (const n of [input, ...nodes]) {
        try {
          n.disconnect();
        } catch {
          /* already apart */
        }
      }
    },
  };
}

// ------------------------------------------------------------------ keeping the settings

const KEY = "lastshot.viewer.audiofx";
type Store = Pick<Storage, "getItem" | "setItem">;
const ls = (): Store | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

export function readFx(store: Store | null = ls()): AudioFx {
  try {
    return sanitizeFx(JSON.parse(store?.getItem(KEY) ?? "null"));
  } catch {
    return { ...DEFAULT_FX };
  }
}

export function writeFx(fx: AudioFx, store: Store | null = ls()): void {
  try {
    store?.setItem(KEY, JSON.stringify(sanitizeFx(fx)));
  } catch {
    /* a convenience */
  }
}

/** The preset whose bands match, if any (for showing its name). */
export function presetOf(f: AudioFx): string | null {
  const p = EQ_PRESETS.find((x) => x.bands.every((b, i) => b === f.bands[i]) && (x.preamp ?? 0) === f.preamp);
  return p ? p.id : null;
}
