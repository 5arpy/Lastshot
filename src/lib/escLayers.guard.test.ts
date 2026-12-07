// Esc peels one layer (card app-keys-after-click T12). A window or document keydown listener that handles Escape
// must ask the one stack (usePopupLayer, useEscClose, Dialog, PopPanel, escOwner, layerCount) or the key owner
// (fieldOwnsEsc, keyOwner), else two layers close on one press. A file outside the stack is listed in OUTSIDE with
// the reason it is allowed; a new file fails here, and a listed one that joins the stack fails until it is taken off the list
// (the list only gets shorter). The first baseline is the 21 files counted on 2026-12-03; slice B moves the viewer's.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? (n === "stub" ? [] : sources(p)) : /\.tsx?$/.test(p) && !/\.test\.tsx?$/.test(p) ? [p] : [];
  });
}
const base = (p: string) => p.split(/[\\/]/).slice(-2).join("/");
const LISTENS = /addEventListener\(\s*["']keydown["']/;
const STACK = /usePopupLayer|useEscClose|<Dialog\b|<PopPanel\b|escOwner|layerCount|fieldOwnsEsc|keyOwner/;

/** Files whose own Esc is not (yet) on the stack, and why. Take a file off this list when it joins the stack. */
export const OUTSIDE: Record<string, string> = {
  "annotate/AnnotationLayer.tsx": "a drawing gesture and its text box end with Esc (the markup key table steps back one thing)",
  "annotate/CropBox.tsx": "an open tool layer: data-layer-keys declares Enter and Esc (card T25)",
  "components/LiveHub.tsx": "the hub over a game has its own window and key table",
  "components/ModuleAsk.tsx": "a first-run card of its own window",
  "components/ModulePicker.tsx": "a first-run card of its own window",
  "components/NumberField.tsx": "its own scrub gesture (Esc puts the value back)",
  "components/ShortcutsSettings.tsx": "recording a key: Esc cancels the recording",
  "components/SnipHub.tsx": "slice E: the hub's panels (data-esc-layer)",
  "components/SnipOverlay.tsx": "slice E: the snip's own layers",
  "components/TabStrip.tsx": "a tab drag: Esc puts the tab back",
  "lib/shortcuts.ts": "the key table itself",
  "notes/NotesPage.tsx": "slice D: Notes focus mode",
  "notes/pickers.tsx": "slice D: Notes pickers",
  "popout/ShowOverPicker.tsx": "slice F: the pop-out picker",
  "viewer/AnimBar.tsx": "a drag gesture",
  "viewer/SubOverlay.tsx": "a subtitle drag and its text box",
  "viewer/Viewer.tsx": "slice C: the viewer shell's Esc (leaves full screen, then the layers)",
};

describe("guard: Esc handled outside the stack (card T12)", () => {
  const files = sources("src").filter((p) => /Escape/.test(readFileSync(p, "utf8")) && LISTENS.test(readFileSync(p, "utf8")));
  const outside = files.filter((p) => !STACK.test(readFileSync(p, "utf8"))).map(base).sort();
  it("no new file handles Esc on the window without the stack", () => {
    expect(outside.filter((f) => !(f in OUTSIDE))).toEqual([]);
  });
  it("a listed file that joined the stack is taken off the list", () => {
    expect(Object.keys(OUTSIDE).filter((f) => !outside.includes(f))).toEqual([]);
  });
});
