/**
 * The waveform of what an item plays when its clip's sound tracks are picked
 * (game on, voice chat off, ...): each picked track's own wave, read from the
 * same audio-only copy the preview plays, summed at its level. Drawn on the
 * file's own scale, so turning a loud track off visibly lowers the wave.
 *
 * `waveOfPicks` returns null while a copy or its wave is still being read (the
 * bar shows the file's own wave meanwhile) and "own" when the copies cannot be
 * made (the browser preview): the file's wave is then the best there is.
 */
import { lastshot } from "../lib/bridge";
import { sumWaves } from "../viewer/soundTracks";
import type { Wave } from "../viewer/wave";
import type { Peaks } from "./api";
import { media } from "./media";
import type { TrackPick } from "./project";

const copies = new Map<string, string | "none" | "wait">();
const sums = new Map<string, { from: Peaks[]; out: Wave }>();

/** The audio-only copy of `path`'s pick, starting it once; null while it is made. */
function copyOf(path: string, pick: number, make: (p: string, k: number) => Promise<string>): string | "none" | null {
  const key = `${path}|${pick}`;
  const v = copies.get(key);
  if (v === "wait") return null;
  if (v) return v;
  copies.set(key, "wait");
  make(path, pick).then(
    (c) => {
      copies.set(key, c);
      // Starts its wave (the store tells the timeline when it is in) and redraws now: it may be read already.
      media.peaksOf(c);
      media.changed();
    },
    () => {
      copies.set(key, "none");
      media.changed();
    },
  );
  return null;
}

/**
 * The wave of `path` with only `picks` heard (each at its level): null while
 * reading, "own" when the tracks cannot be read apart here.
 */
export function waveOfPicks(
  path: string,
  picks: TrackPick[],
  make: (p: string, k: number) => Promise<string> = (p, k) => lastshot.soundTrackFile(p, k),
): Wave | null | "own" {
  const parts: { p: Peaks; vol: number }[] = [];
  for (const t of picks) {
    if (!(t.vol > 0)) continue;
    const c = copyOf(path, t.pick, make);
    if (c === "none") return "own";
    if (c === null) return null;
    const p = media.peaksOf(c);
    if (media.noPeaks(c)) continue; // a silent copy adds nothing
    if (!p || (p as Wave).have) return null;
    parts.push({ p, vol: t.vol });
  }
  const mix = media.peaksOf(path);
  const key = `${path}|${picks.map((t) => `${t.pick}:${t.vol}`).join(",")}`;
  const hit = sums.get(key);
  const from = mix ? [mix, ...parts.map((x) => x.p)] : parts.map((x) => x.p);
  if (hit && hit.from.length === from.length && hit.from.every((p, i) => p === from[i])) return hit.out;
  const out = sumWaves(parts, mix && !(mix as Wave).have ? mix : null);
  if (sums.size > 64) sums.clear();
  sums.set(key, { from, out });
  return out;
}
