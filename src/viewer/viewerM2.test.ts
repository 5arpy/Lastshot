import { describe, expect, it } from "vitest";
import { dirOf, findByTyping, isViewable, kindOf, sortItems, uniq, SUBTITLE_FILE } from "./playlist";
import { resumePoint } from "./resume";
import { activeCues, chooseTrack, embeddedLabel, languageName, neighbourCue, parseAss, parseSubs, subtitlesInFolder, subtitlesNextTo } from "./subs";
import { DEFAULT_PREFS, clearRecent, pushRecent, readPrefs, readRecent, writePrefs } from "./prefs";
import { playError } from "./ClipViewer";

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

describe("paths", () => {
  it("a file at a drive root keeps its folder as the root, not the drive's current folder", () => {
    expect(dirOf("C:\\clip.mp4")).toBe("C:\\");
    expect(dirOf("C:\\a\\clip.mp4")).toBe("C:\\a");
    expect(dirOf("\\\\nas\\share\\x.mp4")).toBe("\\\\nas\\share");
  });
  it("avi, wmv, flv, mpg, ts, 3gp, wma and aiff are listed, not dropped silently", () => {
    for (const n of ["a.avi", "a.WMV", "a.flv", "a.mpg", "a.ts", "a.3gp", "a.wma", "a.aiff", "a.mka"]) expect(isViewable(n)).toBe(true);
    expect(kindOf("a.wma")).toBe("audio");
    expect(isViewable("a.txt")).toBe(false);
  });
  it("subtitle files include ass and ssa", () => {
    expect(SUBTITLE_FILE.test("x.ass")).toBe(true);
    expect(SUBTITLE_FILE.test("x.SSA")).toBe(true);
  });
});

describe("the list", () => {
  it("uniq keeps the first copy so next never ping-pongs", () => {
    expect(uniq(["a", "b", "a", "c", "b"])).toEqual(["a", "b", "c"]);
  });
  it("sorts by name (numbers naturally), folder, kind, and reverses", () => {
    const l = ["C:\\z\\clip 10.mp4", "C:\\a\\pic.png", "C:\\z\\clip 2.mp4", "C:\\a\\song.mp3"];
    expect(sortItems(l, "name").map((p) => p.split("\\").pop())).toEqual(["clip 2.mp4", "clip 10.mp4", "pic.png", "song.mp3"]);
    expect(sortItems(l, "folder")[0]).toBe("C:\\a\\pic.png");
    expect(sortItems(l, "type").map((p) => p.split("\\").pop())).toEqual(["clip 2.mp4", "clip 10.mp4", "song.mp3", "pic.png"]);
    expect(sortItems(l, "reverse")).toEqual([...l].reverse());
  });
  it("typing finds a name by its start, then anywhere, wrapping round", () => {
    const l = ["C:\\x\\alpha.mp4", "C:\\x\\beta.mp4", "C:\\x\\gamma.mp4"];
    expect(findByTyping(l, "be")).toBe(1);
    expect(findByTyping(l, "mm")).toBe(2);
    expect(findByTyping(l, "a", 1)).toBe(0); // wraps round to the start
    expect(findByTyping(l, "zzz")).toBe(-1);
    expect(findByTyping(l, "")).toBe(-1);
  });
});

describe("resume identity", () => {
  it("a file with the same name but another length does not resume", () => {
    expect(resumePoint(300, 600, 600)).toBe(300);
    expect(resumePoint(300, 600, 601)).toBe(300);
    expect(resumePoint(300, 900, 600)).toBeNull();
  });
});

describe("subtitles", () => {
  it("a blank line made of spaces still ends a cue", () => {
    const srt = "1\n00:00:01,000 --> 00:00:02,000\nHello\n \n2\n00:00:03,000 --> 00:00:04,000\nWorld\n";
    const cues = parseSubs(srt);
    expect(cues.map((c) => c.text)).toEqual(["Hello", "World"]);
  });
  it("a long caption stays up while many shorter ones pass", () => {
    const cues = parseSubs(
      "1\n00:00:01,000 --> 00:01:00,000\nSign\n\n" +
        Array.from({ length: 20 }, (_, i) => `${i + 2}\n00:00:${String(i + 2).padStart(2, "0")},000 --> 00:00:${String(i + 3).padStart(2, "0")},000\nline ${i}\n`).join("\n"),
    );
    expect(activeCues(cues, 22.5).map((c) => c.text)).toContain("Sign"); // 20 shorter cues have started since
    expect(activeCues(cues, 22.5).map((c) => c.text)).toContain("Sign");
  });
  it("reads ASS dialogue: times, text, line breaks, no override tags", () => {
    const ass = [
      "[Script Info]",
      "Title: x",
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      "Dialogue: 0,0:00:01.50,0:00:03.00,Default,,0,0,0,,{\\i1}Hello, world{\\i0}\\Nsecond line",
      "Dialogue: 0,0:01:00.00,0:01:02.25,Default,,0,0,0,,Later",
    ].join("\n");
    const cues = parseAss(ass.replace(/\r/g, ""));
    expect(cues).toHaveLength(2);
    expect(cues[0].start).toBeCloseTo(1.5);
    expect(cues[0].end).toBeCloseTo(3);
    expect(cues[0].text).toBe("Hello, world\nsecond line");
    expect(cues[0].italic).toBe(true);
    expect(cues[1].start).toBe(60);
    expect(parseSubs(ass)).toHaveLength(2);
  });
  it("finds .ass next to a video", () => {
    const found = subtitlesNextTo("C:\\m\\film.mkv", [{ name: "film.ass", path: "C:\\m\\film.ass" }, { name: "film.en.srt", path: "C:\\m\\film.en.srt" }]);
    expect(found.map((f) => f.label)).toEqual(["Subtitles", "en"]);
  });
  it("previous and next line jump to cue starts", () => {
    const cues = parseSubs("1\n00:00:10,000 --> 00:00:12,000\na\n\n2\n00:00:20,000 --> 00:00:22,000\nb\n\n3\n00:00:30,000 --> 00:00:32,000\nc\n");
    expect(neighbourCue(cues, 15, 0, 1)).toBe(20);
    expect(neighbourCue(cues, 15, 0, -1)).toBe(10);
    expect(neighbourCue(cues, 20.2, 0, -1)).toBe(10);
    expect(neighbourCue(cues, 25, 0, -1)).toBe(20);
    expect(neighbourCue(cues, 31, 0, 1)).toBeNull();
    expect(neighbourCue(cues, 5, 0, -1)).toBeNull();
    expect(neighbourCue(cues, 15, 2, 1)).toBe(22); // a delay of 2 s moves every line later
  });
});

describe("viewer settings", () => {
  it("start at the defaults and keep what is changed", () => {
    const s = mem();
    expect(readPrefs(s)).toEqual(DEFAULT_PREFS);
    expect(writePrefs({ autoplay: false, remaining: true }, s)).toMatchObject({ autoplay: false, remaining: true, keepPitch: true });
    expect(readPrefs(s).autoplay).toBe(false);
  });
  it("recent files: newest first, no repeats, capped", () => {
    const s = mem();
    for (let i = 0; i < 20; i++) pushRecent(`C:\\f${i}.mp4`, s);
    pushRecent("C:\\F5.mp4", s);
    const r = readRecent(s);
    expect(r[0]).toBe("C:\\F5.mp4");
    expect(r.filter((p) => p.toLowerCase() === "c:\\f5.mp4")).toHaveLength(1);
    expect(r.length).toBe(12);
    clearRecent(s);
    expect(readRecent(s)).toEqual([]);
  });
});

describe("why a file would not play", () => {
  it("names the format for an unsupported codec, and the empty file", () => {
    expect(playError(4, "C:\\a\\movie.avi", 1000, false)).toMatch(/AVI/);
    expect(playError(4, "C:\\a\\movie.avi", 1000, false)).toMatch(/Windows player/);
    expect(playError(undefined, "C:\\a\\x.mp4", 0, false)).toMatch(/empty/);
    expect(playError(3, "C:\\a\\x.mp4", 10, false)).toMatch(/damaged/);
  });
});

describe("soft subtitles: track choice and sidecar matching", () => {
  const t = (id: string, source: "file" | "next" | "added", extra: object = {}) => ({ id, source, ...extra });
  it("a file with the video's own name beats the tracks in the file", () => {
    expect(chooseTrack([t("a", "file", { default: true }), t("b", "next", { exact: true })])).toBe("b");
  });
  it("default track, else forced, else first; picture tracks are skipped", () => {
    expect(chooseTrack([t("a", "file"), t("b", "file", { default: true })])).toBe("b");
    expect(chooseTrack([t("a", "file"), t("b", "file", { forced: true })])).toBe("b");
    expect(chooseTrack([t("pic", "file", { image: true, default: true }), t("a", "file")])).toBe("a");
    expect(chooseTrack([t("pic", "file", { image: true })])).toBeNull();
    expect(chooseTrack([t("x", "next")])).toBe("x");
    expect(chooseTrack([])).toBeNull();
  });
  it("labels from language and name", () => {
    expect(embeddedLabel({ index: 0, language: "eng", name: "", forced: false })).toBe("English");
    expect(embeddedLabel({ index: 0, language: "eng", name: "", forced: true })).toBe("English (forced)");
    expect(embeddedLabel({ index: 1, language: "spa", name: "Latin America", forced: false })).toBe("Spanish - Latin America");
    expect(embeddedLabel({ index: 2, language: "", name: "", forced: false })).toBe("Track 3");
    expect(languageName("xyz")).toBe("XYZ");
  });
  it("finds movie.English.srt, movie_en.srt and movie - fr.srt, not another movie's", () => {
    const names = ["film.srt", "film.English.srt", "film_en.srt", "film - fr.srt", "film2.srt", "other.srt"].map((n) => ({ name: n, path: "D:/v/" + n }));
    const f = subtitlesNextTo("D:/v/film.mkv", names);
    expect(f.map((x) => x.label)).toEqual(["Subtitles", "en", "English", "fr"]);
    expect(f[0].exact).toBe(true);
  });
  it("a Subs folder: files named after the video, or every file when it is the only video", () => {
    const names = ["2_English.srt", "3_French.srt", "movie.en.srt"].map((n) => ({ name: n, path: "D:/v/Subs/" + n }));
    expect(subtitlesInFolder("D:/v/movie.mkv", names, true).map((x) => x.label)).toEqual(["en"]);
    expect(subtitlesInFolder("D:/v/other.mkv", names, true).map((x) => x.label)).toEqual(["2_English", "3_French", "movie.en"]);
    expect(subtitlesInFolder("D:/v/other.mkv", names, false)).toEqual([]);
  });
});
