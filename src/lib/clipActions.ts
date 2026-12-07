/**
 * The clip action registry (core B2): ONE set of things to do with a clip, a
 * picture or a sound, wherever it shows up.
 *
 * Every place that can act on one (Files, the viewer and its playlist, the
 * pictures on Home, the capture hub, the "saved" toast, the editor's media bin,
 * a pinned picture) builds its menu and its buttons from `CLIP_ACTIONS` through
 * `buildClipMenu` / `clipRow` / `toastButtons`. They never write a label, a key
 * hint or an order of their own, so a verb has one name, one key and one place
 * in the list everywhere, and adding a verb is one entry here.
 *
 * What a surface may differ in is stated in `SURFACES` (which verbs it carries
 * and why). The ORDER never differs: rows always follow `CANON`, with a divider
 * between groups, so "Copy" is under "Open in editor" on every surface that has both.
 *
 * Handlers are the surface's own (it knows its window), with `clipOps.ts` as
 * the shared default for what needs nothing from the window (show in folder,
 * copy, copy path, pin, star, rename, delete, ...). Enabled or not, and why not,
 * is decided here, so the same reason is said everywhere.
 */
import { fileKind } from "./files";
import { isDocRoute } from "./fileKinds";
import { keyHint } from "./shortcuts";

/** "doc": Markdown, text, code or a PDF, which Lastshot shows in tabs of its own. */
export type Kind = "video" | "picture" | "sound" | "folder" | "file" | "doc";
export type Surface = "files" | "files-side" | "viewer" | "viewer-list" | "home" | "hub" | "saved" | "editor-bin" | "pinned" | "tray";

const MEDIA: Kind[] = ["video", "picture", "sound"];
const FILES: Kind[] = [...MEDIA, "doc", "file"];
const ANY: Kind[] = [...FILES, "folder"];

/** What an action is acting on. Build it with `subjectOf`. */
export interface Subject {
  paths: string[];
  /** Parallel to `paths`. */
  kinds: Kind[];
  /** Parallel to `paths`: saved by Lastshot (in the library), so it has a star, tags and a game. */
  library: boolean[];
  /** Every one of them is starred. */
  starred: boolean;
  /** Running in the app (not the browser preview). */
  native: boolean;
  /** Shift is held: Delete says "Delete permanently". */
  shift: boolean;
  /** The viewer has an in-out part marked: Copy says "Copy part". */
  part?: boolean;
  /** Surface-level reasons an action cannot run right now (id -> why). */
  busy?: Partial<Record<ClipActionId, string>>;
}

export function kindOfName(name: string, folder = false): Kind {
  if (folder) return "folder";
  const k = fileKind(name);
  if (k !== "video" && k !== "picture" && k !== "audio" && isDocRoute(name)) return "doc";
  return k === "video" ? "video" : k === "picture" ? "picture" : k === "audio" ? "sound" : "file";
}

const nameOf = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p;

export function subjectOf(
  paths: string[],
  info: { part?: boolean; folder?: (p: string) => boolean; library?: (p: string) => boolean; starred?: boolean; native?: boolean; shift?: boolean; busy?: Subject["busy"] } = {},
): Subject {
  return {
    paths,
    kinds: paths.map((p) => kindOfName(nameOf(p), info.folder?.(p))),
    library: paths.map((p) => !!info.library?.(p)),
    starred: !!info.starred,
    native: info.native ?? true,
    shift: !!info.shift,
    part: info.part,
    busy: info.busy,
  };
}

type KeyRef = [scope: string, id: string] | string;

export interface ClipAction {
  id: string;
  /** The words, in one place (`words.test.ts` reads this file too). */
  label: (s: Subject, surface: Surface) => string;
  /** A plain sentence for the tooltip: what happens. */
  about: string;
  icon: IconName;
  /** The kinds it applies to; a selection must be all of these, or the action is not offered. */
  kinds: Kind[];
  /** Works on several picked items at once. */
  many: boolean;
  /** Needs a clip saved by Lastshot (the star, tags). */
  library?: boolean;
  /** Needs the app (not the browser preview). */
  native?: boolean;
  /** Only these surfaces carry it (a verb that means nothing elsewhere: a playlist order, the file clipboard). */
  only?: Surface[];
  /** Applies to the items it fits; the rest of a mixed selection is left alone (repair works on the videos picked). */
  partial?: boolean;
  /** The group it sits in (a divider between groups). */
  group: number;
  danger?: boolean;
  /** The key per surface: a shortcut id (follows rebinding) or fixed words ("Middle-click"). */
  keys?: Partial<Record<Surface, KeyRef>>;
}

export type IconName = "play" | "open" | "editor" | "pin" | "trim" | "copy" | "discord" | "shrink" | "save" | "star" | "tag" | "wrench" | "rename" | "folder" | "path" | "trash" | "list" | "cut";

/** 16x16 stroke paths, for the surfaces that show an icon button (hub tiles, Home cards). */
export const CLIP_ICONS: Record<IconName, string> = {
  play: "M5 3l8 5-8 5z",
  open: "M6 3H3v10h10v-3M9 2.5h4.5V7M13.5 2.5L7.5 8.5",
  editor: "M2 5h12M2 8h7M2 11h10M11 7l3 2-3 2z",
  pin: "M9.5 2.5l4 4-2 .6-2.2 2.2.3 3-1.3 1.3L6 11 3 14M6 11L2.4 7.4l1.3-1.3 3 .3 2.2-2.2z",
  trim: "M5 4a1.5 1.5 0 1 0 0 .01M5 12a1.5 1.5 0 1 0 0 .01M6 5l7 7M6 11l7-7",
  copy: "M5.5 5.5h7v8h-7zM3.5 10.5v-8h7",
  discord: "M3 4.5h10v7H6l-3 2.5z",
  shrink: "M10 2.5v3.5h3.5M6 13.5V10H2.5M10 6l3.5-3.5M6 10l-3.5 3.5",
  save: "M3 3h8l2 2v8H3zM5.5 3v3h4V3M5.5 13V9.5h5V13",
  star: "M8 2l1.8 3.7 4 .6-2.9 2.8.7 4L8 11.2 4.4 13.1l.7-4L2.2 6.3l4-.6z",
  tag: "M2.5 8.5V3h5.5l6 6-5.5 5.5zM5.5 5.5h.01",
  wrench: "M10.5 2.5a3 3 0 0 0-3 4L2.5 11.5l2 2 5-5a3 3 0 0 0 4-3l-2 2-1.5-.5-.5-1.5z",
  rename: "M2.5 13.5l.5-3 7.5-7.5 2.5 2.5-7.5 7.5zM9 4.5l2.5 2.5",
  folder: "M2 4.5h4l1.5 1.5H14v6.5H2z",
  path: "M6.5 9.5l3-3M5 8.5L3.5 10a2.1 2.1 0 0 0 3 3L8 11.5M11 7.5L12.5 6a2.1 2.1 0 0 0-3-3L8 4.5",
  trash: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M7 7v4M9 7v4",
  list: "M3 4h10M3 8h10M3 12h6",
  cut: "M4 3l8 10M12 3L4 13",
};

const many = (n: number, one: string, other: (n: number) => string) => (n > 1 ? other(n) : one);

/** The one list. Add a verb here and every surface that carries it gets it. */
export type ClipActionId =
  | "play-here" | "play-next" | "queue-add" | "play-together" | "open" | "open-new-tab" | "open-new-tab-front" | "open-new-window" | "open-editor" | "add-to-edit" | "pin" | "trim" | "open-default" | "open-with"
  | "copy" | "copy-discord" | "save-as" | "star" | "tag" | "untag" | "note" | "join" | "repair" | "list-top" | "list-end"
  | "export-parts" | "copy-one" | "set-cover" | "clear-cover" | "compare" | "make-vertical" | "make-gif" | "copy-caption"
  | "cut" | "rename" | "move-to" | "copy-to" | "pin-folder" | "show-folder" | "copy-path"
  | "remove-link" | "remove-from-list" | "remove-from-bin" | "delete" | "properties";

export const CLIP_ACTIONS: Record<ClipActionId, ClipAction> = {
  "play-here": { id: "play-here", label: () => "Show here", about: "Plays it in the viewer next to this list.", icon: "play", kinds: MEDIA, many: false, only: ["files-side"], group: 1, keys: { "files-side": ["clips", "open"] } },
  open: { id: "open", label: (_s, surface) => (surface === "viewer-list" ? "Play now" : "Open"), about: "Opens it in Lastshot: the viewer, the Notes editor (Markdown), the text tab or a PDF tab (a folder opens as a folder). What Lastshot cannot show opens in the Windows app.", icon: "open", kinds: ANY, many: false, group: 1, keys: { files: ["clips", "open"] } },
  "open-new-tab": { id: "open-new-tab", label: () => "Open in new tab", about: "Opens it (a folder too) in a tab of its own, behind this one.", icon: "open", kinds: [...MEDIA, "doc", "folder"], many: false, group: 1, keys: { files: "Middle-click" } },
  "open-new-tab-front": { id: "open-new-tab-front", label: () => "Open in new tab (front)", about: "Opens it (a folder too) in a tab of its own and goes to it.", icon: "open", kinds: [...MEDIA, "doc", "folder"], many: false, only: ["files"], group: 1 },
  "open-new-window": { id: "open-new-window", label: () => "Open in new window", about: "Opens it (a folder too) in a window of its own.", icon: "open", kinds: [...MEDIA, "doc", "folder"], many: false, only: ["files"], group: 1 },
  "play-next": { id: "play-next", label: () => "Play next", about: "Plays it after the one on show.", icon: "list", kinds: [...MEDIA, "folder"], many: true, only: ["files-side", "viewer-list"], group: 1 },
  "play-together": { id: "play-together", label: (s) => `Play ${s.paths.length} as a playlist`, about: "Opens the selected songs, clips and pictures as one playlist in a viewer tab (Enter does the same).", icon: "list", kinds: MEDIA, many: true, partial: true, only: ["files"], group: 1, keys: { files: "Enter" } },
  "queue-add": { id: "queue-add", label: () => "Add to the playlist", about: "Puts it at the end of the playlist.", icon: "list", kinds: [...MEDIA, "folder"], many: true, only: ["files-side"], group: 1, keys: { "files-side": "Q or Middle-click" } },
  "open-editor": { id: "open-editor", label: () => "Open in editor", about: "Opens it in the editor as a new project: trim, cut, crop, draw, export.", icon: "editor", kinds: MEDIA, many: false, group: 1, keys: { viewer: ["clipview", "open-editor"], files: ["clips", "open-editor"] } },
  "add-to-edit": { id: "add-to-edit", label: (s) => many(s.paths.length, "Add to the edit", (n) => `Add ${n} items to the edit`), about: "Puts it in the editor's media bin, ready for the timeline.", icon: "editor", kinds: MEDIA, many: true, group: 1, keys: { viewer: ["clipview", "to-editor"] } },
  pin: { id: "pin", label: () => "Pin to screen", about: "Keeps it on top of other apps, in a small window you can move and resize.", icon: "pin", kinds: ["video", "picture"], many: false, native: true, group: 1 },
  trim: { id: "trim", label: () => "Trim", about: "Saves the part between the in and out marks as a new clip.", icon: "trim", kinds: ["video"], many: false, only: ["viewer"], group: 1, keys: { viewer: ["clipview", "save-part"] } },
  "open-default": { id: "open-default", label: () => "Open with Windows app", about: "Opens it with the app Windows uses for this kind of file, instead of in Lastshot.", icon: "open", kinds: FILES, many: false, native: true, group: 1, keys: { files: ["clips", "open-default"] } },
  "open-with": { id: "open-with", label: () => "Open with…", about: "Pick the app to open it with.", icon: "open", kinds: FILES, many: false, native: true, only: ["files", "files-side", "viewer-list"], group: 1 },

  copy: { id: "copy", label: (s) => (s.part ? "Copy part" : "Copy"), about: "Copies the file: paste it in a chat, a mail or a folder with Ctrl+V.", icon: "copy", kinds: ANY, many: true, group: 2, keys: { files: ["clips", "copy"], viewer: ["clipview", "copy"] } },
  "copy-discord": { id: "copy-discord", label: () => "Copy for Discord", about: "Copies it ready to paste into Discord: as it is when it fits your size limit, else a smaller copy is made first.", icon: "discord", kinds: ["video"], many: true, group: 2, keys: { files: ["clips", "copy-discord"], viewer: ["clipview", "share"] } },
  "save-as": { id: "save-as", label: () => "Save as…", about: "Saves a copy under a name and in a folder you pick.", icon: "save", kinds: FILES, many: false, native: true, group: 2 },

  "copy-one": { id: "copy-one", label: (s) => `Copy ${s.paths.length > 1 ? s.paths.length + " clips" : "clips"} as one file for Discord`, about: "Joins the clips, oldest first, makes the result fit your size limit and copies it: one file to paste.", icon: "discord", kinds: ["video"], many: true, only: ["files", "files-side"], group: 2 },
  "export-parts": { id: "export-parts", label: () => "Save each part between markers", about: "Cuts the clip at the moments you marked while recording and saves every part as its own clip (the original stays).", icon: "cut", kinds: ["video"], many: false, library: true, group: 2 },
  "make-vertical": { id: "make-vertical", label: () => "Make vertical short", about: "Opens the editor with a 9:16 window over the picture, ready to export for Shorts, TikTok or Reels.", icon: "editor", kinds: ["video"], many: false, group: 2 },
  "make-gif": { id: "make-gif", label: (s) => (s.part ? "Make a GIF of the part…" : "Make a GIF…"), about: "Makes an animated GIF of a part of the clip, sized to fit a limit, and copies it.", icon: "save", kinds: ["video"], many: false, group: 2 },
  "copy-caption": { id: "copy-caption", label: () => "Copy caption", about: "Copies a title, the game and hashtags, ready to paste with the clip.", icon: "copy", kinds: ["video"], many: false, group: 2 },
  compare: { id: "compare", label: (s) => (s.paths.length === 1 ? "Compare with…" : "Compare side by side"), about: "Plays two clips side by side with one set of controls: play, seek and frame-step together, with an offset to line them up. In a playlist: this one next to the one playing.", icon: "list", kinds: ["video"], many: true, group: 2 },

  star: { id: "star", label: (s) => (s.starred ? "Unstar" : "Star"), about: "Stars the clip so it shows under Starred.", icon: "star", kinds: ["video", "sound"], many: true, library: true, group: 3, keys: { viewer: ["clipview", "star"] } },
  "set-cover": { id: "set-cover", label: () => "Use this frame as the cover", about: "Makes the picture on the clip's card (in Clips, Home and the hub) this frame. The clip itself is not changed.", icon: "star", kinds: ["video"], many: false, only: ["viewer"], group: 3 },
  "clear-cover": { id: "clear-cover", label: () => "Back to the automatic cover", about: "The card shows the frame near the start again.", icon: "star", kinds: ["video"], many: false, only: ["viewer"], group: 3 },
  tag: { id: "tag", label: () => "Tag…", about: "Adds a tag to find it by later.", icon: "tag", kinds: ["video", "sound"], many: true, library: true, group: 3 },
  untag: { id: "untag", label: () => "Remove a tag…", about: "Takes a tag off the clip.", icon: "tag", kinds: ["video", "sound"], many: true, library: true, only: ["files", "files-side", "viewer", "home"], group: 3 },
  note: { id: "note", label: () => "Note on this clip", about: "Opens the note for this clip in the Notes tab (made on first use, with the clip on it). In the viewer, N adds a time-stamped line.", icon: "list", kinds: MEDIA, many: false, group: 3 },
  join: { id: "join", label: (s) => (s.paths.length > 1 ? `Join ${s.paths.length} clips into one` : "Join clips (select two or more)"), about: "Joins the clips, oldest first, into one new clip.", icon: "list", kinds: ["video"], many: true, library: true, only: ["files", "files-side"], group: 3 },
  repair: {
    id: "repair",
    label: (s) => {
      const vids = s.paths.filter((_, i) => s.kinds[i] === "video");
      const mkv = vids.every((p) => /\.mkv$/i.test(p));
      const n = vids.length;
      return n > 1 ? `${mkv ? "Convert" : "Repair / convert"} ${n} videos to MP4` : mkv ? "Convert to MP4" : "Repair / convert to MP4";
    },
    about: "Makes a clean MP4 from a video that will not play or has no length (a recording that was cut short).",
    icon: "wrench",
    kinds: ["video"],
    many: true,
    partial: true,
    native: true,
    only: ["files", "files-side"],
    group: 3,
  },

  "list-top": { id: "list-top", label: () => "Move to the top", about: "Moves it to the top of the playlist.", icon: "list", kinds: MEDIA, many: false, only: ["viewer-list"], group: 4 },
  "list-end": { id: "list-end", label: () => "Move to the end", about: "Moves it to the end of the playlist.", icon: "list", kinds: MEDIA, many: false, only: ["viewer-list"], group: 4 },

  cut: { id: "cut", label: () => "Cut", about: "Marks it to move: Paste puts it in another folder.", icon: "cut", kinds: ANY, many: true, only: ["files", "files-side"], group: 5, keys: { files: ["clips", "cut"] } },
  rename: { id: "rename", label: () => "Rename", about: "Changes the file's name.", icon: "rename", kinds: ANY, many: false, group: 5, keys: { files: ["clips", "rename"], viewer: ["clipview", "rename"] } },
  "move-to": { id: "move-to", label: () => "Move to…", about: "Moves it to a folder you pick.", icon: "folder", kinds: ANY, many: true, only: ["files", "files-side"], group: 5, keys: { files: ["clips", "move-to"] } },
  "copy-to": { id: "copy-to", label: () => "Copy to…", about: "Copies it to a folder you pick.", icon: "folder", kinds: ANY, many: true, only: ["files", "files-side"], group: 5, keys: { files: ["clips", "copy-to"] } },
  "pin-folder": { id: "pin-folder", label: (s) => (s.starred ? "Unpin from Quick access" : "Pin to Quick access"), about: "Keeps the folder in the list at the left, for a click.", icon: "pin", kinds: ["folder"], many: false, only: ["files", "files-side"], group: 5 },
  "show-folder": { id: "show-folder", label: () => "Show in folder", about: "Opens its folder in File Explorer with it selected.", icon: "folder", kinds: ANY, many: true, native: true, group: 5, keys: { files: ["clips", "show-folder"] } },
  "copy-path": { id: "copy-path", label: () => "Copy path", about: "Copies where the file is, as text.", icon: "path", kinds: ANY, many: true, group: 5, keys: { files: ["clips", "copy-path"] } },

  "remove-link": { id: "remove-link", label: () => "Remove from Clips (keeps the files)", about: "Takes the added folder out of Lastshot; its files stay.", icon: "trash", kinds: ["folder"], many: false, only: ["files", "files-side"], group: 6 },
  "remove-from-list": { id: "remove-from-list", label: () => "Remove from the list (the file stays)", about: "Takes it out of the playlist; the file stays where it is.", icon: "trash", kinds: MEDIA, many: false, only: ["viewer-list"], group: 6, keys: { "viewer-list": "Delete" } },
  "remove-from-bin": { id: "remove-from-bin", label: (s) => (s.paths.length > 1 ? "Remove them from the media bin" : "Remove from the media bin"), about: "Takes it off the bin's list; the file stays.", icon: "trash", kinds: MEDIA, many: true, only: ["editor-bin"], group: 6 },
  delete: { id: "delete", label: (s) => (s.shift ? "Delete permanently" : "Delete") + (s.paths.length > 1 ? ` ${s.paths.length} items` : ""), about: "Moves it to the Recycle Bin (hold Shift to delete it for good, after asking).", icon: "trash", kinds: ANY, many: true, danger: true, group: 6, keys: { files: ["clips", "delete"], viewer: ["clipview", "delete"], "viewer-list": "Shift+Delete" } },
  properties: { id: "properties", label: () => "Properties", about: "Windows' own Properties for it.", icon: "path", kinds: ANY, many: false, native: true, only: ["files", "files-side", "viewer-list"], group: 6, keys: { files: ["clips", "properties"] } },
};

/** One order, everywhere: this is the order of the rows on every surface that carries them. */
export const CANON = Object.keys(CLIP_ACTIONS) as ClipActionId[];

/**
 * Which verbs each surface carries, and why it differs from the full set.
 * A surface may carry fewer verbs, never a different name, key or order.
 */
export const SURFACES: Record<Surface, { ids: ClipActionId[]; why: string }> = {
  files: { ids: CANON.filter((i) => i !== "play-here" && i !== "play-next" && i !== "queue-add" && i !== "list-top" && i !== "list-end" && i !== "remove-from-list" && i !== "remove-from-bin" && i !== "trim"), why: "the full set: Files is the file manager" },
  "files-side": { ids: CANON.filter((i) => i !== "open-new-tab" && i !== "open-new-tab-front" && i !== "open-new-window" && i !== "list-top" && i !== "list-end" && i !== "remove-from-list" && i !== "remove-from-bin" && i !== "trim"), why: "the viewer's side list: Files plus Show here, Play next and Add to the playlist" },
  viewer: { ids: ["open-editor", "add-to-edit", "pin", "trim", "open-default", "copy", "copy-discord", "make-vertical", "make-gif", "copy-caption", "compare", "export-parts", "save-as", "star", "set-cover", "clear-cover", "tag", "untag", "note", "rename", "show-folder", "copy-path", "delete"], why: "the clip on show: no Open (it is open), no folder moves (the playlist has them)" },
  "viewer-list": { ids: ["open", "open-new-tab", "open-editor", "add-to-edit", "open-default", "open-with", "play-next", "compare", "copy", "copy-discord", "star", "show-folder", "copy-path", "rename", "list-top", "list-end", "remove-from-list", "delete", "properties"], why: "a playlist row: the list's own verbs and the file's own, the same as Files (open with, edit, share, star, rename, delete, properties) and where it is" },
  home: { ids: ["open", "open-new-tab", "open-editor", "add-to-edit", "pin", "open-default", "copy", "copy-discord", "make-vertical", "make-gif", "copy-caption", "compare", "export-parts", "save-as", "star", "tag", "untag", "note", "rename", "show-folder", "copy-path", "delete"], why: "recent clips on Home: what Files does for one clip, without the folder moves" },
  hub: { ids: ["open", "open-editor", "pin", "open-default", "copy", "copy-discord", "make-vertical", "copy-caption", "star", "note", "show-folder", "copy-path"], why: "over a game: quick verbs only, nothing that types or deletes (that is for Lastshot's window)" },
  saved: { ids: ["copy", "open", "open-editor", "show-folder"], why: "the toast after a save: the four next steps, in the order people take them" },
  "editor-bin": { ids: ["add-to-edit", "pin", "open-default", "copy", "show-folder", "copy-path", "remove-from-bin"], why: "the editor's media bin: add to the timeline, plus the file's own verbs" },
  pinned: { ids: ["open", "open-editor", "copy", "save-as", "show-folder", "copy-path"], why: "a pinned picture or clip: its file's verbs; the frame's own menu keeps view, look and close" },
  tray: { ids: ["open", "copy", "show-folder"], why: "the tray's Recent list is a native Windows menu (src-tauri/src/tray_recent.rs): one click on a name opens it, and Copy / Show in folder act on the newest, so the common path stays one click" },
};

/** What a surface hands in: its own way of doing each verb. A missing handler means the verb is not shown there. */
export type ClipHandlers = Partial<Record<ClipActionId, (s: Subject, ev?: { shiftKey: boolean }) => void>>;

export interface Row {
  id: ClipActionId;
  label: string;
  key?: string;
  /** The sentence for the tooltip: what it does, or why it is off. */
  title: string;
  icon: IconName;
  off?: boolean;
  /** Why it is off (shown as the tooltip). */
  why?: string;
  danger?: boolean;
  run: (ev?: { shiftKey: boolean }) => void;
}
export type MenuRow = Row | "-";

/** The paths an action works on: the items it applies to. */
export function pathsFor(a: ClipAction, s: Subject): string[] {
  return s.paths.filter((_, i) => a.kinds.includes(s.kinds[i]));
}

/** Whether the action is offered for this subject at all (kinds, surface, app), before enabled or not. */
export function applies(a: ClipAction, s: Subject, surface: Surface): boolean {
  if (!s.paths.length) return false;
  if (a.id === "play-together" && s.paths.length < 2) return false;
  if (a.only && !a.only.includes(surface)) return false;
  const fit = s.kinds.filter((k) => a.kinds.includes(k)).length;
  return a.partial ? fit > 0 : fit === s.paths.length;
}

/** null when it can run; else the reason it cannot. */
export function whyNot(a: ClipAction, s: Subject): string | null {
  const b = s.busy?.[a.id as ClipActionId];
  if (b) return b;
  if (a.native && !s.native) return "Only in the Lastshot app";
  if (!a.many && s.paths.length > 1) return "Pick one item";
  if ((a.id === "join" || a.id === "copy-one") && s.paths.length < 2) return "Select two or more clips";
  if (a.id === "compare" && s.paths.length > 2) return "Compare takes two clips: select two";
  if (a.library && s.library.some((l, i) => a.kinds.includes(s.kinds[i]) && !l)) return "Only for clips Lastshot saved (this file is not in its library)";
  return null;
}

/** The key shown next to a verb on this surface ("" when it has none there). */
export function keyFor(id: ClipActionId, surface: Surface): string {
  const ref = CLIP_ACTIONS[id].keys?.[surface];
  if (!ref) return "";
  return typeof ref === "string" ? ref : keyHint(ref[0], ref[1]);
}

/** One row: its words, key, tooltip, and whether (and why not) it can run. Null when the verb does not apply or the surface has no handler. */
export function clipRow(id: ClipActionId, surface: Surface, s: Subject, h: ClipHandlers): Row | null {
  const a = CLIP_ACTIONS[id] as ClipAction;
  const go = h[id];
  if (!go || !applies(a, s, surface) || !(SURFACES[surface].ids as ClipActionId[]).includes(id)) return null;
  const why = whyNot(a, s);
  const sub: Subject = a.partial ? { ...s, paths: pathsFor(a, s), kinds: pathsFor(a, s).map((p) => s.kinds[s.paths.indexOf(p)]), library: pathsFor(a, s).map((p) => s.library[s.paths.indexOf(p)]) } : s;
  return {
    id,
    label: a.label(s, surface),
    key: keyFor(id, surface) || undefined,
    title: why ?? (a.id === "star" && s.starred ? "Takes the star off the clip: it leaves Starred." : a.about),
    icon: a.icon,
    off: !!why,
    why: why ?? undefined,
    danger: a.danger,
    run: (ev) => go(sub, ev),
  };
}

/**
 * The menu of a surface for a subject: every verb it carries that applies, in
 * the one canonical order, a divider between groups. `skip` hides verbs that
 * make no sense in this exact spot (the side list's Open on a clip, which
 * "Show here" replaces).
 */
export function buildClipMenu(surface: Surface, s: Subject, h: ClipHandlers, skip: ClipActionId[] = []): MenuRow[] {
  const out: MenuRow[] = [];
  let group = -1;
  for (const id of CANON) {
    if (skip.includes(id)) continue;
    const row = clipRow(id, surface, s, h);
    if (!row) continue;
    const g = CLIP_ACTIONS[id].group;
    if (out.length && g !== group) out.push("-");
    group = g;
    out.push(row);
  }
  return out;
}

/** The buttons of a toast about a saved file: the first is the main one. Same words, same order as the menus. */
export function toastButtons(s: Subject, h: ClipHandlers): { action?: { label: string; run: () => void }; more: { label: string; run: () => void }[] } {
  const rows = buildClipMenu("saved", s, h).filter((r): r is Row => r !== "-" && !r.off);
  const btn = (r: Row) => ({ label: r.label, run: () => r.run() });
  return { action: rows[0] && btn(rows[0]), more: rows.slice(1).map(btn) };
}

/** The label of a verb, for a tooltip or a button that has no menu around it. */
export const clipLabel = (id: ClipActionId, surface: Surface, s?: Partial<Subject>): string =>
  CLIP_ACTIONS[id].label({ paths: [], kinds: [], library: [], starred: false, native: true, shift: false, ...s }, surface);

// ------------------------------------------------------------------ the menu, grouped
/**
 * The side panels of a long clip menu (user, 2026-12-01: "right click menu is
 * too tall"). The most used verbs stay on the first level; the rest sit in
 * Open / Share / Edit / Organize / File, one click (or a Right arrow) away.
 * One table, so the menu has the same shape in the viewer, Files, Home, the hub and the editor's bin.
 */
export type MenuGroup = "open" | "share" | "edit" | "organize" | "file";
export const MENU_GROUP_LABEL: Record<MenuGroup, string> = { open: "Open in…", share: "Share", edit: "Edit", organize: "Organize", file: "File" };
const GROUP_ORDER: MenuGroup[] = ["open", "share", "edit", "organize", "file"];
/** On the first level, in this order, whenever the surface has them. */
const TOP: ClipActionId[] = ["play-here", "open", "open-new-tab", "open-new-tab-front", "open-new-window", "play-next", "queue-add", "play-together", "open-editor", "add-to-edit", "copy", "copy-discord", "copy-one", "join", "star"];
/** On the first level, last, after a divider: the verbs that remove. */
const BOTTOM: ClipActionId[] = ["rename", "remove-link", "remove-from-list", "remove-from-bin", "delete"];
const GROUP_OF: Partial<Record<ClipActionId, MenuGroup>> = {
  "open-default": "open", "open-with": "open", pin: "open", compare: "open",
  "copy-one": "share", "make-vertical": "share", "make-gif": "share", "copy-caption": "share",
  trim: "edit", "export-parts": "edit", "set-cover": "edit", "clear-cover": "edit", repair: "edit", join: "edit",
  tag: "organize", untag: "organize", "list-top": "organize", "list-end": "organize", "pin-folder": "organize", "move-to": "organize", "copy-to": "organize", cut: "organize",
  "save-as": "file", "show-folder": "file", "copy-path": "file", properties: "file",
};
/** At or under this many rows a menu is flat (a toast's four verbs, the tray's three need no panels). */
const FLAT_MAX = 9;

/** A menu row, with an optional side panel: what PopMenu draws. */
export type MenuNode = (Omit<Row, "id" | "icon" | "why"> & { sub?: undefined; check?: undefined }) | { label: string; sub: MenuNode[]; off?: boolean; title?: string } | "-";

const node = (r: Row): MenuNode => ({ label: r.label, key: r.key, off: r.off, danger: r.danger, title: r.title, run: r.run });

/** Group a built menu: first-level verbs, side panels, then the removing verbs. Short menus stay flat. */
export function groupMenuRows(rows: MenuRow[]): MenuNode[] {
  const flat = rows.filter((r): r is Row => r !== "-");
  if (flat.length <= FLAT_MAX) return rows.map((r) => (r === "-" ? "-" : node(r)));
  const by = (id: ClipActionId) => flat.find((r) => r.id === id);
  const top = TOP.flatMap((id) => by(id) ?? []);
  const bottom = BOTTOM.flatMap((id) => by(id) ?? []);
  const rest = flat.filter((r) => !TOP.includes(r.id) && !BOTTOM.includes(r.id));
  const out: MenuNode[] = top.map(node);
  const groups: MenuNode[] = [];
  for (const g of GROUP_ORDER) {
    const mine = rest.filter((r) => (GROUP_OF[r.id] ?? "file") === g);
    if (!mine.length) continue;
    groups.push({ label: MENU_GROUP_LABEL[g], sub: mine.map(node), off: mine.every((r) => r.off) });
  }
  if (groups.length) out.push(...(out.length ? (["-"] as const) : []), ...groups);
  if (bottom.length) out.push(...(out.length ? (["-"] as const) : []), ...bottom.map(node));
  return out;
}

/** `buildClipMenu`, grouped (see {@link groupMenuRows}): the right-click menu of every surface. */
export function buildClipMenuTree(surface: Surface, s: Subject, h: ClipHandlers, skip: ClipActionId[] = []): MenuNode[] {
  return groupMenuRows(buildClipMenu(surface, s, h, skip));
}
