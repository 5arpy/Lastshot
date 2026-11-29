import { describe, expect, it } from "vitest";
import { end, srcAt } from "../timeline/model";
import { splitAt, trimItem } from "../timeline/ops";
import type { EdItem, EdTimeline } from "./project";
import { freezeFrame, setSpeed, speedLabel } from "./speed";

const v = (id: string, start: number, duration: number, extra: Partial<EdItem> = {}): EdItem => ({
  id,
  track: "v",
  start,
  duration,
  srcIn: 0,
  srcDuration: 30,
  kind: "video",
  name: id,
  path: `C:/clips/${id}.mp4`,
  hasAudio: true,
  ...extra,
});
const tl = (items: EdItem[]): EdTimeline => ({
  tracks: [
    { id: "v", kind: "video", name: "Video" },
    { id: "a", kind: "audio", name: "Audio" },
    { id: "o", kind: "overlay", name: "Overlay" },
  ] as EdTimeline["tracks"],
  items,
  markers: [],
  inPoint: null,
  outPoint: null,
});
const get = (t: EdTimeline, id: string) => t.items.find((i) => i.id === id)!;

describe("clip speed", () => {
  it("2x halves the length and pulls what follows on the track", () => {
    const t = setSpeed(tl([v("a", 0, 10), v("b", 10, 5), { ...v("txt", 10, 2), track: "o", kind: "shape" }]), ["a"], 2);
    expect(get(t, "a").duration).toBe(5);
    expect(get(t, "a").rate).toBe(2);
    expect(get(t, "b").start).toBe(5);
    // A text after the clip moves along with what follows.
    expect(get(t, "txt").start).toBe(5);
  });

  it("texts, markers and other lanes keep in step with the picture", () => {
    const shape = (id: string, start: number, duration: number): EdItem => ({ ...v(id, start, duration), track: "o", kind: "shape", path: undefined, srcDuration: undefined });
    const base = tl([v("a", 0, 10), v("b", 10, 5), shape("over", 4, 2), shape("after", 12, 2), { ...v("music", 0, 8), track: "a", kind: "audio" }, { ...v("sfx", 11, 1), track: "a", kind: "audio" }]);
    const t = setSpeed({ ...base, markers: [{ id: "m1", t: 4 }, { id: "m2", t: 12 }] }, ["a"], 2);
    // Over the clip: scaled with it (4..6 of 10 s at 2x is 2..3).
    expect([get(t, "over").start, get(t, "over").duration]).toEqual([2, 1]);
    expect(get(t, "after").start).toBe(7);
    expect(t.markers.map((m) => m.t)).toEqual([2, 7]);
    // The sound lane: the effect would slide under the music bed, so that lane stays as it was.
    expect(get(t, "music").start).toBe(0);
    expect(get(t, "sfx").start).toBe(11);
  });

  it("slowing down pushes followers and stays within the file", () => {
    const t = setSpeed(tl([v("a", 0, 10, { srcIn: 25 }), v("b", 10, 5)]), ["a"], 0.5);
    // 5 s of file left after the in-point: at half speed that is 10 s.
    expect(get(t, "a").duration).toBe(10);
    const u = setSpeed(tl([v("a", 0, 4), v("b", 4, 5)]), ["a"], 0.5);
    expect(get(u, "a").duration).toBe(8);
    expect(get(u, "b").start).toBe(8);
  });

  it("a linked picture and sound change together, and back to 1x clears the speed", () => {
    const a = { ...v("snd", 0, 10, { link: "L" }), track: "a", kind: "audio" as const };
    const t = setSpeed(tl([v("pic", 0, 10, { link: "L" }), a, { ...v("next", 10, 3), track: "a", kind: "audio" }]), ["pic"], 2);
    expect(get(t, "snd").duration).toBe(5);
    expect(get(t, "snd").rate).toBe(2);
    expect(get(t, "next").start).toBe(5);
    const back = setSpeed(t, ["snd"], 1);
    expect(get(back, "pic").duration).toBe(10);
    expect(get(back, "pic").rate).toBeUndefined();
  });

  it("split, trim and the source mapping follow the speed", () => {
    const t = setSpeed(tl([v("a", 0, 10, { srcIn: 2 })]), ["a"], 2);
    expect(srcAt(get(t, "a"), 1)).toBe(4);
    const cut = splitAt(t, 2);
    const right = cut.tl.items.find((i) => i.id !== "a")!;
    expect(right.srcIn).toBe(6);
    expect(right.rate).toBe(2);
    // Trimming the left edge by 1 s of timeline uses 2 s of the file.
    const tr = trimItem(t, "a", "left", 1);
    expect(get(tr, "a").srcIn).toBe(4);
    // At 2x the clip can only be as long as (30 - 2) / 2 = 14 s.
    const long = trimItem(t, "a", "right", 40);
    expect(end(get(long, "a"))).toBeCloseTo(14, 6);
  });

  it("a freeze frame holds the frame at the playhead and moves the rest along", () => {
    const snd = { ...v("snd", 0, 10, { link: "L" }), track: "a", kind: "audio" as const };
    const r = freezeFrame(tl([v("pic", 0, 10, { link: "L", srcIn: 3 }), snd, v("b", 10, 5)]), "pic", 4, 2);
    const held = get(r.tl, r.created!);
    expect(held.rate).toBe(0);
    expect(held.start).toBe(4);
    expect(held.duration).toBe(2);
    expect(held.srcIn).toBe(7);
    expect(held.link).toBeUndefined();
    const tail = r.tl.items.filter((i) => i.track === "v" && i.start > 5);
    expect(tail.map((i) => i.start).sort((a, b) => a - b)).toEqual([6, 12]);
    // The sound is cut too and its tail moves with the picture.
    const sounds = r.tl.items.filter((i) => i.track === "a").map((i) => [i.start, i.duration]);
    expect(sounds).toContainEqual([0, 4]);
    expect(sounds).toContainEqual([6, 6]);
  });

  it("a freeze frame moves texts and markers after the playhead too", () => {
    const shape: EdItem = { ...v("txt", 6, 2), track: "o", kind: "shape", path: undefined, srcDuration: undefined };
    const r = freezeFrame({ ...tl([v("a", 0, 10), shape]), markers: [{ id: "m", t: 7 }, { id: "early", t: 1 }] }, "a", 4, 2);
    expect(get(r.tl, "txt").start).toBe(8);
    expect(r.tl.markers.map((m) => m.t)).toEqual([1, 9]);
  });

  it("labels", () => {
    expect(speedLabel(0)).toBe("Freeze");
    expect(speedLabel(1.5)).toBe("1.5x");
    expect(speedLabel(0.25)).toBe("0.25x");
  });
});
