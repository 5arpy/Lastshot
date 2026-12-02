/**
 * Built-in keys never fight: no combo twice in one tab (in one context), and
 * no tab default on an app-wide key. Every scope's key table is imported here;
 * a new scope imports its table too and this test covers it.
 */
import { describe, expect, it } from "vitest";
import { allShortcuts, findClashes, splitKeys } from "./shortcuts";
import { APP_KEYS, APP_SCOPE } from "./appKeys";
import "../components/clipsKeys";
import "../viewer/keys";
import "../viewer/clipKeys";
import "../annotate/markupKeys";
import "../notes/notesKeys";
import "../textview/textKeys";
import "../popout/frameKeys";
import { DRAW_KEYS, EDITOR_KEYS, SNIP_KEYS } from "../editor/keyTables";

const defaults = () => allShortcuts().map((s) => ({ scope: s.scope, id: s.id, label: s.label, keys: s.defaultKeys, context: s.context, mouse: s.mouse }));

describe("default shortcuts", () => {
  it("covers every scope's table", () => {
    const scopes = new Set(allShortcuts().map((s) => s.scope));
    // "draw" (Draw on screen) is in Plus only.
    for (const s of [APP_SCOPE, "clips", "viewer", "clipview", "frame", "editor", "snip", "draw"]) expect(scopes.has(s), s).toBe(true);
    expect(EDITOR_KEYS.length).toBeGreaterThan(80);
    expect(SNIP_KEYS.length).toBeGreaterThan(20);
  });

  it("have no clashes (same tab, or a tab on an app-wide key)", () => {
    // A page keeps a shell key only for its reference app's muscle memory
    // (APP-MODEL 2.7 / 10.1): the Editor's Alt+Left/Right (Premiere's nudge)
    // and Ctrl+Shift+A (Deselect all), Ctrl+N / Ctrl+O (new / open a project). The shell commands keep a mouse path
    // and a second key there (mouse 4/5 and the arrows; the address bar).
    const allowed = /^(Alt\+(Left|Right): global\/(back|forward) vs editor\/nudge-(left|right)-one-frame|Ctrl\+Shift\+A: global\/tab-search vs editor\/.+|Ctrl\+O: global\/open-file vs editor\/open-a-project-file|Ctrl\+N: global\/new-window vs editor\/new-project)$/;
    const clashes = findClashes(defaults(), APP_SCOPE)
      .map((c) => `${c.combo}: ${c.a.scope}/${c.a.id} vs ${c.b.scope}/${c.b.id}`)
      .filter((c) => !allowed.test(c));
    expect(clashes).toEqual([]);
  });

  it("app-wide keys are standards or three-key Ctrl+Shift combos (no Ctrl+Alt+letter)", () => {
    const standard = /^(F1|F6|\/|\?|Ctrl\+W|Ctrl\+F4|Ctrl\+T|Ctrl\+L|Alt\+D|Ctrl\+[1-9]|Ctrl\+(Shift\+)?Tab|Ctrl\+Page(Up|Down)|Ctrl\+Shift\+Page(Up|Down)|Ctrl\+N|Ctrl\+O|Browser(Back|Forward)|Alt\+(Left|Right)|Ctrl\+\+|Ctrl\+_)$/;
    for (const k of APP_KEYS.filter((x) => !x.mouse))
      for (const c of splitKeys(k.keys)) {
        expect(/^Ctrl\+Alt\+[A-Z]$/.test(c), `${k.id}: ${c}`).toBe(false);
        expect(standard.test(c) || /^Ctrl\+Shift\+[A-Z0-9]$/.test(c), `${k.id}: ${c}`).toBe(true);
      }
  });

  it("reads the editor's and snip's tables in the registry's spelling", () => {
    const ed = (label: string) => EDITOR_KEYS.find((s) => s.label === label);
    expect(ed("Split at playhead")?.keys).toBe("S | C | Ctrl+K | Ctrl+B");
    expect(ed("Bring to front")?.keys).toBe("Ctrl+}");
    expect(ed("Nudge right ten frames")?.keys).toBe(">");
    expect(ed("Zoom in")?.keys).toBe("= | +");
    expect(ed("Nudge left 1 px")).toMatchObject({ keys: "Left", context: "object" });
    expect(ed("Back one frame")?.context).toBeUndefined();
    expect(ed("Detach audio")?.keys).toBe("Ctrl+Shift+D");
    expect(SNIP_KEYS.find((s) => s.label === "Open in the editor")?.keys).toBe("Ctrl+E");
    for (const list of [EDITOR_KEYS, SNIP_KEYS, DRAW_KEYS]) expect(new Set(list.map((s) => s.id)).size).toBe(list.length);
    expect(DRAW_KEYS.find((s) => s.label === "Redo")?.keys).toBe("Ctrl+Y | Ctrl+Shift+Z");
    expect(DRAW_KEYS.some((s) => s.label === "Blur")).toBe(false);
    // The same key in two contexts of one tab is fine; in one context it is a clash.
    const c = findClashes([
      { scope: "editor", id: "a", label: "A", keys: "Left" },
      { scope: "editor", id: "b", label: "B", keys: "Left", context: "object" },
      { scope: "editor", id: "c", label: "C", keys: "Left", context: "object" },
    ]);
    expect(c.map((x) => [x.a.id, x.b.id])).toEqual([["b", "c"]]);
  });

  it("finds clashes when there are some", () => {
    const c = findClashes([
      { scope: "global", id: "a", label: "A", keys: "Ctrl+Shift+U" },
      { scope: "clips", id: "b", label: "B", keys: "ctrl+shift+u" },
      { scope: "clips", id: "c", label: "C", keys: "F2" },
      { scope: "clips", id: "d", label: "D", keys: "F2 | F3" },
      { scope: "viewer", id: "e", label: "E", keys: "F3" },
    ]);
    expect(c.map((x) => [x.combo, x.kind])).toEqual([
      ["Ctrl+Shift+U", "app-wide"],
      ["F2", "same-scope"],
    ]);
  });
});
