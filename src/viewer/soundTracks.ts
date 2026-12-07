/**
 * A clip's sound tracks as a little mixer: which tracks play, solo, and a volume each.
 * Pure logic for the viewer (useSoundTracks plays it, the media panel shows it).
 *
 * Two kinds of files:
 * - A Lastshot clip with separate tracks: track 1 is the mix ("Mix"), then the game, voice
 *   chat, other apps and the mic, each named after what was heard on it. The rows are those
 *   parts; all of them on is the mix the clip was saved with (the file's own sound plays).
 * - Any other file with several sound tracks (OBS's six tracks, a film's languages): every
 *   track is a row; at first only the one players start with is on, as the file plays.
 *
 * Whatever is not "as the file plays" is played from each track's own copy beside the video.
 */
import type { FileMediaInfo, FileTrack } from "../lib/types";
import { audioLabel, audioTracks } from "./mediaFacts";
import { shapeOf, type Wave } from "./wave";

export interface TrackRow {
  /** Which AAC track of the file (the index the temp copy is made from); null: not playable here. */
  pick: number | null;
  /** The track's position among the file's sound tracks (1-based for the screen). */
  n: number;
  name: string;
  /** "AAC stereo" and the like, for the tooltip. */
  detail: string;
}

export interface TrackSet {
  rows: TrackRow[];
  /** Track 1 is a mix of the rows (a Lastshot clip with separate tracks). */
  mixFirst: boolean;
  /** Which rows play when nothing was changed. */
  initial: boolean[];
}

export interface TrackState {
  on: boolean[];
  /** A row playing alone (null: none). */
  solo: number | null;
  /** 0..2 per row (1 = as recorded). */
  vol: number[];
}

/** The rows of a file (none when it has fewer than two sound tracks). */
export function trackSet(info: FileMediaInfo | null): TrackSet {
  const all = audioTracks(info);
  if (all.length < 2) return { rows: [], mixFirst: false, initial: [] };
  const row = (t: FileTrack): TrackRow => ({
    pick: t.remuxIndex,
    n: t.index + 1,
    name: t.name.trim() || audioLabel(t).split(" · ")[0],
    detail: audioLabel(t),
  });
  const mixFirst = all.length >= 3 && all[0].name.trim().toLowerCase() === "mix" && all[0].remuxIndex !== null;
  if (mixFirst) {
    const rows = all.slice(1).map(row);
    return { rows, mixFirst, initial: rows.map(() => true) };
  }
  const rows = all.map(row);
  const first = Math.max(0, all.findIndex((t) => t.default));
  return { rows, mixFirst, initial: rows.map((_, i) => i === first) };
}

export const freshState = (s: TrackSet): TrackState => ({ on: [...s.initial], solo: null, vol: s.rows.map(() => 1) });

/** A remembered state fits this file (same number of rows). */
export function fitState(s: TrackSet, saved: TrackState | null | undefined): TrackState {
  if (!saved || saved.on?.length !== s.rows.length || saved.vol?.length !== s.rows.length) return freshState(s);
  const solo = saved.solo !== null && saved.solo >= 0 && saved.solo < s.rows.length ? saved.solo : null;
  return { on: saved.on.map(Boolean), solo, vol: saved.vol.map((v) => clampVol(v)) };
}

export const clampVol = (v: number) => (Number.isFinite(v) ? Math.min(2, Math.max(0, v)) : 1);

/** Whether a row is heard (solo wins; a row at 0 % is not heard). */
export const heard = (st: TrackState, i: number) => (st.solo !== null ? st.solo === i : !!st.on[i]) && (st.vol[i] ?? 1) > 0;

export interface TrackPlan {
  /** The file's own sound plays (nothing to play beside it). */
  own: boolean;
  /** The rows played from their copies, with their level. */
  play: { row: number; pick: number; gain: number }[];
}

/** What plays for a state. */
export function plan(s: TrackSet, st: TrackState): TrackPlan {
  const asFile = st.solo === null && s.initial.every((v, i) => v === !!st.on[i]) && st.vol.every((v, i) => !s.initial[i] || v === 1);
  if (!s.rows.length || asFile) return { own: true, play: [] };
  const play: TrackPlan["play"] = [];
  s.rows.forEach((r, i) => {
    if (heard(st, i) && r.pick !== null) play.push({ row: i, pick: r.pick, gain: st.vol[i] });
  });
  return { own: false, play };
}

/** Changes `st` as asked; returns the new state. */
export function toggle(s: TrackSet, st: TrackState, i: number): TrackState {
  if (st.solo !== null) {
    // A click on a row while one plays alone: that row joins it (solo ends, both on).
    const on = s.rows.map((_, k) => k === st.solo || k === i);
    if (i === st.solo) return { ...st, solo: null };
    return { ...st, on, solo: null };
  }
  const on = [...st.on];
  on[i] = !on[i];
  return { ...st, on };
}

export function soloOf(st: TrackState, i: number): TrackState {
  return { ...st, solo: st.solo === i ? null : i };
}

/**
 * The next state of the "next sound track" key (Alt+A): each row alone in turn, then back
 * to how the file plays (a Lastshot clip: the mix).
 */
export function cycle(s: TrackSet, st: TrackState): TrackState {
  const next = st.solo === null ? 0 : st.solo + 1;
  if (next >= s.rows.length) return freshState(s);
  return { ...freshState(s), vol: st.vol, solo: next };
}

/** One line for the toast after a change. */
export function sayState(s: TrackSet, st: TrackState): string {
  if (!s.rows.length) return "";
  if (st.solo !== null) return `Sound: ${s.rows[st.solo].name} alone`;
  const p = plan(s, st);
  if (p.own) return s.mixFirst ? "Sound: the mix (every track)" : `Sound: ${s.rows[s.initial.indexOf(true)]?.name ?? "the file's own"}`;
  const names = s.rows.filter((_, i) => heard(st, i)).map((r) => r.name);
  if (!names.length) return "Sound: every track off";
  if (names.length === 1 && s.rows.length > 1) return `Sound: ${names[0]} alone`;
  const off = s.rows.filter((_, i) => !heard(st, i)).map((r) => r.name);
  if (s.mixFirst && off.length && off.length < names.length) return `Sound: without ${joinAnd(off)}`;
  return `Sound: ${joinAnd(names)}`;
}

/** An editor clip's chosen tracks as a state (unset: as the file plays). */
export function stateOfPicks(s: TrackSet, picks: { n: number; vol: number }[] | undefined): TrackState {
  if (!picks) return freshState(s);
  const at = (i: number) => picks.find((p) => p.n === s.rows[i].n - 1);
  return { on: s.rows.map((_, i) => !!at(i) && at(i)!.vol > 0), solo: null, vol: s.rows.map((_, i) => clampVol(at(i)?.vol || 1)) };
}

/**
 * A state as an editor clip's chosen tracks: undefined when it plays as the file does (a
 * Lastshot clip with every part on is its mix track); else the heard tracks with their level
 * (`n` from 0 among the file's sound tracks, `pick` the copy the preview plays). A solo is
 * kept as that one track alone.
 */
export function picksOfState(s: TrackSet, st: TrackState): { n: number; pick: number; vol: number }[] | undefined {
  const p = plan(s, st);
  if (p.own) return undefined;
  return p.play.map((x) => ({ n: s.rows[x.row].n - 1, pick: x.pick, vol: x.gain }));
}

const joinAnd = (a: string[]) => (a.length <= 1 ? (a[0] ?? "") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`);

const STORE = "lastshot.viewer.soundTracks";

/** The state remembered for a file (the last 200 files). */
export function readSaved(path: string): TrackState | null {
  try {
    const m = JSON.parse(localStorage.getItem(STORE) || "{}") as Record<string, TrackState>;
    return m[path.toLowerCase()] ?? null;
  } catch {
    return null;
  }
}

export function writeSaved(path: string, st: TrackState | null) {
  try {
    const m = JSON.parse(localStorage.getItem(STORE) || "{}") as Record<string, TrackState>;
    const k = path.toLowerCase();
    delete m[k];
    if (st) m[k] = st;
    const keys = Object.keys(m);
    for (const old of keys.slice(0, Math.max(0, keys.length - 200))) delete m[old];
    localStorage.setItem(STORE, JSON.stringify(m));
  } catch {
    /* private mode */
  }
}

/**
 * What a clip sounds like with only some of its tracks: their waves summed bucket by bucket at
 * their levels (peaks add up, loudness adds as power), on the file's own scale (`shapeFrom`, the
 * mix), so a loud track turned off visibly lowers the wave. The viewer's bar and the editor's
 * timeline draw it.
 */
export function sumWaves(parts: { p: Wave; vol: number }[], shapeFrom?: Wave | null): Wave {
  const rate = parts.find((x) => x.p.data.length)?.p.rate ?? shapeFrom?.rate ?? 100;
  const len = Math.max(0, ...parts.map((x) => Math.ceil((x.p.data.length / (x.p.rate || rate)) * rate)));
  const data = new Uint8Array(len);
  const rms = new Uint8Array(len);
  for (let k = 0; k < len; k++) {
    let pk = 0;
    let pw = 0;
    for (const { p, vol } of parts) {
      if (!(vol > 0) || !p.data.length) continue;
      const j = p.rate === rate ? k : Math.floor((k / rate) * p.rate);
      if (j >= p.data.length) continue;
      pk += p.data[j] * vol;
      const r = (p.rms && p.rms.length === p.data.length ? p.rms[j] : p.data[j] * 0.45) * vol;
      pw += r * r;
    }
    data[k] = Math.min(255, Math.round(pk));
    rms[k] = Math.min(255, Math.round(Math.sqrt(pw)));
  }
  const own = shapeFrom && shapeFrom.data.length ? shapeOf(shapeFrom.data, shapeFrom.rms && shapeFrom.rms.length === shapeFrom.data.length ? shapeFrom.rms : null) : undefined;
  return { rate, data, rms, ...(own ? { shape: own } : {}) };
}
