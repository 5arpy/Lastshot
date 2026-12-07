import { describe, expect, it } from "vitest";
import { entryMatches, parseQuery, placeOfText, queryEmpty, scopeAt } from "./explorer";
import { activeFilters, addressPieces, depthBelow, diskQuery, displayPath, expandTyped, filterValue, foldPieces, matchRanges, plainWords, rankScore, setFilter, splitMarks, worthPcSearch } from "./fileSearch";

const NOW = new Date(2026, 11, 1, 15, 0, 0).getTime();
const DAY = 86_400_000;

describe("search filters", () => {
  it("kind, size, date and game words", () => {
    const q = parseQuery("beach kind:video size:>100mb date:7d game:valorant", NOW);
    expect(q.words).toEqual(["beach"]);
    expect(q.exts).toContain("mkv");
    expect(q.minSize).toBe(100 * 1024 * 1024 + 1); // ">" is strictly over, like Explorer
    expect(q.after).toBe(new Date(2026, 10, 25).getTime());
    expect(q.games).toEqual(["valorant"]);
    expect(entryMatches(q, "beach.mkv", false, { size: 200 << 20, modified: NOW - DAY, game: "Valorant" })).toBe(true);
    expect(entryMatches(q, "beach.mkv", false, { size: 200 << 20, modified: NOW - 30 * DAY, game: "Valorant" })).toBe(false);
    expect(entryMatches(q, "beach.mkv", false, { size: 1000, modified: NOW, game: "Valorant" })).toBe(false);
    expect(entryMatches(q, "beach.mkv", false, { size: 200 << 20, modified: NOW, game: "CS2" })).toBe(false);
    expect(entryMatches(parseQuery("size:large"), "x", true, { size: 0 })).toBe(false);
  });
  it("a filter alone is a search; dates resolve on the local day", () => {
    expect(queryEmpty(parseQuery("date:today", NOW))).toBe(false);
    const q = parseQuery("date:today", NOW);
    expect(q.after).toBe(new Date(2026, 11, 1).getTime());
    const y = parseQuery("date:yesterday", NOW);
    expect([y.after, y.before]).toEqual([new Date(2026, 10, 30).getTime(), new Date(2026, 11, 1).getTime()]);
    const m = parseQuery("date:2026-11", NOW);
    expect([m.after, m.before]).toEqual([new Date(2026, 10, 1).getTime(), new Date(2026, 11, 1).getTime()]);
  });
  it("Rust gets the query as typed, with date words resolved to ms", () => {
    const d = diskQuery('"red skin" kind:picture date:today size:>1gb -draft', NOW);
    expect(d).toBe(`"red skin" kind:picture mt:${new Date(2026, 11, 1).getTime()}..${new Date(2026, 11, 2).getTime()} size:>1gb -draft`);
    expect(diskQuery("kind:folder x")).toBe("kind:folder x");
    expect(diskQuery(".mp3 .wav song")).toBe(".mp3 .wav song");
    expect(diskQuery("-dc:last week x", NOW)).toMatch(/^-ct:\d+\.\.\d+ x$/);
    expect(diskQuery("date:nonsense x", NOW)).toBe("x");
  });
  it("the Filters menu writes plain words", () => {
    let t = setFilter("beach ", "kind", "video");
    expect(t).toBe("beach kind:video ");
    t = setFilter(t, "kind", "picture");
    expect(filterValue(t, "kind")).toBe("picture");
    t = setFilter(t, "date", "7d");
    expect(activeFilters(t).map((f) => f.label)).toEqual(["Kind: Pictures", "Date modified: Last 7 days"]);
    expect(plainWords(t)).toBe("beach");
    expect(setFilter(t, "kind", null)).toBe("beach date:7d ");
  });
});

describe("ranking and marks", () => {
  it("exact > start > word start > inside; shallow and recent first", () => {
    const q = parseQuery("beach");
    const s = (n: string, o = {}) => rankScore(q, n, false, { now: NOW, ...o });
    expect(s("beach.mp4")).toBeGreaterThan(s("beach day.mp4"));
    expect(s("beach day.txt")).toBeGreaterThan(s("sunny beach.txt"));
    expect(s("sunny beach.txt")).toBeGreaterThan(s("sunnybeach.txt"));
    expect(s("beach.txt", { depth: 0 })).toBeGreaterThan(s("beach.txt", { depth: 8 }));
    expect(s("beach.txt", { modified: NOW - DAY })).toBeGreaterThan(s("beach.txt", { modified: NOW - 400 * DAY }));
    expect(depthBelow("C:\\a\\b\\c\\x.txt", "C:\\a")).toBe(2);
    expect(depthBelow("C:\\a\\x.txt", "C:\\a")).toBe(0);
  });
  it("marks every typed word, merged", () => {
    const q = parseQuery("beach sun");
    expect(matchRanges("Sunny Beach sunset.mp4", q)).toEqual([[0, 3], [6, 11], [12, 15]]);
    expect(splitMarks("a beach", q)).toEqual([{ t: "a ", hit: false }, { t: "beach", hit: true }]);
    expect(splitMarks("x", null)).toEqual([{ t: "x", hit: false }]);
  });
});

describe("address bar", () => {
  it("pieces for drives, network and long paths", () => {
    expect(addressPieces("C:\\Users\\Alex\\Videos").map((p) => p.label)).toEqual(["C:", "Users", "Alex", "Videos"]);
    expect(addressPieces("C:\\")[0]).toMatchObject({ label: "C:", path: "C:\\", root: true });
    const net = addressPieces("\\\\nas\\clips\\2026");
    expect(net.map((p) => p.label)).toEqual(["\\\\nas", "clips", "2026"]);
    expect(net[0].link).toBe(false);
    expect(net[1].path).toBe("\\\\nas\\clips");
    expect(addressPieces("\\\\?\\C:\\very\\long").map((p) => p.label)).toEqual(["C:", "very", "long"]);
    expect(displayPath("\\\\?\\UNC\\nas\\x")).toBe("\\\\nas\\x");
    expect(addressPieces("D:/Clips/ünï 文件").map((p) => p.label)).toEqual(["D:", "Clips", "ünï 文件"]);
  });
  it("folds the middle, never the folder you are in", () => {
    const w = [40, 60, 60, 60, 60, 80];
    expect(foldPieces(w, 1000, 28)).toEqual({ keep: [0, 1, 2, 3, 4, 5], ellipsisAt: -1 });
    const f = foldPieces(w, 260, 28);
    expect(f.keep[0]).toBe(0);
    expect(f.keep).toContain(5);
    expect(f.keep).toEqual([0, 4, 5]);
    expect(f.ellipsisAt).toBe(4);
    // Too narrow for both: only the folder stays; the drive folds into the "…" menu before it.
    expect(foldPieces(w, 90, 28)).toEqual({ keep: [5], ellipsisAt: 5 });
  });
  it("typed places, shell names and variables", () => {
    expect(placeOfText("lastshot://clips/recent")).toEqual({ kind: "recent" });
    expect(placeOfText("lastshot://clips/tag/ace%20clutch")).toEqual({ kind: "tag", tag: "ace clutch" });
    expect(placeOfText("This PC")).toEqual({ kind: "pc" });
    expect(placeOfText("C:\\x")).toBeNull();
    // A broken % never throws: taken as typed.
    expect(placeOfText("lastshot://clips/tag/100%")).toEqual({ kind: "tag", tag: "100%" });
    expect(expandTyped("shell:downloads", "C:\\Users\\Alex")).toBe("C:\\Users\\Alex\\Downloads");
    expect(expandTyped("%USERPROFILE%\\Videos", "C:\\Users\\Alex")).toBe("C:\\Users\\Alex\\Videos");
    expect(expandTyped("~\\Desktop", "C:\\Users\\Alex")).toBe("C:\\Users\\Alex\\Desktop");
    expect(expandTyped('"D:\\Clips"', null)).toBe("D:\\Clips");
  });
  it("This PC needs two letters or a filter", () => {
    expect(worthPcSearch(parseQuery("b"))).toBe(false);
    expect(worthPcSearch(parseQuery("be"))).toBe(true);
    expect(worthPcSearch(parseQuery("*.?"))).toBe(false);
    expect(worthPcSearch(parseQuery("ab*.mp4"))).toBe(true);
    expect(worthPcSearch(parseQuery("kind:video"))).toBe(true);
    expect(worthPcSearch(parseQuery("size:large"))).toBe(true);
  });
  it("the scope in force at each place", () => {
    expect(scopeAt("below", { kind: "recent" })).toBe("library");
    expect(scopeAt("pc", { kind: "all" })).toBe("pc");
    expect(scopeAt("here", { kind: "pc" })).toBe("pc");
    expect(scopeAt("here", { kind: "folder", path: "C:\\" })).toBe("here");
  });
});
