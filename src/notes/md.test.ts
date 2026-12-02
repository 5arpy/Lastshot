import { describe, expect, it } from "vitest";
import { cardFields, cardRaw, exportMarkdown, fileSafe, headings, listLine, makeTask, nextPrefix, parseDoc, parseStamp, serializeDoc, tagsOf, toggleTask } from "./md";
import { noteAddress, noteIdOf } from "./api";
import { pageOf, pageTitle } from "../lib/pages";
import { filterEntries, sortEntries } from "./cards";
import { pieces } from "./render";

const SAMPLE = `# Title

Some text
over two lines

- [ ] one
- [x] two

\`\`\`lsclip
path: D:\\Clips\\a.mp4
len: 28.0
\`\`\`
\`\`\`js
const a = 1;

const b = 2;
\`\`\`

last`;

describe("note blocks", () => {
  it("round-trips any text exactly, blank lines and trailing newlines included", () => {
    for (const t of ["", "\n", "a", "a\n", "a\n\n\nb", "\n\n# x\n\n\n", SAMPLE, SAMPLE + "\n", "```js\nunclosed\n\ntext", "a\r\nb\r\n\r\nc"]) {
      expect(serializeDoc(parseDoc(t))).toBe(t.replace(/\r\n?/g, "\n"));
    }
  });

  it("cuts a note into text blocks and cards, keeping a code fence whole", () => {
    const d = parseDoc(SAMPLE);
    expect(d.blocks.map((b) => b.kind)).toEqual(["text", "text", "text", "clip", "text", "text"]);
    expect(d.blocks[4].raw).toContain("const b = 2;");
    expect(cardFields(d.blocks[3].raw)).toEqual({ path: "D:\\Clips\\a.mp4", len: "28.0" });
  });

  it("writes a card back as plain key: value lines", () => {
    const raw = cardRaw("folder", { path: "D:\\Clips", sort: "date", filter: "" });
    expect(raw).toBe("```lsfolder\npath: D:\\Clips\nsort: date\n```");
    expect(parseDoc(raw).blocks[0].kind).toBe("folder");
  });

  it("finds headings, tags and times", () => {
    expect(headings(parseDoc("# A\n\ntext\n\n## B ##\n```\n# not\n```")).map((h) => [h.level, h.text])).toEqual([[1, "A"], [2, "B"]]);
    expect(tagsOf("hi #aim and #Valorant\n# heading\n```\n#code\n```\nissue #12")).toEqual(["aim", "valorant"]);
    expect(parseStamp("1:42")).toBe(102);
    expect(parseStamp("1:02:03")).toBe(3723);
    expect(parseStamp("42")).toBeNull();
  });
});

describe("lists and tasks", () => {
  it("continues a list the way editors do", () => {
    expect(nextPrefix(listLine("- item")!)).toBe("- ");
    expect(nextPrefix(listLine("  3. third")!)).toBe("  4. ");
    expect(nextPrefix(listLine("- [x] done")!)).toBe("- [ ] ");
    expect(listLine("plain")).toBeNull();
    expect(listLine("- ")?.rest).toBe("");
  });

  it("ticks and makes tasks", () => {
    expect(toggleTask("- [ ] a")).toBe("- [x] a");
    expect(toggleTask("  * [x] a")).toBe("  * [ ] a");
    expect(toggleTask("a")).toBeNull();
    expect(makeTask("a")).toBe("- [ ] a");
    expect(makeTask("- a")).toBe("- [ ] a");
    expect(makeTask("- [ ] a")).toBe("- [x] a");
  });
});

describe("export and names", () => {
  it("copies as Markdown with cards as readable lines", () => {
    const out = exportMarkdown("# T\n\n```lsclip\npath: D:\\a\\b.mp4\ntitle: Ace\nat: 1:02\n```\n\ntext");
    expect(out).toContain("**Clip: Ace at 1:02**");
    expect(out).not.toContain("```");
  });
  it("makes safe file names", () => {
    expect(fileSafe("Review: round 3?")).toBe("Review round 3");
    expect(fileSafe("  ...  ")).toBe("");
  });
});

describe("addresses", () => {
  it("turns a note id into a tab address and back", () => {
    const a = noteAddress("Games/Valorant/Crosshair & aim #1", 12);
    expect(a).toBe("lastshot://notes/Games/Valorant/Crosshair%20%26%20aim%20%231#L12");
    const p = pageOf(a);
    expect(p.kind).toBe("notes");
    expect(p.hash).toBe("L12");
    expect(noteIdOf(p.sub)).toBe("Games/Valorant/Crosshair & aim #1");
    expect(pageTitle(a)).toBe("Crosshair & aim #1");
    expect(pageTitle("lastshot://notes")).toBe("Notes");
    expect(noteAddress(null)).toBe("lastshot://notes");
    expect(noteIdOf(undefined)).toBeNull();
  });
});

describe("rendering pieces", () => {
  it("reads headings, tasks, quotes, tables and code from a block", () => {
    const ps = pieces("# H\n- [x] done\n> quote\n| a | b |\n| --- | --- |\n| 1 | 2 |\n```\ncode\n```");
    expect(ps.map((p) => p.t)).toEqual(["h", "li", "q", "table", "code"]);
    const li = ps[1] as { task: string; text: string; off: number };
    expect(li.task).toBe("x");
    expect(li.text).toBe("done");
    expect("# H\n- [x] done".slice(li.off, li.off + 4)).toBe("done");
  });
});

describe("live folder block", () => {
  const e = (name: string, size: number, modifiedMs: number, dir = false) => ({ name, path: `D:\\x\\${name}`, dir, size, modifiedMs, hidden: false, readonly: false });
  const list = [e("b.mp4", 30_000_000, 2), e("a.mp4", 10_000_000, 3), e("sub", 0, 1, true), e("c.png", 500, 4)];
  it("sorts with folders first and keeps that when descending", () => {
    expect(sortEntries(list, "name", false).map((x) => x.name)).toEqual(["sub", "a.mp4", "b.mp4", "c.png"]);
    expect(sortEntries(list, "date", true).map((x) => x.name)).toEqual(["sub", "c.png", "a.mp4", "b.mp4"]);
    expect(sortEntries(list, "size", true).map((x) => x.name)).toEqual(["sub", "b.mp4", "a.mp4", "c.png"]);
  });
  it("filters by words and by size", () => {
    expect(filterEntries(list, "mp4").map((x) => x.name)).toEqual(["b.mp4", "a.mp4"]);
    expect(filterEntries(list, ">20mb").map((x) => x.name)).toEqual(["b.mp4"]);
    expect(filterEntries(list, "mp4 <20mb").map((x) => x.name)).toEqual(["a.mp4"]);
    expect(filterEntries(list, "  ")).toHaveLength(4);
  });
});
