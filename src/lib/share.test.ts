import { describe, expect, it } from "vitest";
import { captionText, planShare, planLine, shareRows, sizeBadge, mbText, type ClipFacts } from "./share";

const clip = (o: Partial<ClipFacts> = {}): ClipFacts => ({ sizeBytes: 60e6, seconds: 30, width: 1920, height: 1080, fps: 60, hasAudio: true, ...o });

describe("planShare (the same plan as media/shrink.rs)", () => {
  it("a clip under the limit is copied as it is", () => {
    const p = planShare(clip({ sizeBytes: 8e6 }), 10);
    expect(p.kind).toBe("as-is");
    expect(sizeBadge(clip({ sizeBytes: 8e6 }), 10, p)).toBe("fits · 8 MB");
  });
  it("a 60 MB 30 s clip at 10 MB drops to 720p30 (the rust plan gives the same)", () => {
    // total 2.4 Mbit/s - 96k audio = 2.30 Mbit/s: under 2.5 Mbit/s so 30 fps; 1080p needs 0.04*1920*1080*30 = 2.49 Mbit/s, 720p 1.1 Mbit/s.
    const p = planShare(clip(), 10);
    expect(p).toMatchObject({ kind: "encode", width: 1280, height: 720, fps: 30 });
    expect(p.bytes).toBeLessThanOrEqual(10e6);
    expect(planLine(clip(), 10, p)).toContain("1280×720 · 30 fps");
  });
  it("a short clip keeps 1080p60 at a big limit", () => {
    const p = planShare(clip({ sizeBytes: 90e6, seconds: 10 }), 50);
    expect(p).toMatchObject({ kind: "encode", height: 1080, fps: 60 });
  });
  it("too long says how long would fit", () => {
    const p = planShare(clip({ sizeBytes: 900e6, seconds: 3600 }), 10);
    expect(p.kind).toBe("too-long");
    expect(p.fitsSeconds).toBeGreaterThan(300);
    expect(p.fitsSeconds).toBeLessThan(400);
    expect(shareRows({ facts: clip({ sizeBytes: 900e6, seconds: 3600 }), limitMb: 10, video: true, native: true }).find((r) => r.id === "shrink")?.off).toBe(true);
  });
  it("a marked part that fits is cut, not re-encoded", () => {
    expect(planShare(clip({ sizeBytes: 5e6, seconds: 6 }), 10, { whole: false }).kind).toBe("trim");
    expect(planShare(clip({ sizeBytes: 9.8e6, seconds: 6 }), 10, { whole: false }).kind).toBe("encode");
  });
  it("a vertical or odd frame keeps its shape with even sides", () => {
    const p = planShare(clip({ width: 1080, height: 1920, sizeBytes: 80e6 }), 10);
    expect(p.width % 2).toBe(0);
    expect(p.height % 2).toBe(0);
    expect(p.width / p.height).toBeCloseTo(1080 / 1920, 1);
  });
  it("flags going below the user's quality floor", () => {
    expect(planShare(clip(), 10, { floorHeight: 1080 }).belowFloor).toBe(true);
    expect(planShare(clip(), 10, { floorHeight: 720 }).belowFloor).toBeUndefined();
  });
});

describe("shareRows", () => {
  const rows = (o: Partial<Parameters<typeof shareRows>[0]> = {}) => shareRows({ facts: clip(), limitMb: 10, video: true, native: true, ...o });
  it("lists the five verbs and the caption, in order", () => {
    expect(rows().map((r) => r.id)).toEqual(["copy", "shrink", "export", "vertical", "gif", "caption"]);
  });
  it("the shrink row carries the plan and a size badge", () => {
    const r = rows().find((x) => x.id === "shrink")!;
    expect(r.label).toBe("Shrink for Discord (10 MB)");
    expect(r.badge).toBe("60 MB → ≤ 10 MB");
    expect(r.hint).toContain("720");
  });
  it("copy warns when the clip is over the limit", () => {
    const r = rows().find((x) => x.id === "copy")!;
    expect(r.tone).toBe("warn");
    expect(r.badge).toBe("60 MB > 10 MB");
  });
  it("a sound or picture turns the video verbs off with a reason; the browser preview too", () => {
    expect(rows({ video: false }).filter((r) => r.off).map((r) => r.id)).toEqual(["shrink", "vertical", "gif"]);
    expect(rows({ native: false }).find((r) => r.id === "export")?.why).toMatch(/app/);
  });
  it("mbText", () => {
    expect(mbText(8_500_000)).toBe("8.5 MB");
    expect(mbText(12_000_000)).toBe("12 MB");
    expect(mbText(500_000)).toBe("500 KB");
  });
});

describe("captionText", () => {
  const c = { title: "ace_clutch_1v5.mp4", game: "Counter-Strike 2", createdMs: new Date(2026, 11, 1, 21, 5).getTime() };
  it("fills the default template", () => {
    expect(captionText("{title} · {date} #{game} #gaming", c)).toBe("ace clutch 1v5 · 2026-12-01 #CounterStrike2 #gaming");
  });
  it("drops a hashtag with no game", () => {
    expect(captionText("{title} #{game} #gaming", { title: "x" })).toBe("x #gaming");
  });
  it("time and duration", () => {
    expect(captionText("{time} {duration}", { ...c, seconds: 75 })).toBe("21:05 1:15");
  });
});

describe("a file with an unknown size", () => {
  it("promises only what it can: as it is if it fits, else smaller", () => {
    const r = shareRows({ facts: clip({ sizeBytes: 0 }), limitMb: 10, video: true, native: true });
    const s = r.find((x) => x.id === "shrink")!;
    expect(s.badge).toBeUndefined();
    expect(s.hint).toMatch(/as it is when it fits 10 MB/);
    expect(r.find((x) => x.id === "copy")?.hint).not.toMatch(/\(0/);
  });
});
