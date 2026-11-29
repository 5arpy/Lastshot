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

export const APP_KEYS: { id: string; keys: string; label: string; group: string }[] = [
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
  { id: "frames-panel", keys: "", label: "Pinned pictures panel", group: "View" },
];
declareShortcuts(APP_SCOPE, APP_KEYS);

/** One app-wide key by id (keys, label, group). */
export const ak = (id: string) => {
  const k = APP_KEYS.find((x) => x.id === id);
  if (!k) throw new Error(`no app key ${id}`);
  return k;
};
