/**
 * App-wide keys (scope "global"): they work in every tab and every window.
 *
 * Policy, so tabs never fight the app:
 * - App-wide keys are reserved. They are the universal standards (F1, `?`,
 *   Ctrl+Tab and Ctrl+PageUp/PageDown, Ctrl+1…9, Ctrl+T, Ctrl+L / Alt+D like browsers, Ctrl+Shift+P
 *   for commands like VS Code) and otherwise three-key Ctrl+Shift+letter
 *   combos. No Ctrl+Alt+letter defaults: AltGr types characters with them
 *   on many European layouts.
 * - Tabs (Clips, Viewer, Frames, Editor, Snip) use simple keys: single keys,
 *   Ctrl+key, Shift+key… anything not reserved here. The same key in two
 *   different tabs is fine.
 * - `src/lib/shortcutDefaults.test.ts` fails when a default breaks this.
 */
import { declareShortcuts } from "./shortcuts";
import { ACTIONS } from "./actions";
import { PAGES } from "./pages";

export const APP_SCOPE = "global";

export const APP_KEYS: { id: string; keys: string; label: string; group: string; mouse?: boolean }[] = [
  ...Array.from({ length: 9 }, (_, i) => ({
    id: `tab-${i + 1}`,
    keys: `Ctrl+${i + 1}`,
    label: i === 8 ? "Last tab in this window" : `Tab ${i + 1} in this window`,
    group: "Tabs",
  })),
  { id: "next-tab", keys: "Ctrl+Tab | Ctrl+PageDown", label: "Next tab", group: "Tabs" },
  { id: "prev-tab", keys: "Ctrl+Shift+Tab | Ctrl+PageUp", label: "Previous tab", group: "Tabs" },
  // One key both ways: in the main window it undocks the tab, elsewhere it docks it back.
  { id: "tab-new-window", keys: "Ctrl+Shift+U", label: "Move this tab to its own window, or back to the main window", group: "Tabs" },
  { id: "close-window", keys: "", label: "Close this window (its tabs go back to the main window)", group: "Tabs" },
  { id: "close-tab", keys: "Ctrl+W | Ctrl+F4", label: "Close this tab; the last one closes the window (Ctrl+Shift+T brings it back)", group: "Tabs" },
  { id: "reopen-tab", keys: "Ctrl+Shift+T", label: "Reopen the last closed tab", group: "Tabs" },
  // Mouse gestures: listed in the cheat sheet, never bound (src/lib/openGesture.ts).
  { id: "gesture-new-tab", keys: "Ctrl+click | Middle-click", label: "Open a tile, link or folder in a new tab behind this one", group: "Tabs", mouse: true },
  { id: "gesture-new-tab-front", keys: "Ctrl+Shift+click | Shift+Middle-click", label: "Open it in a new tab and go to it", group: "Tabs", mouse: true },
  { id: "gesture-new-window", keys: "Shift+click", label: "Open it in a new window", group: "Tabs", mouse: true },
  { id: "gesture-new-tab-enter", keys: "Ctrl+Enter", label: "Open the focused tile or link in a new tab behind this one", group: "Tabs", mouse: true },
  { id: "gesture-new-tab-front-enter", keys: "Ctrl+Shift+Enter", label: "Open the focused tile or link in a new tab and go to it", group: "Tabs", mouse: true },
  { id: "gesture-new-window-enter", keys: "Shift+Enter", label: "Open the focused tile or link in a new window", group: "Tabs", mouse: true },
  { id: "gesture-tab-close", keys: "Middle-click a tab", label: "Close that tab (Ctrl+Shift+T brings it back)", group: "Tabs", mouse: true },
  { id: "gesture-strip-new", keys: "Middle-click the empty tab bar", label: "New tab", group: "Tabs", mouse: true },
  { id: "gesture-drop-tab", keys: "Drag a file or folder onto the tab bar", label: "Open it in a tab where you drop it (Shift: a tab each)", group: "Tabs", mouse: true },
  { id: "new-tab", keys: "Ctrl+T", label: "New tab (open a module, a file or a project)", group: "Tabs" },
  { id: "open-file", keys: "Ctrl+O", label: "Open a video, song or picture in a viewer tab (or drop files on the tab bar)", group: "Tabs" },
  { id: "new-window", keys: "Ctrl+N", label: "New window", group: "Tabs" },
  { id: "move-tab-left", keys: "Ctrl+Shift+PageUp", label: "Move this tab left", group: "Tabs" },
  { id: "move-tab-right", keys: "Ctrl+Shift+PageDown", label: "Move this tab right", group: "Tabs" },
  // Chrome's key; in the Editor it stays Deselect all (APP-MODEL 10.1).
  { id: "tab-search", keys: "Ctrl+Shift+A", label: "Search open tabs", group: "Tabs" },
  // Like a browser and File Explorer (APP-MODEL 10.1). In the Editor's
  // timeline Alt+Left / Alt+Right stay Premiere's frame nudge (a page's own
  // key wins); the mouse's side buttons and the toolbar arrows work there too.
  { id: "back", keys: "Alt+Left | BrowserBack", label: "Back (this tab's last place)", group: "Tabs" },
  { id: "forward", keys: "Alt+Right | BrowserForward", label: "Forward", group: "Tabs" },
  // Like a browser's or File Explorer's address bar.
  { id: "address", keys: "Ctrl+L | Alt+D | F6", label: "Go to: type a path, a place or a command", group: "Tabs" },
  { id: "address-slash", keys: "/", label: "Go to (when no box has the cursor)", group: "Tabs" },
  { id: "go-home", keys: "", label: "Go to Home", group: "Tabs" },
  ...PAGES.map((p) => ({ id: `go-${p.icon}`, keys: "", label: `Go to ${p.name}`, group: "Tabs" })),
  { id: "cheat-sheet", keys: "F1 | ?", label: "Keyboard shortcuts", group: "Help" },
  { id: "commands", keys: "Ctrl+Shift+P", label: "Find a command", group: "Help" },
  // Ctrl+Shift+= types "+", Ctrl+Shift+- types "_": that is how they arrive.
  { id: "ui-bigger", keys: "Ctrl++", label: "Increase interface size", group: "View" },
  { id: "ui-smaller", keys: "Ctrl+_", label: "Decrease interface size", group: "View" },
  { id: "ui-reset", keys: "Ctrl+Shift+0", label: "Reset interface size (100%)", group: "View" },
  { id: "screenshot", keys: "", label: ACTIONS.area.label, group: "Capture" },
  // The undo tree (src/lib/history): Ctrl+Z / Ctrl+Y stay each tab's own.
  { id: "history-panel", keys: "Ctrl+Shift+H", label: "History: every step as a tree, go to any state", group: "Edit" },
  { id: "history-branch-next", keys: "Ctrl+Shift+B", label: "History: switch to the next branch", group: "Edit" },
  { id: "history-branch-prev", keys: "Ctrl+Shift+J", label: "History: switch to the previous branch", group: "Edit" },
  { id: "history-name", keys: "Ctrl+Shift+G", label: "History: name this state", group: "Edit" },
  { id: "frames-panel", keys: "", label: "Pinned pictures panel", group: "View" },
];
declareShortcuts(APP_SCOPE, APP_KEYS);

/** One app-wide key by id (keys, label, group). */
export const ak = (id: string) => {
  const k = APP_KEYS.find((x) => x.id === id);
  if (!k) throw new Error(`no app key ${id}`);
  return k;
};
