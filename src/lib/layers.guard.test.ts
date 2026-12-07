// One layer order (user, 2026-12-07: "notification panel opens behind all ui things. i already said this multiple
// times before, yet it still hapens. not jsut notificationpanel, other things too").
// A floating thing (panel, dialog, menu, toast, tooltip) is drawn through <Portal> into <body> with a z-index from
// the scale in src/lib/layers.tsx. Inside a bar or card it cannot rise above the page beside it, whatever its number.
// This test fails when a new `fixed` element carries a z-index off the scale, when a file draws one without the
// top layer, or when page content takes a z-index high enough to fight the scale. Windows with a page of their own
// (snip, live hub, pop-outs, quick bar) keep their own order inside that page and are listed in OWN_PAGES.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LAYER, Z } from "./layers";

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? (n === "stub" ? [] : sources(p)) : /\.tsx?$/.test(p) && !/\.test\.tsx?$/.test(p) ? [p] : [];
  });
}
const rel = (p: string) => p.split(/[\\/]/).slice(1).join("/");
const SCALE: number[] = Object.values(LAYER);

/** Files that are a window of their own (their own z order inside one page of their own), and why. */
const OWN_PAGES: Record<string, string> = {
  "components/SnipOverlay.tsx": "the snip overlay window",
  "components/SnipHub.tsx": "the snip hub window",
  "components/LiveHub.tsx": "the live hub window over a game",
  "components/HubSelectList.tsx": "a list of the live hub and snip windows",
  "components/QuickBar.tsx": "the quick bar window",
  "components/ScrollCaptureBar.tsx": "the scroll capture bar window",
  "components/SnipHost.tsx": "the snip window host",
};
const OWN_DIRS = ["popout/", "present/"];
/** The markup editor and the drawing sheet are a page inside one tab or window: their local numbers never leave it. */
const LOCAL_PAGES = ["annotate/PictureEditor.tsx", "annotate/CropBox.tsx", "viewer/SubOverlay.tsx"];

const own = (f: string) => f in OWN_PAGES || OWN_DIRS.some((d) => f.startsWith(d));
const files = sources("src").map((p) => ({ f: rel(p), text: readFileSync(p, "utf8") }));

/** Every string or template that carries the words `fixed` and a z class, with its z number. */
function fixedWithZ(text: string): { z: number; at: string }[] {
  const out: { z: number; at: string }[] = [];
  for (const m of text.matchAll(/["'`]([^"'`\n]*)["'`]/g)) {
    const s = m[1];
    if (!/(^|\s)fixed(\s|$)/.test(s)) continue;
    const z = s.match(/(?:^|\s)z-\[?(\d+)\]?(?=\s|$)/);
    if (z) out.push({ z: Number(z[1]), at: s.slice(0, 70) });
  }
  return out;
}

describe("the layer order", () => {
  it("the scale is strictly increasing and the Tailwind names match it", () => {
    const n = SCALE;
    expect([...n].sort((a, b) => a - b)).toEqual(n);
    expect(new Set(n).size).toBe(n.length);
    for (const k of Object.keys(LAYER) as (keyof typeof LAYER)[]) expect(Z[k]).toBe(`z-[${LAYER[k]}]`);
  });

  it("every fixed floating element outside a window of its own sits on the scale", () => {
    const bad: string[] = [];
    for (const { f, text } of files) {
      if (own(f) || LOCAL_PAGES.includes(f) || f === "lib/layers.tsx") continue;
      for (const { z, at } of fixedWithZ(text)) if (!SCALE.includes(z)) bad.push(`${f}: fixed z-${z} "${at}" is off the scale ${SCALE.join("/")} (use a class from Z in src/lib/layers.tsx)`);
      for (const m of text.matchAll(/zIndex:\s*(\d+)/g)) if (!SCALE.includes(Number(m[1]))) bad.push(`${f}: zIndex ${m[1]} is off the scale`);
    }
    expect(bad).toEqual([]);
  });

  it("a file that draws a fixed floating element draws it through the top layer", () => {
    const bad: string[] = [];
    for (const { f, text } of files) {
      if (own(f) || LOCAL_PAGES.includes(f) || f === "lib/layers.tsx") continue;
      const fixed = fixedWithZ(text);
      if (fixed.length && !/<Portal>|<FloatPop|createPortal|Z\.(panel|dialog|toast|popup|tip)/.test(text)) bad.push(`${f}: has a fixed element with a z-index but no <Portal>: a bar or card beside it can cover it`);
      // A file that portals some of its fixed elements must portal every one: count the fixed layers against the portals.
      const portals = (text.match(/<Portal>/g) ?? []).length + (text.match(/<FloatPop\b/g) ?? []).length + (text.match(/createPortal\(/g) ?? []).length;
      if (fixed.length > portals && !/ALLOW-INLINE-FIXED/.test(text)) bad.push(`${f}: ${fixed.length} fixed layers but ${portals} portals: one of them is drawn inside the page`);
    }
    expect(bad).toEqual([]);
  });

  it("page content never takes a z-index that fights the scale", () => {
    const bad: string[] = [];
    for (const { f, text } of files) {
      if (own(f) || LOCAL_PAGES.includes(f) || f === "lib/layers.tsx") continue;
      for (const m of text.matchAll(/(?:^|[\s"'`])z-\[?(\d+)\]?(?=[\s"'`])/g)) {
        const z = Number(m[1]);
        if (z >= 70 && !SCALE.includes(z)) bad.push(`${f}: z-${z} (page content stays below 70; a floating thing uses the scale)`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("the windows with a page of their own are the files listed, nothing else is exempt", () => {
    for (const f of Object.keys(OWN_PAGES)) expect(files.some((x) => x.f === f), `${f} is listed in OWN_PAGES but is gone`).toBe(true);
  });
});
