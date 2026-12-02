import { describe, expect, it } from "vitest";
import { parseSubs } from "../viewer/subs";
import { end } from "../timeline/model";
import { CAPTION_STYLES, captionItem, captionsOf, fromCues, layoutCaption, lookOf, placeCaptions, splitByTime, toSrt, wrapLines } from "./captions";
import { type EdItem, mainTrack, newProject, tracksOf } from "./project";

const H = { w: 1920, h: 1080 };
const V = { w: 1080, h: 1920 };
const fixed = (s: string, size: number) => s.length * size * 0.55;

describe("wrapLines", () => {
  it("breaks at spaces under the width and keeps order", () => {
    const l = wrapLines("one two three four five six", 100, (s) => s.length * 10);
    expect(l.every((x) => x.length * 10 <= 100)).toBe(true);
    expect(l.join(" ")).toBe("one two three four five six");
  });
  it("keeps a word wider than the line whole and existing breaks", () => {
    expect(wrapLines("supercalifragilistic x", 50, (s) => s.length * 10)).toEqual(["supercalifragilistic", "x"]);
    expect(wrapLines("a\nb", 500, (s) => s.length * 10)).toEqual(["a", "b"]);
  });
  it("empty text is one empty line, never nothing", () => {
    expect(wrapLines("", 100, () => 0)).toEqual([""]);
  });
});

describe("layoutCaption", () => {
  const measure = (s: string, size: number) => fixed(s, size);
  it("sits inside the frame, centred, for every style in both shapes", () => {
    for (const f of [H, V]) {
      for (const st of CAPTION_STYLES) {
        for (const pos of ["bottom", "middle", "top"] as const) {
          const s = layoutCaption("When the whole team trusts the one who has no idea what is going on", { style: st.id, pos, scale: 1 }, f, measure);
          expect(s.x).toBeGreaterThanOrEqual(0);
          expect(s.y).toBeGreaterThanOrEqual(0);
          expect(s.x + s.w).toBeLessThanOrEqual(f.w + 0.5);
          expect(s.y + s.h).toBeLessThanOrEqual(f.h + 0.5);
          expect(s.x + s.w / 2).toBeCloseTo(f.w / 2, 0);
        }
      }
    }
  });
  it("wraps a long line to the frame and a vertical frame gets more lines", () => {
    const t = "This is a fairly long caption that cannot fit on one line of a phone screen";
    const h = layoutCaption(t, { style: "classic", pos: "bottom", scale: 1 }, H, measure);
    const v = layoutCaption(t, { style: "classic", pos: "bottom", scale: 1 }, V, measure);
    expect((v.text ?? "").split("\n").length).toBeGreaterThan((h.text ?? "").split("\n").length - 1);
    expect((v.text ?? "").split("\n").length).toBeGreaterThan(1);
  });
  it("hype is capitals; the position moves the box; scale resizes the letters", () => {
    expect(layoutCaption("hello", { style: "hype", pos: "bottom", scale: 1 }, H, measure).text).toBe("HELLO");
    const bottom = layoutCaption("hi", { style: "classic", pos: "bottom", scale: 1 }, H, measure);
    const top = layoutCaption("hi", { style: "classic", pos: "top", scale: 1 }, H, measure);
    expect(top.y).toBeLessThan(bottom.y);
    const big = layoutCaption("hi", { style: "classic", pos: "bottom", scale: 2 }, H, measure);
    expect(big.size).toBeCloseTo((bottom.size ?? 0) * 2, 0);
  });
  it("the box style has a fill and no outline; classic the reverse", () => {
    const box = layoutCaption("x", { style: "box", pos: "bottom", scale: 1 }, H, measure);
    expect(box.fill).toBeTruthy();
    expect(box.outline).toBeNull();
    const c = layoutCaption("x", { style: "classic", pos: "bottom", scale: 1 }, H, measure);
    expect(c.fill).toBeNull();
    expect(c.outline).toBe("#000000");
  });
});

describe("splitByTime", () => {
  it("shares the range by letters and fills it exactly, in order", () => {
    const c = splitByTime("short\nthis is a rather longer line of speech\nok then", 2, 14);
    expect(c.map((x) => x.text)).toEqual(["short", "this is a rather longer line of speech", "ok then"]);
    expect(c[0].start).toBeCloseTo(2, 6);
    expect(c[2].end).toBeCloseTo(14, 6);
    for (let i = 1; i < c.length; i++) expect(c[i].start).toBeCloseTo(c[i - 1].end, 6);
    expect(c[1].end - c[1].start).toBeGreaterThan(c[0].end - c[0].start);
  });
  it("ignores blank lines; nothing in, nothing out; a tiny range still splits", () => {
    expect(splitByTime("\n \n", 0, 5)).toEqual([]);
    const c = splitByTime("a\nb\nc", 0, 1);
    expect(c.length).toBe(3);
    expect(c[2].end).toBeCloseTo(1, 6);
  });
});

describe("srt", () => {
  it("writes what parseSubs reads back, and the offset shifts it", () => {
    const list = [
      { start: 1.5, end: 3, text: "first line" },
      { start: 3.25, end: 5.125, text: "second\nline" },
    ];
    const back = parseSubs(toSrt(list));
    expect(back.map((c) => [c.start, c.end, c.text])).toEqual([[1.5, 3, "first line"], [3.25, 5.125, "second\nline"]]);
    const shifted = fromCues(back, -2);
    expect(shifted[0]).toMatchObject({ start: 0, text: "first line" });
    expect(shifted[0].end).toBeCloseTo(1, 6);
  });
  it("cues that end before the clip starts are dropped", () => {
    expect(fromCues([{ start: 0, end: 1, text: "gone", italic: false }], -5)).toEqual([]);
  });
});

describe("placing captions", () => {
  const mk = () => {
    const p = newProject("t");
    const v: EdItem = { id: "v", track: mainTrack(p.tl)!, kind: "video", name: "c", path: "C:/c.mp4", start: 0, duration: 20, srcIn: 0, width: 1920, height: 1080 };
    return { ...p, tl: { ...p.tl, items: [v] } };
  };
  const look = { style: "classic" as const, pos: "bottom" as const, scale: 1 };
  const items = (p: ReturnType<typeof mk>, n: number[][]) => n.map(([a, b], i) => captionItem({ start: a, end: b, text: `c${i}` }, look, H, tracksOf(p.tl, "overlay")[0].id, fixed2));
  const fixed2 = (s: string, size: number) => fixed(s, size);

  it("back-to-back captions share the overlay lane and are listed in time order", () => {
    const p = mk();
    const r = placeCaptions(p, items(p, [[0, 2], [2, 4], [4, 6]]));
    expect(r.delayed).toBe(0);
    expect(captionsOf(r.p).map((c) => c.start)).toEqual([0, 2, 4]);
    expect(new Set(captionsOf(r.p).map((c) => c.track)).size).toBe(1);
  });
  it("overlapping captions use the second lane and nothing is cut or lost", () => {
    const p = mk();
    const r = placeCaptions(p, items(p, [[0, 4], [2, 6]]));
    const c = captionsOf(r.p);
    expect(c.length).toBe(2);
    expect(c[0].track).not.toBe(c[1].track);
    expect(end(c[0])).toBe(4);
  });
  it("when every lane is busy the caption moves after what is there instead of cutting it", () => {
    const p = mk();
    const r = placeCaptions(p, items(p, [[0, 4], [1, 5], [2, 6]]));
    expect(captionsOf(r.p).length).toBe(3);
    expect(r.delayed).toBeGreaterThan(0);
    const first = captionsOf(r.p).find((x) => x.start === 0)!;
    expect(first.duration).toBe(4);
  });
  it("the look is read back from the first caption", () => {
    const p = mk();
    const r = placeCaptions(p, [captionItem({ start: 0, end: 1, text: "x" }, { style: "hype", pos: "middle", scale: 1.5 }, H, tracksOf(p.tl, "overlay")[0].id, fixed2)]);
    expect(lookOf(r.p)).toEqual({ style: "hype", pos: "middle", scale: 1.5 });
  });
});
