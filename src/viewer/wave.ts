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
  data: number[];
}

type Entry = Wave | "none" | Promise<Wave | "none">;
const MAX = 64;
const cache = new Map<string, Entry>();

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
const invoke: Invoke = (cmd, args) => (window as unknown as { __TAURI__: { core: { invoke: Invoke } } }).__TAURI__.core.invoke(cmd, args);

/** `version` (the file's size, say) keeps a file that grew from showing its old wave. */
const keyFor = (path: string, version?: string | number) => `${path.toLowerCase()}|${version ?? ""}`;

/** The wave of `path` (null while it is read or when it has none). */
export function waveNow(path: string, version?: string | number): Wave | null {
  const v = cache.get(keyFor(path, version));
  return v && v !== "none" && !(v instanceof Promise) ? v : null;
}

let nextTicket = 1;
const tickets = new Map<string, number>();

/**
 * Reads the wave of `path` once; resolves to "none" when it has no sound.
 * The app's own read is background work in Rust and can be taken back with
 * `cancelWave` (the viewer moved on): then it resolves "none" and nothing is kept.
 */
export function loadWave(path: string, read?: (path: string) => Promise<Wave>, version?: string | number): Promise<Wave | "none"> {
  const key = keyFor(path, version);
  const hit = cache.get(key);
  if (hit) return hit instanceof Promise ? hit : Promise.resolve(hit);
  if (!read && !isTauri()) return Promise.resolve("none");
  const ticket = nextTicket++;
  if (!read) tickets.set(key, ticket);
  let cancelled = false;
  const p: Promise<Wave | "none"> = (read ?? ((x: string) => invoke<Wave>("audio_peaks", { path: x, ticket })))(path)
    .then((w): Wave | "none" => (w && Array.isArray(w.data) && w.data.length && w.rate > 0 ? { rate: w.rate, data: w.data } : "none"))
    .catch((e): "none" => {
      if (/cancelled/i.test(String(e))) cancelled = true;
      return "none";
    })
    .then((w) => {
      if (tickets.get(key) === ticket) tickets.delete(key);
      // Only the ask still in the cache is kept (a cancelled one is not).
      if (cache.get(key) === p) {
        if (cancelled) cache.delete(key);
        else cache.set(key, w);
      }
      return w;
    });
  if (cache.size >= MAX) cache.delete(cache.keys().next().value as string);
  cache.set(key, p);
  return p;
}

/** Takes back a wave read that is still waiting or running (the viewer moved on or closed). */
export function cancelWave(path: string, version?: string | number): void {
  const key = keyFor(path, version);
  const t = tickets.get(key);
  if (t === undefined || !(cache.get(key) instanceof Promise)) return;
  tickets.delete(key);
  cache.delete(key);
  if (isTauri()) void invoke("audio_peaks_cancel", { ticket: t }).catch(() => undefined);
}

/** Keeps a wave under a file's new path (a rename): it is not read again. */
export function moveWave(from: string, to: string, version?: string | number): void {
  const v = cache.get(keyFor(from, version));
  if (v && !(v instanceof Promise)) cache.set(keyFor(to, version), v);
}

/** Forgets a file's wave (it changed, or a test). */
export function forgetWave(path?: string): void {
  if (path === undefined) cache.clear();
  else for (const k of [...cache.keys()]) if (k.startsWith(`${path.toLowerCase()}|`)) cache.delete(k);
}

/**
 * How tall each column is (0-1) when `cols` columns show `from`-`to` seconds
 * of the wave: the loudest bucket in the column, on a 48 dB scale, so quiet
 * talk still shows and a loud shot stands out (linear peaks of game sound are
 * a solid block).
 */
export function waveColumns(w: Wave, from: number, to: number, cols: number): Float32Array {
  const out = new Float32Array(Math.max(0, Math.floor(cols)));
  const n = out.length;
  if (!n || !(to > from) || !w.data.length) return out;
  const per = (to - from) / n;
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, Math.floor((from + i * per) * w.rate));
    const b = Math.min(w.data.length, Math.max(a + 1, Math.ceil((from + (i + 1) * per) * w.rate)));
    let m = 0;
    for (let j = a; j < b; j++) if (w.data[j] > m) m = w.data[j];
    out[i] = level(m / 255);
  }
  return out;
}

/** A linear peak (0-1) as a bar height (0-1) on a 48 dB scale. */
export function level(peak: number): number {
  if (!(peak > 0)) return 0;
  const db = 20 * Math.log10(Math.min(1, peak));
  return Math.max(0, Math.min(1, (db + 48) / 48));
}

/** Loud moments: runs of buckets within 3 dB of the file's loudest; dips under 0.3 s are the same moment. As [start, end] bucket indexes. */
export function loudRuns(w: Wave): [number, number][] {
  let top = 0;
  for (const v of w.data) if (v > top) top = v;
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
