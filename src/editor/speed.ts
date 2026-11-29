/**
 * Clip speed and freeze frames, as pure timeline edits.
 *
 * Speed keeps what the clip shows (the same part of the file) and changes
 * how long it takes: 2x halves the length, 0.5x doubles it. What follows on
 * the clip's tracks moves with its end (a ripple), so nothing is covered and
 * no gap opens; items linked to what moves move too, so sound stays in sync.
 * A linked picture and sound change together. Texts, drawings and pictures on
 * the other lanes keep in step with the picture: one over the clip moves (and
 * stretches) with what it was over, one after it moves along. Clips on other
 * lanes after it move along too, unless that would cover something there.
 */
import { EPS, MIN_LEN, end, newId, rateOf, round, srcAt, withLinked } from "../timeline/model";
import { splitAt } from "../timeline/ops";
import type { EdItem, EdTimeline } from "./project";

/** Speeds the presets offer, slowest first. */
export const SPEED_PRESETS = [0.25, 0.5, 1, 1.5, 2, 4] as const;
/** The typed range (the render takes up to 16x; past 10x nothing is watchable). */
export const MIN_SPEED = 0.1;
export const MAX_SPEED = 10;

/** Items whose speed can change: video and sound with a file. */
export const hasSpeed = (i: EdItem): boolean => (i.kind === "video" || i.kind === "audio") && !!i.path;

/** "2x", "0.5x", "Freeze". */
export function speedLabel(rate: number): string {
  if (rate === 0) return "Freeze";
  return `${+rate.toFixed(2)}x`;
}

/**
 * Moves everything on `tracks` that starts at or after `from` by `dt`
 * (and what is linked to it), except `skip`.
 */
function ripple(items: EdItem[], tracks: Set<string>, from: number, dt: number, skip: Set<string>): EdItem[] {
  if (Math.abs(dt) < EPS) return items;
  const move = new Set<string>();
  for (const i of items) if (!skip.has(i.id) && tracks.has(i.track) && i.start >= from - EPS) move.add(i.id);
  const links = new Set<string>();
  for (const i of items) if (move.has(i.id) && i.link) links.add(i.link);
  for (const i of items) if (i.link && links.has(i.link) && !skip.has(i.id)) move.add(i.id);
  return items.map((i) => (move.has(i.id) ? { ...i, start: round(Math.max(0, i.start + dt)) } : i));
}

/**
 * Sets the speed of `ids` (and what is linked to them). `rate` 0 holds the
 * first frame for the same length. Lengths stay within what the file has.
 */
export function setSpeed(tl: EdTimeline, ids: Iterable<string>, rate: number): EdTimeline {
  const want = withLinked(tl, ids);
  const r = rate === 0 ? 0 : Math.max(MIN_SPEED, Math.min(16, Number.isFinite(rate) ? rate : 1));
  let items = tl.items;
  let markers = tl.markers;
  // One group at a time, earliest first (each moves the ones after it).
  const groups: string[][] = [];
  const seen = new Set<string>();
  const targets = items.filter((i) => want.has(i.id) && hasSpeed(i)).sort((a, b) => a.start - b.start);
  for (const t of targets) {
    if (seen.has(t.id)) continue;
    const g = targets.filter((x) => x.id === t.id || (t.link && x.link === t.link)).map((x) => x.id);
    g.forEach((id) => seen.add(id));
    groups.push(g);
  }
  for (const g of groups) {
    const members = g.map((id) => items.find((i) => i.id === id)!).filter(Boolean);
    if (!members.length) continue;
    const lead = members.find((m) => m.kind === "video") ?? members[0];
    const old = rateOf(lead);
    if (old === r) continue;
    // The same part of the file at the new pace; a freeze keeps the length either way.
    const span = old === 0 ? lead.duration * (r || 1) : lead.duration * old;
    let d = r === 0 || old === 0 ? lead.duration : span / r;
    for (const m of members) if (m.srcDuration !== undefined && r > 0) d = Math.min(d, (m.srcDuration - m.srcIn) / r);
    d = round(Math.max(MIN_LEN, d));
    const dt = d - lead.duration;
    const oldEnd = end(lead);
    const skip = new Set(g);
    const own = new Set(members.map((m) => m.track));
    const before = items;
    items = ripple(items, own, oldEnd, dt, skip);
    items = items.map((i) => (skip.has(i.id) ? { ...i, duration: d, rate: r === 1 ? undefined : r } : i));
    items = inStep(before, items, own, lead.start, oldEnd, d / lead.duration, dt);
    markers = markersInStep(markers, lead.start, oldEnd, d / lead.duration, dt);
  }
  return items === tl.items ? tl : { ...tl, items, markers };
}

/**
 * The other lanes after a speed change of the stretch `from`..`oldEnd` (now
 * `k` times as long; `dt` = new length - old): texts, drawings and pictures
 * map their both ends through the change (over the clip: scaled with it;
 * after it: moved along); clips there that start after it move along. Items
 * linked to something follow their partner (the ripple did that). A lane
 * where this would make two items overlap stays as it was.
 */
function inStep(before: EdItem[], items: EdItem[], own: Set<string>, from: number, oldEnd: number, k: number, dt: number): EdItem[] {
  if (Math.abs(dt) < EPS) return items;
  const f = (x: number) => (x <= from + EPS ? x : x < oldEnd - EPS ? from + (x - from) * k : x + dt);
  const free = (i: EdItem) => i.kind === "shape" || i.kind === "image";
  const moved = new Map<string, EdItem>();
  for (const i of items) {
    if (own.has(i.track) || i.link) continue;
    if (free(i)) {
      if (end(i) <= from + EPS) continue;
      const s = round(f(i.start));
      const e = round(Math.max(s + MIN_LEN, f(end(i))));
      if (Math.abs(s - i.start) > EPS || Math.abs(e - end(i)) > EPS) moved.set(i.id, { ...i, start: s, duration: round(e - s) });
    } else if (i.start >= oldEnd - EPS) {
      moved.set(i.id, { ...i, start: round(Math.max(0, i.start + dt)) });
    }
  }
  if (!moved.size) return items;
  // Lane by lane: keep a lane as it was if the change would overlap anything on it.
  const lanes = new Set([...moved.values()].map((i) => i.track));
  const bad = new Set<string>();
  for (const lane of lanes) {
    const next = items.filter((i) => i.track === lane).map((i) => moved.get(i.id) ?? i).sort((a, b) => a.start - b.start);
    const old = before.filter((i) => i.track === lane).sort((a, b) => a.start - b.start);
    const overlaps = (xs: EdItem[]) => xs.some((x, n) => n > 0 && x.start < end(xs[n - 1]) - EPS);
    if (overlaps(next) && !overlaps(old)) bad.add(lane);
  }
  return items.map((i) => (moved.has(i.id) && !bad.has(i.track) ? moved.get(i.id)! : i));
}

/** Markers keep to what they marked: over the clip scaled with it, after it moved along. */
function markersInStep(ms: EdTimeline["markers"], from: number, oldEnd: number, k: number, dt: number): EdTimeline["markers"] {
  if (Math.abs(dt) < EPS || !ms.length) return ms;
  const f = (x: number) => (x <= from + EPS ? x : x < oldEnd - EPS ? from + (x - from) * k : x + dt);
  return ms.map((m) => ({ ...m, t: round(Math.max(0, f(m.t))) })).sort((a, b) => a.t - b.t);
}

/**
 * Holds the frame at `t` of clip `id` for `len` seconds: the clip is cut
 * there, the held frame goes in between and the rest moves along (sound
 * included, with silence under the held frame).
 */
export function freezeFrame(tl: EdTimeline, id: string, t: number, len = 2, frame = 1 / 60): { tl: EdTimeline; created: string | null } {
  const it = tl.items.find((i) => i.id === id);
  if (!it || it.kind !== "video" || t < it.start - EPS || t > end(it) + EPS) return { tl, created: null };
  const group = withLinked(tl, [id]);
  const at = Math.max(it.start, Math.min(end(it), t));
  // The frame shown at the playhead (never past the file's last frame).
  let src = srcAt(it, at);
  if (it.srcDuration !== undefined) src = Math.min(src, Math.max(0, it.srcDuration - frame));
  const cut = splitAt(tl, at, [...group]);
  // Everything after the playhead moves along, on every lane (texts and markers stay with their moment).
  // (Moving later items right never covers anything.)
  const shifted = ripple(cut.tl.items, new Set(tl.tracks.map((tr) => tr.id)), at, len, new Set());
  const markers = cut.tl.markers.map((m) => (m.t >= at - EPS ? { ...m, t: round(m.t + len) } : m)).sort((a, b) => a.t - b.t);
  const held: EdItem = {
    ...it,
    id: newId(),
    start: round(at),
    duration: round(len),
    srcIn: round(Math.max(0, src)),
    rate: 0,
    link: undefined,
    audio: it.audio,
  };
  return { tl: { ...cut.tl, items: [...shifted, held], markers }, created: held.id };
}
