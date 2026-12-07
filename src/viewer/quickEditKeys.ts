/** The quick edit's keys (rebindable in Settings, listed in the cheat sheet). They answer only while quick edit is on. */
import { declareShortcuts } from "../lib/shortcuts";

export const QUICKEDIT_SCOPE = "quickedit";

export const QUICKEDIT_KEYS: { id: string; keys: string; label: string; group: string }[] = [
  { id: "qe-split", keys: "S | Ctrl+B | Ctrl+K", label: "Split at the playhead", group: "Quick edit" },
  { id: "qe-remove", keys: "Delete | X | Backspace", label: "Remove the part under the playhead (again: put it back). The file is never deleted here", group: "Quick edit" },
  { id: "qe-start", keys: "I", label: "The clip starts here (removes what is before)", group: "Quick edit" },
  { id: "qe-end", keys: "O", label: "The clip ends here (removes what is after)", group: "Quick edit" },
  { id: "qe-trim-left", keys: "Q", label: "Remove from the start of this part to the playhead", group: "Quick edit" },
  { id: "qe-trim-right", keys: "W", label: "Remove from the playhead to the end of this part", group: "Quick edit" },
  { id: "qe-prev-cut", keys: "Up", label: "Jump to the previous cut", group: "Quick edit" },
  { id: "qe-next-cut", keys: "Down", label: "Jump to the next cut", group: "Quick edit" },
  { id: "qe-undo", keys: "Ctrl+Z", label: "Undo the last cut", group: "Quick edit" },
  { id: "qe-redo", keys: "Ctrl+Y | Ctrl+Shift+Z", label: "Redo", group: "Quick edit" },
  { id: "qe-save", keys: "Ctrl+S", label: "Save as a new clip", group: "Quick edit" },
  { id: "qe-overwrite", keys: "Ctrl+Shift+S", label: "Overwrite the clip (Undo puts the original back)", group: "Quick edit" },
  { id: "qe-copy", keys: "Ctrl+D", label: "Copy for Discord (the cut, under the size limit)", group: "Quick edit" },
  { id: "qe-exact", keys: "Alt+E", label: "Exact: re-encode so each part starts on its frame (else lossless, from the key frame before)", group: "Quick edit" },
  { id: "qe-done", keys: "Escape", label: "Leave quick edit (the cut stays until you clear it)", group: "Quick edit" },
];
declareShortcuts(QUICKEDIT_SCOPE, QUICKEDIT_KEYS);

export const qk = (id: string) => {
  const k = QUICKEDIT_KEYS.find((x) => x.id === id);
  if (!k) throw new Error(`no quick edit key ${id}`);
  return k;
};
