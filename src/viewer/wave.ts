/**
 * The sound wave of a file for the viewer's seek bar and the sound pane.
 *
 * The decode is the editor's `audio_peaks` (Rust: background mode, at most two
 * at once, cached by path, size and change time). Here each file is asked once
 * per session; a second ask joins the first. "none" = the file has no sound
 * (or it could not be read), so the bar stays a plain line.
 */
import { isTauri } from "../lib/bridge";

export interface Wave {
  /** Buckets per second. */
  rate: number;
  /** Peak per bucket, 0-255 (linear). */
  data: ArrayLike<number>;
  /** Loudness (RMS) per bucket, 0-255 (linear); missing in waves read before it existed. */
  rms?: ArrayLike<number>;
  /** While the wave is still being read: 1 for each bucket that has arrived (the rest are drawn as an empty lane). */
  have?: Uint8Array;
  /** While it is still being read: the scale so far (it only grows, so bars do not jump about). */
  shape?: WaveShape;
  /** While it is still being read: how much of it is here, 0-1. */
  progress?: number;
}

/** The first bucket not read yet from bucket `idx` going `dir` (null: everything that way is read, or the wave is whole). */
export function firstUnread(w: Wave, idx: number, dir: 1 | -1 = 1): number | null {
  const have = w.have;
  if (!have) return null;
  if (dir > 0) {
    for (let i = Math.max(0, idx); i < have.length; i++) if (!have[i]) return i;
  } else {
    for (let i = Math.min(have.length - 1, idx); i >= 0; i--) if (!have[i]) return i;
  }
  return null;
}

/** Everything the page gets for a wave while it is read, and at the end. */
export type WaveMsg =
  | { kind: "start"; rate: number; total: number }
  | { kind: "part"; at: number; data: number[]; rms: number[] }
  | { kind: "done"; cached: boolean }
  | { kind: "silent" };

interface Job {
  promise: Promise<Wave | "none">;
  /** The wave so far (null before the first message). */
  now: Wave | null;
  subs: Set<(w: Wave) => void>;
}
type Entry = Wave | "none" | Job;
const MAX = 64;
const cache = new Map<string, Entry>();
const isJob = (e: Entry | undefined): e is Job => !!e && typeof e === "object" && "promise" in e && "subs" in e;

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
type Core = { invoke: Invoke; Channel: new () => { onmessage: (m: WaveMsg) => void } };
const core = () => (window as unknown as { __TAURI__: { core: Core } }).__TAURI__.core;
const invoke: Invoke = (cmd, args) => core().invoke(cmd, args);

/** `version` (the file's size, say) keeps a file that grew from showing its old wave. */
const keyFor = (path: string, version?: string | number) => `${path.toLowerCase()}|${version ?? ""}`;

/** The wave of `path` (null while it is read or when it has none). */
export function waveNow(path: string, version?: string | number): Wave | null {
  const v = cache.get(keyFor(path, version));
  return v && v !== "none" && !isJob(v) ? v : null;
}

/** The wave of `path` as far as it is read (the whole of it once done); null before the first part. */
export function waveSoFar(path: string, version?: string | number): Wave | null {
  const v = cache.get(keyFor(path, version));
  if (isJob(v)) return v.now;
  return v && v !== "none" ? v : null;
}

let nextTicket = 1;
/** A fresh number to take a stream back with (`audio_peaks_cancel`). */
export const newWaveTicket = () => nextTicket++;
const tickets = new Map<string, number>();

/** How often a growing wave is handed to the page (a bar redraws a few times a second, not on every part). */
export const PUBLISH_MS = 120;

/**
 * Reads a wave from Rust as a stream: `onSnapshot` gets the wave as it grows (an empty lane first, then
 * filling), the promise resolves with the whole of it ("none" when the file has no sound). Nothing
 * here touches the cache: `loadWave` (the viewer) and the editor's media store both use it.
 */
export function streamWave(
  path: string,
  opts: { ticket: number; background: boolean; hint?: number; onSnapshot?: (w: Wave) => void },
): Promise<Wave | "none"> {
  return new Promise((resolve, reject) => {
    const ch = new (core().Channel)();
    let rate = 0;
    let data = new Uint8Array(0);
    let rms = new Uint8Array(0);
    let have = new Uint8Array(0);
    let ref = 0;
    let refRms = 0;
    let got = 0;
    let expect = 1;
    let last = 0;
    let timer: number | undefined;
    const grow = (n: number) => {
      if (n <= data.length) return;
      const cap = Math.max(n, Math.ceil(data.length * 1.5));
      const d = new Uint8Array(cap);
      d.set(data);
      const r = new Uint8Array(cap);
      r.set(rms);
      const h = new Uint8Array(cap);
      h.set(have);
      data = d;
      rms = r;
      have = h;
    };
    // The scale only grows while the wave is read: no bar shrinks later because a louder part came in.
    // The last picture keeps that scale too (it is the loudest part seen), so nothing jumps when the read ends.
    const snapshot = (final: boolean): Wave => {
      ref = Math.max(ref, topOf(data, 0));
      refRms = Math.max(refRms, topOf(rms, 0));
      const shape = { ref: Math.max(8, ref), refRms: Math.max(4, refRms) };
      if (final) return { rate, data, rms, shape: got > 0 ? shape : undefined };
      return { rate, data, rms, have, shape, progress: Math.min(1, got / expect) };
    };
    const publish = () => {
      timer = undefined;
      last = performance.now();
      opts.onSnapshot?.(snapshot(false));
    };
    ch.onmessage = (m) => {
      if (m.kind === "start") {
        rate = m.rate;
        expect = Math.max(1, m.total);
        grow(Math.max(1, m.total));
        publish();
      } else if (m.kind === "part") {
        grow(m.at + m.data.length);
        data.set(m.data, m.at);
        rms.set(m.rms, m.at);
        have.fill(1, m.at, m.at + m.data.length);
        got += m.data.length;
        if (timer === undefined) timer = window.setTimeout(publish, Math.max(0, PUBLISH_MS - (performance.now() - last)));
      } else if (m.kind === "done") {
        if (timer !== undefined) window.clearTimeout(timer);
        let n = data.length;
        while (n > 1 && have[n - 1] === 0) n--;
        data = data.slice(0, n);
        rms = rms.slice(0, n);
        resolve(rate > 0 && n > 0 ? snapshot(true) : "none");
      } else if (m.kind === "silent") {
        resolve("none");
      }
    };
    invoke("audio_wave_stream", { path, ticket: opts.ticket, background: opts.background, duration: opts.hint && opts.hint > 0 ? opts.hint : null, onPart: ch }).then(
      () => undefined,
      (e) => {
        if (timer !== undefined) window.clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/**
 * Reads the wave of `path` once; resolves to "none" when it has no sound. While it is read,
 * `onPart` gets the wave so far (an empty lane at first, then filling left to right); a second
 * ask for the same file joins the first. The app's own read is background work in Rust and can be
 * taken back with `cancelWave` (the viewer moved on): then it resolves "none" and nothing is kept.
 * `hint` is the file's length in seconds, for files that do not say (fragmented MP4).
 */
export function loadWave(
  path: string,
  read?: (path: string) => Promise<Wave>,
  version?: string | number,
  onPart?: (w: Wave) => void,
  hint?: number,
): Promise<Wave | "none"> {
  const key = keyFor(path, version);
  const hit = cache.get(key);
  if (isJob(hit)) {
    if (onPart) {
      hit.subs.add(onPart);
      if (hit.now) onPart(hit.now);
    }
    return hit.promise;
  }
  if (hit) return Promise.resolve(hit);
  if (!read && !isTauri()) return Promise.resolve("none");
  const ticket = nextTicket++;
  if (!read) tickets.set(key, ticket);
  let cancelled = false;
  const job: Job = { promise: undefined as unknown as Promise<Wave | "none">, now: null, subs: new Set(onPart ? [onPart] : []) };
  const raw: Promise<Wave | "none"> = read
    ? read(path)
    : streamWave(path, {
        ticket,
        background: true,
        hint,
        onSnapshot: (w) => {
          job.now = w;
          for (const f of job.subs) f(w);
        },
      });
  const p: Promise<Wave | "none"> = raw
    .then((w): Wave | "none" =>
      w !== "none" && w && w.data && w.data.length && w.rate > 0
        ? { rate: w.rate, data: w.data, rms: w.rms && w.rms.length === w.data.length ? w.rms : undefined, shape: w.shape }
        : "none",
    )
    .catch((e): "none" => {
      if (/cancelled/i.test(String(e))) cancelled = true;
      return "none";
    })
    .then((w) => {
      if (tickets.get(key) === ticket) tickets.delete(key);
      // Only the ask still in the cache is kept (a cancelled one is not).
      if (cache.get(key) === job) {
        if (cancelled) cache.delete(key);
        else cache.set(key, w);
      }
      if (w !== "none") for (const f of job.subs) f(w);
      job.subs.clear();
      return w;
    });
  job.promise = p;
  if (cache.size >= MAX) cache.delete(cache.keys().next().value as string);
  cache.set(key, job);
  return p;
}

/** Asks the running read of `path` to read the part at `seconds` next (a scrub or a jump into the unread). */
export function wantWaveAt(path: string, seconds: number, version?: string | number): void {
  const t = tickets.get(keyFor(path, version));
  if (t === undefined || !isTauri()) return;
  void invoke("audio_wave_front", { ticket: t, seconds }).catch(() => undefined);
}

/** Takes back a wave read that is still waiting or running (the viewer moved on or closed). */
export function cancelWave(path: string, version?: string | number): void {
  const key = keyFor(path, version);
  const t = tickets.get(key);
  if (t === undefined || !isJob(cache.get(key))) return;
  tickets.delete(key);
  cache.delete(key);
  if (isTauri()) void invoke("audio_peaks_cancel", { ticket: t }).catch(() => undefined);
}

/** Keeps a wave under a file's new path (a rename): it is not read again. */
export function moveWave(from: string, to: string, version?: string | number): void {
  const v = cache.get(keyFor(from, version));
  if (v && !isJob(v)) cache.set(keyFor(to, version), v);
}

/** Forgets a file's wave (it changed, or a test). */
export function forgetWave(path?: string): void {
  if (path === undefined) cache.clear();
  else for (const k of [...cache.keys()]) if (k.startsWith(`${path.toLowerCase()}|`)) cache.delete(k);
}

/**
 * How the file's own level maps to bar height (like Audition and Resolve): linear, auto-gained to the file.
 * The outline's `ref` is the file's 99.5th percentile peak, the body's `refRms` the 99.5th percentile of its
 * loudness; each reaches the full height there, so the body shows the ups and downs of the loudness whatever
 * the file's level (both 0-255).
 */
export interface WaveShape {
  ref: number;
  refRms: number;
}
const shapes = new WeakMap<object, WaveShape>();

function topOf(data: ArrayLike<number>, none = 255): number {
  const h = new Uint32Array(256);
  let n = 0;
  for (let i = 0; i < data.length; i++) {
    const v = Math.min(255, Math.max(0, data[i] | 0));
    if (v > 0) {
      h[v]++;
      n++;
    }
  }
  if (!n) return none;
  const want = Math.ceil(n * 0.995);
  let acc = 0;
  for (let v = 1; v < 256; v++) {
    acc += h[v];
    if (acc >= want) return Math.max(8, v);
  }
  return 255;
}

/** The shape of a file; `rms` (when it has it) sets the body's scale. Cached per `data` array. */
export function shapeOf(data: ArrayLike<number>, rms?: ArrayLike<number> | null): WaveShape {
  const hit = shapes.get(data as object);
  if (hit) return hit;
  const ref = topOf(data);
  const shape = { ref, refRms: rms && rms.length ? Math.max(4, topOf(rms)) : Math.max(4, Math.round(ref * 0.45)) };
  shapes.set(data as object, shape);
  return shape;
}

/** A level (0-255)'s bar height (0-1), linear against `ref` (the shape's peak scale unless given); `gain` (a track's volume, 1 = as is) multiplies first. */
export function barHeight(v: number, shape: WaveShape, gain = 1, ref = shape.ref): number {
  if (!(v > 0)) return 0;
  return Math.min(1, (v * gain) / ref);
}

export interface WaveBars {
  /** Solid body: the loudness (RMS) of the column, 0-1. */
  body: Float32Array;
  /** Faint outline: the loudest peak in the column, 0-1 (never under the body). */
  peak: Float32Array;
  /** 1 for a column whose part of the file has not been read yet (an empty lane, not silence). */
  pending: Uint8Array;
}

/**
 * The bars for `cols` columns over `from`-`to` seconds: the body is the RMS of the buckets under a column
 * (so quiet parts look quiet and words show), the outline the loudest peak. Without stored RMS the body is
 * estimated from the peaks. A sound that is there always shows a sliver.
 */
export function waveBars(w: Wave, from: number, to: number, cols: number, gain = 1): WaveBars {
  const n = Math.max(0, Math.floor(cols));
  const body = new Float32Array(n);
  const peak = new Float32Array(n);
  const pending = new Uint8Array(n);
  if (!n || !(to > from) || !w.data.length) return { body, peak, pending };
  const rms0 = w.rms && w.rms.length === w.data.length ? w.rms : null;
  const shape = w.shape ?? shapeOf(w.data, rms0);
  const rms = w.rms && w.rms.length === w.data.length ? w.rms : null;
  const src = rms ?? w.data;
  const per = (to - from) / n;
  for (let i = 0; i < n; i++) {
    if (from + (i + 1) * per <= 0) continue; // before the file starts
    const a = Math.max(0, Math.floor((from + i * per) * w.rate));
    const b = Math.min(w.data.length, Math.max(a + 1, Math.ceil((from + (i + 1) * per) * w.rate)));
    let m = 0;
    let sq = 0;
    let got = 0;
    for (let j = a; j < b; j++) {
      if (w.have && !w.have[j]) continue;
      got++;
      if (w.data[j] > m) m = w.data[j];
      sq += src[j] * src[j];
    }
    if (w.have && !got) {
      pending[i] = 1;
      continue;
    }
    const cnt = Math.max(1, got);
    // Without stored loudness the peaks stand in (shape.refRms is then 0.45 of the peak scale).
    const r = Math.sqrt(sq / cnt) * (rms ? 1 : 0.45);
    const p = barHeight(m, shape, gain);
    peak[i] = p > 0 ? Math.max(0.04, p) : 0;
    const bd = barHeight(r, shape, gain, shape.refRms);
    body[i] = p > 0 ? Math.min(peak[i], Math.max(0.03, bd)) : 0;
  }
  return { body, peak, pending };
}

/** How tall each column's body is (0-1): see `waveBars`. */
export function waveColumns(w: Wave, from: number, to: number, cols: number): Float32Array {
  return waveBars(w, from, to, cols).body;
}

/** A linear peak (0-1) as a bar height (0-1) on a fixed 48 dB scale (kept for callers that have no file to measure). */
export function level(peak: number): number {
  if (!(peak > 0)) return 0;
  const db = 20 * Math.log10(Math.min(1, peak));
  return Math.max(0, Math.min(1, (db + 48) / 48));
}

/** Loud moments: runs of buckets within 3 dB of the file's loudest; dips under 0.3 s are the same moment. As [start, end] bucket indexes. */
export function loudRuns(w: Wave): [number, number][] {
  let top = 0;
  for (let k = 0; k < w.data.length; k++) if (w.data[k] > top) top = w.data[k];
  if (!top) return [];
  const bar = top * 0.7; // -3 dB
  const gap = Math.max(1, Math.round(w.rate * 0.3));
  const runs: [number, number][] = [];
  for (let i = 0; i < w.data.length; i++) {
    if (w.data[i] < bar) continue;
    const last = runs[runs.length - 1];
    if (last && i - last[1] <= gap) last[1] = i;
    else runs.push([i, i]);
  }
  return runs;
}

/**
 * The start of the next (or previous) loud moment from `t`, never the one `t`
 * is in or at: from inside a shot, Next goes to the next shot. Null at the end.
 */
export function nextLoud(w: Wave, t: number, dir: 1 | -1 = 1): number | null {
  const idx = Math.round(t * w.rate);
  const runs = loudRuns(w);
  if (dir > 0) {
    const r = runs.find(([a, b]) => a > idx && !(idx >= a && idx <= b));
    return r ? r[0] / w.rate : null;
  }
  for (let k = runs.length - 1; k >= 0; k--) if (runs[k][0] < idx) return runs[k][0] / w.rate;
  return null;
}

/** Jumps land this long before the moment, so you see it coming. */
export const LOUD_PREROLL = 0.5;

/**
 * Where a loud-moment jump searches from: the moment the last jump went to
 * while the playhead still sits at its pre-roll (else the jump would find the
 * same moment again), or the playhead.
 */
export function loudFrom(last: { t: number; at: number } | null, now: number): number {
  return last && Math.abs(now - last.at) < 0.25 ? last.t : now;
}
