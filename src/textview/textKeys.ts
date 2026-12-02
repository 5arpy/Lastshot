import { declareShortcuts } from "../lib/shortcuts";

/**
 * The text tab's keys (scope "text"). Declared when the app loads so the cheat
 * sheet and Settings > Shortcuts list them while no text file is open.
 */
export const TEXT_SCOPE = "text";

export const TEXT_KEYS: { id: string; keys: string; label: string; group: string; mouse?: boolean }[] = [
  { id: "save", keys: "Ctrl+S", label: "Save the file", group: "Text file" },
  { id: "find", keys: "Ctrl+F", label: "Find in this file", group: "Text file" },
  { id: "find-next", keys: "F3", label: "Next match", group: "Text file" },
  { id: "find-prev", keys: "Shift+F3", label: "Previous match", group: "Text file" },
  { id: "wrap", keys: "Alt+Z", label: "Word wrap on or off", group: "Text file" },
  { id: "w-tab", keys: "Tab", label: "Insert a tab (Shift+Tab leaves the box)", group: "Text file", mouse: true },
];
declareShortcuts(TEXT_SCOPE, TEXT_KEYS);
