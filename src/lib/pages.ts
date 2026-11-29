/**
 * Pages and addresses (APP-MODEL 2.3). Every page has an address: files and
 * folders use their real path, everything else `lastshot://<page>[/<more>]`.
 * A tab is untyped: it shows whatever page its address points at, and the
 * address changes as the user goes places (src-tauri/src/shell.rs keeps the
 * history). This file says which page an address is, its name and icon,
 * and the pages Home links to.
 */
import { VIEWABLE } from "../viewer/viewable";

export const HOME = "lastshot://home";

export type PageKind = "home" | "explorer" | "viewer" | "editor" | "studio" | "audio" | "settings";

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
  studio: "studio",
  audio: "audio",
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
  if (/\.lsproj$/i.test(a)) return { kind: "editor", address: a, path: a };
  if (VIEWABLE.test(a)) return { kind: "viewer", address: a, path: a };
  return { kind: "explorer", address: a, path: a };
}

/** The pages Home and the address bar offer, in this order. */
export const PAGES: { kind: Exclude<PageKind, "home" | "viewer">; address: string; name: string; about: string; icon: string }[] = [
  { kind: "explorer", address: "lastshot://clips", name: "Clips", about: "Your clips, recordings and shots, and any folder", icon: "clips" },
  { kind: "editor", address: "lastshot://editor", name: "Editor", about: "Cut, join and caption clips", icon: "editor" },
  { kind: "studio", address: "lastshot://studio", name: "Studio", about: "What goes into a recording: text, webcam, pictures", icon: "studio" },
  { kind: "audio", address: "lastshot://audio", name: "Audio", about: "Your speakers, mic and each app's sound", icon: "audio" },
  { kind: "settings", address: "lastshot://settings", name: "Settings", about: "Everything Lastshot does, and its keys", icon: "settings" },
];

const ICONS: Record<PageKind, string> = {
  home: "home",
  explorer: "clips",
  viewer: "viewer",
  editor: "editor",
  studio: "studio",
  audio: "audio",
  settings: "settings",
};

/**
 * The icon a tab shows: its page's, except a folder, and a picture or sound
 * in the viewer, which get their own so icon-only tabs can be told apart.
 */
export function pageIcon(address: string): string {
  const p = pageOf(address);
  if (p.kind === "explorer" && p.path) return "folder";
  if (p.kind === "viewer" && p.path) {
    if (/\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(p.path)) return "picture";
    if (/\.(mp3|m4a|aac|wav|flac|ogg|oga|opus)$/i.test(p.path)) return "sound";
  }
  return ICONS[p.kind];
}

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
const EXPLORER_VIEWS: Record<string, string> = { recent: "Recent", all: "All clips", starred: "Starred", pc: "This PC" };

/** The name a tab shows for an address. */
export function pageTitle(address: string): string {
  const p = pageOf(address);
  switch (p.kind) {
    case "home":
      return "Home";
    case "viewer":
      return baseName(p.path ?? "");
    case "editor":
      return p.path ? baseName(p.path).replace(/\.lsproj$/i, "") : "Editor";
    case "explorer":
      if (p.path) return /^[a-z]:\\?$/i.test(p.path) ? `Drive ${p.path.slice(0, 2)}` : baseName(p.path);
      if (p.sub?.startsWith("tag/")) return `#${decodeURIComponent(p.sub.slice(4))}`;
      return EXPLORER_VIEWS[p.sub ?? ""] ?? "Clips";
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
  const named = PAGES.find((x) => x.name.toLowerCase() === t.toLowerCase());
  if (named) return { open: named.address };
  if (t.toLowerCase() === "home") return { open: HOME };
  return { text: t };
}
