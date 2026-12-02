import { describe, expect, it } from "vitest";
import { ASPECTS, audioLabel, chapterAt, chapterJump, formatBitrate, fpsLabel, infoRows, nextAspect } from "./mediaFacts";
import { NO_ADJUST, filterString, isNeutral } from "./math";
import type { FileMediaInfo, FileTrack } from "../lib/types";

const ch = [
  { start: 0, end: 10, title: "A" },
  { start: 10, end: 30, title: "B" },
  { start: 30, end: 40, title: "C" },
];
const trk = (o: Partial<FileTrack>): FileTrack => ({ kind: "audio", index: 0, codec: "AAC", language: "eng", name: "", default: true, width: 0, height: 0, fps: 0, channels: 2, sampleRate: 48000, remuxIndex: 0, ...o });

describe("chapters", () => {
  it("finds the chapter at a time", () => {
    expect(chapterAt(ch, 0)).toBe(0);
    expect(chapterAt(ch, 10)).toBe(1);
    expect(chapterAt(ch, 35)).toBe(2);
    expect(chapterAt([], 5)).toBe(-1);
  });
  it("jumps like a CD player", () => {
    expect(chapterJump(ch, 5, 1)).toBe(10);
    expect(chapterJump(ch, 35, 1)).toBeNull();
    expect(chapterJump(ch, 15, -1)).toBe(10); // more than 2 s in: this chapter's start
    expect(chapterJump(ch, 11, -1)).toBe(0); // just in: the one before
    expect(chapterJump(ch, 1, -1)).toBe(0);
    expect(chapterJump([], 1, 1)).toBeNull();
  });
});

describe("tracks and info", () => {
  it("labels sound tracks", () => {
    expect(audioLabel(trk({ channels: 6 }))).toBe("English · AAC 5.1");
    expect(audioLabel(trk({ language: "", name: "Commentary", codec: "AC-3" }))).toBe("Commentary · AC-3 stereo");
  });
  it("shows the frame rate plainly", () => {
    expect(fpsLabel(30)).toBe("30 fps");
    expect(fpsLabel(29.97)).toBe("29.97 fps");
    expect(fpsLabel(0)).toBe("");
    expect(formatBitrate(2_500_000)).toBe("2.5 Mbit/s");
    expect(formatBitrate(128_000)).toBe("128 kbit/s");
  });
  it("builds the info rows", () => {
    const info: FileMediaInfo = { container: "mkv", duration: 10, chapters: ch, tracks: [trk({ kind: "video", codec: "H.264", width: 1920, height: 1080, fps: 30 }), trk({ index: 0 }), trk({ index: 1, language: "fra", remuxIndex: 1 })] };
    const rows = infoRows({ name: "a.mkv", info, size: 12_500_000, duration: 10, width: 0, height: 0, fps: 0 });
    expect(rows.find((r) => r[0] === "Video")?.[1]).toBe("H.264 · 1920×1080 · 30 fps");
    expect(rows.filter((r) => r[0].startsWith("Sound")).length).toBe(2);
    expect(rows.find((r) => r[0] === "Chapters")?.[1]).toBe("3");
  });
  it("cycles the shape", () => {
    expect(nextAspect(null)).toBeCloseTo(16 / 9);
    expect(nextAspect(ASPECTS[ASPECTS.length - 1].ratio)).toBeNull();
  });
});

describe("gamma and sharpness", () => {
  it("are in the filter only when used", () => {
    expect(filterString(NO_ADJUST)).toBe("none");
    expect(isNeutral(NO_ADJUST)).toBe(true);
    const g = filterString({ ...NO_ADJUST, gamma: 1.5 });
    expect(g).toContain("url(");
    expect(decodeURIComponent(g)).toContain("feFuncR");
    expect(filterString({ ...NO_ADJUST, sharpness: 0.5 })).toContain("feConvolveMatrix".replace(/./g, (c) => encodeURIComponent(c)));
    expect(isNeutral({ ...NO_ADJUST, sharpness: 0.2 })).toBe(false);
  });
});
