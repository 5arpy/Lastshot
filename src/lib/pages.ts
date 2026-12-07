/**
 * Pages and addresses (APP-MODEL 2.3). Every page has an address: files and
 * folders use their real path, everything else `lastshot://<page>[/<more>]`.
 * A tab is untyped: it shows whatever page its address points at, and the
 * address changes as the user goes places (src-tauri/src/shell.rs keeps the
 * history). This file says which page an address is, its name and icon,
 * and the pages Home links to.
 */
import { fileRoute, notesSubOf } from "./fileKinds";
import { SETTINGS_CATEGORIES, settingsCategory } from "./settingsCategories";

export const HOME = "lastshot://home";

export type PageKind = "home" | "explorer" | "viewer" | "text" | "pdf" | "editor" | "studio" | "audio" | "notes" | "settings";

export interface Page {
  kind: PageKind;
  address: string;
  /** What comes after the page: a Settings section, a Clips view. */
  sub?: string;
  /** After `#`: one row of a page (`lastshot://settings/sound#mic`). */
  hash?: string;
  /** Files and folders: the path. */
  path?: string;
}

const NAMED: Record<string, PageKind> = {
  home: "home",
  clips: "explorer",
  editor: "editor",
  ...(__PRO__ ? { studio: "studio" as PageKind } : {}),
  audio: "audio",
  notes: "notes",
  settings: "settings",
};

/** Which page an address shows (an unknown one shows Home). */
export function pageOf(address: string): Page {
  const a = (address ?? "").trim();
  const m = /^lastshot:\/\/([a-z]*)\/?([^#?]*)?(?:#(.*))?$/i.exec(a);
  if (m) {
    const kind = NAMED[m[1].toLowerCase()] ?? "home";
    const sub = (m[2] ?? "").replace(/\/+$/, "") || undefined;
    return { kind, address: a, sub, hash: m[3] || undefined };
  }
  if (!a) return { kind: "home", address: HOME };
  // A file's address is its path; what shows it is decided by fileKinds (the one table).
  switch (fileRoute(a)) {
    case "editor":
      return { kind: "editor", address: a, path: a };
    case "viewer":
      return { kind: "viewer", address: a, path: a };
    case "notes":
      // A Markdown file anywhere is a note, edited in place.
      return { kind: "notes", address: a, path: a, sub: notesSubOf(a) };
    case "text":
      return { kind: "text", address: a, path: a };
    case "pdf":
      return { kind: "pdf", address: a, path: a };
  }
  return { kind: "explorer", address: a, path: a };
}

/** The pages Home and the address bar offer, in this order. */
const ALL_PAGES: { kind: Exclude<PageKind, "home" | "viewer" | "text" | "pdf">; address: string; name: string; about: string; icon: string }[] = [
  { kind: "explorer", address: "lastshot://clips", name: "Clips", about: "Your clips, recordings and shots, and the folders they are in", icon: "clips" },
  { kind: "editor", address: "lastshot://editor", name: "Editor", about: "Cut, join and caption clips", icon: "editor" },
  { kind: "studio", address: "lastshot://studio", name: "Studio", about: "What goes into a recording: text, webcam, pictures", icon: "studio" },
  { kind: "audio", address: "lastshot://audio", name: "Audio", about: "Your speakers, mic and each app's sound", icon: "audio" },
  { kind: "notes", address: "lastshot://notes", name: "Notes", about: "Quick notes beside your clips and files", icon: "notes" },
  { kind: "settings", address: "lastshot://settings", name: "Settings", about: "Everything Lastshot does, and its keys", icon: "settings" },
];

/** Studio is a Pro module: the free build has no Studio page. */
export const PAGES = ALL_PAGES.filter((p) => __PRO__ || p.kind !== "studio");

const ICONS: Record<PageKind, string> = {
  home: "home",
  explorer: "clips",
  viewer: "viewer",
  text: "text",
  pdf: "pdf",
  editor: "editor",
  studio: "studio",
  audio: "audio",
  notes: "notes",
  settings: "settings",
};

/**
 * The icon a tab shows: its page's, except a folder, and a picture or sound
 * in the viewer, which get their own so icon-only tabs can be told apart.
 */
export function pageIcon(address: string): string {
  const p = pageOf(address);
  if (p.kind === "explorer" && (p.path || p.sub === "pc")) return "folder";
  if (p.kind === "viewer" && p.path) {
    if (/\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(p.path)) return "picture";
    if (/\.(mp3|m4a|aac|wav|flac|ogg|oga|opus)$/i.test(p.path)) return "sound";
  }
  return ICONS[p.kind];
}

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
const EXPLORER_VIEWS: Record<string, string> = { recent: "Recent", all: "All clips", starred: "Starred", pc: "This PC" };

/** The name a tab shows for an address. */
let clipsRoot = "";
/** The folder clips are saved in: the Clips tab's start place, so its tab says "Clips", not the folder's name. */
export function setClipsRoot(p: string | undefined) {
  clipsRoot = (p ?? "").replace(/[\\/]+$/, "").toLowerCase();
}
export const getClipsRoot = () => clipsRoot;
const isClipsRoot = (p: string) => clipsRoot !== "" && p.replace(/[\\/]+$/, "").toLowerCase() === clipsRoot;

export function pageTitle(address: string): string {
  const p = pageOf(address);
  switch (p.kind) {
    case "home":
      return "Home";
    case "viewer":
    case "text":
    case "pdf":
      return baseName(p.path ?? "");
    case "editor":
      return p.path ? baseName(p.path).replace(/\.lsproj$/i, "") : "Editor";
    case "explorer":
      if (p.path && isClipsRoot(p.path)) return "Clips";
      if (p.path) return /^[a-z]:\\?$/i.test(p.path) ? `Drive ${p.path.slice(0, 2)}` : baseName(p.path);
      if (p.sub?.startsWith("tag/")) return `#${decodeURIComponent(p.sub.slice(4))}`;
      if (p.sub?.startsWith("find/")) return "Search";
      return EXPLORER_VIEWS[p.sub ?? ""] ?? "Clips";
    case "notes": {
      if (!p.sub) return "Notes";
      try {
        return decodeURIComponent(p.sub.split("/").pop() ?? "").replace(/\.(md|markdown)$/i, "") || "Notes";
      } catch {
        return "Notes";
      }
    }
    case "settings": {
      // Several Settings tabs tell themselves apart by their category.
      // The same rule as the page Settings shows (a section id or a page word names its page; card T40).
      const cat = SETTINGS_CATEGORIES.find((c) => c.id === settingsCategory(p.sub));
      return cat ? `Settings: ${cat.title}` : "Settings";
    }
    default:
      return PAGES.find((x) => x.kind === p.kind)?.name ?? "Lastshot";
  }
}

/**
 * The Clips explorer's place for an address, and back. The explorer's own
 * `Loc` is `{ kind: "folder", path } | { kind: "all" | "recent" | "starred" | "pc" } | { kind: "tag", tag }`.
 */
export type ExplorerPlace = { kind: string; path?: string; tag?: string };

export function explorerPlace(address: string): ExplorerPlace | null {
  const p = pageOf(address);
  if (p.kind !== "explorer") return null;
  if (p.path) return { kind: "folder", path: p.path };
  if (p.sub?.startsWith("tag/")) return { kind: "tag", tag: decodeURIComponent(p.sub.slice(4)) };
  if (p.sub && p.sub in EXPLORER_VIEWS) return { kind: p.sub };
  return null; // the explorer's own start place
}

export function explorerAddress(loc: ExplorerPlace): string {
  if (loc.kind === "folder" && loc.path) return loc.path;
  if (loc.kind === "tag" && loc.tag) return `lastshot://clips/tag/${encodeURIComponent(loc.tag)}`;
  return `lastshot://clips/${loc.kind}`;
}

/** What a typed address means: a page or path to open, or words to search. */
export function readAddress(raw: string): { open: string } | { text: string } {
  const t = raw.trim().replace(/^"(.*)"$/, "$1").trim();
  if (/^lastshot:\/\//i.test(t)) return { open: t };
  if (/^[a-z]:([\\/]|$)/i.test(t) || /^\\\\[^\\]/.test(t) || /^file:\/\//i.test(t)) {
    let path = t.replace(/^file:\/\/\/?/i, "");
    try {
      path = decodeURIComponent(path);
    } catch {
      /* keep it as typed */
    }
    path = path.replace(/\//g, "\\");
    if (/^[a-z]:$/i.test(path)) path += "\\";
    return { open: path };
  }
  // A page by its name ("settings", "clips").
  const named = PAGES.find((x) => x.name.toLowerCase() === t.toLowerCase() || (x.kind === "explorer" && /^(clips|explorer|file manager)$/i.test(t)));
  if (named) return { open: named.address };
  if (t.toLowerCase() === "home") return { open: HOME };
  return { text: t };
}
