/**
 * Property tests: thousands of random edit sequences. After every edit the
 * timeline must stay valid, nothing may be lost or cut unexpectedly, linked
 * parts must stay in sync, clips must stay inside their source, and an edit
 * must never change its input (that is what makes undo exact).
 */
import { describe, expect, it } from "vitest";
import { type Item, type Timeline, EPS, MIN_LEN, emptyTimeline, end, trackItems, withLinked } from "./model";
import { History } from "./history";
import { type PlaceMode, moveItems, pasteItems, removeItems, rollEdit, shiftItems, slipItem, splitAt, trimItem, rippleTrimToPlayhead } from "./ops";

const MULT = Number(process.env.FZ_N ?? 1);

interface It extends Item {
  src: string;
}

function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TRACKS = [
  { id: "v2", kind: "video", name: "V2" },
  { id: "v1", kind: "video", name: "V1" },
  { id: "a1", kind: "audio", name: "A1" },
  { id: "a2", kind: "audio", name: "A2" },
];
const OTHER: Record<string, string> = { v1: "v2", v2: "v1", a1: "a2", a2: "a1" };

function build(r: () => number): Timeline<It> {
  const t = emptyTimeline<It>(TRACKS.map((x) => ({ ...x })));
  let n = 0;
  const free = (track: string, s: number, d: number) => !t.items.some((i) => i.track === track && s < end(i) - 1e-3 && s + d > i.start + 1e-3);
  const pairs = 2 + Math.floor(r() * 3);
  for (let k = 0; k < pairs; k++) {
    const d = Math.round((0.5 + r() * 4) * 100) / 100;
    const s = Math.round(r() * 12 * 100) / 100;
    const sd = Math.round((d + r() * 3) * 100) / 100;
    const si = Math.round(r() * (sd - d) * 100) / 100;
    const vt = r() < 0.7 ? "v1" : "v2";
    const at = vt === "v1" ? "a1" : "a2";
    if (!free(vt, s, d) || !free(at, s, d)) continue;
    const link = r() < 0.8 ? `L${k}` : undefined;
    n++;
    t.items.push({ id: `v${n}`, track: vt, start: s, duration: d, srcIn: si, srcDuration: sd, link, src: `V${n}` });
    t.items.push({ id: `a${n}`, track: at, start: s, duration: d, srcIn: si, srcDuration: sd, link, src: `A${n}` });
  }
  for (let k = 0; k < 2; k++) {
    const d = Math.round((0.5 + r() * 3) * 100) / 100;
    const s = Math.round(r() * 14 * 100) / 100;
    const tr = r() < 0.5 ? "v2" : "a2";
    if (!free(tr, s, d)) continue;
    n++;
    t.items.push({ id: `s${n}`, track: tr, start: s, duration: d, srcIn: 0, srcDuration: r() < 0.3 ? undefined : d + 1, src: `S${n}` });
  }
  return t;
}

function check(t: Timeline<It>, why: string, linkedInSync = true) {
  const fail = (m: string) => {
    throw new Error(`${why}: ${m}\n${dump(t)}`);
  };
  const ids = new Set<string>();
  for (const i of t.items) {
    if (ids.has(i.id)) fail(`duplicate id ${i.id}`);
    ids.add(i.id);
    if (!(i.start >= -EPS)) fail(`${i.id} starts before 0 (${i.start})`);
    if (!(i.duration >= MIN_LEN - 1e-4)) fail(`${i.id} too short (${i.duration})`);
    if (!Number.isFinite(i.start + i.duration + i.srcIn)) fail(`${i.id} not finite`);
    if (i.srcDuration !== undefined) {
      if (i.srcIn < -1e-4) fail(`${i.id} srcIn < 0 (${i.srcIn})`);
      if (i.srcIn + i.duration > i.srcDuration + 1e-4) fail(`${i.id} runs past its source (${i.srcIn}+${i.duration}>${i.srcDuration})`);
    }
  }
  for (const tr of t.tracks) {
    const on = trackItems(t, tr.id);
    for (let k = 1; k < on.length; k++) if (on[k].start < end(on[k - 1]) - 1e-4) fail(`overlap on ${tr.id}: ${on[k - 1].id} and ${on[k].id}`);
  }
  if (linkedInSync) {
    const groups = new Map<string, It[]>();
    for (const i of t.items) if (i.link) groups.set(i.link, [...(groups.get(i.link) ?? []), i]);
    for (const [l, g] of groups) {
      for (const m of g) {
        if (m.srcDuration !== undefined && Math.abs(m.start - m.srcIn - (g[0].start - g[0].srcIn)) > 1e-3)
          fail(`link ${l} out of sync: ${g.map((x) => `${x.id}@${x.start}+${x.duration}/${x.srcIn}`).join(" ")}`);
      }
    }
  }
}

function dump(t: Timeline<It>) {
  return t.tracks.map((tr) => `${tr.id}: ` + trackItems(t, tr.id).map((i) => `${i.id}[${i.start.toFixed(2)}..${end(i).toFixed(2)} in${i.srcIn.toFixed(2)} ${i.link ?? ""}]`).join(" ")).join("\n");
}

/** Total length per source. */
function material(t: Timeline<It>) {
  const m = new Map<string, number>();
  for (const i of t.items) m.set(i.src, (m.get(i.src) ?? 0) + i.duration);
  return m;
}

const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

describe("random edit sequences", () => {
  for (const magnet of [false, true]) {
    for (const mode of ["overwrite", "insert", "fit"] as PlaceMode[]) {
      it(`moves keep everything sound (${mode}${magnet ? ", magnet" : ""})`, () => {
        for (let seed = 1; seed <= 1500 * MULT; seed++) {
          const r = rng(seed * 7 + (magnet ? 1 : 0) + (mode === "insert" ? 2 : 0));
          let t = build(r);
          check(t, "start");
          for (let step = 0; step < 6 && t.items.length; step++) {
            const before = JSON.stringify(t);
            const pick = t.items[Math.floor(r() * t.items.length)];
            const ids = withLinked(t, [pick.id]);
            const group = t.items.filter((i) => ids.has(i.id));
            const dt0 = Math.round((r() * 14 - 5) * 100) / 100;
            const minStart = Math.min(...group.map((i) => i.start));
            const dt = Math.max(dt0, -minStart);
            const swap = r() < 0.3;
            const moves = group.map((i) => ({ id: i.id, start: i.start + dt, track: swap ? OTHER[i.track] : i.track }));
            const opts = { magnet: magnet ? "v1" : null };
            const mat0 = material(t);
            const why = `seed ${seed} step ${step} ${mode}${magnet ? "+magnet" : ""} move ${[...ids].join(",")} dt=${dt}${swap ? " swap" : ""}`;
            const next = moveItems(t, moves, mode, opts);
            if (process.env.FZ_SEED === String(seed)) console.log(`${why}
BEFORE
${dump(t)}
AFTER
${dump(next)}
${JSON.stringify(t.items)}`);
            expect(JSON.stringify(t), `${why}: input mutated`).toBe(before);
            check(next, why);
            // Nothing disappears or is cut except under what was dropped (and what the magnet repacks never changes lengths).
            const mat1 = material(next);
            const moved = new Set(group.map((g) => g.id));
            const lossOK = new Map<string, number>();
            for (const o of t.items) {
              if (moved.has(o.id)) continue;
              let cover = 0;
              for (const m of moves) cover += overlap(o.start, end(o), m.start, m.start + group.find((g) => g.id === m.id)!.duration) * (m.track === o.track ? 1 : 0);
              lossOK.set(o.src, (lossOK.get(o.src) ?? 0) + cover);
            }
            for (const [src, len] of mat0) {
              const now = mat1.get(src) ?? 0;
              const allowed = mode !== "overwrite" ? 0 : (lossOK.get(src) ?? 0);
              if (now < len - allowed - 3 * MIN_LEN) throw new Error(`${why}: ${src} lost ${(len - now).toFixed(2)}s (allowed ${allowed.toFixed(2)})\n${dump(t)}\n=>\n${dump(next)}`);
              if (now > len + 1e-3) throw new Error(`${why}: ${src} grew ${(now - len).toFixed(2)}s\n${dump(next)}`);
            }
            t = next;
          }
        }
      }, 600_000);
    }
  }

  it("trims, splits, deletes, slips, rolls and pastes stay sound", () => {
    for (let seed = 1; seed <= 3000 * MULT; seed++) {
      const r = rng(seed * 13);
      let t = build(r);
      let loose = false;
      for (let step = 0; step < 8 && t.items.length; step++) {
        const before = JSON.stringify(t);
        const pick = t.items[Math.floor(r() * t.items.length)];
        const op = Math.floor(r() * 9);
        const magnet = r() < 0.3 ? "v1" : null;
        let next: Timeline<It> = t;
        let what = "";
        if (op === 0 || op === 1) {
          const edge = r() < 0.5 ? "left" : "right";
          const to = Math.round((r() * 18 - 2) * 100) / 100;
          const ripple = r() < 0.4;
          what = `trim ${pick.id} ${edge} -> ${to}${ripple ? " ripple" : ""}`;
          next = trimItem(t, pick.id, edge, to, { ripple, magnet });
        } else if (op === 2) {
          const at = Math.round(r() * 16 * 100) / 100;
          what = `split at ${at}`;
          next = splitAt(t, at, r() < 0.5 ? [pick.id] : null).tl;
        } else if (op === 3) {
          const rip = r() < 0.6;
          what = `delete ${pick.id}${rip ? " ripple" : ""}`;
          next = removeItems(t, withLinked(t, [pick.id]), rip, { magnet });
        } else if (op === 4) {
          what = `slip ${pick.id}`;
          next = slipItem(t, pick.id, Math.round((r() * 4 - 2) * 100) / 100);
        } else if (op === 5) {
          const edge = r() < 0.5 ? "left" : "right";
          what = `roll ${pick.id} ${edge}`;
          next = rollEdit(t, pick.id, edge, Math.round(r() * 14 * 100) / 100);
        } else if (op === 6) {
          const at = Math.round(r() * 14 * 100) / 100;
          const ids = [...withLinked(t, [pick.id])];
          const clip = t.items.filter((i) => ids.includes(i.id));
          const mode: PlaceMode = r() < 0.5 ? "insert" : "overwrite";
          what = `paste ${ids.join(",")} at ${at} ${mode}`;
          next = pasteItems(t, clip, at, () => null, mode, { magnet }).tl;
        } else if (op === 7) {
          what = `rippleTrim ${r() < 0.5 ? "left" : "right"}`;
          const side = r() < 0.5 ? "left" : "right";
          next = rippleTrimToPlayhead(t, Math.round(r() * 14 * 100) / 100, side, r() < 0.5 ? [pick.id] : null);
        } else {
          const dts = Math.round((r() * 8 - 3) * 100) / 100;
          const md: PlaceMode = r() < 0.5 ? "insert" : "overwrite";
          what = `shift ${[...withLinked(t, [pick.id])].join(",")} by ${dts} ${md}`;
          next = shiftItems(t, withLinked(t, [pick.id]), dts, md, { magnet });
        }
        const why = `seed ${seed} step ${step} ${what}${magnet ? " +magnet" : ""}`;
        expect(JSON.stringify(t), `${why}: input mutated`).toBe(before);
        if (process.env.FZ2 === String(seed)) console.log(`${why}
BEFORE
${dump(t)}
AFTER
${dump(next)}`);
        // A ripple trim of a head whose linked partner has its head somewhere else
        // changes what that item shows at its place on purpose (the rest of the edit follows).
        if ((what.includes("left") && what.includes("ripple")) || what.startsWith("rippleTrim")) loose = true;
        check(next, why, !loose);
        t = next;
      }
    }
  }, 600_000);

  it("undo and redo walk back and forth through any edit sequence exactly", () => {
    for (let seed = 1; seed <= 600 * MULT; seed++) {
      const r = rng(seed * 31 + 5);
      let t = build(r);
      const h = new History<Timeline<It>>(200);
      const states = [JSON.stringify(t)];
      const labels: string[] = [];
      for (let step = 0; step < 10 && t.items.length; step++) {
        const pick = t.items[Math.floor(r() * t.items.length)];
        const op = Math.floor(r() * 4);
        let next: Timeline<It> = t;
        let label = "";
        if (op === 0) {
          const ids = withLinked(t, [pick.id]);
          const dt = Math.max(Math.round((r() * 10 - 3) * 100) / 100, -Math.min(...t.items.filter((i) => ids.has(i.id)).map((i) => i.start)));
          const mode = (["fit", "insert", "overwrite"] as PlaceMode[])[Math.floor(r() * 3)];
          label = `Move (${mode})`;
          next = moveItems(t, t.items.filter((i) => ids.has(i.id)).map((i) => ({ id: i.id, start: i.start + dt, track: i.track })), mode, {});
        } else if (op === 1) {
          label = "Split";
          next = splitAt(t, Math.round(r() * 14 * 100) / 100, null).tl;
        } else if (op === 2) {
          label = "Delete";
          next = removeItems(t, withLinked(t, [pick.id]), r() < 0.5, {});
        } else {
          label = "Trim";
          next = trimItem(t, pick.id, r() < 0.5 ? "left" : "right", Math.round((r() * 16 - 1) * 100) / 100, { ripple: r() < 0.3 });
        }
        if (JSON.stringify(next) === JSON.stringify(t)) continue; // a refused edit is not a history step
        h.push(t, label);
        labels.push(label);
        t = next;
        states.push(JSON.stringify(t));
        expect(h.undoLabel, `seed ${seed}`).toBe(label);
      }
      // Walk all the way back, then all the way forward again.
      for (let k = states.length - 1; k > 0; k--) {
        const lbl = h.undoLabel;
        t = h.undo(t)!;
        expect(JSON.stringify(t), `seed ${seed}: undo ${k}`).toBe(states[k - 1]);
        expect(h.redoLabel, `seed ${seed}`).toBe(lbl);
      }
      expect(h.undo(t), `seed ${seed}: nothing before the first state`).toBeUndefined();
      for (let k = 1; k < states.length; k++) {
        t = h.redo(t)!;
        expect(JSON.stringify(t), `seed ${seed}: redo ${k}`).toBe(states[k]);
      }
      expect(h.redo(t)).toBeUndefined();
      // A new edit after an undo drops the redo branch.
      if (states.length > 2) {
        t = h.undo(t)!;
        h.push(t, "Again");
        expect(h.redo(t)).toBeUndefined();
      }
    }
  }, 600_000);
});
