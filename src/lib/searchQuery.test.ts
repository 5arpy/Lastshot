import { describe, expect, it } from "vitest";
import table from "./search-cases.json";
import { describeQuery, diskQuery, entryMatches, lex, matchDiskEntry, matchName, parseQuery, queryEmpty, rustQuery } from "./searchQuery";

const { now, fixtures, cases } = table as unknown as {
  now: number;
  fixtures: { name: string; path: string; dir: boolean; size?: number; modified: number; created: number; game?: string; tags?: string[]; duration?: number; res?: number }[];
  cases: { q: string; disk?: string; hits: string[]; diskHits?: string[] }[];
};
const utc = new Date(now).getTimezoneOffset() === 0;
const digits = (s: string) => s.replace(/\d+/g, "N");

describe("the case table (search-cases.json, shared with Rust and the stub)", () => {
  for (const c of cases) {
    it(c.q, () => {
      const q = parseQuery(c.q, now);
      const hits = fixtures.filter((f) => entryMatches(q, f.name, f.dir, { ...f, extra: f.game })).map((f) => f.name);
      expect(hits).toEqual(c.hits);
      const sent = diskQuery(c.q, now);
      if (c.disk !== undefined) expect(utc ? sent : digits(sent)).toBe(utc ? c.disk : digits(c.disk));
      else expect(sent).toBe(c.q);
      // What the stub's disk search does with what the app sends.
      const dq = parseQuery(sent, now);
      const disk = fixtures.filter((f) => matchDiskEntry(dq, f)).map((f) => f.name);
      expect(disk).toEqual(c.diskHits ?? c.hits);
    });
  }
});

describe("the grammar's edges", () => {
  it("Rust is sent the query as typed, dates resolved (fs_search.rs parses the same grammar)", () => {
    expect(rustQuery(".mp3 .wav >5mb song -draft", now)).toBe(".mp3 .wav >5mb song -draft");
    expect(rustQuery("path:music (red|blue)", now)).toBe("path:music (red|blue)");
    expect(rustQuery("x date:today", now)).toMatch(/^x mt:\d+\.\.\d+$/);
    expect(rustQuery("", now)).toBe("");
  });
  it("odd input is text, never an error", () => {
    for (const s of ['"', "(", ")", "|", "-", "!", "( | )", '"a', "a)", "clip(1)", "--x", "OR", "NOT", "ext:", "size:", "date:", "\\\\", "C:\\", "*", "..", ">"]) {
      expect(() => parseQuery(s, now)).not.toThrow();
      expect(() => describeQuery(s, now)).not.toThrow();
      expect(() => diskQuery(s, now)).not.toThrow();
    }
    expect(matchName("clip(1)", "my clip(1).mp4")).toBe(true);
    expect(lex("a)").map((t) => t.v)).toEqual(["a)"]);
  });
  it("only a key without a value or a lone not is empty", () => {
    expect(queryEmpty(parseQuery("-x"))).toBe(true);
    expect(queryEmpty(parseQuery("ext:"))).toBe(true);
    expect(queryEmpty(parseQuery("size:big"))).toBe(true);
    expect(queryEmpty(parseQuery("folder:"))).toBe(false);
    expect(queryEmpty(parseQuery(".mp3"))).toBe(false);
    expect(queryEmpty(parseQuery("C:\\Music"))).toBe(false);
  });
  it("the flat summary older callers read", () => {
    const q = parseQuery("beach -draft *.mp4 .mov >1gb game:val C:\\Clips", now);
    expect(q.words).toEqual(["beach"]);
    expect(q.not).toEqual(["draft"]);
    expect(q.exts.sort()).toEqual(["mov", "mp4"]);
    expect(q.minSize).toBe(1024 ** 3 + 1);
    expect(q.games).toEqual(["val"]);
    expect(q.under).toBe("c:\\clips");
  });
  it("matchName is the one-line test for lists of names", () => {
    expect(matchName("", "x")).toBe(true);
    expect(matchName(".mp3 .wav", "a.WAV")).toBe(true);
    expect(matchName(".mp3", "a.mp3.bak")).toBe(false);
    expect(matchName(".mp3", "folder.mp3", true)).toBe(false);
    expect(matchName("ace", "clip.mp4", false, "Valorant | ace")).toBe(true);
  });
  it("a fact an entry does not have never matches", () => {
    const q = parseQuery(">1kb", now);
    expect(entryMatches(q, "Music", true, { size: 5000 })).toBe(false);
    expect(entryMatches(q, "a.txt", false, {})).toBe(false);
    expect(entryMatches(parseQuery("tag:ace"), "a.mp4", false, {})).toBe(false);
    expect(entryMatches(parseQuery("folder:music"), "a.mp3", false, {})).toBe(false);
  });
  it("describes itself in words, one chip per part", () => {
    const d = describeQuery(".mp3 .wav >20mb song", now);
    expect(d.sentence).toBe(".mp3 or .wav, over 20 MB, song");
    expect(d.chips.map((c) => c.remove)).toEqual([">20mb song", ".mp3 .wav song", ".mp3 .wav >20mb"]);
    expect(describeQuery("kind:music -draft date:lastweek", now).sentence).toBe("audio, not draft, modified last week");
    expect(describeQuery("size:large", now).sentence).toBe("large (128 MB to 1 GB)");
    expect(describeQuery("", now)).toEqual({ chips: [], sentence: "" });
  });
});
