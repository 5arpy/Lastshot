import type { PageKind } from "./pages";

/**
 * Where each module's own settings live (`lastshot://settings/<this>`): the
 * gear in the toolbar opens it. The Settings page itself has no gear.
 */
export const MODULE_SETTINGS: Record<PageKind, string | null> = {
  home: "recording",
  explorer: "storage",
  viewer: "app",
  text: "app",
  pdf: "app",
  editor: "shortcuts#editor",
  studio: "screen",
  audio: "audio",
  notes: "storage#notes",
  settings: null,
};

const NAMES: Record<PageKind, string> = { home: "Home", explorer: "Clips", viewer: "Viewer", text: "Text", pdf: "PDF", editor: "Editor", studio: "Studio", audio: "Audio", notes: "Notes", settings: "Settings" };

/** The gear's tooltip: "Editor settings". */
export const moduleSettingsTitle = (kind: PageKind): string => `${NAMES[kind]} settings`;
