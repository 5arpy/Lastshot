/**
 * The names of Lastshot's capture actions, in one place. Every surface that
 * names one of these actions or shows its key (Home, Settings, the module
 * picker, the toolbar, the tray, tooltips, the keys sheet, the hub) takes the
 * words from here, so a key and what it is called can never drift apart
 * again (`actions.test.ts` fails when a surface spells one out by hand).
 *
 * `label` is the verb phrase (rows, tooltips, menus), `name` the short noun
 * (buttons, tiles), `about` one plain sentence of what happens.
 */
import type { AppSettings, SnipKeyAction } from "./types";
import ACTION_DATA from "./actions.json";

export interface ActionName {
  name: string;
  label: string;
  about: string;
}

// The words live in actions.json so the app's Rust side (tray menu, clash
// messages, command-line help) reads the very same names.
export const ACTIONS = ACTION_DATA satisfies Record<string, ActionName>;

export type ActionId = keyof typeof ACTIONS;

/** "Snip an area (Alt+Shift+S)", or just the label when it has no key. */
export const withKey = (id: ActionId, key?: string | null) => (key ? `${ACTIONS[id].label} (${key})` : ACTIONS[id].label);

/** The key of a screenshot action ("" when none is set). */
export const snipKey = (s: Pick<AppSettings, "snipKeys">, a: SnipKeyAction) => s.snipKeys?.[a] ?? "";
