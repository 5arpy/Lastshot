import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Lit means on screen (card: playlist, T10). Every light, tick, label and tooltip in the viewer reads a SHOWN value
 * (listShown, mediaShown, toolsShown), never the wish flag (`panel`, `mediaPanel`, `tools`) that clean view, full
 * screen and hide-everything leave on while nothing is drawn. The 2026-12-02 fix patched one button; this scan holds all.
 */
const src = readFileSync(new URL("./ClipViewer.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const lines = src.split("\n");

const WISH = /\b(panel|mediaPanel|tools)\b/;
/** Lines that decide a light, a tick, a label or a tooltip. */
const SHOWN_USE = [/aria-pressed=\{/, /\bon: /, /"(Close|Hide)[^"]*"/, /(Close|Hide)[^"`]*["`]\s*:/, /\? "(Close|Hide)/];

describe("viewer lights read what is drawn", () => {
  it("defines one shown value per dock", () => {
    expect(src).toContain("const playlistOn = playlistShown(panel && !modeOff.panel, docksHidden);");
    expect(src).toContain("const mediaOn = mediaShown(mediaPanel && !modeOff.media, docksHidden, isPicture);");
    expect(src).toMatch(/const toolsShown = tools && !isSound && !zen && !missing;/);
  });

  it("no aria-pressed, tick or Close/Hide label reads panel, mediaPanel or tools", () => {
    const bad: string[] = [];
    lines.forEach((l, i) => {
      if (!SHOWN_USE.some((r) => r.test(l))) return;
      // Strip the shown names so `listShown` etc. never match, then look for a bare wish flag in the deciding part.
      const stripped = l.replace(/\b(playlistOn|listLit|mediaOn|toolsShown|setPanel|setMediaPanel|setTools|toggleTools|togglePanel|toggleMedia)\b/g, "");
      const m = stripped.match(/(?:aria-pressed=\{|\bon: |\? "(?:Close|Hide)[^"]*" : |(?:Close|Hide)[^"`]*["`] : )[^}]*$/);
      const part = m ? m[0] : "";
      const label = stripped.match(/label: ([a-zA-Z.!]+)\s*\?\s*"(?:Close|Hide)/);
      if ((part && WISH.test(part.split(/run:|onClick/)[0])) || (label && WISH.test(label[1]))) bad.push(`ClipViewer.tsx:${i + 1}: ${l.trim().slice(0, 110)}`);
    });
    expect(bad).toEqual([]);
  });

  it("the Playlist button, its tooltip and the side panel all use listShown", () => {
    expect(src).toMatch(/aria-pressed=\{listLit\}/);
    expect(src).toMatch(/title=\{tip\(listLit \? "Close the playlist"/);
    expect(src).toMatch(/\{playlistOn && \(\s*<SidePanel/);
    expect(src).toMatch(/label: listLit \? "Close the playlist" : "Show the playlist"[^\n]*on: listLit/);
  });

  it("the playlist light also needs its own tab in front (a list of your own on the Folder tab is unlit)", () => {
    expect(src).toMatch(/const listLit = playlistOn && !ownOnFolder;/);
    expect(src).toMatch(/const ownOnFolder = playlistOn && !q\.folderMode && sideP\.tab === "folder";/);
    expect(src).toMatch(/if \(ownOnFolder\) \{\s*modulePrefs\.setSide\(\{ tab: "queue" \}\);/);
    expect(src).toMatch(/\{mediaOn && \(/);
  });

  it("a button that takes the accent colour is a toggle and says so with aria-pressed", () => {
    const bad: string[] = [];
    const chunks = src.split("<button").slice(1);
    for (const c of chunks) {
      const open = c.slice(0, c.search(/>\s*\n/) < 0 ? 600 : c.search(/>\s*\n/));
      // Value readouts (a cut mark that is set, a speed that is not 1x) are not toggles.
      if (/(cut[.][ab]|settings[.]speed)/.test(open)) continue;
      if (/&& "[^"]*(bg-accent\/\d+|text-accent-fg)/.test(open) && !/aria-pressed|aria-expanded|aria-checked/.test(open)) bad.push(open.replace(/\s+/g, " ").slice(0, 120));
    }
    expect(bad).toEqual([]);
  });

  it("every pressed toggle in the bar has one look, kept under the pointer (F25)", () => {
    expect(src).toContain('const LIT = "bg-accent/15 text-accent-fg hover:bg-accent/25 hover:text-accent-fg";');
    expect(src.split("<button").slice(1).filter((c) => c.slice(0, 400).includes('&& "bg-accent/15 text-accent-fg'))).toEqual([]);
    expect(src).toContain("listLit ? LIT : panel");
  });

  it("the time keeps one format playing and paused (F33)", () => {
    expect(src).toContain("{clock(time, true, fps)}");
    expect(src).not.toContain("clock(time, !playing");
  });

  it("one press moves one item: only a file that is not there is skipped (F53)", () => {
    expect(src).toContain('const gone = missing.kind === "missing" || missing.kind === "drive-gone" || missing.kind === "share-offline";');
    expect(src).toContain("if (w && gone && w.n < q.items.length - 1)");
    expect(src).toContain('testid: "viewer-missing-next", off: noNext');
    expect(src).toContain('testid: "viewer-missing-prev", off: noPrev');
  });
});
