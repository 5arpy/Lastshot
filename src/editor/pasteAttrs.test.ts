import { describe, expect, it } from "vitest";
import type { EdItem, EdTimeline } from "./project";
import { DEFAULT_PICK, pasteAttrs } from "./pasteAttrs";

const v = (id: string, start: number, extra: Partial<EdItem> = {}): EdItem => ({ id, track: "v", start, duration: 4, srcIn: 0, srcDuration: 30, kind: "video", name: id, path: `C:/c/${id}.mp4`, hasAudio: true, ...extra });
const tl = (items: EdItem[]): EdTimeline => ({ tracks: [{ id: "v", kind: "video", name: "Video" }] as EdTimeline["tracks"], items, markers: [], inPoint: null, outPoint: null });

describe("paste attributes", () => {
  const src = v("src", 0, { rate: 2, duration: 2, pic: { scale: 0.5, cx: 0.3, crop: { x: 0, y: 0, w: 0.5, h: 1 }, xfade: 0.5, fadeIn: 0.4, flipH: true }, audio: { volume: 0.5 } as EdItem["audio"] });
  it("by default pastes the look, fades, sound and speed, but not the crop or the dissolve", () => {
    const t = pasteAttrs(tl([src, v("b", 2, { pic: { crop: { x: 0.1, y: 0, w: 0.9, h: 1 } } })]), ["b"], src, DEFAULT_PICK);
    const b = t.items.find((i) => i.id === "b")!;
    expect(b.pic).toEqual({ scale: 0.5, cx: 0.3, fadeIn: 0.4, flipH: true, crop: { x: 0.1, y: 0, w: 0.9, h: 1 } });
    expect(b.audio?.volume).toBe(0.5);
    expect([b.rate, b.duration]).toEqual([2, 2]);
  });
  it("pastes only what is picked", () => {
    const t = pasteAttrs(tl([src, v("b", 2)]), ["b"], src, ["crop", "dissolve"]);
    const b = t.items.find((i) => i.id === "b")!;
    expect(b.pic).toEqual({ crop: { x: 0, y: 0, w: 0.5, h: 1 }, xfade: 0.5 });
    expect(b.rate).toBeUndefined();
    expect(b.audio).toBeUndefined();
  });
});
