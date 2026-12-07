/**
 * Discoverability rules, checked on the source:
 *
 * 1. Every registered keyboard action also has a mouse path (a button, a
 *    menu row or a right-click menu) that shows its key from the registry.
 *    "Shows its key from the registry" means the UI passes the action's label
 *    or id to one of the key helpers (`k`, `mi`, `tip`, `withKeys`, `keyHint`,
 *    `keyTip`, `keyOfLabel`…). Actions whose mouse path is a gesture or a
 *    slider (click, drag, the opacity slider…) are listed in KEYBOARD_ONLY
 *    with that mouse path.
 * 2. No tooltip or menu hard-codes a key ("(Ctrl+D)", `key: "F2"`): they go
 *    stale when the user rebinds it. Fixed keys that no registry owns are
 *    listed in FIXED_KEYS with the reason.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { allShortcuts } from "./shortcuts";
import "./appKeys";
import "../components/clipsKeys";
import "../viewer/keys";
import "../popout/frameKeys";
import "../editor/keyTables";
import "../annotate/markupKeys";
import { DRAW_TOOL_KEYS, EDITOR_TOOL_LABELS, HUB_LABEL, SNIP_TOOL_KEYS } from "../editor/keys";

const SRC = join(__dirname, "..");
/** Comments blanked out (line numbers kept): they are not tooltips. */
const uncomment = (t: string) =>
  t.replace(/\/\*[\s\S]*?\*\/|(^|[^:"'`])\/\/[^\n]*/g, (m: string, pre: string | undefined) => (pre ?? "") + m.slice((pre ?? "").length).replace(/[^\n]/g, " "));
const files = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((f) => f.endsWith(".tsx"))
  .map((f) => ({ path: f.split(sep).join("/"), text: uncomment(readFileSync(join(SRC, f), "utf8")) }));
const text = (path: string) => files.find((f) => f.path === path)?.text ?? "";

/** Where each scope's UI lives. */
const UI: Record<string, RegExp> = {
  global: /^(App|components\/(TitleBar|TabStrip|TabToolbar))\.tsx$/,
  clips: /^components\/(ClipsExplorer|ExplorerAddress|ExplorerNav|ExplorerUi|FolderSidebar)\.tsx$/,
  viewer: /^viewer\//,
  clipview: /^viewer\/ClipViewer\.tsx$/,
  editor: /^(editor|timeline)\/|^annotate\/StyleControls\.tsx$/,
  snip: /^components\/SnipOverlay\.tsx$|^annotate\/StyleControls\.tsx$/,
  markup: /^annotate\/(PictureEditor|StyleControls)\.tsx$/,
  draw: /^present\//,
  hub: /^components\/SnipHub\.tsx$/,
  frame: /^popout\//,
};

/** Calls that read a key from the registry; their string arguments count as covered. */
const HELPERS = /\b(k|kl|mi|t|tip|tipOf|keyText|keyOf|keyFor|editorTip|editorKey|snipKey|hubKey|hk|ck|keyHint|withKeys|keyTip|keyOfLabel|keyName|markupTip|markupKey|row)\(/g;

/** String literals passed to registry helpers in `src`. */
function coveredIn(src0: string): Set<string> {
  const out = new Set<string>();
  // The hub names its actions once (HUB_LABEL in editor/keys.ts): read the names as the literals they stand for.
  const src = src0
    .replace(/HUB_LABEL\.panels\[(\d)\]/g, (_m, i: string) => JSON.stringify(HUB_LABEL.panels[Number(i)]))
    .replace(/HUB_LABEL\[tab\]/g, `"${HUB_LABEL.home}", "${HUB_LABEL.clips}", "${HUB_LABEL.editor}"`)
    .replace(/HUB_LABEL\.(\w+)/g, (m, k: string) => (typeof (HUB_LABEL as Record<string, unknown>)[k] === "string" ? JSON.stringify((HUB_LABEL as unknown as Record<string, string>)[k]) : m));
  for (const m of src.matchAll(HELPERS)) {
    let i = (m.index ?? 0) + m[0].length;
    let depth = 1;
    const start = i;
    for (; i < src.length && depth > 0 && i - start < 400; i++) {
      if (src[i] === "(") depth++;
      else if (src[i] === ")") depth--;
    }
    for (const lit of src.slice(start, i).matchAll(/"((?:[^"\\]|\\.)*)"/g)) out.add(lit[1].replace(/\\\\/g, "\\"));
  }
  return out;
}

/**
 * Actions whose mouse path is not a button or a menu row with the key: the
 * gesture or control that does the same with the mouse.
 */
const KEYBOARD_ONLY: Record<string, string> = {
  // App-wide
  "global:address-slash": "click the address bar",
  "global:tab-1": "click the tab",
  "global:tab-2": "click the tab",
  "global:tab-3": "click the tab",
  "global:tab-4": "click the tab",
  "global:tab-5": "click the tab",
  "global:tab-6": "click the tab",
  "global:tab-7": "click the tab",
  "global:tab-8": "click the tab",
  "global:tab-9": "click the tab",
  "global:next-tab": "click the tab",
  "global:prev-tab": "click the tab",
  "global:close-window": "the window's close button",
  "global:screenshot": "the Screenshot button (its tooltip shows the system-wide hotkey)",
  // Clips
  "clips:toggle-select": "Ctrl+click",
  "clips:menu": "right-click",
  "clips:delete-permanent": "Shift+click the Delete button or the Delete menu row (their tooltips say so)",
  "clips:escape": "click empty space",
  "clips:focus-left": "click",
  "clips:focus-right": "click",
  "clips:focus-up": "click",
  "clips:focus-down": "click",
  "clips:focus-home": "scroll and click",
  "clips:focus-end": "scroll and click",
  "clips:focus-pageup": "scroll and click",
  "clips:focus-pagedown": "scroll and click",
  "clips:extend-left": "Shift+click",
  "clips:extend-right": "Shift+click",
  "clips:extend-up": "Shift+click",
  "clips:extend-down": "Shift+click",
  "clips:extend-home": "Shift+click",
  "clips:extend-end": "Shift+click",
  "clips:extend-pageup": "Shift+click",
  "clips:extend-pagedown": "Shift+click",
  // Editor (labels)
  "editor:Deselect / back to Select tool": "click empty space; the Select tool button",
  "editor:Nudge left 1 px": "drag the object",
  "editor:Nudge right 1 px": "drag the object",
  "editor:Nudge up 1 px": "drag the object",
  "editor:Nudge down 1 px": "drag the object",
  "editor:Nudge left 10 px": "drag the object",
  "editor:Nudge right 10 px": "drag the object",
  "editor:Nudge up 10 px": "drag the object",
  "editor:Nudge down 10 px": "drag the object",
  "global:go-home": "click the tab",
  "global:go-clips": "click the tab",
  "global:go-editor": "click the tab",
  "global:go-studio": "click the tab",
  "global:go-notes": "click the tab",
  "global:go-audio": "click the tab",
  "global:go-settings": "click the tab",
  // Snip and Draw
  "snip:The window under the mouse": "click the window",
  "snip:Edit the selected text, or copy and close": "double-click the text; the Copy button",
  "snip:Select all objects": "drag a box with the Select tool",
  // Draw: the swatch tooltips build the label from the palette index.
  "draw:Colour 2 (yellow)": "the colour swatches",
  "draw:Colour 3 (green)": "the colour swatches",
  "draw:Colour 4 (blue)": "the colour swatches",
  "draw:Colour 5 (purple)": "the colour swatches",
  "draw:Colour 6 (white)": "the colour swatches",
  "draw:Colour 7 (black)": "the colour swatches",
  "draw:Whiteboard": "More ▸ Behind the drawing (the row shows its key)",
  "draw:Blackboard": "More ▸ Behind the drawing (the row shows its key)",
  // Frames (boards take keys; picture and clip frames use the strip and the menu)
  "frame:leave-full": "double-click the strip",
  "frame:opacity-down": "the opacity slider",
  "frame:opacity-up": "the opacity slider",
  "frame:menu": "right-click",
};
for (const d of ["left", "right", "up", "down"]) {
  KEYBOARD_ONLY[`snip:Move the area ${d} 1 px`] = "drag the area";
  KEYBOARD_ONLY[`snip:Move the area ${d} 10 px`] = "drag the area";
}
for (const d of ["narrower", "wider", "shorter", "taller"]) {
  KEYBOARD_ONLY[`snip:Area 1 px ${d}`] = "drag the area's handles";
  KEYBOARD_ONLY[`snip:Area 10 px ${d}`] = "drag the area's handles";
}
for (const scope of ["editor", "snip", "draw"])
  for (let n = 0; n <= 9; n++) KEYBOARD_ONLY[`${scope}:Opacity ${n === 0 ? 100 : n * 10} %`] = "the Opacity slider";
for (const scope of ["snip", "draw", "markup"])
  for (const d of ["left", "right", "up", "down"]) {
    KEYBOARD_ONLY[`${scope}:Nudge ${d} 1 px`] = "drag the object";
    KEYBOARD_ONLY[`${scope}:Nudge ${d} 10 px`] = "drag the object";
  }

describe("every keyboard action has a mouse path", () => {
  const byScope = new Map<string, Set<string>>();
  for (const scope of Object.keys(UI)) {
    const set = new Set<string>();
    for (const f of files.filter((x) => UI[scope].test(x.path))) coveredIn(f.text).forEach((v) => set.add(v));
    byScope.set(scope, set);
  }
  // Tool bars that show every tool with its key.
  if (text("editor/EditorView.tsx").includes("EDITOR_TOOL_LABELS[")) Object.values(EDITOR_TOOL_LABELS).forEach((l) => byScope.get("editor")!.add(l));
  if (/keyOf\(id\)|keyOf\(t\.id\)/.test(text("components/SnipOverlay.tsx"))) SNIP_TOOL_KEYS.forEach((t) => byScope.get("snip")!.add(t.label));
  if (text("present/DrawToolbar.tsx").includes("DRAW_TOOL_KEYS")) DRAW_TOOL_KEYS.forEach((t) => byScope.get("draw")!.add(t.label));
  if (text("annotate/PictureEditor.tsx").includes("SNIP_TOOL_KEYS.find((x) => x.tool === t)")) SNIP_TOOL_KEYS.forEach((t) => byScope.get("markup")!.add(t.label));

  for (const scope of Object.keys(UI)) {
    it(`scope ${scope}`, () => {
      const covered = byScope.get(scope)!;
      const missing = allShortcuts()
        .filter((s) => s.scope === scope && !s.mouse)
        .filter((s) => !covered.has(s.label) && !covered.has(s.id))
        .filter((s) => !KEYBOARD_ONLY[`${scope}:${s.id}`] && !KEYBOARD_ONLY[`${scope}:${s.label}`])
        .map((s) => `${s.label} [${s.id}] (${s.keys || "no key"})`);
      expect(missing, `no mouse path showing the key for:\n${missing.join("\n")}`).toEqual([]);
    });
  }
});

/** Hard-coded keys that are fixed on purpose (no registry owns them). */
const FIXED_KEYS: Record<string, string> = {
  "viewer/PlaylistPanel.tsx:Delete": "the playlist's own list keys (focus in the list; no registry owns them)",
  "viewer/PlaylistPanel.tsx:Alt+Up": "the playlist's own list keys (focus in the list; no registry owns them)",
  "viewer/PlaylistPanel.tsx:Alt+Down": "the playlist's own list keys (focus in the list; no registry owns them)",
  "viewer/PlaylistPanel.tsx:Alt+Home": "the playlist's own list keys (focus in the list; no registry owns them)",
  "viewer/PlaylistPanel.tsx:Alt+End": "the playlist's own list keys (focus in the list; no registry owns them)",
  "viewer/PlaylistPanel.tsx:Ctrl+Z": "the playlist's own list keys (focus in the list; no registry owns them)",
  "viewer/PlaylistPanel.tsx:Ctrl+Y": "the playlist's own list keys (focus in the list; no registry owns them)",
  "editor/Preview.tsx:(Enter)": "the crop box's own Done key (Enter or Esc close it)",
  "annotate/CropBox.tsx:(Enter)": "the crop box's own Apply key (Enter applies, Esc cancels)",
  "annotate/CropBox.tsx:(Esc)": "the crop box's own Cancel key (Enter applies, Esc cancels)",
  "components/SettingsPanel.tsx:(Esc)": "Esc empties the settings search box (a text field's own key)",
  "App.tsx:(Esc)": "Esc closes any panel (universal)",
  "popout/FramesPanel.tsx:(Esc)": "Esc closes the panel (universal)",
  "components/Popup.tsx:(Esc)": "the shared x: Esc closes any popup (universal)",
  "components/ControlBar.tsx:(Esc)": "the saved card's x tooltip (Esc closes popups, universal)",
  "components/SnipOverlay.tsx:Escape": "the hub's Esc key over a game, replayed on the page as a keydown (not a menu)",
};

describe("no tooltip or menu hard-codes a key", () => {
  // "(Ctrl+D)", "(Shift+R)", "(Del)", "(Esc)", "(Enter)", "(F2)", "(W)".
  const IN_TEXT = /\((?:(?:Ctrl|Shift|Alt)\+[^)\s]+|Del|Delete|Esc|Escape|Enter|Space|F\d{1,2})\)| \([A-Z]\)/g;
  // key: "Ctrl+X" in a menu table.
  const IN_MENU = /\bkey:\s*"((?:Ctrl|Shift|Alt)\+[^"]*|Del|Delete|Esc|Escape|Enter|F\d{1,2}|[A-Z0-9]|[[\]\\,.=+\-/?])"/g;
  const skip = /components\/ShortcutsSettings\.tsx$/; // the keyboard map draws keys
  it("keys in tooltips and menus come from the registry", () => {
    const found: string[] = [];
    for (const f of files.filter((x) => !skip.test(x.path))) {
      for (const m of [...f.text.matchAll(IN_TEXT), ...f.text.matchAll(IN_MENU)]) {
        const line = f.text.slice(0, m.index).split("\n").length;
        const id = `${f.path}:${m[0].startsWith("key") ? m[1] : m[0]}`;
        // Gestures ("Ctrl+drag", "(Ctrl + mouse wheel)") are not keys.
        const around = f.text.slice(Math.max(0, (m.index ?? 0) - 60), (m.index ?? 0) + m[0].length + 10);
        if (/wheel|drag|click/i.test(m[0])) continue;
        if (FIXED_KEYS[id]) continue;
        found.push(`${relative(".", f.path)}:${line} ${m[0]}  …${around.replace(/\s+/g, " ").trim()}`);
      }
    }
    expect(found, `hard-coded keys (use the registry helpers):\n${found.join("\n")}`).toEqual([]);
  });
});
