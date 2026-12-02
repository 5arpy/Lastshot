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
registerCategories(SETTINGS_CATEGORIES);
registerCategoryTitles(SETTINGS_CATEGORIES);
