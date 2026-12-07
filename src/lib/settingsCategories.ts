/** The Settings categories (left column, tab titles), kept apart from the panel so tab names can use them. */
import { registerCategories, registerCategoryTitles } from "./settingsSearch";

/** The categories on the left, in this order; each shows its own sections. */
export const SETTINGS_CATEGORIES: { id: string; title: string; about: string }[] = [
  { id: "recording", title: "Instant replay", about: "What is kept, quality, shorter replay on low battery" },
  { id: "screen", title: "Screen recording", about: "Recording, countdown, the control bar" },
  { id: "snip", title: "Screenshots", about: "Screenshot, copy, save, copy text" },
  { id: "audio", title: "Audio", about: "PC sound, mic, apps" },
  { id: "editor", title: "Editor", about: "Picture and object length, track height" },
  { id: "storage", title: "Clips & storage", about: "Folders, delete old clips, game profiles, size limit for Discord" },
  { id: "viewer", title: "Viewer & files", about: "Playback, bars, lists, opening files" },
  { id: "shortcuts", title: "Shortcuts", about: "Global and in-app" },
  { id: "history", title: "Undo & history", about: "History tree, steps kept, keep after restart" },
  { id: "app", title: "App", about: "Start, look, updates, logs" },
];
/**
 * Sections that live in another category than their own id, and the words people type for a page
 * ("settings/undo"). One table for the page Settings shows and the tab title (card T40, F8): a
 * section on another page is listed here (settingsCategories.test.ts reads every <Section> and holds it).
 */
export const SECTION_CATEGORY: Record<string, string> = {
  hotkeys: "shortcuts", "app-startup": "app", "app-performance": "app", "app-notifications": "app", "app-updates": "app", "app-about": "app", "app-maintenance": "app", discord: "app",
  notifications: "app", startup: "app", updates: "app", appearance: "app",
  health: "recording", marks: "recording", "save-notice": "recording", sounds: "audio", captures: "snip", sharing: "storage", notes: "storage", "sharing-note": "history",
  undo: "history", keys: "shortcuts", sound: "audio", replay: "recording", screenshots: "snip", clips: "storage",
};
/** The category an address part names (a category, a section id, a page word), else the first. */
export function settingsCategory(part?: string | null): string {
  const id = (part ?? "").split("#")[0].split("/")[0].toLowerCase();
  const c = SECTION_CATEGORY[id] ?? id;
  return SETTINGS_CATEGORIES.some((x) => x.id === c) ? c : SETTINGS_CATEGORIES[0].id;
}
registerCategories(SETTINGS_CATEGORIES);
registerCategoryTitles(SETTINGS_CATEGORIES);
