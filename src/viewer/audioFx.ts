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
  /** Volume boost as a multiplier on top of the volume slider: 1 = off, up to 8 (800 %), behind the limiter. */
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
  /**
   * Tame boom: the sound below about 150 Hz gets its own compressor, so badly mixed bass and explosions stop
   * distorting and drowning everything else, while the rest plays untouched. It only works when the low end is loud.
   */
  tame: boolean;
}

export const EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const EQ_LABELS = ["31", "62", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"];
export const EQ_MIN = -12;
export const EQ_MAX = 12;
export const MAX_BOOST = 8;
/** The loudest the volume control goes, a choice in the Sound tab (100 % sits in the middle of the travel at each). */
export const VOLUME_MAXES = [200, 400, 800] as const;
/** The volume control's travel: 100 % in the middle, each doubling the same distance further (a loudness curve). */
export const volumeCurve = (max: number): number => Math.max(1, Math.log2(Math.max(100, max) / 100));
/** The limiter's ceiling: peaks never pass this (dBFS), whatever the boost and the bands add. */
export const LIMIT_DB = -1;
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
  tame: false,
};

/** Equalizer presets (dB per band, 31 Hz to 16 kHz). */
export const EQ_PRESETS: { id: string; label: string; bands: number[]; preamp?: number }[] = [
  { id: "flat", label: "Flat", bands: FLAT_BANDS },
  // Games first: steps and reloads live around 2-5 kHz, explosions and engines below 250 Hz.
  { id: "footsteps", label: "Footsteps", bands: [-6, -5, -3, -1, 0, 1, 4, 6, 3, 0], preamp: -6 },
  { id: "footsteps-voice", label: "Footsteps + voice", bands: [-5, -4, -2, 0, 1, 3, 4, 5, 2, 0], preamp: -5 },
  { id: "less-boom", label: "Less boom", bands: [-6, -6, -4, -2, 0, 0, 0, 0, 0, 0] },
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
    tame: !!f.tame,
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
    !f.tame &&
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

/** Whether anything can push the sound past full scale (boost, raised bands, make-up gain): then the limiter works. */
export function isHot(f: AudioFx): boolean {
  return f.boost > 1 || (f.eqOn && (f.preamp > 0 || f.bands.some((b) => b > 0))) || f.night || f.normalize;
}

/**
 * The limiter: a fast compressor at the ceiling (ratio 20, 1 ms attack) holds the level in dB,
 * and the soft clipper after it only rounds what slips through in its first millisecond.
 * It is in the route only while something is hot (its look-ahead adds about 6 ms).
 */
export function limiterPlan(f: AudioFx): { threshold: number; knee: number; ratio: number; attack: number; release: number } | null {
  return isHot(f) ? { threshold: LIMIT_DB - 1, knee: 0, ratio: 20, attack: 0.001, release: 0.12 } : null;
}

/** Compressor settings: normalise is gentle, night mode strong, both together follow night. */
export function dynamicsPlan(f: AudioFx): { threshold: number; knee: number; ratio: number; attack: number; release: number; makeup: number } | null {
  if (f.night) return { threshold: -42, knee: 24, ratio: 8, attack: 0.01, release: 0.25, makeup: dbToGain(12) };
  if (f.normalize) return { threshold: -26, knee: 20, ratio: 3, attack: 0.02, release: 0.35, makeup: dbToGain(5) };
  return null;
}

/** Where Tame boom splits the sound: below this the low band is compressed on its own. */
export const TAME_HZ = 150;
/**
 * Tame boom's low-band compressor: it does nothing until the bass passes -24 dBFS, then holds it down
 * (ratio 6) quickly enough to catch a kick or an explosion, and lets go in a fifth of a second.
 */
export function tamePlan(f: AudioFx): { threshold: number; knee: number; ratio: number; attack: number; release: number } | null {
  return f.tame ? { threshold: -24, knee: 0, ratio: 6, attack: 0.004, release: 0.2 } : null;
}
/**
 * The gain a Web Audio compressor adds on its own, in dB. The spec's DynamicsCompressor always applies a makeup gain:
 * the compression curve's loss at full scale, to the power 0.6 (its knee is an exponential whose k is searched so its
 * slope meets 1/ratio). Measured in Edge, 1 kHz under the threshold: -24/0/6:1 +12.00, -42/24/8:1 +14.93,
 * -26/20/3:1 +5.74, -2/0/20:1 +1.14. Every compressor here takes it back off, so its gain is only what this file says.
 */
export function autoMakeupDb(threshold: number, knee: number, ratio: number): number {
  const lin = (d: number) => Math.pow(10, d / 20);
  const dB = (x: number) => 20 * Math.log10(x);
  const lt = lin(threshold);
  const kneeDb = threshold + knee;
  const kl = lin(kneeDb);
  const slope = 1 / ratio;
  const kneeCurve = (x: number, k: number) => (x < lt ? x : lt + (1 - Math.exp(-k * (x - lt))) / k);
  const slopeAt = (x: number, k: number) => {
    const x2 = x * 1.001;
    return (dB(kneeCurve(x2, k)) - dB(kneeCurve(x, k))) / (dB(x2) - dB(x));
  };
  let k = 5;
  if (knee > 0) {
    let lo = 0.1;
    let hi = 10000;
    for (let i = 0; i < 15; i++) {
      if (slopeAt(kl, k) < slope) hi = k;
      else lo = k;
      k = Math.sqrt(lo * hi);
    }
  }
  const yKneeDb = dB(kneeCurve(kl, k));
  const full = 1 >= kl ? yKneeDb + slope * (0 - kneeDb) : dB(kneeCurve(1, k));
  return -full * 0.6;
}
/**
 * A Butterworth stage's Q (1/sqrt 2) as Web Audio wants it: its lowpass and highpass take Q in dB (measured: 0.7071 there
 * peaks the band by 1.5-3 dB), so the crossover sets -3.01.
 */
export const BUTTERWORTH_Q_DB = 20 * Math.log10(Math.SQRT1_2);
/** The compressor's look-ahead (measured in Edge: 6 ms); the high band waits as long so the two bands meet in time. */
export const COMP_LOOKAHEAD_S = 0.006;

export interface FxGraph {
  /** Sets every node from `fx` (cheap; call on each change). */
  apply: (fx: AudioFx) => void;
  /** How much Tame boom holds the bass down right now, in dB (0 when off or when nothing is loud). */
  tamed: () => number;
  /** Takes the graph apart from the source and the destination. */
  dispose: () => void;
}

/**
 * The soft limiter's transfer curve over -2..2: identity up to the knee (-3 dBFS), then tanh toward the ceiling,
 * which nothing passes (the limiter's -1 dBFS by default in the graph).
 */
export function softLimitCurve(n = 4097, knee = 0.708, ceil = 1): Float32Array<ArrayBuffer> {
  const c = new Float32Array(n);
  const room = Math.max(1e-6, ceil - knee);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 4 - 2;
    const a = Math.abs(x);
    c[i] = Math.sign(x) * (a <= knee ? a : knee + room * Math.tanh((a - knee) / room));
  }
  return c;
}

/**
 * Builds the chain `input -> preamp -> bands -> mono -> balance -> [dynamics] -> boost -> [limiter] -> soft clipper -> delay -> dest`.
 * The bracketed stages are in the route only while they work (each compressor looks ahead about 6 ms).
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
  const lim = ctx.createDynamicsCompressor();
  const limBack = ctx.createGain(); // takes the limiter compressor's own makeup gain back off
  // The limiter: a soft clipper (no look-ahead, so no delay and no pumping). Transparent up to -3 dBFS, then a smooth knee that
  // never passes full scale, so a 200 % boost on loud music rounds its peaks instead of clipping the output.
  const preLim = ctx.createGain();
  preLim.gain.value = 1; // 0.5 while the limiter is on (the shaper's input range is -1..1: this makes it cover -2..2
  const limiter = ctx.createWaveShaper();
  limiter.oversample = "none";
  const delay = ctx.createDelay(MAX_DELAY_MS / 1000 + 0.1);
  // Tame boom: a Linkwitz-Riley split (two Butterworth stages each side, so the bands add back flat), the low band through
  // its own compressor, the high band delayed by the compressor's look-ahead so both meet in time. Built once, routed only while on.
  const tameIn = ctx.createGain();
  const tameOut = ctx.createGain();
  const lowComp = ctx.createDynamicsCompressor();
  const lowBack = ctx.createGain(); // takes the compressor's own makeup gain back off
  const lr = (type: BiquadFilterType) => {
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = TAME_HZ;
    f.Q.value = BUTTERWORTH_Q_DB;
    return f;
  };
  const lp = [lr("lowpass"), lr("lowpass")];
  const hp = [lr("highpass"), lr("highpass")];
  const hpWait = ctx.createDelay(0.05);
  hpWait.delayTime.value = COMP_LOOKAHEAD_S;
  lp[0].connect(lp[1]).connect(lowComp).connect(lowBack).connect(tameOut);
  hp[0].connect(hp[1]).connect(hpWait).connect(tameOut);
  const inner: AudioNode[] = [...lp, lowComp, lowBack, ...hp, hpWait];

  const softCurve = softLimitCurve(4097, 0.708, dbToGain(LIMIT_DB));
  const nodes: AudioNode[] = [pre, ...bands, monoGain, pan, tameIn, tameOut, comp, makeup, boost, lim, limBack, preLim, limiter, delay];
  // The route: every node in order, less the stages that are idle (rewired only when that changes).
  let route = "";
  let tameOn = false;
  // A new compressor reports a large reduction for its first moments with no sound at all (seen in the real exe: "11 dB" on a
  // silent clip), so its reading counts only 0.8 s after the tamer went into the route.
  let tameSince = 0;
  const wire = (dyn: boolean, limit: boolean) => {
    const want = `${dyn ? 1 : 0}${limit ? 1 : 0}${tameOn ? 1 : 0}`;
    if (want === route) return;
    route = want;
    for (const n of [input, ...nodes]) {
      try {
        n.disconnect();
      } catch {
        /* not connected yet */
      }
    }
    let prev: AudioNode = input;
    for (const n of nodes) {
      if (!dyn && (n === comp || n === makeup)) continue;
      if (!limit && (n === lim || n === limBack)) continue;
      if (n === tameOut) continue;
      if (n === tameIn) {
        if (!tameOn) continue;
        prev.connect(tameIn);
        tameIn.connect(lp[0]);
        tameIn.connect(hp[0]);
        prev = tameOut;
        continue;
      }
      prev.connect(n);
      prev = n;
    }
    prev.connect(dest);
  };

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
    const l = limiterPlan(f);
    const tp = tamePlan(f);
    if (tp && !tameOn) tameSince = ctx.currentTime;
    tameOn = !!tp;
    if (tp) {
      lowComp.threshold.setValueAtTime(tp.threshold, t);
      lowComp.knee.setValueAtTime(tp.knee, t);
      lowComp.ratio.setValueAtTime(tp.ratio, t);
      lowComp.attack.setValueAtTime(tp.attack, t);
      lowComp.release.setValueAtTime(tp.release, t);
      lowBack.gain.setValueAtTime(dbToGain(-autoMakeupDb(tp.threshold, tp.knee, tp.ratio)), t);
    }
    wire(!!d, !!l);
    if (l) {
      lim.threshold.setValueAtTime(l.threshold, t);
      lim.knee.setValueAtTime(l.knee, t);
      lim.ratio.setValueAtTime(l.ratio, t);
      lim.attack.setValueAtTime(l.attack, t);
      lim.release.setValueAtTime(l.release, t);
      limBack.gain.setValueAtTime(dbToGain(-autoMakeupDb(l.threshold, l.knee, l.ratio)), t);
    }
    if (d) {
      comp.threshold.setValueAtTime(d.threshold, t);
      comp.knee.setValueAtTime(d.knee, t);
      comp.ratio.setValueAtTime(d.ratio, t);
      comp.attack.setValueAtTime(d.attack, t);
      comp.release.setValueAtTime(d.release, t);
      makeup.gain.setValueAtTime(d.makeup / dbToGain(autoMakeupDb(d.threshold, d.knee, d.ratio)), t);
    } else {
      // Compressor off: threshold at 0 dB and ratio 1 leave the signal alone.
      comp.threshold.setValueAtTime(0, t);
      comp.knee.setValueAtTime(0, t);
      comp.ratio.setValueAtTime(1, t);
      makeup.gain.setValueAtTime(1, t);
    }
    boost.gain.setValueAtTime(f.boost, t);
    // The clipper only works when something can exceed full scale: boost, EQ gain or make-up gain.
    const hot = isHot(f);
    limiter.curve = hot ? softCurve : null;
    preLim.gain.setValueAtTime(hot ? 0.5 : 1, t);
    delay.delayTime.setValueAtTime(f.delayMs / 1000, t);
  };
  apply(fx);

  return {
    apply,
    tamed: () => (tameOn && ctx.currentTime - tameSince >= 0.8 ? Math.min(0, lowComp.reduction) : 0),
    dispose: () => {
      for (const n of [input, ...nodes, ...inner]) {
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

/** The preset whose bands match, if any (for showing its name); your own presets count too. */
export function presetOf(f: AudioFx, mine: EqPreset[] = []): string | null {
  const p = [...EQ_PRESETS, ...mine].find((x) => x.bands.every((b, i) => b === f.bands[i]) && (x.preamp ?? 0) === f.preamp);
  return p ? p.id : null;
}

// ------------------------------------------------------------------ your own presets

export interface EqPreset {
  id: string;
  label: string;
  bands: number[];
  preamp?: number;
}
const MINE_KEY = "lastshot.viewer.eqPresets";
/** Your saved equalizer settings (named), newest last. */
export function readMyPresets(store: Store | null = ls()): EqPreset[] {
  try {
    const o = JSON.parse(store?.getItem(MINE_KEY) ?? "[]");
    if (!Array.isArray(o)) return [];
    return o
      .filter((x) => x && typeof x.label === "string" && Array.isArray(x.bands) && x.bands.length === 10)
      .slice(0, 40)
      .map((x) => ({ id: `mine:${x.label}`, label: String(x.label).slice(0, 40), bands: x.bands.map((b: unknown) => clamp(Number(b), EQ_MIN, EQ_MAX)), preamp: clamp(Number(x.preamp ?? 0), -12, 12) }));
  } catch {
    return [];
  }
}
/** Saves the bands under a name (the same name replaces it); returns the list. */
export function saveMyPreset(label: string, f: AudioFx, store: Store | null = ls()): EqPreset[] {
  const name = label.trim().slice(0, 40);
  if (!name) return readMyPresets(store);
  const list = readMyPresets(store).filter((x) => x.label.toLowerCase() !== name.toLowerCase());
  list.push({ id: `mine:${name}`, label: name, bands: [...f.bands], preamp: f.preamp });
  try {
    store?.setItem(MINE_KEY, JSON.stringify(list.map(({ label: l, bands, preamp }) => ({ label: l, bands, preamp }))));
  } catch {
    /* kept for this session only */
  }
  return readMyPresets(store);
}
export function deleteMyPreset(id: string, store: Store | null = ls()): EqPreset[] {
  const list = readMyPresets(store).filter((x) => x.id !== id);
  try {
    store?.setItem(MINE_KEY, JSON.stringify(list.map(({ label: l, bands, preamp }) => ({ label: l, bands, preamp }))));
  } catch {
    /* kept for this session only */
  }
  return list;
}

/** Typed balance: "L 30", "R 20", "left 30%", "centre" / "center" / "c" give the stored -1..1; other text goes on to the normal number parsing (undefined). */
export function parseBalance(text: string): number | null | undefined {
  const t = text.trim().toLowerCase();
  if (/^(c|centre|center|middle)$/.test(t)) return 0;
  const m = /^(l|left|r|right)\s*(\d+(?:[.,]\d+)?)\s*%?$/.exec(t);
  if (!m) return undefined;
  const v = Math.min(100, Number(m[2].replace(",", "."))) / 100;
  return m[1][0] === "l" ? -v : v;
}
