import { describe, expect, it } from "vitest";
import { parseAssHeader, parseCol, parseEvent, resolveEvent, splitTags, legacyAlign } from "./assRender";
import { activeCues, parseSubsFull, parseSubs } from "./subs";
import { cleanSubStyle, applyPreset, SUB_PRESETS, DEFAULT_SUB_STYLE, pictureRect } from "./subStyle";

const FILE = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Main,Arial,60,&H00FFFFFF,&H000000FF,&H00101010,&H80000000,-1,0,0,0,100,100,0,0,1,3.5,1,2,180,180,108,1
Style: Top,Arial,52,&H0080F0FF,&H000000FF,&H00101010,&H80000000,-1,0,0,0,100,100,0,0,1,3.5,1,8,180,180,118,1
Style: Note,Arial,40,&H00FFFFFF,&H000000FF,&H50000000,&H50000000,0,0,0,0,100,100,0,0,3,6,0,2,60,60,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:11.60,0:00:12.72,Main,,0,0,0,,{\\an2\\pos(960,972)}Hey, can I borrow that?
Dialogue: 0,0:00:13.00,0:00:15.00,Top,,0,0,0,,Hold still!
Dialogue: 2,0:00:01.00,0:03:20.00,Note,,0,0,0,,{\\an7\\pos(40,40)\\fad(500,500)\\c&H00FF00&}Sign: Gate
Dialogue: 0,0:00:20.00,0:00:22.00,Main,,0,0,0,,{\\move(100,100,500,300)\\k50}ka{\\k50}ra{\\t(0,1000,\\fs100)}x
`;

describe("ASS header", () => {
  const doc = parseAssHeader(FILE);
  it("reads resolution and styles", () => {
    expect(doc.resX).toBe(1920);
    expect(doc.resY).toBe(1080);
    const m = doc.styles.get("Main")!;
    expect(m.fs).toBe(60);
    expect(m.an).toBe(2);
    expect(m.mL).toBe(180);
    expect(m.bord).toBe(3.5);
    expect(m.b).toBe(true);
    expect(doc.styles.get("Note")!.bs).toBe(3);
    expect(doc.styles.get("Top")!.an).toBe(8);
  });
  it("colours are BGR with alpha 00 opaque", () => {
    expect(parseCol("&H0080F0FF", true)).toEqual({ r: 255, g: 240, b: 128, a: 1 });
    expect(parseCol("&H80000000", true)!.a).toBeCloseTo(0.5, 1);
    expect(parseCol("&HFF0000&", false)).toEqual({ r: 0, g: 0, b: 255, a: 1 });
  });
  it("defaults to 384x288 without a resolution", () => {
    expect(parseAssHeader("[Script Info]\n").resY).toBe(288);
  });
  it("legacy alignment", () => {
    expect(legacyAlign(2)).toBe(2);
    expect(legacyAlign(6)).toBe(8);
    expect(legacyAlign(10)).toBe(5);
  });
});

describe("ASS events", () => {
  const doc = parseAssHeader(FILE);
  const { cues, header } = parseSubsFull(FILE);
  it("keeps the raw line and the header of the file", () => {
    expect(header).toContain("PlayResX");
    expect(cues.length).toBe(4);
    expect(cues.find((c) => c.text.startsWith("Hey"))!.ass).toContain("\\pos(960,972)");
  });
  it("a line with \\pos and \\an2 keeps its place and the file's style", () => {
    const it = resolveEvent(doc, cues.find((c) => c.text.startsWith("Hey"))!.ass!, 0.5, 1, "k", 0)!;
    expect(it.pos).toEqual([960, 972]);
    expect(it.an).toBe(2);
    expect(it.runs[0].fs).toBe(60);
    expect(it.runs[0].b).toBe(true);
    expect(it.bs).toBe(1);
  });
  it("a plain line takes the style's alignment and margins", () => {
    const it = resolveEvent(doc, cues.find((c) => c.text.startsWith("Hold"))!.ass!, 0, 2, "k", 0)!;
    expect(it.pos).toBeUndefined();
    expect(it.an).toBe(8);
    expect(it.mV).toBe(118);
    expect(it.mL).toBe(180);
    expect(it.runs[0].fill).toEqual({ r: 255, g: 240, b: 128, a: 1 });
  });
  it("fade, colour override and box style", () => {
    const raw = cues.find((c) => c.text.startsWith("Sign"))!.ass!;
    expect(resolveEvent(doc, raw, 0, 199, "k", 0)!.opacity).toBe(0);
    expect(resolveEvent(doc, raw, 100, 199, "k", 0)!.opacity).toBe(1);
    const it = resolveEvent(doc, raw, 100, 199, "k", 0)!;
    expect(it.runs[0].fill).toEqual({ r: 0, g: 255, b: 0, a: 1 });
    expect(it.bs).toBe(3);
    expect(it.layer).toBe(2);
  });
  it("move, karaoke and \t follow the time", () => {
    const raw = cues.find((c) => c.text.startsWith("kara"))!.ass!;
    const a = resolveEvent(doc, raw, 0, 2, "k", 0)!;
    expect(a.pos).toEqual([100, 100]);
    expect(a.runs[0].fill.g).toBe(255); // its syllable has begun: primary (white)
    expect(a.runs[1].fill).toMatchObject({ r: 255, g: 0, b: 0 }); // the next one waits in the secondary colour (red)
    const b = resolveEvent(doc, raw, 2, 2, "k", 0)!;
    expect(b.pos).toEqual([500, 300]);
    expect(b.runs[1].fill.g).toBe(255);
    expect(b.runs[2].fs).toBe(100); // \t reached its target
    expect(resolveEvent(doc, raw, 0.5, 2, "k", 0)!.runs[2].fs).toBeCloseTo(80, 0);
  });
  it("\\kf sweeps across its syllable", () => {
    const raw = "0,Main,,0,0,0,,{\\kf100}ab{\\kf100}cd";
    const mid = resolveEvent(doc, raw, 0.5, 3, "k", 0)!;
    expect(mid.runs[0].sweep).toBeCloseTo(0.5, 2);
    expect(mid.runs[1].sweep).toBeUndefined();
    expect(mid.runs[1].fill.r).toBe(255); // waiting: secondary (red)
    const done = resolveEvent(doc, raw, 1.5, 3, "k", 0)!;
    expect(done.runs[0].sweep).toBeUndefined();
    expect(done.runs[0].fill.g).toBe(255);
    expect(done.runs[1].sweep).toBeCloseTo(0.5, 2);
  });
  it("splits tags at the top level and skips drawings", () => {
    expect(splitTags("\\fs20\\t(0,5,\\fs30\\c&HFF&)\\b1")).toEqual(["fs20", "t(0,5,\\fs30\\c&HFF&)", "b1"]);
    expect(resolveEvent(doc, "0,Main,,0,0,0,,{\\p1}m 0 0 l 10 10", 0, 1, "k", 0)).toBeNull();
  });
  it("keeps commas in the text", () => {
    expect(parseEvent(doc, "0,Main,,0,0,0,,a, b, c")!.pieces[0].text).toBe("a, b, c");
  });
  it("long signs stay found among many short lines", () => {
    expect(activeCues(cues, 100).map((c) => c.text)).toEqual(["Sign: Gate"]);
  });
});

describe("plain subs", () => {
  it("{\\an8} in an srt asks for the top", () => {
    const c = parseSubs("1\n00:00:01,000 --> 00:00:02,000\n{\\an8}Up here\n");
    expect(c[0].an).toBe(8);
    expect(c[0].text).toBe("Up here");
  });
  it("migrates the old style and applies presets", () => {
    const s = cleanSubStyle({ color: "#ffe14d", box: "box", bold: false, lift: 40 });
    expect(s.bg).toBe(true);
    expect(s.box).toBeNull();
    expect(s.color).toBe("#ffe14d");
    expect(cleanSubStyle(null)).toEqual(DEFAULT_SUB_STYLE);
    const boxed = applyPreset({ ...DEFAULT_SUB_STYLE, box: { x: 0.3, y: 0.5, w: 0.4 }, override: true }, SUB_PRESETS.find((p) => p.id === "boxed")!);
    expect(boxed.bg).toBe(true);
    expect(boxed.box).toEqual({ x: 0.3, y: 0.5, w: 0.4 });
    expect(boxed.override).toBe(true);
  });
  it("the picture rect is letterboxed", () => {
    expect(pictureRect(1000, 1000, 1920, 1080).w).toBeCloseTo(1000, 3);
    expect(pictureRect(1000, 1000, 1920, 1080).h).toBeCloseTo(562.5, 1);
  });
});
