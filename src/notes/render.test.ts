import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { inline, INLINE_MAX_CHARS, RenderBlock, type RenderCtx } from "./render";
import { parseDoc } from "./md";
import { WELCOME_NOTE } from "../stub/notesWelcome";

const ctx: RenderCtx = {
  image: (rel) => `asset://${rel}`,
  onStamp: () => undefined,
  onLink: () => undefined,
  onWiki: () => undefined,
  onTag: () => undefined,
  wikiExists: () => true,
};
const html = (text: string) => renderToStaticMarkup(createElement("div", null, inline(text, ctx)));

describe("inline never loops (the welcome note freeze, 2026-12-06)", () => {
  it("bold, italic, strike and link text parse once and the rest of the line stays", () => {
    const out = html("Notes that live **beside your clips**. Everything *here* is ~~old~~ [a link](https://x.y) end");
    expect(out).toContain("<strong>beside your clips</strong>");
    expect(out).toContain("<em>here</em>");
    expect(out.match(/<strong>/g)).toHaveLength(1);
    expect(out).toContain(" end");
  });
  it("two bolds on a line stay two (the welcome note's tip line)", () => {
    const out = html("Press **/** on an empty line for every kind of block. **Ctrl+P** finds any note");
    expect(out).toContain("<strong>/</strong>");
    expect(out).toContain("<strong>Ctrl+P</strong>");
    expect(out).not.toContain("<em>");
  });
  it("nested pieces inside bold come out once", () => {
    const out = html("a **b `c` d** e **f** g");
    expect(out.match(/<strong>/g)).toHaveLength(2);
    expect(out.match(/<code/g)).toHaveLength(1);
  });
  it("a picture path with spaces shows the picture", () => {
    expect(html("![Clips saved per app](assets/clips per app.png)")).toContain('src="asset://assets/clips per app.png"');
    expect(html("![x](<assets/a b.png>)")).toContain('src="asset://assets/a b.png"');
  });
  it("a very long line is plain text, fast", () => {
    const long = "**a ".repeat(INLINE_MAX_CHARS);
    const t0 = performance.now();
    expect(inline(long, ctx)).toEqual([long]);
    const almost = "*x ".repeat(Math.floor(INLINE_MAX_CHARS / 3) - 1);
    inline(almost, ctx);
    expect(performance.now() - t0).toBeLessThan(500);
  });
  it("the real welcome note renders whole, every block, in well under a second", () => {
    const doc = parseDoc(WELCOME_NOTE);
    const t0 = performance.now();
    let size = 0;
    for (const b of doc.blocks) if (b.kind === "text") size += renderToStaticMarkup(createElement(RenderBlock, { raw: b.raw, ctx, onToggle: () => undefined, onEdit: () => undefined })).length;
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(1000);
    expect(size).toBeGreaterThan(4000);
    expect(size).toBeLessThan(200_000);
    expect(doc.blocks.filter((b) => b.kind === "clip")).toHaveLength(4);
  });
  it("broken shapes stay bounded: unclosed fences, unclosed bold, odd brackets", () => {
    for (const t of ["```lsclip\npath: x", "**never closed", "[[", "![](", "[a](", "~~~\n~~~~", "| a |\n|---|", "*".repeat(3000), "#".repeat(3000)]) {
      const doc = parseDoc(t);
      for (const b of doc.blocks) renderToStaticMarkup(createElement(RenderBlock, { raw: b.raw, ctx, onToggle: () => undefined, onEdit: () => undefined }));
    }
    expect(true).toBe(true);
  });
});
