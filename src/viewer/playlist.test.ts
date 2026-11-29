import { describe, expect, it } from "vitest";
import { addPaths, kindOf, moveItem, neighbour, parseInterval, parseM3u, playNext, reconcileOrder, removeAt, resolveEntry, shuffled, writeM3u } from "./playlist";
import { RESUME_MIN_DURATION, readResume, readResumeMode, resumeDecision, resumePoint, writeResume, writeResumeMode } from "./resume";
import { activeCues, parseSubs, stepSize, subtitlesNextTo } from "./subs";
import { parseClock } from "../lib/timefmt";
import { sweepTime } from "../lib/scrub";

const L = ["a.mp4", "b.mp4", "c.mp3", "d.png"];

describe("queue walking", () => {
  it("next and previous walk the list and stop at the ends", () => {
    expect(neighbour(L, "a.mp4", 1, "off", false)).toBe("b.mp4");
    expect(neighbour(L, "b.mp4", -1, "off", false)).toBe("a.mp4");
    expect(neighbour(L, "d.png", 1, "off", true)).toBeNull();
    expect(neighbour(L, "a.mp4", -1, "off", false)).toBeNull();
  });
  it("repeat all wraps both ways; repeat one only holds on auto-advance", () => {
    expect(neighbour(L, "d.png", 1, "all", true)).toBe("a.mp4");
    expect(neighbour(L, "a.mp4", -1, "all", false)).toBe("d.png");
    expect(neighbour(L, "b.mp4", 1, "one", true)).toBe("b.mp4");
    expect(neighbour(L, "b.mp4", 1, "one", false)).toBe("c.mp3");
    expect(neighbour(L, "d.png", 1, "one", false)).toBeNull();
  });
  it("a file not in the list starts at the first (or last going back); an empty list has nothing", () => {
    expect(neighbour(L, "zzz", 1, "off", false)).toBe("a.mp4");
    expect(neighbour(L, "zzz", -1, "off", false)).toBe("d.png");
    expect(neighbour([], "a", 1, "all", true)).toBeNull();
  });
  it("one item: repeat all comes back to itself, off stops", () => {
    expect(neighbour(["x"], "x", 1, "all", true)).toBe("x");
    expect(neighbour(["x"], "x", 1, "off", true)).toBeNull();
  });
});

describe("shuffle", () => {
  it("keeps every item once, the playing one first, and is deterministic with a seeded random", () => {
    let s = 7;
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
    const out = shuffled(L, "c.mp3", rnd);
    expect(out[0]).toBe("c.mp3");
    expect([...out].sort()).toEqual([...L].sort());
  });
  it("500 files shuffle to a permutation", () => {
    const big = Array.from({ length: 500 }, (_, i) => `f${i}.mp4`);
    const out = shuffled(big, "f42.mp4");
    expect(new Set(out).size).toBe(500);
    expect(out[0]).toBe("f42.mp4");
    expect(out).not.toEqual(big);
  });
  it("reconcile drops removed items and puts new ones right after the current", () => {
    const order = ["c", "a", "d", "b"];
    expect(reconcileOrder(order, ["a", "b", "c", "d"], "c")).toEqual(order);
    expect(reconcileOrder(order, ["a", "c", "d"], "c")).toEqual(["c", "a", "d"]);
    expect(reconcileOrder(order, ["a", "b", "c", "d", "e"], "a")).toEqual(["c", "a", "e", "d", "b"]);
  });
});

describe("editing the list", () => {
  it("moves, removes, adds without duplicates, and plays next", () => {
    expect(moveItem(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveItem(["a", "b"], 5, 0)).toEqual(["a", "b"]);
    expect(removeAt(["a", "b", "c"], 1)).toEqual(["a", "c"]);
    expect(addPaths(["a", "b"], ["b", "c", "c", "d"])).toEqual(["a", "b", "c", "d"]);
    expect(addPaths(["a", "b"], ["x"], 1)).toEqual(["a", "x", "b"]);
    expect(playNext(["a", "b", "c"], "a", "c")).toEqual(["a", "c", "b"]);
    expect(playNext(["a", "b"], "a", "z")).toEqual(["a", "z", "b"]);
    expect(playNext(["a", "b"], "a", "a")).toEqual(["a", "b"]);
  });
  it("tells the kinds apart", () => {
    expect(kindOf("x.MP3")).toBe("audio");
    expect(kindOf("x.JPG")).toBe("picture");
    expect(kindOf("x.mkv")).toBe("video");
  });
  it("types a slideshow interval", () => {
    expect(parseInterval("5")).toBe(5);
    expect(parseInterval("2,5s")).toBe(2.5);
    expect(parseInterval("0")).toBe(0.5);
    expect(parseInterval("abc")).toBeNull();
  });
});

describe("M3U", () => {
  it("parses titles, comments, relative and absolute paths, file links; skips web links", () => {
    const text = "\uFEFF#EXTM3U\r\n#EXTINF:123,First one\r\nclips\\a.mp4\r\n# a comment\r\n..\\b.mp3\r\nhttp://x.example/y.mp4\r\nfile:///D:/My%20Videos/c.mkv\r\nE:/abs/d.png\r\n\r\n";
    const out = parseM3u(text, "C:\\Users\\me\\lists");
    expect(out).toEqual([
      { path: "C:\\Users\\me\\lists\\clips\\a.mp4", title: "First one" },
      { path: "C:\\Users\\me\\b.mp3" },
      { path: "D:\\My Videos\\c.mkv" },
      { path: "E:\\abs\\d.png" },
    ]);
  });
  it("resolves drive-rooted and UNC entries", () => {
    expect(resolveEntry("\\music\\x.mp3", "D:\\lists")).toBe("D:\\music\\x.mp3");
    expect(resolveEntry("\\\\nas\\share\\x.mp3", "D:\\lists")).toBe("\\\\nas\\share\\x.mp3");
    expect(resolveEntry("..\\..\\..\\x.mp3", "D:\\a\\b")).toBe("D:\\x.mp3");
  });
  it("writes then reads back the same list, relative inside the playlist's folder", () => {
    const paths = ["D:\\Clips\\a.mp4", "D:\\Clips\\sub\\b.mp3", "E:\\other\\c.png"];
    const text = writeM3u(paths, { baseDir: "D:\\Clips" });
    expect(text).toContain("a.mp4\r\n");
    expect(text).toContain("sub\\b.mp3");
    expect(text).toContain("E:\\other\\c.png");
    expect(parseM3u(text, "D:\\Clips").map((e) => e.path)).toEqual(paths);
  });
  it("an empty list writes just the header", () => {
    expect(writeM3u([])).toBe("#EXTM3U\r\n");
    expect(parseM3u("#EXTM3U\n", "C:\\")).toEqual([]);
  });
});

function mem() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

describe("resume rules", () => {
  it("clips under a minute never resume; early and nearly-finished places are not offered", () => {
    expect(resumeDecision(30, RESUME_MIN_DURATION - 1)).toBe("skip");
    expect(resumePoint(30, 45)).toBeNull();
    expect(resumeDecision(3, 600)).toBe("clear");
    expect(resumeDecision(595, 600)).toBe("clear");
    expect(resumeDecision(120, 600)).toBe("save");
    expect(resumePoint(3, 600)).toBeNull();
    expect(resumePoint(595, 600)).toBeNull();
    expect(resumePoint(83, 600)).toBe(83);
    expect(resumePoint(undefined, 600)).toBeNull();
  });
  it("saves, forgets when finished, and keeps only the newest 400", () => {
    const s = mem();
    writeResume("a", 83.04, 600, s, 1);
    expect(readResume(s).a.t).toBe(83);
    writeResume("a", 599, 600, s, 2);
    expect(readResume(s).a).toBeUndefined();
    for (let i = 0; i < 450; i++) writeResume(`f${i}`, 100, 600, s, 10 + i);
    const keys = Object.keys(readResume(s));
    expect(keys.length).toBe(400);
    expect(keys).not.toContain("f0");
    expect(keys).toContain("f449");
  });
  it("a short clip's write changes nothing; bad storage is survived", () => {
    const s = mem();
    writeResume("x", 20, 30, s);
    expect(readResume(s)).toEqual({});
    expect(readResume({ getItem: () => "not json", setItem: () => undefined })).toEqual({});
    expect(() => writeResume("x", 100, 600, { getItem: () => null, setItem: () => { throw new Error("full"); } })).not.toThrow();
  });
  it("the mode defaults to ask and remembers always / never", () => {
    const s = mem();
    expect(readResumeMode(s)).toBe("ask");
    writeResumeMode("never", s);
    expect(readResumeMode(s)).toBe("never");
    writeResumeMode("always", s);
    expect(readResumeMode(s)).toBe("always");
  });
});

describe("subtitles", () => {
  const srt = "\uFEFF1\r\n00:00:01,000 --> 00:00:03,500\r\nHello <i>there</i>\r\n\r\n2\r\n00:00:03,000 --> 00:00:05,000\r\n{\\an8}Overlap &amp; more\r\nsecond line\r\n\r\n3\r\n01:00:00,100 --> 01:00:01,000\r\n<i>Late</i>\r\n";
  it("parses SRT with tags, entities, overlaps and hours", () => {
    const c = parseSubs(srt);
    expect(c.map((x) => x.text)).toEqual(["Hello there", "Overlap & more\nsecond line", "Late"]);
    expect(c[0]).toMatchObject({ start: 1, end: 3.5, italic: false });
    expect(c[2]).toMatchObject({ start: 3600.1, italic: true });
  });
  it("parses WebVTT: header, notes, ids, short times, settings", () => {
    const vtt = "WEBVTT\n\nNOTE comment\n\nintro\n00:01.500 --> 00:02.000 align:start\nHi\n\nSTYLE\n::cue{color:red}\n\n00:03.000 --> 00:04.000\nBye";
    const c = parseSubs(vtt);
    expect(c).toHaveLength(2);
    expect(c[0]).toMatchObject({ start: 1.5, end: 2, text: "Hi" });
  });
  it("finds the cues on screen at a time and honours the delay", () => {
    const c = parseSubs(srt);
    expect(activeCues(c, 0.5)).toHaveLength(0);
    expect(activeCues(c, 3.2).map((x) => x.text)).toHaveLength(2);
    expect(activeCues(c, 4)).toHaveLength(1);
    expect(activeCues(c, 1.7, 0.5)).toHaveLength(1);
    expect(activeCues(c, 1.7, 0.5)[0].text).toBe("Hello there");
    expect(activeCues(c, 1.7, 1)).toHaveLength(0);
    expect(activeCues([], 5)).toEqual([]);
  });
  it("finds subtitle files next to a video by name", () => {
    const names = ["Movie.srt", "Movie.en.srt", "Movie.sv.vtt", "Other.srt", "Movie2.srt", "Movie.mp4", "movie.txt"].map((n) => ({ name: n, path: `D:\\v\\${n}` }));
    const f = subtitlesNextTo("D:\\v\\Movie.mp4", names);
    expect(f.map((x) => x.label)).toEqual(["Subtitles", "en", "sv"]);
  });
  it("sizes step within range", () => {
    expect(stepSize(100, 1)).toBe(125);
    expect(stepSize(100, -1)).toBe(75);
    expect(stepSize(50, -1)).toBe(50);
    expect(stepSize(300, 1)).toBe(300);
  });
});

describe("typed time and sweep scrub", () => {
  it("parses typed times", () => {
    expect(parseClock("83")).toBe(83);
    expect(parseClock("1:23")).toBe(83);
    expect(parseClock("1:02:03")).toBe(3723);
    expect(parseClock("1:23.5")).toBe(83.5);
    expect(parseClock("+10", 30)).toBe(40);
    expect(parseClock("-50", 30)).toBe(0);
    expect(parseClock("abc")).toBeNull();
    expect(parseClock("")).toBeNull();
    expect(parseClock("1:2:3:4")).toBeNull();
  });
  it("sweeps: full width is the clip (at most 60 s), whole frames, kept inside", () => {
    expect(sweepTime(10, 100, 1000, 30, 20)).toBe(12);
    expect(sweepTime(10, 100, 1000, 30, 600)).toBe(16);
    expect(sweepTime(1, -500, 1000, 30, 20)).toBe(0);
    expect(sweepTime(19, 900, 1000, 30, 20)).toBe(20);
  });
});

describe("E1 fixes", () => {
  it("uniq treats Windows paths case-insensitively and / like \\ (first copy stays)", async () => {
    const { uniq } = await import("./playlist");
    expect(uniq(["C:\\Clips\\A.mp4", "c:\\clips\\a.MP4", "C:/Clips/a.mp4", "C:\\Clips\\b.mp4"])).toEqual(["C:\\Clips\\A.mp4", "C:\\Clips\\b.mp4"]);
  });
  it("a saved list keeps the #EXTINF titles read from it", async () => {
    const { parseM3u, writeM3u } = await import("./playlist");
    const text = "#EXTM3U\r\n#EXTINF:-1,Nice title\r\nC:\\a\\x.mp4\r\n";
    const entries = parseM3u(text, "C:\\a");
    const titles = Object.fromEntries(entries.filter((e) => e.title).map((e) => [e.path, e.title as string]));
    expect(writeM3u(entries.map((e) => e.path), { baseDir: "C:\\a", titles })).toContain("#EXTINF:-1,Nice title\r\nx.mp4");
  });
});
