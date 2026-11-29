import { describe, expect, it } from "vitest";
import { type EdItem, type EdProject, exportPlan, mainTrack, newProject, pictureAlpha, renderJob } from "./project";
import { DEFAULT_SETTINGS, decide, howText, presets, applyPreset } from "./exportSettings";

function project(items: Partial<EdItem>[]): EdProject {
  const p = newProject();
  const v = mainTrack(p.tl)!;
  p.tl = {
    ...p.tl,
    items: items.map((x, k) => ({ id: `i${k}`, track: v, kind: "video", name: "c", path: "C:/a.mp4", start: 0, duration: 10, srcIn: 0, srcDuration: 30, width: 1920, height: 1080, fps: 60, hasAudio: true, ...x }) as EdItem),
  };
  return p;
}

const job = (p: EdProject, extra: Partial<Parameters<typeof renderJob>[1]> = {}) =>
  renderJob(p, { range: { start: 0, end: 10 }, targetMb: null, norm: () => 1, still: async () => "data:", raster: () => ({ png: "data:", x: 192, y: 108 }), ...extra });

describe("how an export is made", () => {
  it("a plain clip at the best settings is a cut; another size or quality re-encodes and says why", () => {
    const p = project([{}]);
    expect(decide(p, DEFAULT_SETTINGS)).toMatchObject({ kind: "copy", why: null, size: { w: 1920, h: 1080 }, fps: 60 });
    expect(howText(decide(p, DEFAULT_SETTINGS), null)).toBe("Instant cut, the same quality");
    expect(decide(p, { ...DEFAULT_SETTINGS, res: 720 })).toMatchObject({ kind: "render", why: "the export size is set", size: { w: 1280, h: 720 } });
    expect(decide(p, { ...DEFAULT_SETTINGS, quality: "small" }).why).toBe("the quality is lowered");
    // A size aim still cuts first (the backend re-encodes only when the cut does not fit).
    expect(decide(p, { ...DEFAULT_SETTINGS, targetMb: 10 }).kind).toBe("copy");
    // E10: a size limit picked after Balanced still tries the cut (the size decides the bit rate).
    expect(decide(p, { ...DEFAULT_SETTINGS, quality: "balanced", targetMb: 10 }).kind).toBe("copy");
  });

  it("a vertical preset over a wide edit fits it on the blurred background", () => {
    const vertical = applyPreset(DEFAULT_SETTINGS, presets(10).find((x) => x.id === "vertical")!);
    const d = decide(project([{}]), vertical);
    expect(d).toMatchObject({ kind: "render", size: { w: 1080, h: 1920 }, bg: { kind: "blur" } });
    // A background the user chose is kept.
    const black = { ...project([{}]), bg: { kind: "color" as const, color: "#000000" } };
    expect(decide(black, vertical).bg).toBeUndefined();
  });

  it("speed and freeze frames re-encode with a reason", () => {
    expect(exportPlan(project([{ rate: 2, duration: 5 }])).why).toBe("the speed changed");
    expect(exportPlan(project([{ rate: 0 }])).why).toBe("there is a freeze frame");
    expect(exportPlan(project([{ pic: { fadeIn: 0.5 } }])).why).toBe("a picture fade or dissolve");
  });
});

describe("render job", () => {
  it("carries speed, pitch, fades and the dissolve", async () => {
    const p = project([
      { duration: 4, rate: 2, audio: { volume: 1, fadeIn: 0, fadeOut: 0, pan: 0, muted: false, pitch: true } },
      { id: "b", start: 4, duration: 6, srcIn: 12, pic: { xfade: 0.5, fadeOut: 1 } },
    ]);
    const j = await job(p);
    expect(j.video[0]).toMatchObject({ rate: 2, start: 0, duration: 4 });
    expect(j.video[1]).toMatchObject({ xfade: 0.5, fadeOut: 1, srcIn: 12 });
    expect(j.audio[0]).toMatchObject({ rate: 2, pitch: true });
    expect(j.audio[1].rate).toBeUndefined();
  });

  it("a held frame has no sound, and a range cuts the fades it passes", async () => {
    const p = project([{ rate: 0, duration: 3 }, { id: "b", start: 3, duration: 7, pic: { fadeIn: 2 } }]);
    const j = await renderJob(p, { range: { start: 4, end: 10 }, targetMb: null, norm: () => 1, still: async () => "", raster: () => null });
    expect(j.audio.every((a) => a.srcIn !== 0 || a.start >= 3)).toBe(true);
    // 1 s of the 2 s fade lies before the range.
    expect(j.video.find((v) => v.fadeIn)?.fadeIn).toBeCloseTo(1, 6);
  });

  it("objects follow the picture into another export frame", async () => {
    const p = project([{}]);
    const o = p.tl.tracks.find((t) => t.kind === "overlay")!.id;
    p.tl = { ...p.tl, items: [...p.tl.items, { id: "s", track: o, kind: "shape", name: "Box", start: 0, duration: 10, srcIn: 0, shape: { id: "s", kind: "rect", x: 192, y: 108, w: 100, h: 50, rot: 0, color: "#fff" } } as EdItem] };
    const same = await job(p, { size: { w: 1280, h: 720 } });
    expect(same.overlays[0]).toMatchObject({ x: 0.1, y: 0.1 });
    expect(same.overlays[0].scale).toBeCloseTo(1280 / 1920, 6);
    const tall = await job(p, { size: { w: 1080, h: 1920 } });
    // The wide frame is fitted across the width, centred down the height.
    const k = 1080 / 1920;
    expect(tall.overlays[0].x).toBeCloseTo((192 * k) / 1080, 6);
    expect(tall.overlays[0].y).toBeCloseTo(((1920 - 1080 * k) / 2 + 108 * k) / 1920, 6);
  });

  it("picture alpha: dissolve in before the start, fades at the edges", () => {
    const it = { start: 4, duration: 4, pic: { xfade: 1, fadeOut: 2 } };
    expect(pictureAlpha(it, 3)).toBe(0);
    expect(pictureAlpha(it, 3.5)).toBeCloseTo(0.5, 6);
    expect(pictureAlpha(it, 5)).toBe(1);
    expect(pictureAlpha(it, 7)).toBeCloseTo(0.5, 6);
  });
});
