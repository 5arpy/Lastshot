/**
 * The picture editor's keys (scope "markup"): Settings → Shortcuts, F1 and
 * rebinding see them. The drawing tools use the snip's keys (SNIP_TOOL_KEYS)
 * so the same key picks the same tool in every window that marks up a picture.
 */
import { SNIP_TOOL_KEYS, type Shortcut, withIds } from "../editor/keys";
import { keyOfLabel, toRegistry } from "../editor/keyTables";
import { declareShortcuts } from "../lib/shortcuts";

export interface MarkupActions {
  undo: () => void;
  redo: () => void;
  tool: (t: string) => void;
  crop: () => void;
  turn: (dir: 1 | -1) => void;
  mirror: (axis: "x" | "y") => void;
  copyPicture: () => void;
  copyObjects: () => void;
  cutObjects: () => void;
  save: () => void;
  saveOver: () => void;
  saveAs: () => void;
  print: () => void;
  toEditor: () => void;
  copyText: () => void;
  selectAll: () => void;
  duplicate: () => void;
  del: () => void;
  group: () => void;
  ungroup: () => void;
  distribute: (axis: "x" | "y") => void;
  lock: () => void;
  order: (dir: number) => void;
  rotate: (deg: number) => void;
  flip: (axis: "x" | "y") => void;
  nudge: (dx: number, dy: number) => void;
  fit: () => void;
  actual: () => void;
  zoom: (dir: 1 | -1) => void;
  enter: () => void;
  escape: () => void;
  picked: () => boolean;
}

export function markupKeymap(a: MarkupActions): Shortcut[] {
  const one = a.picked;
  return withIds("markup", [
    ...SNIP_TOOL_KEYS.map((t) => ({ keys: t.keys, label: t.label, group: "Tools", run: () => a.tool(t.tool) })),
    { keys: "C", label: "Crop", group: "Picture", run: a.crop },
    { keys: "Ctrl+R", label: "Turn the picture right", group: "Picture", run: () => a.turn(1) },
    { keys: "Ctrl+Shift+R", label: "Turn the picture left", group: "Picture", run: () => a.turn(-1) },
    { keys: "Ctrl+Alt+H", label: "Mirror the picture across", group: "Picture", run: () => a.mirror("x") },
    { keys: "Ctrl+Alt+V", label: "Mirror the picture down", group: "Picture", run: () => a.mirror("y") },
    { keys: "Ctrl+Z", label: "Undo", group: "Edit", run: a.undo },
    { keys: "Ctrl+Y", label: "Redo", group: "Edit", run: a.redo },
    { keys: "Ctrl+Shift+Z", label: "Redo", group: "Edit", run: a.redo },
    { keys: "Ctrl+C", label: "Copy the picture", group: "File", run: a.copyPicture },
    { keys: "Ctrl+Alt+C", label: "Copy the selected objects", group: "Edit", run: a.copyObjects, when: one },
    { keys: "Ctrl+X", label: "Cut the selected objects", group: "Edit", run: a.cutObjects, when: one },
    { keys: "Ctrl+S", label: "Save", group: "File", run: a.save },
    { keys: "Ctrl+Alt+S", label: "Save over the original", group: "File", run: a.saveOver },
    { keys: "Ctrl+Shift+S", label: "Save as", group: "File", run: a.saveAs },
    { keys: "Ctrl+P", label: "Print", group: "File", run: a.print },
    { keys: "Ctrl+E", label: "Open in the full editor", group: "File", run: a.toEditor },
    { keys: "Ctrl+Shift+C", label: "Copy the text in it", group: "File", run: a.copyText },
    { keys: "Ctrl+A", label: "Select all objects", group: "Edit", run: a.selectAll },
    { keys: "Ctrl+D", label: "Duplicate", group: "Edit", run: a.duplicate, when: one },
    { keys: "Delete", label: "Delete", group: "Edit", run: a.del, when: one },
    { keys: "Backspace", label: "Delete", group: "Edit", run: a.del, when: one },
    { keys: "Ctrl+G", label: "Group", group: "Arrange", run: a.group, when: one },
    { keys: "Ctrl+Alt+G", label: "Ungroup", group: "Arrange", run: a.ungroup, when: one },
    { keys: "Alt+Shift+H", label: "Distribute horizontally", group: "Arrange", run: () => a.distribute("x"), when: one },
    { keys: "Alt+Shift+V", label: "Distribute vertically", group: "Arrange", run: () => a.distribute("y"), when: one },
    { keys: "Ctrl+Shift+L", label: "Lock / unlock", group: "Arrange", run: a.lock, when: one },
    { keys: "Ctrl+]", label: "Bring forward", group: "Arrange", run: () => a.order(1), when: one },
    { keys: "Ctrl+[", label: "Send backward", group: "Arrange", run: () => a.order(-1), when: one },
    { keys: "Ctrl+Shift+]", label: "Bring to front", group: "Arrange", run: () => a.order(Infinity), when: one },
    { keys: "Ctrl+Shift+[", label: "Send to back", group: "Arrange", run: () => a.order(-Infinity), when: one },
    { keys: "Shift+R", label: "Turn 90° right", group: "Arrange", run: () => a.rotate(90), when: one },
    { keys: "Shift+H", label: "Flip horizontally", group: "Arrange", run: () => a.flip("x"), when: one },
    { keys: "Shift+V", label: "Flip vertically", group: "Arrange", run: () => a.flip("y"), when: one },
    ...(
      [
        ["ArrowLeft", -1, 0, "left"],
        ["ArrowRight", 1, 0, "right"],
        ["ArrowUp", 0, -1, "up"],
        ["ArrowDown", 0, 1, "down"],
      ] as const
    ).flatMap(([k, dx, dy, dir]) => [
      { keys: k, label: `Nudge ${dir} 1 px`, group: "Arrange", run: () => a.nudge(dx, dy), when: one },
      { keys: `Shift+${k}`, label: `Nudge ${dir} 10 px`, group: "Arrange", run: () => a.nudge(dx * 10, dy * 10), when: one },
    ]),
    { keys: "0", label: "Fit the picture", group: "View", run: a.fit },
    { keys: "1", label: "Actual size (100 %)", group: "View", run: a.actual },
    { keys: "Ctrl+=", label: "Zoom in", group: "View", run: () => a.zoom(1) },
    { keys: "Ctrl+-", label: "Zoom out", group: "View", run: () => a.zoom(-1) },
    { keys: "Enter", label: "Edit the selected text", group: "Edit", run: a.enter },
    { keys: "Escape", label: "Step back (text, tool, selection, then close)", group: "Edit", run: a.escape },
    { keys: "Space+drag | Middle-drag", label: "Pan the picture", group: "View", run: () => undefined, mouse: true },
    { keys: "Ctrl+wheel", label: "Zoom about the pointer", group: "View", run: () => undefined, mouse: true },
    { keys: "Alt+drag", label: "Drag a copy of the objects", group: "Edit", run: () => undefined, mouse: true },
    { keys: "Drag the middle dot of a line", label: "Bend it", group: "Edit", run: () => undefined, mouse: true },
    { keys: "Drop an arrow end on an object", label: "Tie it there (it follows the object; Ctrl: no tie)", group: "Edit", run: () => undefined, mouse: true },
  ]);
}

const noop = () => undefined;
const stub = new Proxy({} as MarkupActions, { get: () => noop });
/** The picture editor's keys as built in. */
export const MARKUP_KEYS = toRegistry(markupKeymap(stub));
declareShortcuts("markup", MARKUP_KEYS);

/** The key in effect for an action label ("" when none). */
export const markupKey = (label: string) => keyOfLabel("markup", MARKUP_KEYS, label);
/** "Crop (C)": a tooltip with the user's key. */
export const markupTip = (label: string, text?: string) => {
  const k = markupKey(label);
  return `${text ?? label}${k ? ` (${k})` : ""}`;
};
