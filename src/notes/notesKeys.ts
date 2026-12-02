import { declareShortcuts } from "../lib/shortcuts";

/**
 * The Notes tab's keys (scope "notes"). Declared when the app loads so the cheat
 * sheet and Settings > Shortcuts list them while Notes is closed. The writing
 * keys inside a note (bold, link, move a block...) belong to the text box, not
 * the registry: they are listed here as `mouse` rows (shown, never rebound).
 */
export const NOTES_SCOPE = "notes";

export const NOTES_KEYS: { id: string; keys: string; label: string; group: string; mouse?: boolean }[] = [
  { id: "switcher", keys: "Ctrl+P", label: "Go to a note, clip or word", group: "Notes" },
  { id: "search", keys: "Ctrl+Shift+F", label: "Search all notes", group: "Notes" },
  { id: "new-note", keys: "Alt+N", label: "New note", group: "Notes" },
  { id: "today", keys: "Alt+T", label: "Today's note", group: "Notes" },
  { id: "save", keys: "Ctrl+S", label: "Save now", group: "Notes" },
  { id: "sidebar", keys: "Alt+B | Ctrl+\\", label: "Show or hide the note list", group: "Notes" },
  { id: "find", keys: "Ctrl+F", label: "Find in this note", group: "Notes" },
  { id: "replace", keys: "Ctrl+H", label: "Find and replace in this note", group: "Notes" },
  { id: "rename", keys: "F2", label: "Rename this note", group: "Notes" },
  { id: "outline", keys: "Alt+O", label: "Headings in this note", group: "Notes" },
  { id: "history", keys: "Alt+H", label: "Earlier versions of this note", group: "Notes" },
  { id: "focus", keys: "F8", label: "Focus mode: only the text (Esc leaves)", group: "Notes" },
  { id: "w-bold", keys: "Ctrl+B", label: "Bold", group: "Writing in a note", mouse: true },
  { id: "w-italic", keys: "Ctrl+I", label: "Italic", group: "Writing in a note", mouse: true },
  { id: "w-code", keys: "Ctrl+E", label: "Code", group: "Writing in a note", mouse: true },
  { id: "w-link", keys: "Ctrl+K", label: "Link", group: "Writing in a note", mouse: true },
  { id: "w-task", keys: "Ctrl+Enter", label: "Tick or make a to-do", group: "Writing in a note", mouse: true },
  { id: "w-move", keys: "Alt+Up | Alt+Down", label: "Move the block up or down", group: "Writing in a note", mouse: true },
  { id: "w-slash", keys: "/", label: "Insert a block: heading, list, table, clip, file, folder", group: "Writing in a note", mouse: true },
  { id: "w-wiki", keys: "[[", label: "Link to another note", group: "Writing in a note", mouse: true },
  { id: "w-undo", keys: "Ctrl+Z | Ctrl+Y", label: "Undo or redo (the whole note, cards too)", group: "Writing in a note", mouse: true },
];
declareShortcuts(NOTES_SCOPE, NOTES_KEYS);
