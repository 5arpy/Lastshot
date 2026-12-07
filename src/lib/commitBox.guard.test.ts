import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Card app-keys-after-click T19: no raw box. A text box in these files is one of
 *  - a commit box (`useCommitBox` / `NameBox`: Enter, Esc, Tab, click end it the same way),
 *  - a live field (`data-live-box`: a search or filter, it commits nothing),
 *  - a form field (`data-form-field`: ends with its dialog's own buttons).
 * Anything else (an `<input>` with its own onBlur / onKeyDown commit) fails here.
 */
const FILES = [
  "src/components/ExplorerUi.tsx",
  "src/components/ClipsExplorer.tsx",
  "src/notes/NoteTree.tsx",
  "src/notes/NotesPage.tsx",
  "src/notes/cards.tsx",
  "src/editor/Inspector.tsx",
  "src/editor/ItemContent.tsx",
  "src/components/RecordingSettings.tsx",
  "src/editor/EditorView.tsx",
  "src/editor/TimeBox.tsx",
  "src/components/NameBox.tsx",
];

const raw = (file: string): string[] => {
  const src = readFileSync(file, "utf8");
  const out: string[] = [];
  for (const m of src.matchAll(/<(input|textarea)\b([^>]*?)(\/?>)/gs)) {
    const body = m[2];
    const rest = src.slice(m.index!, m.index! + 900);
    const decl = body + rest.slice(0, rest.indexOf("/>") + 2);
    if (/type=["'](checkbox|radio|range|color|file)["']/.test(decl)) continue;
    if (/\{\.\.\.(box\.)?props\}|data-commit-box|data-live-box|data-form-field/.test(decl)) continue;
    out.push(`${file}:${src.slice(0, m.index).split("\n").length}`);
  }
  return out;
};

describe("commitBox guard (card T19)", () => {
  it("lists 0 raw boxes in the files of slice D", () => {
    expect(FILES.flatMap(raw)).toEqual([]);
  });
  it("the name boxes go through NameBox and checkName", () => {
    for (const f of ["src/components/ClipsExplorer.tsx", "src/notes/NotesPage.tsx", "src/editor/Inspector.tsx"]) expect(readFileSync(f, "utf8")).toContain("<NameBox");
  });
});
