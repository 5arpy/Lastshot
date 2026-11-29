/**
 * Free-editor track limits under random drops: the free app has one track per
 * kind plus the spare lane, Pro raises the per-kind limit. Whatever is
 * dropped where, no kind may exceed its limit, the returned track must take
 * the item, and a free spot is used before anything is overwritten.
 */
import { describe, expect, it } from "vitest";
import { accepts, dropTrack, freeTrack, newProject, tracksOf, trackLimit, type TrackKind } from "./project";

function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS = ["video", "image", "audio", "shape"] as const;
const busy = (tl: ReturnType<typeof newProject>["tl"], id: string, a: number, b: number) => tl.items.some((i) => i.track === id && i.start < b - 1e-6 && i.start + i.duration > a + 1e-6);

describe("track limits under random drops", () => {
  for (const perKind of [1, 2, 4]) {
    it(`never more than ${perKind} track(s) per kind, and the track always takes the item`, () => {
      for (let seed = 1; seed <= 400; seed++) {
        const r = rng(seed * 17 + perKind);
        let p = newProject();
        for (let step = 0; step < 30; step++) {
          const kind = KINDS[Math.floor(r() * KINDS.length)];
          const a = Math.round(r() * 20 * 10) / 10;
          const b = a + 0.5 + Math.round(r() * 5 * 10) / 10;
          const hitTrack = p.tl.tracks[Math.floor(r() * p.tl.tracks.length)];
          const hit = r() < 0.2 ? null : hitTrack.id;
          const insert = r() < 0.2;
          const res = dropTrack(p.tl, { kind }, hit, a, b, { insert, perKind });
          expect(res.track, `seed ${seed} step ${step}`).not.toBeNull();
          const tr = res.tl.tracks.find((t) => t.id === res.track)!;
          expect(accepts(tr.kind as TrackKind, { kind }), `seed ${seed}: ${kind} on ${tr.kind}`).toBe(true);
          for (const k of ["video", "audio", "overlay", "spare"] as TrackKind[]) {
            expect(tracksOf(res.tl, k).length, `seed ${seed} step ${step}: ${k} count`).toBeLessThanOrEqual(Math.max(trackLimit(k, perKind), tracksOf(p.tl, k).length));
          }
          // When every track the item may use is busy over the span, the caller overwrites; otherwise the pick is free.
          const free = !busy(res.tl, res.track!, a, b);
          if (!free && !insert) {
            const usable = res.tl.tracks.filter((t) => !t.locked && accepts(t.kind as TrackKind, { kind }));
            expect(usable.every((t) => busy(res.tl, t.id, a, b)) || tr.id === hit, `seed ${seed} step ${step}: busy pick while a free track existed`).toBe(true);
          }
          // Place it (overwrite like the editor does) and go on.
          p = { ...p, tl: { ...res.tl, items: [...res.tl.items.filter((i) => i.track !== res.track || i.start >= b || i.start + i.duration <= a), { id: `i${seed}_${step}`, kind, track: res.track!, start: a, duration: b - a } as never] } };
        }
      }
      // 12,000 drops with expect() each: about 2 s alone, much more under a loaded full run.
    }, 30_000);
  }

  it("freeTrack answers a free track of the kind, a new one only below the limit", () => {
    let p = newProject();
    const first = freeTrack(p.tl, "video", 0, 5, 1);
    expect(first.track).toBe(tracksOf(p.tl, "video")[0].id);
    p = { ...p, tl: { ...p.tl, items: [{ id: "x", kind: "video", track: first.track!, start: 0, duration: 10 } as never] } };
    const again = freeTrack(p.tl, "video", 2, 4, 1);
    expect(tracksOf(again.tl, "video").length).toBe(1); // free app: no second video track, the spare lane takes it
    expect(tracksOf(again.tl, "spare").some((t) => t.id === again.track)).toBe(true);
    const pro = freeTrack(p.tl, "video", 2, 4, 3);
    expect(tracksOf(pro.tl, "video").length).toBe(2);
  });
});
