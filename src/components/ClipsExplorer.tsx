import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { attachDismiss, useFitInWindow } from "../lib/popupDismiss";
import { createPortal } from "react-dom";
import SoundBadge from "./SoundBadge";
import { assetUrl, isTauri, lastshot } from "../lib/bridge";
import type { ClipMetadata } from "../lib/types";
import { formatBytes, formatDuration } from "../lib/format";
import { cn } from "../utils/cn";
import * as X from "../lib/explorer";
import { dragHasFiles, droppedPaths, dropMode, fileKind, fs, isClipVideo, isShowablePicture, splitExt, type DroppedItem } from "../lib/files";
import { isPinned, togglePin, repointPin, usePins } from "../lib/pins";
import { shownPath } from "../lib/pathDisplay";
import { useShortcuts } from "../lib/useShortcuts";
import { activeShortcuts, comboFromEvent, isTextField, keyHint, splitKeys, withKeys } from "../lib/shortcuts";
import { CLIPS_KEYS, NAV_KEYS } from "./clipsKeys";
import { popOutPicturePath } from "../popout/frames";
import ExplorerNav from "./ExplorerNav";
import ExplorerAddress from "./ExplorerAddress";
import StatsPanel from "./StatsPanel";
import { Ic, DropMenu, type DropItem } from "./ExplorerUi";
import type { DiskInfo } from "../lib/types";
import { CloseX, useEscClose } from "./Popup";
import PermanentDelete from "./PermanentDelete";
import LoadState from "./LoadState";
import ErrorCard from "./ErrorCard";
import EmptyState, { type EmptyAction } from "./EmptyState";
import { errText } from "../lib/errors";
import { describeDelete } from "../lib/permDelete";
import { describeRecycle, recycleSafely } from "../lib/safeDelete";
import type { DriveInfo } from "../lib/files";
import { keyOf, useLibrary, useLibraryDelta, useWatchDir } from "../lib/libraryStore";
import SavingBadge from "./SavingBadge";
import { FileThumb, FolderIcon, KindIcon, Thumb } from "../fileview/thumbs";
import { NameCell } from "../fileview/NameCell";
import ListHeader, { fitWidth } from "../fileview/ListHeader";
import { emptyColumnPrefs, gridTemplate, minRowWidth, moveColumn, setWidth, toggleColumn, visibleColumns, type ColumnDef } from "../fileview/columns";
import { modulePrefs, rowHeight, THUMB_MAX, THUMB_MIN, useModulePrefs, type ListKind } from "../fileview/prefs";
import { factsOf, useFacts } from "../fileview/facts";
import { LISTED, VIEWABLE } from "../viewer/viewable";
import { takeReturnFile } from "../fileview/returnTo";

/**
 * The Clips tab as a file explorer: real folders (the save folder and the
 * linked ones) with every file in them, game folders with their newest clip,
 * "All clips" and "Recent", a grid with live previews and a details list,
 * Explorer's selection, keys, menus, copy / cut / paste with other apps,
 * native drags in and out, Recycle Bin deletes and undo for every change.
 * Only the rows on screen are drawn, so thousands of files stay smooth.
 *
 * Dropping a folder from outside LINKS it (adds its path to the library);
 * nothing is copied, and unlinking never deletes anything.
 */

type Tone = "ok" | "err" | "warn" | "info";

export interface ExplorerProps {
  clips: ClipMetadata[];
  saveDir: string;
  /** Linked library folders (shown as folders at the top). */
  externals: string[];
  loading?: boolean;
  selected: ReadonlySet<string>;
  onSelection: (paths: string[], anchor: string | null) => void;
  /** Opens the clip in the viewer (`newTab`: in a new tab, like middle-click in a browser). */
  onOpen: (clip: ClipMetadata, opts?: { newTab?: boolean }) => void;
  /** Opens the clip in the editor as a new edit. */
  onEdit?: (clip: ClipMetadata) => void;
  onPlay: (clip: ClipMetadata) => void;
  onReveal: (path: string) => void;
  onCopyForDiscord: (paths: string[]) => void;
  onShare: (clip: ClipMetadata) => void;
  /** Pops the clip out into a see-through frame that keeps playing. */
  onPopOut?: (clip: ClipMetadata) => void;
  /** Puts clips on the editor's timeline (the open edit). */
  onAddToEditor?: (paths: string[]) => void;
  onToggleFavorite: (clip: ClipMetadata) => void;
  /** Files changed: read the library again. */
  onChanged: () => void;
  onToast: (tone: Tone, title: string, body?: string, action?: undefined, more?: undefined, file?: string) => void;
  /** Visible order, for "select all" outside. */
  onOrder?: (paths: string[]) => void;
  /** The sidebar asks to go somewhere (`n` changes on each ask). */
  navRequest?: { loc: X.Loc; n: number };
  /** Where it is now; `fresh` when that is a start place (no back or forward), not a step. */
  onLocation?: (loc: X.Loc, fresh: boolean) => void;
  shareProgress?: ReadonlyMap<string, number>;
  /** Adds folders to the library as links (their paths, never copies). */
  onLinkFolders?: (dirs: string[]) => void | Promise<void>;
  /** Removes a linked folder from the library (the files stay). */
  onUnlinkFolder?: (dir: string) => void | Promise<void>;
  /** Space on the drive of the save folder (the navigation pane's storage bar). */
  disk?: DiskInfo | null;
  /** Star or unstar the selected clips. */
  /** `paths`: the selected clips (the viewer's side list has a selection of its own). */
  onStarSelected?: (on: boolean, paths: string[]) => void;
  /** Add or remove a tag on the selected clips. */
  onTagSelected?: (tag: string, add: boolean, paths: string[]) => void;
  /** Join the selected clips into one. */
  onJoinSelected?: (paths: string[]) => void;
  /** Opens any video file (not only library clips) in the viewer. */
  onOpenPath?: (path: string) => void;
  /** The window toolbar's address slot: the address row (up, refresh, the
   * path pieces, search) is drawn there, so the window has one address bar. */
  addressHost?: HTMLElement | null;
  /** Typed text that is no place of the explorer's (a page, words): the
   * window's address bar handles it. */
  onOtherAddress?: (text: string) => void;
  /** Shown as the viewer's side list (the Folder tab): narrow layout, own view
   * settings, the playing file marked, Enter / double-click play it there. */
  side?: ExplorerSide;
  /** Where it opens (default: Recent). */
  startLoc?: X.Loc;
}

export interface ExplorerSide {
  /** The file the viewer shows (marked, kept in view). */
  current: string | null;
  /** Show this file in the viewer (Enter, double-click). */
  onPlay: (path: string) => void;
  /** Play next / add to the end of the playlist (menu, middle-click). */
  onQueue: (paths: string[], how: "next" | "add") => void;
  /** Esc with nothing selected: back to the picture. */
  onLeave?: () => void;
  /** About to delete the file on show: the viewer lets go of it; the returned function takes it back if it stays. */
  release?: () => () => void;
  /** The file on show was deleted (or its folder): the viewer moves on. */
  onGone?: (path: string) => void;
  /** Items were renamed or moved here ([from, to]): the viewer and its list follow. */
  onMoved?: (pairs: [string, string][]) => void;
}

const PREF_KEY = "lastshot.explorer.v1";
interface Prefs {
  view: "grid" | "details";
  size: number;
  sort: X.SortSpec;
  kind: X.KindFilter;
  preview: boolean;
  hoverPlay: boolean;
  /** The navigation pane (folders on the left). */
  nav: boolean;
  navW: number;
  showHidden: boolean;
  /** Details view: column widths and the columns taken away. */
  colW: Record<string, number>;
  hiddenCols: string[];
}
const DEFAULT_PREFS: Prefs = { view: "grid", size: 220, sort: { col: "date", desc: true }, kind: "all", preview: false, hoverPlay: true, nav: true, navW: 232, showHidden: false, colW: {}, hiddenCols: [] };
/** The viewer's side list: details, no folder pane (it peeks out on its button), no preview. */
const SIDE_PREF_KEY = "lastshot.explorer.side.v1";
const SIDE_PREFS: Prefs = { ...DEFAULT_PREFS, view: "details", size: 140, sort: { col: "name", desc: false }, nav: false };
function loadPrefs(key = PREF_KEY, d = DEFAULT_PREFS): Prefs {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return d;
    const p = JSON.parse(raw);
    return {
      view: p.view === "details" ? "details" : p.view === "grid" ? "grid" : d.view,
      size: Math.min(360, Math.max(120, Number(p.size) || 220)),
      sort: p.sort?.col ? p.sort : DEFAULT_PREFS.sort,
      kind: X.KIND_FILTERS.includes(p.kind) ? p.kind : "all",
      preview: !!p.preview,
      hoverPlay: p.hoverPlay !== false,
      nav: typeof p.nav === "boolean" ? p.nav : d.nav,
      navW: Math.min(420, Math.max(150, Number(p.navW) || 232)),
      showHidden: !!p.showHidden,
      colW: p.colW && typeof p.colW === "object" ? p.colW : {},
      hiddenCols: Array.isArray(p.hiddenCols) ? p.hiddenCols.filter((c: unknown) => typeof c === "string") : [],
    };
  } catch {
    return d;
  }
}

const COLS: Array<{ col: X.SortCol; label: string }> = [
  { col: "name", label: "Name" },
  { col: "game", label: "Game / type" },
  { col: "date", label: "Date" },
  { col: "length", label: "Length" },
  { col: "size", label: "Size" },
  { col: "resolution", label: "Resolution" },
];
const entrySize = (e: X.Entry) => (e.kind === "clip" ? e.clip.size_bytes : e.kind === "file" ? e.size : e.bytes);
const entryDate = (e: X.Entry) => (e.kind === "clip" ? e.clip.created_unix_ms : e.kind === "folder" ? (e.latest?.created_unix_ms ?? 0) : e.modified);
function entryType(e: X.Entry): string {
  if (e.kind === "clip") return X.clipGame(e.clip);
  if (e.kind === "folder") return e.count ? plural(e.count, "clip") : "Folder";
  return `${splitExt(e.name)[1].slice(1).toUpperCase() || "File"} ${fileKind(e.name) === "other" ? "file" : fileKind(e.name)}`;
}
/** The length of a clip, or of a plain media file once its header was read. */
function entryLength(e: X.Entry): number | null {
  if (e.kind === "clip") return e.clip.duration_seconds;
  if (e.kind === "file") return factsOf({ path: e.path, size: e.size, modifiedMs: e.modified })?.length ?? null;
  return null;
}
function entryRes(e: X.Entry): string {
  if (e.kind === "clip") return e.clip.width ? `${e.clip.width}×${e.clip.height}` : "";
  if (e.kind === "file") {
    const f = factsOf({ path: e.path, size: e.size, modifiedMs: e.modified });
    return f?.width ? `${f.width}×${f.height}` : "";
  }
  return "";
}
const shortDate = (ms: number) => {
  if (!ms) return "";
  const d = new Date(ms);
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { year: d.getFullYear() === today.getFullYear() ? undefined : "2-digit", month: "short", day: "numeric" });
};
/** Details columns (sorting itself stays in lib/explorer: folders first, games, live clips). */
function entryColumns(side: boolean): ColumnDef<X.Entry>[] {
  const sortable = () => 0;
  return [
    { id: "name", label: "Name", width: side ? 140 : 260, min: 100, fixed: true, sortValue: sortable, text: (e) => (e.kind === "clip" ? X.displayName(e.clip) : e.name) },
    { id: "game", label: "Game / type", width: 130, min: 60, max: 400, hiddenByDefault: side, sortValue: sortable, text: entryType },
    { id: "date", label: "Date", width: side ? 84 : 160, min: 60, max: 300, sortValue: sortable, descFirst: true, text: (e) => (side ? shortDate(entryDate(e)) : fmtDate(entryDate(e))) },
    { id: "length", label: "Length", width: 64, min: 48, max: 160, align: "right", sortValue: sortable, descFirst: true, text: (e) => { const l = entryLength(e); return l == null ? "" : formatDuration(l); } },
    { id: "size", label: "Size", width: side ? 70 : 84, min: 50, max: 200, align: "right", hiddenByDefault: side, sortValue: sortable, descFirst: true, text: (e) => (e.kind === "folder" && !e.count ? "" : formatBytes(entrySize(e))) },
    { id: "resolution", label: "Resolution", width: 92, min: 60, max: 200, hiddenByDefault: side, sortValue: sortable, text: entryRes },
  ];
}
const COLS_MAIN = entryColumns(false);
const COLS_SIDE = entryColumns(true);
const COL_GAP = 12;
/** Where each place was scrolled to, for the whole session (a return from the viewer lands where you were). */
const SCROLL_MEM = new Map<string, number>();

const ROW_PAD = 16;
const GAP = 12;
const LABEL_H = 46;
const MIME = "application/x-lastshot-paths";

const fmtDate = (ms: number) =>
  ms ? new Date(ms).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";

/**
 * An error for a toast: the raw text, so the toast reads it with the app's
 * one mapper (lib/errors.ts) and keeps Windows' words under Copy details.
 */
const friendly = (err: unknown): string => errText(err);

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

interface Menu {
  x: number;
  y: number;
  target: X.Entry | null;
}
interface UndoStep {
  label: string;
  run: () => Promise<unknown>;
}
type MenuItem = { id?: string; label: string; key?: string; run: (ev?: { shiftKey: boolean }) => void; danger?: boolean; off?: boolean; check?: boolean } | "-";

function ClipsExplorer(props: ExplorerProps) {
  const { clips, saveDir, externals, selected, onSelection, onToast, onChanged } = props;
  const side = props.side;
  const prefKey = side ? SIDE_PREF_KEY : PREF_KEY;
  const [prefs, setPrefs] = useState<Prefs>(() => (side ? loadPrefs(SIDE_PREF_KEY, SIDE_PREFS) : loadPrefs()));
  useEffect(() => {
    try {
      localStorage.setItem(prefKey, JSON.stringify(prefs));
    } catch {
      /* per-viewer convenience only */
    }
  }, [prefs, prefKey]);
  // Details: the shared column model and row settings (Files' own, the side list's own).
  const listKind: ListKind = side ? "browse" : "files";
  const lp = useModulePrefs().lists[listKind];
  // Once: the old Files column widths and hidden columns move into the shared model.
  useEffect(() => {
    if (side || (!Object.keys(prefs.colW).length && !prefs.hiddenCols.length)) return;
    const cur = modulePrefs.get().lists.files.cols;
    if (!cur.order.length && !cur.hidden.length && !Object.keys(cur.widths).length)
      modulePrefs.setList("files", { cols: { ...emptyColumnPrefs(), hidden: prefs.hiddenCols, widths: prefs.colW } });
    setPrefs((p) => ({ ...p, colW: {}, hiddenCols: [] }));
    // Once, on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Opens on Recent (what you just saved, newest first); Folders is one click away.
  const [hist, setHist] = useState<X.History>(() => X.historyStart(props.startLoc ?? { kind: "recent" }));
  const loc = hist.cur;
  const [dirs, setDirs] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [everywhere, setEverywhere] = useState(false);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [renaming, setRenaming] = useState<{ path: string; draft?: string } | null>(null);
  const [picker, setPicker] = useState<{ mode: "move" | "copy"; paths: string[] } | null>(null);
  const [cutPaths, setCutPaths] = useState<string[]>([]);
  const [dropOn, setDropOn] = useState<string | null>(null);
  const [band, setBand] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [addr, setAddr] = useState<string | null>(null);
  const [linkAsk, setLinkAsk] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [undo, setUndo] = useState<UndoStep[]>([]);
  const [tick, setTick] = useState(0);
  // Disk search runs again only when files came, went or were renamed.
  const [searchTick, setSearchTick] = useState(0);
  // Clips that just arrived (highlight), from this window's live library.
  const { fresh } = useLibrary();
  // New clips that arrived above the part of the list on screen ("2 new" chip).
  const [newAbove, setNewAbove] = useState<string[]>([]);
  const [listing, setListing] = useState<{ dir: string; items: X.Listed[] } | null>(null);
  const [listErr, setListErr] = useState<{ dir: string; msg: string } | null>(null);
  const [diskHits, setDiskHits] = useState<{ q: string; items: X.Listed[] }>({ q: "", items: [] });
  // Shift held: "Delete" says "Delete permanently" (the click does it).
  const [shiftDown, setShiftDown] = useState(false);
  useEffect(() => {
    const on = (e: KeyboardEvent) => setShiftDown(e.shiftKey);
    const off = () => setShiftDown(false);
    window.addEventListener("keydown", on);
    window.addEventListener("keyup", on);
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("keydown", on);
      window.removeEventListener("keyup", on);
      window.removeEventListener("blur", off);
    };
  }, []);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ w: 800, h: 600, top: 0 });
  const anchorRef = useRef<string | null>(null);
  const bandedRef = useRef(false);
  const dragOut = useRef<string[]>([]);
  const hoverTimer = useRef<number | undefined>(undefined);
  const typed = useRef({ text: "", at: 0 });
  const renameDone = useRef(false);
  const native = isTauri();
  const pins = usePins();
  const [drives, setDrives] = useState<DriveInfo[]>([]);
  // A drive list that failed says so (with Try again), never "No drives found".
  const [drivesErr, setDrivesErr] = useState<string | null>(null);
  const [drivesTry, setDrivesTry] = useState(0);
  // Reading the drive list: LoadState says "Still waiting." after 10 s (a dead mapped drive can stall it).
  const [drivesBusy, setDrivesBusy] = useState(false);
  const [cmdMenu, setCmdMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [tagAsk, setTagAsk] = useState<"add" | "remove" | null>(null);
  const [tagText, setTagText] = useState("");
  const [showStats, setShowStats] = useState(false);
  const [permDel, setPermDel] = useState<string[] | null>(null);
  useEscClose(() => setShowStats(false), undefined, showStats);
  // A narrow window starts without the folder tree (it would take a third of the width); the button still shows it.
  // Measured on its own box, so the viewer's side list (and a split window) count as narrow too.
  const [tight, setTight] = useState(() => !!side || (typeof window !== "undefined" && window.innerWidth < 760));
  const [navPeek, setNavPeek] = useState(false);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setTight(el.clientWidth > 0 && el.clientWidth < 760));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const showNav = tight ? navPeek : prefs.nav;
  const toggleNav = () => (tight ? setNavPeek((v) => !v) : setPrefs((p) => ({ ...p, nav: !p.nav })));
  const pendingSelect = useRef<string | null>(null);
  // Back from the viewer: the file it showed last is selected and scrolled to (not in this place: the scroll comes back instead).
  const tookReturn = useRef(false);
  if (!tookReturn.current) {
    tookReturn.current = true;
    if (!side) pendingSelect.current = takeReturnFile();
  }
  useEffect(() => {
    if (!pendingSelect.current) return;
    const t = window.setTimeout(() => (pendingSelect.current = null), 2500);
    return () => window.clearTimeout(t);
  }, []);
  const lastClick = useRef<{ path: string; at: number } | null>(null);
  const noRestore = useRef(false);
  const scrollMem = useRef(SCROLL_MEM);
  const headRef = useRef<HTMLDivElement | null>(null);

  // The save folder can change in Settings: start over there.
  const firstDir = useRef(true);
  useEffect(() => {
    if (firstDir.current) {
      firstDir.current = false;
      return;
    }
    setHist(X.historyStart({ kind: "folder", path: saveDir }));
  }, [saveDir]);
  // Nothing from the last 7 days: start in the folders instead of an empty list.
  const recentChecked = useRef(false);
  useEffect(() => {
    if (recentChecked.current || props.loading || props.startLoc) return;
    recentChecked.current = true;
    if (!X.recentClips(clips).length) setHist((h) => (h.cur.kind === "recent" && !h.back.length && !h.fwd.length ? X.historyStart({ kind: "folder", path: saveDir }) : h));
    // Once, when the first list has arrived.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.loading, clips]);

  // Keys work as soon as Clips opens.
  useEffect(() => {
    // Not the viewer's side list: the viewer keeps the keys until you click in the list.
    if (side) return;
    const a = document.activeElement;
    if (!a || a === document.body) rootRef.current?.focus({ preventScroll: true });
    // On open only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Drives (This PC and the navigation pane's drive list).
  useEffect(() => {
    let alive = true;
    if (native) {
      setDrivesBusy(true);
      void fs
        .drives()
        .then((d) => {
          if (!alive) return;
          setDrives(d);
          setDrivesErr(null);
        })
        .catch((e) => alive && setDrivesErr(String((e as Error)?.message ?? e)))
        .finally(() => alive && setDrivesBusy(false));
    }
    else {
      const r = X.rootOf(saveDir);
      if (r) setDrives([{ root: r, label: "", kind: "fixed", totalBytes: props.disk?.totalBytes ?? 0, freeBytes: props.disk?.freeBytes ?? 0 }]);
    }
    return () => {
      alive = false;
    };
  }, [native, saveDir, props.disk?.totalBytes, props.disk?.freeBytes, drivesTry]);

  const readDirs = useCallback(() => {
    void lastshot
      .libraryDirs()
      .then(setDirs)
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    readDirs();
  }, [readDirs]);

  // After one of our own file actions: the live library already has the
  // clips; the folder tree and the open folder are read again (cheap).
  const refresh = useCallback(() => {
    readDirs();
    setTick((t) => t + 1);
  }, [readDirs]);

  // Read the folders again when Clips opens (changes made while it was closed).
  useEffect(() => {
    if (!side) onChanged();
    // On open only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The real folder: every file in it (not only scanned clips).
  const folderPath = loc.kind === "folder" ? loc.path : null;
  // Watched while it is open (also a folder outside the library, like File Explorer).
  useWatchDir(native ? folderPath : null);

  // Live changes (our own actions, File Explorer, a recording): the clips come
  // with the library; only the open folder, the folder tree or a search is read again.
  const relist = useRef<number | null>(null);
  const dirsRef = useRef(dirs);
  dirsRef.current = dirs;
  useEffect(() => () => void (relist.current && window.clearTimeout(relist.current)), []);
  useLibraryDelta((d) => {
    const newDir = d.added.some((c) => {
      const parent = X.parentOf(c.path);
      return !X.samePath(parent, saveDir) && !externals.some((x) => X.samePath(x, parent)) && !dirsRef.current.some((x) => X.samePath(x, parent));
    });
    if (d.folders || newDir) readDirs();
    if (folderPath && d.dirs.some((x) => X.samePath(x, folderPath))) {
      if (relist.current) window.clearTimeout(relist.current);
      relist.current = window.setTimeout(() => {
        relist.current = null;
        setTick((t) => t + 1);
      }, 250);
    }
    if (d.added.length || d.removed.length || d.renamed.length || d.folders) setSearchTick((t) => t + 1);
    // A renamed or moved clip stays selected under its new name.
    if (d.renamed.length && selected.size) {
      const map = new Map(d.renamed.map((r) => [keyOf(r.from), r.clip.path]));
      if ([...selected].some((p) => map.has(keyOf(p)))) {
        const next = [...selected].map((p) => map.get(keyOf(p)) ?? p);
        onSelection(next, (anchorRef.current && map.get(keyOf(anchorRef.current))) ?? anchorRef.current);
        if (focus && map.has(keyOf(focus))) setFocus(map.get(keyOf(focus))!);
      }
    }
  });
  useEffect(() => {
    if (!folderPath || !native) return;
    let alive = true;
    // Its pictures and videos can show full size and hover-play, wherever it is.
    void lastshot.fsAllowPreview(folderPath).catch(() => undefined);
    fs.listDir(folderPath, prefs.showHidden)
      .then((items) => {
        if (!alive) return;
        setListing({ dir: folderPath, items });
        setListErr(null);
      })
      .catch((e) => {
        if (!alive) return;
        setListing(null);
        setListErr({ dir: folderPath, msg: errText(e) });
      });
    return () => {
      alive = false;
    };
  }, [folderPath, tick, native, prefs.showHidden]);

  const navigate = useCallback((to: X.Loc) => {
    setHist((h) => X.go(h, to));
    setQuery("");
    setRenaming(null);
    setAddr(null);
    setLinkAsk(null);
  }, []);
  useEffect(() => {
    if (props.navRequest) navigate(props.navRequest.loc);
    // Only when the sidebar asks again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.navRequest?.n]);
  const { onLocation } = props;
  useEffect(() => {
    onLocation?.(loc, !hist.back.length && !hist.fwd.length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loc, onLocation]);

  // Search: clips by name / game / tags, plus any file on disk with the words.
  const q = query.trim();
  const searchRoots = useMemo(
    () => (everywhere || loc.kind !== "folder" ? [saveDir, ...externals] : [loc.path]),
    [everywhere, loc, saveDir, externals],
  );
  useEffect(() => {
    if (!native || q.length < 2) return;
    let alive = true;
    const t = window.setTimeout(() => {
      fs.search(searchRoots, q, 500)
        .then((items) => alive && setDiskHits({ q, items }))
        .catch(() => alive && setDiskHits({ q, items: [] }));
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [q, searchRoots, native, tick, searchTick]);

  const roots = useMemo(() => [saveDir, ...externals], [saveDir, externals]);
  const inRoots = useCallback((p: string) => roots.some((r) => X.samePath(r, p) || X.isInside(p, r)), [roots]);
  const atRoot = loc.kind === "folder" && X.samePath(loc.path, saveDir);
  const clipPaths = useMemo(() => new Set(clips.map((c) => X.normPath(c.path))), [clips]);
  const tagList = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of clips) for (const t of c.tags) m.set(t, (m.get(t) ?? 0) + 1);
    return [...m].map(([tag, count]) => ({ tag, count })).sort((a, b) => a.tag.localeCompare(b.tag));
  }, [clips]);
  /** Whether Lastshot may change files here: any folder but Windows' own (like File Explorer). */
  const mine = loc.kind === "folder" && !X.systemPath(loc.path);
  const shownErr = listErr && folderPath && X.samePath(listErr.dir, folderPath) ? listErr.msg : null;
  const entries = useMemo(() => {
    let list: X.Entry[];
    if (q) {
      const hits = X.searchClips(clips, q, everywhere || loc.kind !== "folder" ? null : loc.path);
      list = diskHits.q === q ? [...hits, ...X.extraHits(hits, diskHits.items, clipPaths)] : hits;
    } else if (loc.kind === "all") list = X.allClips(clips);
    else if (loc.kind === "recent") return X.filterKind(X.recentClips(clips), prefs.kind);
    else if (loc.kind === "starred") list = X.starredClips(clips);
    else if (loc.kind === "tag") list = X.taggedClips(clips, loc.tag);
    else if (loc.kind === "pc")
      list = drives.map((d) => ({
        kind: "folder" as const,
        path: d.root,
        name: `${d.label || (d.kind === "network" ? "Network drive" : d.kind === "removable" ? "Removable drive" : d.kind === "disc" ? "Disc drive" : "Local Disk")} (${d.root.replace(/\\$/, "")})`,
        count: 0,
        bytes: 0,
        latest: null,
      }));
    else if (shownErr) list = [];
    else {
      list = X.folderContents(clips, dirs, loc.path, atRoot ? externals : []);
      if (listing && X.samePath(listing.dir, loc.path)) list = X.mergeListing(list, listing.items, loc.path);
    }
    return X.sortEntries(X.filterKind(list, prefs.kind), prefs.sort);
  }, [clips, dirs, loc, q, everywhere, externals, atRoot, prefs.sort, prefs.kind, listing, diskHits, clipPaths, shownErr, drives]);
  // A new place: nothing selected, the list back where you left it there (or at the top).
  const locKey = `${side ? "s" : "m"}:${loc.kind === "folder" ? `f:${X.normPath(loc.path)}` : loc.kind === "tag" ? `t:${loc.tag}` : loc.kind}`;
  const locKeyRef = useRef(locKey);
  locKeyRef.current = locKey;
  const firstLoc = useRef(true);
  useEffect(() => {
    const el = scrollRef.current;
    if (firstLoc.current) firstLoc.current = false;
    else {
      onSelection([], null);
      setFocus(null);
    }
    const restore = () => {
      if (!el || pendingSelect.current || noRestore.current) return;
      el.scrollTop = scrollMem.current.get(locKey) ?? 0;
    };
    restore();
    // Again once the folder's list is in (a long folder read after a return from the viewer).
    const t = window.setTimeout(restore, 120);
    const t2 = window.setTimeout(restore, 450);
    return () => {
      window.clearTimeout(t);
      window.clearTimeout(t2);
    };
    // Only when the place changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locKey]);
  // A path typed in the address bar can name a file: select it once its folder has loaded.
  useEffect(() => {
    const want = pendingSelect.current;
    if (!want) return;
    const hit = order.find((x) => X.samePath(x, want));
    if (!hit) return;
    pendingSelect.current = null;
    noRestore.current = true;
    window.setTimeout(() => (noRestore.current = false), 400);
    onSelection([hit], hit);
    setFocus(hit);
    window.setTimeout(() => ensureVisible(hit), 0);
    // Runs when the list changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries]);
  const order = useMemo(() => entries.map(X.entryPath), [entries]);
  const { onOrder } = props;
  useEffect(() => onOrder?.(order), [order, onOrder]);
  const byPath = useMemo(() => new Map(entries.map((e) => [X.normPath(X.entryPath(e)), e])), [entries]);
  const find = useCallback((p: string | null) => (p ? byPath.get(X.normPath(p)) : undefined), [byPath]);

  // ------------------------------------------------------------ geometry
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setBox((b) => ({ ...b, w: el.clientWidth, h: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [prefs.view, prefs.preview]);
  const onScroll = () => {
    const el = scrollRef.current;
    if (el) {
      const r = Math.ceil(el.scrollTop / pitch);
      const p = order[r * perRow];
      scrollAnchor.current = p ? { key: keyOf(p), row: r, ctx: anchorCtx } : null;
      if (el.scrollTop < pitch / 2 && newAbove.length) setNewAbove([]);
    }
    setBox((b) => ({ ...b, top: scrollRef.current?.scrollTop ?? 0 }));
    if (scrollRef.current) SCROLL_MEM.set(locKeyRef.current, scrollRef.current.scrollTop);
    if (headRef.current && scrollRef.current) headRef.current.scrollLeft = scrollRef.current.scrollLeft;
  };
  const tileW = prefs.size;
  const cols = Math.max(1, Math.floor((box.w - 16 + GAP) / (tileW + GAP)));
  const tileH = Math.round((tileW * 9) / 16) + LABEL_H;
  // The viewer's side list when narrow: each row on two lines (the whole name, then date, size and
  // resolution under it), so names are never cut to a few letters. Only the name and the length
  // stay as columns; Sort (and the column menu once wider) still reach the rest.
  const stacked = !!side && box.w > 0 && box.w < 440;
  const rowH = stacked ? Math.max(rowHeight(lp), 38) : rowHeight(lp);
  const pitch = prefs.view === "grid" ? tileH + GAP : rowH;
  const perRow = prefs.view === "grid" ? cols : 1;
  const rows = Math.ceil(entries.length / perRow);
  const first = Math.max(0, Math.floor(box.top / pitch) - 2);
  const last = Math.min(rows, Math.ceil((box.top + box.h) / pitch) + 2);
  const visible = entries.slice(first * perRow, last * perRow);
  // Lengths and sizes of plain media files on screen (Details), read from their headers.
  useFacts(prefs.view === "details" ? visible.flatMap((e) => (e.kind === "file" ? [{ path: e.path, size: e.size, modifiedMs: e.modified }] : [])) : []);
  // The row under the pointer or the keyboard: a cut name glides to its end.
  const [hot, setHot] = useState<string | null>(null);
  const hotTimer = useRef<number | undefined>(undefined);
  const [liveW, setLiveW] = useState<{ id: string; w: number } | null>(null);
  useEffect(() => () => window.clearTimeout(hotTimer.current), []);

  // The scroll anchor: something arriving above what is on screen (a new clip
  // at the top of a newest-first list) never moves what you are looking at;
  // a chip says how many arrived and jumps there. At the top, the new clip
  // simply shows (highlighted).
  const scrollAnchor = useRef<{ key: string; row: number; ctx: string } | null>(null);
  const counted = useRef(new Set<string>());
  const anchorCtx = `${locKey}|${q}|${prefs.view}|${perRow}|${prefs.sort.col}${prefs.sort.desc}|${prefs.kind}`;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const a = scrollAnchor.current;
    if (a && a.ctx === anchorCtx && el.scrollTop > 2) {
      const i = order.findIndex((p) => keyOf(p) === a.key);
      const row = i >= 0 ? Math.floor(i / perRow) : a.row;
      if (row !== a.row) el.scrollTop = Math.max(0, el.scrollTop + (row - a.row) * pitch);
    }
    // Fresh clips that landed above the rows on screen.
    const topRow = Math.floor(el.scrollTop / pitch);
    const above: string[] = [];
    for (const k of fresh) {
      if (counted.current.has(k)) continue;
      counted.current.add(k);
      const i = order.findIndex((p) => keyOf(p) === k);
      if (i >= 0 && topRow > 0 && Math.floor(i / perRow) < topRow) above.push(order[i]);
    }
    if (above.length) setNewAbove((n) => [...n, ...above.filter((p) => !n.includes(p))]);
    if (counted.current.size > 500) counted.current = new Set(fresh);
    const r = Math.ceil(el.scrollTop / pitch);
    const p = order[r * perRow];
    scrollAnchor.current = p ? { key: keyOf(p), row: r, ctx: anchorCtx } : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order, fresh, anchorCtx, pitch]);
  // The chip goes when the list is back at the top or the place changes.
  useEffect(() => setNewAbove([]), [locKey]);
  const jumpToNew = () => {
    setNewAbove([]);
    scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  };

  // Ctrl + wheel: picture size, like File Explorer (a passive React wheel
  // handler could not stop the page zoom).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      // Details: the row pictures grow (and turn on); pictures view: the tiles.
      if (viewRef.current === "details")
        modulePrefs.setList(listKind, (l) => ({ thumbs: "always", thumbSize: Math.min(THUMB_MAX, Math.max(THUMB_MIN, (l.thumbs === "always" ? l.thumbSize : THUMB_MIN) + (e.deltaY < 0 ? 6 : -6))) }));
      else setPrefs((p) => ({ ...p, size: Math.min(360, Math.max(120, p.size + (e.deltaY < 0 ? 20 : -20))) }));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [listKind]);
  const viewRef = useRef(prefs.view);
  viewRef.current = prefs.view;

  const ensureVisible = (path: string) => {
    const i = order.findIndex((p) => X.samePath(p, path));
    const el = scrollRef.current;
    if (i < 0 || !el) return;
    const row = Math.floor(i / perRow);
    const top = row * pitch;
    const fit = () => {
      if (top < el.scrollTop) el.scrollTop = top;
      else if (top + pitch + 16 > el.scrollTop + el.clientHeight) el.scrollTop = top + pitch + 16 - el.clientHeight;
    };
    fit();
    // Selecting can show the status line under the list, which makes it
    // shorter: check again once that layout is in.
    requestAnimationFrame(fit);
  };
  // The side list keeps the file on show in view (and the keyboard starts from it),
  // unless you are working in the list right now.
  const sideCur = side?.current ?? null;
  const orderKey = order.length;
  // Once per file on show: a clip saved meanwhile (the list grows) does not pull a list you are scrolling back.
  const followed = useRef<string | null>(null);
  useEffect(() => {
    if (!sideCur || followed.current === sideCur || rootRef.current?.contains(document.activeElement)) return;
    if (!order.some((p) => X.samePath(p, sideCur))) return;
    followed.current = sideCur;
    setFocus(sideCur);
    ensureVisible(sideCur);
    // When the file on show changes, or its folder's list arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sideCur, orderKey]);

  // ------------------------------------------------------------ selection
  const select = (path: string, e: { ctrlKey: boolean; shiftKey: boolean; metaKey?: boolean }) => {
    const ctrl = e.ctrlKey || !!e.metaKey;
    setFocus(path);
    if (e.shiftKey && anchorRef.current) {
      const a = order.findIndex((p) => X.samePath(p, anchorRef.current!));
      const b = order.findIndex((p) => X.samePath(p, path));
      if (a >= 0 && b >= 0) {
        const range = order.slice(Math.min(a, b), Math.max(a, b) + 1);
        onSelection(ctrl ? [...new Set([...selected, ...range])] : range, anchorRef.current);
        return;
      }
    }
    anchorRef.current = path;
    if (ctrl) onSelection(selected.has(path) ? [...selected].filter((p) => p !== path) : [...selected, path], path);
    else onSelection([path], path);
  };
  const selection = useMemo(() => order.filter((p) => selected.has(p)), [order, selected]);
  const selectedEntries = selection.map((p) => find(p)).filter((e): e is X.Entry => !!e);
  const selectedClips = selectedEntries.flatMap((e) => (e.kind === "clip" ? [e.clip] : []));
  const single = selectedEntries.length === 1 ? selectedEntries[0] : null;

  // ------------------------------------------------------------ actions
  const currentDir = loc.kind === "folder" ? loc.path : saveDir;
  const pushUndo = (step: UndoStep) => setUndo((u) => [...u.slice(-29), step]);
  const run = async <T,>(what: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      const r = await fn();
      refresh();
      return r;
    } catch (err) {
      onToast("err", what, friendly(err));
      refresh();
      return undefined;
    }
  };
  const doUndo = () => {
    const step = undo[undo.length - 1];
    if (!step) return onToast("info", "Nothing to undo");
    setUndo((u) => u.slice(0, -1));
    void run("Could not undo", async () => {
      await step.run();
      onToast("ok", `Undone: ${step.label}`);
    });
  };

  const openEntry = (e: X.Entry, newTab = false) => {
    if (e.kind === "folder") return navigate({ kind: "folder", path: e.path });
    // The viewer's side list: everything it lists plays there (it explains what it cannot decode).
    if (side && !newTab && (e.kind === "clip" || LISTED.test(e.name))) return side.onPlay(X.entryPath(e));
    if (e.kind === "clip") return props.onOpen(e.clip, { newTab });
    // Videos, songs and pictures open in the viewer (with their folder as the list); the rest in their app. A picture is pinned to the screen only from the menu.
    if (e.kind === "file" && props.onOpenPath && VIEWABLE.test(e.name) && (isClipVideo(e.name) || /[.]webm$/i.test(e.name) || modulePrefs.get().openOthers === "viewer")) return props.onOpenPath(e.path);
    openDefault(e.path);
  };
  const openDefault = (path: string) => void lastshot.openClip(path).catch((err) => onToast("err", "Could not open it", friendly(err)));
  const openWith = (path: string) => void fs.openWith(path).catch((err) => onToast("err", "Could not open “Open with”", friendly(err)));
  const properties = (path: string) => void fs.properties(path).catch((err) => onToast("err", "Could not show Properties", friendly(err)));
  const copyPath = (paths: string[]) => {
    const text = paths.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join("\r\n");
    void navigator.clipboard
      ?.writeText(text)
      .then(() => onToast("ok", paths.length === 1 ? "Path copied" : `${paths.length} paths copied`, paths.length === 1 ? paths[0] : undefined))
      .catch((err) => onToast("err", "Could not copy the path", friendly(err)));
  };

  // Repair / convert to MP4: path -> progress 0-1 (-1 while it is being checked).
  const [repairs, setRepairs] = useState<ReadonlyMap<string, number>>(() => new Map());
  useEffect(() => {
    let off: (() => void) | undefined;
    let alive = true;
    void lastshot
      .onRepairProgress((p) =>
        setRepairs((m) => {
          const k = [...m.keys()].find((x) => X.samePath(x, p.path));
          return k ? new Map(m).set(k, Math.max(0, Math.min(1, p.progress))) : m;
        }),
      )
      .then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, []);
  const repairOf = (p: string): number | undefined => {
    for (const [k, v] of repairs) if (X.samePath(k, p)) return v;
    return undefined;
  };
  const repairText = (v: number) => (v < 0 ? "Checking…" : `${Math.round(v * 100)}%`);
  /** Checks one file first; repairs or converts it only when that helps. */
  const repairOne = async (path: string, alone: boolean) => {
    const convert = /\.mkv$/i.test(path);
    setRepairs((m) => new Map(m).set(path, -1));
    try {
      const d = await lastshot.diagnoseClip(path);
      if (d.need === "nothing") {
        if (alone) onToast("ok", "This file is fine", d.message || `${X.baseName(path)} plays as it is.`);
        return;
      }
      if (d.need === "unfixable") return onToast("err", `${X.baseName(path)} can't be repaired`, d.message);
      setRepairs((m) => new Map(m).set(path, 0));
      const r = await lastshot.repairClip(path);
      onToast("ok", d.need === "remux" ? "Converted to MP4" : "Repaired", r.message || X.baseName(r.path), undefined, undefined, r.path);
      if (r.newFile && alone && native && !X.samePath(r.path, path)) {
        // The repaired copy is next to the original: keep both, or send the original to the Recycle Bin.
        try {
          const { ask } = await import("@tauri-apps/plugin-dialog");
          const drop = await ask(`${X.baseName(r.path)} was saved next to ${X.baseName(path)}. Move the original to the Recycle Bin?`, {
            title: "Repaired copy saved",
            kind: "info",
            okLabel: "Move original to Recycle Bin",
            cancelLabel: "Keep both",
          });
          if (drop) await recycleSafely([path]);
        } catch {
          /* keep both */
        }
      }
      if (r.newFile && alone) {
        anchorRef.current = r.path;
        setFocus(r.path);
        onSelection([r.path], r.path);
      }
      refresh();
    } catch (err) {
      onToast("err", convert ? `Could not convert ${X.baseName(path)}` : `Could not repair ${X.baseName(path)}`, friendly(err));
    } finally {
      setRepairs((m) => {
        const n = new Map(m);
        for (const k of n.keys()) if (X.samePath(k, path)) n.delete(k);
        return n;
      });
    }
  };
  /** One file or a selection (like OBS's remux list), one file at a time so the disk is not shared. */
  const repair = (paths: string[]) => {
    const todo = paths.filter((p) => repairOf(p) === undefined);
    if (!todo.length) return;
    // Queued files show "Checking…" until their turn.
    setRepairs((m) => {
      const n = new Map(m);
      for (const p of todo) n.set(p, -1);
      return n;
    });
    void (async () => {
      for (const p of todo) await repairOne(p, todo.length === 1);
    })();
  };

  const systemOnly = (what: string) => onToast("info", what, "Lastshot doesn't change files in Windows' own folders (Windows, Program Files, ProgramData). File Explorer can, as administrator.");
  const newFolder = () => newFolderIn(currentDir);
  const newFolderIn = (parent: string) => {
    if (loc.kind !== "folder" && !X.samePath(parent, currentDir)) return;
    if (X.systemPath(parent)) return systemOnly("This is a Windows folder");
    void run("Could not make a folder", async () => {
      const p = await lastshot.createClipFolder(parent, "New folder");
      if (!X.samePath(parent, currentDir)) {
        pushUndo({ label: `New folder “${X.baseName(p)}”`, run: () => recycleSafely([p]) });
        onToast("ok", "Folder created", p, undefined, undefined, p);
        return;
      }
      pushUndo({ label: `New folder “${X.baseName(p)}”`, run: () => recycleSafely([p]) });
      onSelection([p], p);
      setFocus(p);
      setRenaming({ path: p });
    });
  };

  /** Del: to the Recycle Bin. Shift+Del (or Shift held on the Delete button / menu row): asks, then deletes for good. */
  const recycle = (paths: string[], permanent = false) => {
    if (paths.some((p) => X.systemPath(p, true))) return systemOnly("Not deleted");
    const list = paths.filter((p) => !roots.some((r) => X.samePath(r, p)));
    if (list.length < paths.length) onToast("info", "Added folders are not deleted", "Use “Remove from Clips” to take a folder out of Lastshot; its files stay.");
    if (!list.length) return;
    if (permanent) return setPermDel(list);
    void run("Could not delete", async () => {
      // One safe path: the Recycle Bin, or "delete for good?" for a drive without one.
      const r = await withShownReleased(list, async () => {
        const r = await recycleSafely(list);
        return { r, gone: [...r.recycled, ...r.deleted] };
      });
      const kept = new Set(r.kept.map((p) => p.toLowerCase()));
      onSelection(list.filter((p) => kept.has(p.toLowerCase())), null);
      if (r.recycled.length) {
        const back0 = r.recycled;
        pushUndo({
          label: `Delete ${plural(back0.length, "item")}`,
          run: async () => {
            const back = await fs.restore(back0);
            if (!back.length) throw new Error("They are no longer in the Recycle Bin");
          },
        });
      }
      const d = describeRecycle(r);
      onToast(d.tone, d.title, d.body);
    });
  };

  /**
   * The viewer's side list deleting the file on show (or a folder holding it):
   * the viewer lets go of it first (it holds the file open), then moves on like
   * after its own Delete; if it stays, the viewer takes it back.
   */
  const withShownReleased = async <R,>(list: string[], job: () => Promise<{ r: R; gone: string[] }>): Promise<R> => {
    const cur = side?.current ?? null;
    const hits = (ps: string[]) => !!cur && ps.some((p) => X.samePath(p, cur) || X.isInside(cur, p));
    const restore = hits(list) ? side?.release?.() : undefined;
    let gone: string[] = [];
    try {
      const out = await job();
      gone = out.gone;
      return out.r;
    } finally {
      if (cur && hits(gone)) side?.onGone?.(cur);
      else restore?.();
    }
  };

  /** The confirmed permanent delete: each item reported, failures stay selected. */
  const deleteForGood = async (list: string[]) => {
    try {
      const report = await withShownReleased(list, async () => {
        const report = await lastshot.deleteItemsPermanently(list);
        const failed = new Set(report.failed.map((f) => f.path.toLowerCase()));
        return { r: report, gone: list.filter((p) => !failed.has(p.toLowerCase())) };
      });
      const d = describeDelete(list.length, report);
      onToast(d.tone === "ok" ? "warn" : d.tone, d.title, d.body);
      onSelection(report.failed.map((f) => f.path), report.failed[0]?.path ?? null);
    } catch (err) {
      onToast("err", "Could not delete", friendly(err));
    }
    setPermDel(null);
    refresh();
  };

  /** Copy or move into a clips folder, like File Explorer (names never clash). */
  const transfer = (paths: string[], dest: string, mode: "copy" | "move") => {
    if (X.systemPath(dest)) return systemOnly("That is a Windows folder");
    const list = paths.filter((p) => !X.samePath(p, dest) && !X.isInside(dest, p) && !(mode === "move" && X.samePath(X.parentOf(p), dest)));
    if (!list.length) return;
    void run(mode === "copy" ? "Could not copy" : "Could not move", async () => {
      const pairs = await fs.transfer(list, dest, mode);
      if (!pairs.length) return;
      for (const [from, to] of pairs) repointPin(from, to);
      if (mode === "move") side?.onMoved?.(pairs);
      pushUndo(
        mode === "move"
          ? {
              label: `Move ${plural(pairs.length, "item")}`,
              run: async () => {
                await fs.moveBack(pairs);
                side?.onMoved?.(pairs.map(([a, b]) => [b, a] as [string, string]));
              },
            }
          : { label: `Copy ${plural(pairs.length, "item")}`, run: () => recycleSafely(pairs.map((p) => p[1])) },
      );
      const tos = pairs.map((p) => p[1]);
      if (X.samePath(dest, currentDir)) onSelection(tos, tos[0]);
      onToast("ok", `${mode === "copy" ? "Copied" : "Moved"} ${plural(pairs.length, "item")}`, `to ${X.baseName(dest)}`, undefined, undefined, tos.length === 1 ? tos[0] : undefined);
    });
  };

  const link = async (dirsToLink: string[]) => {
    const fresh = dirsToLink.filter((d) => !roots.some((r) => X.samePath(r, d)));
    if (!props.onLinkFolders) return onToast("info", "Linking folders works in the app");
    if (!fresh.length) return onToast("info", "Already in Clips", dirsToLink.join("\n"));
    await props.onLinkFolders(fresh);
    pushUndo({ label: `Link ${plural(fresh.length, "folder")}`, run: async () => void (await Promise.all(fresh.map((d) => props.onUnlinkFolder?.(d)))) });
  };
  const unlink = async (dir: string) => {
    if (!props.onUnlinkFolder) return;
    await props.onUnlinkFolder(dir);
    if (loc.kind === "folder" && (X.samePath(loc.path, dir) || X.isInside(loc.path, dir))) navigate({ kind: "folder", path: saveDir });
    pushUndo({ label: `Remove ${X.baseName(dir)}`, run: async () => void (await props.onLinkFolders?.([dir])) });
    onToast("ok", `${X.baseName(dir)} is no longer in Clips`, "Nothing was deleted. Ctrl+Z adds it again.");
  };
  const pickAndLink = async () => {
    if (!native) return onToast("info", "Browser preview", "Use the installed app to link folders.");
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const dir = await open({ directory: true, multiple: true, title: "Show these folders in Lastshot (they are linked, not copied)" });
      const list = (Array.isArray(dir) ? dir : dir ? [dir] : []).filter((d): d is string => typeof d === "string");
      if (list.length) await link(list);
    } catch (err) {
      onToast("err", "Could not link the folder", friendly(err));
    }
  };

  /** "Repair a video…": any video on the PC (another app's cut-off MP4, an MKV), not only what Clips lists. */
  const pickAndRepair = async () => {
    if (!native) return onToast("info", "Browser preview", "Use the installed app to repair a video.");
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const files = await open({
        multiple: true,
        title: "Pick the videos to repair or convert to MP4",
        filters: [{ name: "Videos", extensions: ["mp4", "m4v", "mkv"] }],
      });
      const list = (Array.isArray(files) ? files : files ? [files] : []).filter((f): f is string => typeof f === "string");
      if (list.length) repair(list);
    } catch (err) {
      onToast("err", "Could not open the picker", friendly(err));
    }
  };

  const startRename = (path: string) => {
    if (X.systemPath(path, true)) return systemOnly("Not renamed");
    renameDone.current = false;
    setRenaming({ path });
  };
  const commitRename = (path: string, name: string) => {
    if (renameDone.current) return;
    renameDone.current = true;
    setRenaming(null);
    rootRef.current?.focus({ preventScroll: true });
    const old = X.baseName(path);
    const e = find(path);
    const v = name.trim();
    if (!v || v === old || (e?.kind === "clip" && v === X.displayName(e.clip))) return;
    void (async () => {
      try {
        const p = await lastshot.renameLibraryItem(path, v);
        repointPin(path, p);
        side?.onMoved?.([[path, p]]);
        pushUndo({
          label: `Rename “${X.baseName(p)}”`,
          run: async () => {
            const back = await lastshot.renameLibraryItem(p, old);
            side?.onMoved?.([[p, back]]);
          },
        });
        onSelection([p], p);
        setFocus(p);
        refresh();
      } catch (err) {
        onToast("err", "Could not rename", friendly(err));
        // Keep what was typed so it can be fixed (a taken name, a bad character).
        renameDone.current = false;
        setRenaming({ path, draft: v });
      }
    })();
  };

  const copySel = (cut: boolean) => {
    if (!selection.length) return;
    if (cut && selection.some((p) => X.systemPath(p, true))) return systemOnly("Not cut");
    const list = cut ? selection.filter((p) => !roots.some((r) => X.samePath(r, p))) : selection;
    if (!list.length) return;
    if (!native) {
      setCutPaths(cut ? list : []);
      return;
    }
    void fs
      .setClipboard(list, cut)
      .then(() => {
        setCutPaths(cut ? list : []);
        onToast("ok", `${cut ? "Cut" : "Copied"} ${plural(list.length, "item")}`, cut ? "Ctrl+V in a folder moves them there." : "Paste into Discord, File Explorer, or Ctrl+V in a folder here.");
      })
      .catch((err) => onToast("err", "Could not copy", friendly(err)));
  };
  const paste = () => {
    const dest = currentDir;
    if (!mine) return systemOnly("Nothing pasted");
    if (!native) {
      if (cutPaths.length) transfer(cutPaths, dest, "move");
      setCutPaths([]);
      return;
    }
    void fs.clipboardFiles().then(({ paths, cut }) => {
      if (!paths.length) return onToast("info", "Nothing to paste", "Copy files here or in File Explorer first.");
      transfer(paths, dest, cut ? "move" : "copy");
      if (cut) {
        setCutPaths([]);
        void fs.setClipboard([], false).catch(() => undefined);
      }
    });
  };

  const up = () => {
    const u = X.upOf(loc, saveDir, externals);
    if (!u) return;
    // Like File Explorer: going up leaves the folder you came from selected.
    if (loc.kind === "folder") pendingSelect.current = loc.path;
    navigate(u);
  };
  // Ctrl+L, Alt+D, F6 on the window: type into this address bar when it is the window's.
  const hosted = !!props.addressHost;
  useEffect(() => {
    if (!hosted) return;
    const edit = () => setAddr(X.locText(loc));
    window.addEventListener("lastshot:edit-address", edit);
    return () => window.removeEventListener("lastshot:edit-address", edit);
  }, [hosted, loc]);
  const goAddress = (raw: string) => {
    const typed = raw.trim().replace(/^"|"$/g, "");
    setAddr(null);
    rootRef.current?.focus({ preventScroll: true });
    const p = typed.replace(/[\\/]+$/, "");
    if (!p) return;
    if (/^clips$/i.test(p)) return navigate({ kind: "folder", path: saveDir });
    if (/^(all|all clips)$/i.test(p)) return navigate({ kind: "all" });
    if (/^recent$/i.test(p)) return navigate({ kind: "recent" });
    if (/^starred$/i.test(p)) return navigate({ kind: "starred" });
    if (/^(this pc|pc|computer)$/i.test(p)) return navigate({ kind: "pc" });
    if (p.startsWith("#") && tagList.some((t) => t.tag === p.slice(1))) return navigate({ kind: "tag", tag: p.slice(1) });
    if (props.onOtherAddress && !/^([a-z]:([\\/]|$)|\\\\|file:)/i.test(p)) return props.onOtherAddress(typed);
    const full = /^[A-Za-z]:$/.test(p) ? `${p}\\` : p;
    if (!native) return navigate({ kind: "folder", path: full });
    void fs
      .listDir(full)
      .then(() => navigate({ kind: "folder", path: full }))
      .catch((err) => {
        // A file: open its folder with the file selected.
        const parent = X.parentOf(full);
        void fs
          .listDir(parent)
          .then((items) => {
            const hit = items.find((i) => X.samePath(i.path, full));
            if (!hit || hit.dir) throw err;
            pendingSelect.current = hit.path;
            navigate({ kind: "folder", path: parent });
          })
          .catch(() => onToast("err", "Can't open that folder", friendly(err)));
      });
  };

  // ------------------------------------------------------------ keys
  const focusIdx = focus ? order.findIndex((p) => X.samePath(p, focus)) : -1;
  const moveTo = (key: string, extend: boolean) => {
    const i = X.moveFocus(key, focusIdx, order.length, perRow, Math.max(1, Math.floor(box.h / pitch)));
    if (i < 0) return;
    const p = order[i];
    if (extend) select(p, { ctrlKey: false, shiftKey: true });
    else select(p, { ctrlKey: false, shiftKey: false });
    ensureVisible(p);
  };
  const modalOpen = () => !!document.querySelector('[role="dialog"][aria-modal="true"]') && !rootRef.current?.contains(document.querySelector('[role="dialog"][aria-modal="true"]'));
  const keysHere = () => {
    if (picker || modalOpen()) return false;
    const a = document.activeElement;
    // The viewer's side list answers only while focus is in it (the viewer owns the keys otherwise).
    if (side) return !!a && !!rootRef.current?.contains(a);
    return !a || a === document.body || !!rootRef.current?.contains(a);
  };
  const onItems = () => keysHere() && !menu && !renaming && !addr && !(document.activeElement instanceof HTMLButtonElement || document.activeElement instanceof HTMLSelectElement);
  const openMenuAtFocus = () => {
    const p = focus ?? selection[0];
    const el = p ? scrollRef.current?.querySelector(`[data-entry="${CSS.escape(p)}"]`) : null;
    const r = (el ?? scrollRef.current)?.getBoundingClientRect();
    if (!r) return;
    const target = p ? (find(p) ?? null) : null;
    if (target && !selected.has(X.entryPath(target))) onSelection([X.entryPath(target)], X.entryPath(target));
    setMenu({ x: r.left + 24, y: r.top + 24, target });
  };
  // What each key in CLIPS_KEYS does here (and when it applies).
  const acts: Record<string, [run: () => void, when: () => boolean]> = {
    up: [up, onItems],
    address: [() => setAddr(X.locText(loc)), keysHere],
    search: [() => searchRef.current?.focus(), keysHere],
    refresh: [refresh, keysHere],
    "new-folder": [newFolder, keysHere],
    open: [() => (selectedEntries.length === 1 ? openEntry(selectedEntries[0]) : onToast("info", "Select one item to open", "Right-click several clips for Add to the playlist.")), () => onItems() && selectedEntries.length > 0],
    "open-default": [() => single && single.kind !== "folder" && openDefault(X.entryPath(single)), () => onItems() && !!single],
    rename: [() => (selection.length === 1 ? startRename(selection[0]) : onToast("info", "Select one item to rename")), () => onItems() && selection.length > 0],
    delete: [() => recycle(selection), () => onItems() && selection.length > 0],
    "delete-permanent": [() => recycle(selection, true), () => onItems() && selection.length > 0],
    copy: [() => copySel(false), () => onItems() && selection.length > 0],
    cut: [() => copySel(true), () => onItems() && selection.length > 0],
    paste: [paste, () => onItems() && mine],
    "move-to": [() => setPicker({ mode: "move", paths: selection }), () => onItems() && selection.length > 0 && !selection.some((p) => X.systemPath(p, true))],
    "copy-to": [() => setPicker({ mode: "copy", paths: selection }), () => onItems() && selection.length > 0],
    "copy-path": [() => copyPath(selection.length ? selection : [currentDir]), onItems],
    undo: [doUndo, () => onItems() && undo.length > 0],
    properties: [() => properties(single ? X.entryPath(single) : currentDir), () => onItems() && native],
    "select-all": [() => onSelection(order, order[0] ?? null), onItems],
    "toggle-select": [() => focus && select(focus, { ctrlKey: true, shiftKey: false }), () => onItems() && !!focus],
    menu: [openMenuAtFocus, onItems],
    escape: [
      () => {
        if (linkAsk) setLinkAsk(null);
        else if (q) setQuery("");
        else if (selection.length) onSelection([], null);
        else side?.onLeave?.();
      },
      () => keysHere() && !menu && !renaming && !addr && (!!linkAsk || !!q || selection.length > 0 || !!side?.onLeave),
    ],
    preview: [() => setPrefs((p) => ({ ...p, preview: !p.preview })), keysHere],
    "view-grid": [() => setPrefs((p) => ({ ...p, view: "grid" })), keysHere],
    "view-details": [() => setPrefs((p) => ({ ...p, view: "details" })), keysHere],
  };
  for (const k of NAV_KEYS) {
    acts[`focus-${k.toLowerCase()}`] = [() => moveTo(k, false), onItems];
    acts[`extend-${k.toLowerCase()}`] = [() => moveTo(k, true), onItems];
  }
  useShortcuts(
    "clips",
    CLIPS_KEYS.map((s) => ({ ...s, run: () => acts[s.id]?.[0](), when: () => !!acts[s.id]?.[1]() })),
  );
  const tip = (label: string, id: string) => withKeys(label, "clips", id);
  /** The key in effect for a Clips action (menus follow rebinding). */
  const ck = (id: string) => keyHint("clips", id);

  // Type-ahead: typing a name jumps to it (letters the shortcuts don't use).
  const onKeyDown = (e: React.KeyboardEvent) => {
    // The side list has its own back and forward (the tab's belong to the viewer).
    if (side && e.altKey && !e.ctrlKey && (e.key === "ArrowLeft" || e.key === "ArrowRight") && !isTextField(e.target)) {
      e.preventDefault();
      setHist((h) => (e.key === "ArrowLeft" ? X.goBack(h) : X.goForward(h)));
      return;
    }
    if (e.defaultPrevented || isTextField(e.target) || e.ctrlKey || e.altKey || e.metaKey || e.key.length !== 1) return;
    if (!onItems()) return;
    // A key some shortcut uses ("?" for the cheat sheet…) is not type-ahead.
    const combo = comboFromEvent(e.nativeEvent);
    if (activeShortcuts().some((s) => splitKeys(s.keys).includes(combo))) return;
    const now = Date.now();
    const t = typed.current;
    if (e.key === " " && (!t.text || now - t.at > 800)) return;
    t.text = now - t.at > 800 ? e.key : t.text + e.key;
    t.at = now;
    const i = X.typeAhead(entries.map(X.entryName), t.text, focusIdx);
    if (i >= 0) {
      select(order[i], { ctrlKey: false, shiftKey: false });
      ensureVisible(order[i]);
    }
    e.preventDefault();
  };

  // ------------------------------------------------------------ drag & drop
  const onDragStart = (e: React.DragEvent, path: string) => {
    const paths = selected.has(path) ? selection : [path];
    if (!selected.has(path)) onSelection([path], path);
    if (native) {
      // A real shell drag (CF_HDROP with the real paths): Discord, File
      // Explorer, other Lastshot windows and any app take it.
      e.preventDefault();
      dragOut.current = paths;
      void fs
        .startDrag(paths)
        .catch((err) => onToast("err", "Could not drag", friendly(err)))
        .finally(() => {
          window.setTimeout(() => (dragOut.current = []), 3500);
        });
      return;
    }
    e.dataTransfer.setData(MIME, JSON.stringify(paths));
    e.dataTransfer.effectAllowed = "copyMove";
  };
  const accepts = (dt: DataTransfer | null) => !!dt && (Array.from(dt.types).includes(MIME) || dragHasFiles(dt));
  const handleDrop = async (dt: DataTransfer, dest: string, keys: { ctrlKey: boolean; shiftKey: boolean }) => {
    let items: DroppedItem[] = [];
    const mine = dt.getData(MIME);
    if (mine) {
      try {
        items = (JSON.parse(mine) as string[]).map((path) => ({ path, dir: find(path)?.kind === "folder" }));
      } catch {
        items = [];
      }
    } else {
      items = await droppedPaths(dt);
      if (!items.length && dragOut.current.length) items = dragOut.current.map((path) => ({ path, dir: find(path)?.kind === "folder" }));
    }
    dragOut.current = [];
    if (!items.length) return onToast("err", "Could not read what was dropped", "Try dragging it again, or use Copy and Paste.");
    // Like File Explorer: files and folders go into the folder (Linked
    // folders in the sidebar link a folder without copying it).
    const rest = items.map((i) => i.path);
    if (rest.length) transfer(rest, dest, dropMode(rest[0], dest, keys));
  };
  const dropProps = (dest: string) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!accepts(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      // Lastshot's own drags offer copy and link only (so a drop on the
      // desktop never moves a clip away); what happens here follows File
      // Explorer's rules (see dropMode), decided on drop.
      e.dataTransfer.dropEffect = "copy";
      setDropOn(dest);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      setDropOn((d) => (d === dest ? null : d));
    },
    onDrop: (e: React.DragEvent) => {
      if (!accepts(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      setDropOn(null);
      void handleDrop(e.dataTransfer, dest, { ctrlKey: e.ctrlKey, shiftKey: e.shiftKey });
    },
  });

  // ------------------------------------------------------------ rubber band
  const onBgMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("[data-entry]")) return;
    const el = scrollRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (e.clientX > r.left + el.clientWidth) return; // the scrollbar
    const at = (ev: MouseEvent | React.MouseEvent) => ({ x: ev.clientX - r.left - 8, y: ev.clientY - r.top + el.scrollTop - 8 });
    const s = at(e);
    const base = e.ctrlKey ? [...selected] : [];
    let moved = false;
    const move = (ev: MouseEvent) => {
      const p = at(ev);
      if (!moved && Math.hypot(p.x - s.x, p.y - s.y) < 5) return;
      moved = true;
      bandedRef.current = true;
      const rect = { x0: s.x, y0: s.y, x1: p.x, y1: p.y };
      setBand(rect);
      // Pictures: the tiles in the box. Details: the rows its height reaches.
      const hit = (
        prefs.view === "grid"
          ? X.tilesInRect(rect, entries.length, cols, tileW, tileH, GAP)
          : X.tilesInRect({ x0: 0, y0: rect.y0 + 8, x1: 1, y1: rect.y1 + 8 }, entries.length, 1, 1, rowH, 0)
      ).map((i) => order[i]);
      onSelection([...new Set([...base, ...hit])], hit[0] ?? null);
    };
    const upH = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", upH);
      setBand(null);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", upH);
  };

  // ------------------------------------------------------------ menu
  const openMenu = (e: React.MouseEvent, target: X.Entry | null) => {
    e.preventDefault();
    e.stopPropagation();
    if (target && !selected.has(X.entryPath(target))) {
      anchorRef.current = X.entryPath(target);
      setFocus(X.entryPath(target));
      onSelection([X.entryPath(target)], X.entryPath(target));
    }
    setMenu({ x: e.clientX, y: e.clientY, target });
  };
  useEffect(() => {
    if (!menu) return;
    return attachDismiss({ close: () => setMenu(null) });
  }, [menu]);
  useFitInWindow(menuRef, !!menu, [menu]);
  useEffect(() => {
    if (menu) menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [menu]);
  const closeMenu = () => {
    setMenu(null);
    rootRef.current?.focus({ preventScroll: true });
  };
  const onMenuKey = (e: React.KeyboardEvent) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") closeMenu();
    else if (e.key === "ArrowDown") items[(i + 1) % items.length]?.focus();
    else if (e.key === "ArrowUp") items[(i - 1 + items.length) % items.length]?.focus();
    else if (e.key === "Home") items[0]?.focus();
    else if (e.key === "End") items[items.length - 1]?.focus();
    else if (e.key === "Tab") closeMenu();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const isLinkRoot = (p: string) => externals.some((x) => X.samePath(x, p));
  const menuItems = (): MenuItem[] => {
    const t = menu?.target ?? null;
    const many = selection.length;
    if (!t) {
      const folder = loc.kind === "folder";
      return [
        { label: "New folder", key: ck("new-folder"), run: newFolder, off: !folder },
        { label: cutPaths.length ? "Paste (move here)" : "Paste", key: ck("paste"), run: paste, off: !folder },
        { label: undo.length ? `Undo ${undo[undo.length - 1].label.toLowerCase()}` : "Undo", key: ck("undo"), run: doUndo, off: !undo.length },
        { label: "Select all", key: ck("select-all"), run: () => onSelection(order, order[0] ?? null), off: !order.length },
        "-",
        { label: "Add a folder…", run: () => void pickAndLink(), off: !props.onLinkFolders },
        { label: "Repair a video…", run: () => void pickAndRepair(), off: !native },
        ...(folder ? [{ label: isPinned(loc.path, pins) ? "Unpin from Quick access" : "Pin to Quick access", run: () => togglePin(loc.path) }] : []),
        ...(folder && isLinkRoot(loc.path) ? [{ label: "Remove from Clips (keeps the files)", run: () => void unlink(loc.path) }] : []),
        { label: "Show in folder", run: () => props.onReveal(currentDir) },
        { label: "Copy path", key: ck("copy-path"), run: () => copyPath([currentDir]) },
        { label: "Refresh", key: ck("refresh"), run: refresh },
        "-",
        { label: "Pictures", check: prefs.view === "grid", run: () => setPrefs((p) => ({ ...p, view: "grid" })) },
        { label: "Details", check: prefs.view === "details", run: () => setPrefs((p) => ({ ...p, view: "details" })) },
        { label: "Preview pane", key: ck("preview"), check: prefs.preview, run: () => setPrefs((p) => ({ ...p, preview: !p.preview })) },
        { label: "Play videos on hover", check: prefs.hoverPlay, run: () => setPrefs((p) => ({ ...p, hoverPlay: !p.hoverPlay })) },
        ...(native ? ["-" as const, { label: "Properties", key: ck("properties"), run: () => properties(currentDir) }] : []),
      ];
    }
    const path = X.entryPath(t);
    const clip = t.kind === "clip" ? t.clip : null;
    const isRoot = roots.some((r) => X.samePath(r, path));
    const picture = t.kind === "file" && isShowablePicture(t.name);
    const playable = t.kind === "clip" || t.kind === "folder" || LISTED.test(t.name);
    const queued = t && selected.has(path) ? selection : [path];
    const full: MenuItem[] = [
      { label: "Open", key: ck("open"), run: () => openEntry(t), off: many > 1 },
      ...(picture && native ? [{ label: "Pin to screen (on top)", run: () => void popOutPicturePath(path).catch((err) => onToast("err", "Could not open the picture", friendly(err))), off: many > 1 }] : []),
      ...(clip ? [{ label: "Open in a new tab (middle-click)", run: () => openEntry(t, true), off: many > 1 }] : []),
      ...(clip && props.onEdit ? [{ label: "Open in editor", run: () => props.onEdit?.(clip), off: many > 1 }] : []),
      ...(clip && props.onAddToEditor ? [{ label: many > 1 ? `Add ${selectedClips.length} clips to the edit` : "Add to the edit", run: () => props.onAddToEditor?.(selectedClips.length ? selectedClips.map((c) => c.path) : [clip.path]) }] : []),
      ...(clip
        ? [
            { label: "Play in the Windows player", run: () => props.onPlay(clip), off: many > 1 },
            ...(props.onPopOut ? [{ label: "Pin to screen (on top, see-through)", run: () => props.onPopOut?.(clip), off: many > 1 }] : []),
          ]
        : []),
      ...(t.kind !== "folder" && native
        ? [
            { label: "Open in default app", key: ck("open-default"), run: () => openDefault(path), off: many > 1 },
            { label: "Open with…", run: () => openWith(path), off: many > 1 },
          ]
        : []),
      ...(clip
        ? [
            { label: "Copy for Discord", run: () => props.onCopyForDiscord(selectedClips.map((c) => c.path)) },
            { label: "Make smaller & copy", run: () => props.onShare(clip), off: many > 1 },
            { label: clip.favorite ? "Unstar" : "Star", run: () => props.onToggleFavorite(clip), off: many > 1 },
          ]
        : []),
      ...(clip || (t.kind === "file" && fileKind(t.name) === "video")
        ? [
            (() => {
              const videos = many > 1 ? selection.filter((p) => fileKind(X.baseName(p)) === "video") : [path];
              const allMkv = videos.every((p) => /\.mkv$/i.test(p));
              const what = allMkv ? "Convert" : "Repair / convert";
              return {
                label: videos.length > 1 ? `${what} ${videos.length} videos to MP4` : allMkv ? "Convert to MP4" : "Repair / convert to MP4",
                run: () => repair(videos),
                off: videos.every((p) => repairOf(p) !== undefined),
              };
            })(),
          ]
        : []),
      "-",
      { label: "Cut", key: ck("cut"), run: () => copySel(true), off: isRoot },
      { label: "Copy", key: ck("copy"), run: () => copySel(false) },
      { label: "Copy path", key: ck("copy-path"), run: () => copyPath(selection) },
      { label: "Rename", key: ck("rename"), run: () => startRename(path), off: many > 1 },
      { label: "Move to…", key: ck("move-to"), run: () => setPicker({ mode: "move", paths: selection }), off: isRoot },
      { label: "Copy to…", key: ck("copy-to"), run: () => setPicker({ mode: "copy", paths: selection }) },
      ...(t.kind === "folder" ? [{ label: isPinned(path, pins) ? "Unpin from Quick access" : "Pin to Quick access", run: () => togglePin(path), off: many > 1 }] : []),
      { label: "Show in folder", run: () => props.onReveal(path) },
      "-",
      ...(isRoot && isLinkRoot(path)
        ? [{ label: "Remove from Clips (keeps the files)", run: () => void unlink(path), off: many > 1 }]
        : [{ label: (shiftDown ? "Delete permanently" : "Delete") + (many > 1 ? ` ${many} items` : ""), key: ck("delete"), danger: true, run: (ev?: { shiftKey: boolean }) => recycle(selection, !!ev?.shiftKey) }]),
      ...(native ? [{ label: "Properties", key: ck("properties"), run: () => properties(path), off: many > 1 }] : []),
    ];
    // The viewer's side list: show it here, or line it up in the playlist.
    if (!side || !playable) return full;
    return [
      t.kind === "folder" ? full[0] : { label: "Show here", key: ck("open"), run: () => side.onPlay(path), off: many > 1 },
      { label: "Play next", run: () => side.onQueue(queued, "next") },
      { label: "Add to the playlist (middle-click)", run: () => side.onQueue(queued, "add") },
      "-",
      ...full.slice(1),
    ];
  };

  // ------------------------------------------------------------ render
  const crumbs = X.breadcrumb(loc, saveDir, externals);
  const colDefs = side ? COLS_SIDE : COLS_MAIN;
  const dcols = visibleColumns(colDefs, lp.cols)
    .filter((c) => !stacked || c.def.id === "name" || c.def.id === "length")
    .map((c) => (liveW && liveW.id === c.def.id ? { ...c, width: liveW.w } : c));
  /** The small second line of a stacked row: what the hidden columns would say. */
  const rowFacts = (e: X.Entry) =>
    ["date", "size", "resolution", "game"]
      .map((id) => colDefs.find((c) => c.id === id)?.text?.(e) ?? "")
      .filter((t) => t && t !== "—" && t !== "-")
      .join(" · ");
  const template = gridTemplate(dcols);
  const tableW = minRowWidth(dcols, COL_GAP, ROW_PAD);
  const sizeOf = entrySize;
  const setCols = (f: (c: typeof lp.cols) => typeof lp.cols) => modulePrefs.setList(listKind, (l) => ({ cols: f(l.cols) }));
  const fitCol = (id: string) => {
    const d = colDefs.find((c) => c.id === id);
    if (!d?.text) return;
    const extra = id === "name" ? (lp.thumbs === "always" ? Math.round((lp.thumbSize * 16) / 9) : 16) + 28 : 12;
    const w = fitWidth(entries.slice(0, 3000).map(d.text), scrollRef.current, d.label) + extra;
    setCols((c) => setWidth(colDefs, c, id, w));
  };
  const totalBytes = entries.reduce((a, e) => a + sizeOf(e), 0);
  const selBytes = selectedEntries.reduce((a, e) => a + sizeOf(e), 0);
  const isVideoEntry = (e: X.Entry) => e.kind === "clip" || (e.kind === "file" && fileKind(e.name) === "video");

  const hoverIn = (e: X.Entry) => {
    window.clearTimeout(hoverTimer.current);
    window.clearTimeout(hotTimer.current);
    const hp = X.entryPath(e);
    hotTimer.current = window.setTimeout(() => setHot(hp), 350);
    if (!prefs.hoverPlay || !native || !isVideoEntry(e)) return;
    const p = X.entryPath(e);
    hoverTimer.current = window.setTimeout(() => setHover(p), 450);
  };
  const hoverOut = () => {
    window.clearTimeout(hoverTimer.current);
    window.clearTimeout(hotTimer.current);
    setHot(null);
    setHover(null);
  };

  const nameEl = (e: X.Entry, path: string) => {
    if (renaming && X.samePath(renaming.path, path)) {
      const full = renaming.draft ?? X.baseName(path);
      const stem = splitExt(full, e.kind === "folder")[0].length;
      return (
        <input
          autoFocus
          defaultValue={full}
          aria-label="New name"
          spellCheck={false}
          onFocus={(ev) => ev.currentTarget.setSelectionRange(0, stem)}
          onClick={(ev) => ev.stopPropagation()}
          onDoubleClick={(ev) => ev.stopPropagation()}
          onMouseDown={(ev) => ev.stopPropagation()}
          onKeyDown={(ev) => {
            ev.stopPropagation();
            if (ev.key === "Enter") commitRename(path, ev.currentTarget.value);
            if (ev.key === "Escape") {
              renameDone.current = true;
              setRenaming(null);
              rootRef.current?.focus({ preventScroll: true });
            }
          }}
          onBlur={(ev) => commitRename(path, ev.currentTarget.value)}
          className="w-full rounded border border-accent bg-app px-1 text-[11px] text-ink outline-none"
        />
      );
    }
    const name = e.kind === "clip" ? X.displayName(e.clip) : e.name;
    const shown = !lp.extensions && e.kind === "file" ? splitExt(e.name)[0] : name;
    return <NameCell text={shown} mode={lp.names} active={(!!hot && X.samePath(hot, path)) || (!!focus && X.samePath(focus, path) && document.activeElement === rootRef.current)} title={shownPath(path)} />;
  };

  const picture = (e: X.Entry, small = false) => {
    const path = X.entryPath(e);
    if (e.kind === "folder")
      return (
        <>
          <Thumb path={e.latest?.path ?? null} have={e.latest?.thumbnail} className="opacity-70" />
          {!small && <div className="absolute inset-0 bg-gradient-to-t from-black/70 to-transparent" />}
        </>
      );
    if (e.kind === "clip") return e.clip.writing ? <SavingBadge clip={e.clip} small={small} /> : <Thumb path={path} have={e.clip.thumbnail} />;
    if (isShowablePicture(e.name)) return <FileThumb path={path} small={small} />;
    if (fileKind(e.name) === "video") return <Thumb path={path} />;
    return <FileThumb path={path} icon small={small} />;
  };

  const entryView = (e: X.Entry, i: number) => {
    const path = X.entryPath(e);
    const sel = selected.has(path);
    const focused = !!focus && X.samePath(focus, path);
    const isCut = cutPaths.some((p) => X.samePath(p, path));
    const isRenaming = !!renaming && X.samePath(renaming.path, path);
    const isFresh = e.kind === "clip" && fresh.has(keyOf(path));
    const common = {
      "data-entry": path,
      draggable: !isRenaming,
      onDragStart: (ev: React.DragEvent) => onDragStart(ev, path),
      onClick: (ev: React.MouseEvent) => {
        ev.stopPropagation();
        // File Explorer: a slow second click on the name of the only selected item renames it.
        const slow = lastClick.current;
        const onName = !!(ev.target as HTMLElement).closest("[data-name]");
        const now = Date.now();
        lastClick.current = { path, at: now };
        if (sel && selection.length === 1 && onName && !ev.ctrlKey && !ev.shiftKey && slow && X.samePath(slow.path, path) && now - slow.at > 600 && now - slow.at < 1800 && !X.systemPath(path, true) && !isRenaming) {
          return startRename(path);
        }
        select(path, ev);
      },
      onDoubleClick: () => !isRenaming && openEntry(e),
      // Middle-click: open in a new tab (browser muscle memory).
      onMouseDown: (ev: React.MouseEvent) => {
        if (ev.button === 1 && (e.kind === "clip" || (side && e.kind !== "folder"))) ev.preventDefault();
      },
      onAuxClick: (ev: React.MouseEvent) => {
        if (ev.button !== 1 || isRenaming) return;
        // The side list: middle-click adds to the playlist (a folder: everything in it).
        if (side && (e.kind === "folder" || e.kind === "clip" || LISTED.test(e.name))) {
          ev.preventDefault();
          side.onQueue(sel ? selection : [path], "add");
        } else if (e.kind === "clip") {
          ev.preventDefault();
          openEntry(e, true);
        }
      },
      onContextMenu: (ev: React.MouseEvent) => openMenu(ev, e),
      onMouseEnter: () => hoverIn(e),
      onMouseLeave: hoverOut,
      ...(e.kind === "folder" ? dropProps(e.path) : {}),
    };
    if (prefs.view === "details") {
      const c = e.kind === "clip" ? e.clip : null;
      const playing = !!side?.current && X.samePath(side.current, path);
      const thumbH = lp.thumbSize;
      const thumbW = Math.round((thumbH * 16) / 9);
      return (
        <div
          key={path}
          {...common}
          role="row"
          aria-selected={sel}
          aria-current={playing || undefined}
          style={{ position: "absolute", top: (first * perRow + i) * rowH, left: 0, right: 0, minWidth: tableW, height: rowH, gridTemplateColumns: template, columnGap: COL_GAP }}
          className={cn(
            "group grid cursor-default select-none items-center rounded px-2",
            lp.density === "compact" ? "text-[11px]" : "text-[12px]",
            sel ? "bg-accent/20 text-ink" : "text-ink-2 hover:bg-surface-3",
            playing && !sel && "bg-accent/10",
            playing && "font-medium text-accent-fg",
            focused && "outline outline-1 -outline-offset-1 outline-accent/60",
            dropOn === path && "ring-1 ring-accent",
            isCut && "opacity-50",
            isFresh && "lib-fresh",
          )}
          data-fresh={isFresh || undefined}
          data-playing={playing || undefined}
        >
          {dcols.map(({ def: col }) => {
            switch (col.id) {
              case "name":
                return (
                  <span key="name" className="flex min-w-0 items-center gap-2">
                    {playing ? (
                      <svg viewBox="0 0 10 10" className="h-2.5 w-2.5 shrink-0 fill-current text-accent" aria-label="Showing now">
                        <path d="M2 1.5v7l6.5-3.5z" />
                      </svg>
                    ) : null}
                    {lp.thumbs === "always" ? (
                      e.kind === "folder" ? (
                        <FolderIcon className="shrink-0 text-amber-400/90" style={{ height: Math.max(16, thumbH * 0.8), width: thumbW }} />
                      ) : (
                        <span className="relative shrink-0 overflow-hidden rounded-sm bg-surface-3" style={{ height: thumbH, width: thumbW }}>
                          {picture(e, thumbH < 40)}
                        </span>
                      )
                    ) : e.kind === "folder" ? (
                      <FolderIcon className="h-4 w-4 shrink-0 text-amber-400/90" />
                    ) : (
                      <span className="h-4 w-7 shrink-0 overflow-hidden rounded-sm">
                        <KindIcon name={X.entryName(e)} small />
                      </span>
                    )}
                    {stacked ? (
                      <span className="flex min-w-0 flex-1 flex-col justify-center leading-tight">
                        {nameEl(e, path)}
                        <span className="truncate text-[10.5px] font-normal text-ink-4" data-testid="side-row-facts">
                          {rowFacts(e)}
                        </span>
                      </span>
                    ) : (
                      nameEl(e, path)
                    )}
                    {repairOf(path) !== undefined && <span className="shrink-0 font-mono text-[10px] text-accent-fg">{repairText(repairOf(path)!)}</span>}
                    {c?.favorite && <span className="shrink-0 text-warn">★</span>}
                    {e.kind === "file" && e.readonly && (
                      <span className="shrink-0 text-[10px] text-ink-3" title="Read-only: Windows keeps this file from changes">
                        RO
                      </span>
                    )}
                    {c && !side && (
                      <span className="ml-auto flex shrink-0 gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
                        <TileBtn kind="open" onClick={() => props.onOpen(c)} />
                        {props.onEdit && <TileBtn kind="edit" onClick={() => props.onEdit?.(c)} />}
                      </span>
                    )}
                  </span>
                );
              case "length":
                return (
                  <span key="length" className="truncate text-right font-mono tabular-nums text-ink-3">
                    {c?.writing ? "Saving…" : col.text?.(e)}
                  </span>
                );
              default:
                return (
                  <span key={col.id} className={cn("truncate text-ink-3", col.align === "right" && "text-right font-mono tabular-nums", col.id === "resolution" && "font-mono")}>
                    {col.text?.(e)}
                  </span>
                );
            }
          })}
        </div>
      );
    }
    const idx = first * perRow + i;
    const live = hover && X.samePath(hover, path) && !isRenaming && !(e.kind === "clip" && e.clip.writing);
    return (
      <div
        key={path}
        {...common}
        role="option"
        aria-selected={sel}
        style={{ position: "absolute", left: 8 + (idx % cols) * (tileW + GAP), top: 8 + Math.floor(idx / cols) * (tileH + GAP), width: tileW, height: tileH }}
        className={cn(
          "group cursor-default select-none overflow-hidden rounded-lg border",
          sel ? "border-accent bg-accent/15" : "border-line bg-surface hover:border-line-3",
          focused && "outline outline-2 outline-offset-1 outline-accent/50",
          dropOn === path && "ring-2 ring-accent",
          isCut && "opacity-50",
          isFresh && "lib-fresh",
        )}
        data-fresh={isFresh || undefined}
      >
        <div className="relative w-full overflow-hidden bg-surface-4" style={{ height: tileH - LABEL_H }}>
          {picture(e)}
          {live && <video src={assetUrl(path)} muted autoPlay loop playsInline className="absolute inset-0 h-full w-full bg-black object-cover" />}
          {e.kind === "folder" ? (
            <>
              <FolderIcon className="absolute left-2 top-2 h-6 w-6 text-amber-400 drop-shadow" />
              <span className="absolute bottom-1.5 left-2 font-mono text-[10px] text-white/90">
                {e.count ? `${plural(e.count, "clip")} · ${formatBytes(e.bytes)}` : "Folder"}
              </span>
              {e.external && <span className="absolute right-1.5 top-1.5 rounded bg-black/60 px-1 text-[9px] text-white/80">Added</span>}
              {isPinned(e.path, pins) && <span className="absolute right-1.5 bottom-1.5 text-[10px] text-white/80" title="Pinned">📌</span>}
            </>
          ) : e.kind === "clip" ? (
            <>
              {!e.clip.writing && <span className="absolute bottom-1 right-1 rounded bg-black/70 px-1 font-mono text-[10px] text-white">{formatDuration(e.clip.duration_seconds)}</span>}
              {!props.shareProgress?.has(e.clip.path) && <SoundBadge clip={e.clip} className="absolute bottom-1 left-1" />}
              {e.clip.favorite && <span className="absolute left-1.5 top-1 text-warn drop-shadow">★</span>}
              <span className="absolute right-1.5 top-1.5 flex gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
                <TileBtn kind="open" onClick={() => props.onOpen(e.clip)} />
                {props.onEdit && <TileBtn kind="edit" onClick={() => props.onEdit?.(e.clip)} />}
              </span>
              {props.shareProgress?.has(e.clip.path) && (
                <span className="absolute bottom-1 left-1 rounded bg-black/70 px-1 font-mono text-[10px] text-white">
                  {Math.round((props.shareProgress.get(e.clip.path) ?? 0) * 100)}%
                </span>
              )}
            </>
          ) : null}
          {e.kind !== "folder" && repairOf(path) !== undefined && (
            <>
              <span className="absolute left-1 top-1 rounded bg-black/75 px-1.5 py-0.5 text-[10px] text-white" data-testid="repair-progress">
                {/\.mkv$/i.test(path) ? "Converting" : "Repairing"} {repairText(repairOf(path)!)}
              </span>
              <span className="absolute inset-x-0 bottom-0 h-1 bg-black/50">
                <span
                  className={cn("block h-full bg-accent transition-[width] duration-300", repairOf(path)! < 0 && "animate-pulse")}
                  style={{ width: `${repairOf(path)! < 0 ? 100 : Math.max(3, repairOf(path)! * 100)}%` }}
                />
              </span>
            </>
          )}
        </div>
        <div className="flex h-[46px] flex-col justify-center gap-0.5 px-2 text-[11px] text-ink">
          {nameEl(e, path)}
          <span className="truncate text-[10px] text-ink-3">
            {e.kind === "clip"
              ? [X.clipGame(e.clip), fmtDate(e.clip.created_unix_ms), formatBytes(e.clip.size_bytes)].filter(Boolean).join(" · ")
              : e.kind === "file"
                ? [fmtDate(e.modified), formatBytes(e.size)].join(" · ")
                : e.latest
                  ? `Newest ${fmtDate(e.latest.created_unix_ms)}`
                  : e.external
                    ? X.parentOf(e.path)
                    : ""}
          </span>
        </div>
      </div>
    );
  };

  const shown = single ?? (focus ? find(focus) : undefined) ?? null;
  const emptyText = props.loading
    ? "Reading your clips…"
    : q
      ? "Nothing found"
      : loc.kind === "recent"
        ? "No clips in the last 7 days"
        : loc.kind === "starred"
          ? "No starred clips yet. Star a clip to keep it (starred clips are never auto-deleted)."
          : loc.kind === "tag"
            ? "No clips with this tag"
            : loc.kind === "pc"
              ? drivesErr
                ? "Could not read the drives."
                : "No drives found"
              : prefs.kind !== "all"
                ? "Nothing of this kind here"
                : mine
                  ? "This folder is empty. Drop files or a folder here."
                  : "This folder is empty.";
  const readingFolder = native && !!folderPath && listing?.dir !== folderPath && !shownErr;
  // EC4: what goes here, and the button that fills it.
  const showAll: EmptyAction = { label: "Show all clips", run: () => navigate({ kind: "all" }), testid: "empty-show-all" };
  const emptyActions: EmptyAction[] = props.loading
    ? []
    : q
      ? [{ label: "Clear search", run: () => setQuery(""), testid: "empty-clear-search" }, ...(!everywhere && loc.kind === "folder" ? [{ label: "Search everywhere", run: () => setEverywhere(true) }] : [])]
      : loc.kind === "recent" || loc.kind === "starred" || loc.kind === "tag"
        ? [showAll]
        : prefs.kind !== "all" && loc.kind !== "pc"
          ? [{ label: "Show all files", run: () => setPrefs((p) => ({ ...p, kind: "all" })), testid: "empty-all-kinds" }]
          : [];
  const errIsLink = !!shownErr && !!folderPath && externals.some((x) => X.samePath(x, folderPath) || X.isInside(folderPath, x));

  // ------------------------------------------------------------ command bar
  const hasSel = selection.length > 0;
  /** Whether what is selected may be changed (it is inside the library, wherever you are looking at it). */
  const canChange = hasSel && !selection.some((p) => X.systemPath(p, true));
  /** A command's words: shown in Files, kept for screen readers in the narrow side list. */
  const lab = (t: string) => (side ? <span className="sr-only">{t}</span> : t);
  const iconBtn = "grid h-7 w-7 shrink-0 place-items-center rounded-md text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent";
  const cmdBtn = "flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] text-ink-2 transition-colors hover:bg-surface-3 hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent";
  const openCmd = (e: React.MouseEvent<HTMLElement>, id: string) => {
    e.stopPropagation();
    if (cmdMenu?.id === id) return setCmdMenu(null);
    const r = e.currentTarget.getBoundingClientRect();
    setCmdMenu({ id, x: id === "colmenu" ? e.clientX : r.left, y: id === "colmenu" ? e.clientY : r.bottom + 2 });
  };
  const noMouseDown = (e: React.MouseEvent) => e.stopPropagation();
  const setSort = (col: X.SortCol, desc?: boolean) =>
    setPrefs((p) => ({ ...p, sort: { col, desc: desc ?? (p.sort.col === col ? p.sort.desc : col === "date" || col === "size") } }));
  const picSize = (n: number) => setPrefs((p) => ({ ...p, view: "grid", size: n }));
  const allStarred = selectedClips.length > 0 && selectedClips.every((c) => c.favorite);
  const KIND_LABEL: Record<X.KindFilter, string> = {
    all: "All files",
    videos: "All videos",
    clips: "Clips (instant replay)",
    recordings: "Recordings",
    edits: "Edits",
    pictures: "Pictures",
    other: "Other files",
  };
  const cmdItems = (id: string): DropItem[] => {
    switch (id) {
      case "sort":
        return [
          ...COLS.map((c) => ({ label: c.label, check: prefs.sort.col === c.col, run: () => setSort(c.col) })),
          "-",
          { label: "Ascending", check: !prefs.sort.desc, run: () => setSort(prefs.sort.col, false) },
          { label: "Descending", check: prefs.sort.desc, run: () => setSort(prefs.sort.col, true) },
        ];
      case "view":
        return [
          { label: "Extra large pictures", check: prefs.view === "grid" && prefs.size >= 310, run: () => picSize(360) },
          { label: "Large pictures", check: prefs.view === "grid" && prefs.size >= 230 && prefs.size < 310, run: () => picSize(260) },
          { label: "Medium pictures", check: prefs.view === "grid" && prefs.size >= 170 && prefs.size < 230, run: () => picSize(200) },
          { label: "Small pictures", check: prefs.view === "grid" && prefs.size < 170, run: () => picSize(140) },
          { label: "Details", key: ck("view-details"), check: prefs.view === "details", run: () => setPrefs((p) => ({ ...p, view: "details" })) },
          "-",
          { label: "Navigation pane", check: showNav, run: toggleNav },
          { label: "Preview pane", key: ck("preview"), check: prefs.preview, run: () => setPrefs((p) => ({ ...p, preview: !p.preview })) },
          { label: "Play videos on hover", check: prefs.hoverPlay, run: () => setPrefs((p) => ({ ...p, hoverPlay: !p.hoverPlay })) },
          { label: "Hidden files", check: prefs.showHidden, run: () => setPrefs((p) => ({ ...p, showHidden: !p.showHidden })) },
        ];
      case "filter":
        return X.KIND_FILTERS.map((k) => ({ label: KIND_LABEL[k], check: prefs.kind === k, run: () => setPrefs((p) => ({ ...p, kind: k })) }));
      case "colmenu":
        return [
          ...colDefs
            .filter((c) => !c.fixed)
            .map((c) => ({ label: c.label, check: dcols.some((d) => d.def.id === c.id), run: () => setCols((x) => toggleColumn(colDefs, x, c.id)) })),
          { label: "Fit all columns", run: () => dcols.forEach((d) => fitCol(d.def.id)) },
          { label: "Reset columns", run: () => setCols(() => emptyColumnPrefs()) },
          "-",
          { label: "Pictures on rows", check: lp.thumbs === "always", run: () => modulePrefs.setList(listKind, { thumbs: lp.thumbs === "always" ? "off" : "always" }) },
          { label: "Compact rows", check: lp.density === "compact", run: () => modulePrefs.setList(listKind, { density: lp.density === "compact" ? "comfortable" : "compact" }) },
          { label: "File extensions", check: lp.extensions, run: () => modulePrefs.setList(listKind, { extensions: !lp.extensions }) },
          "-",
          { label: "Long names: cut the middle", check: lp.names === "middle", run: () => modulePrefs.setList(listKind, { names: "middle" }) },
          { label: "Long names: cut the end", check: lp.names === "end", run: () => modulePrefs.setList(listKind, { names: "end" }) },
          { label: "Long names: cut the start", check: lp.names === "start", run: () => modulePrefs.setList(listKind, { names: "start" }) },
        ];
      default:
        return [
          { label: "Select all", key: ck("select-all"), run: () => onSelection(order, order[0] ?? null), off: !order.length },
          { label: "Select none", run: () => onSelection([], null), off: !hasSel },
          { label: "Invert selection", run: () => onSelection(order.filter((p) => !selected.has(p)), null), off: !order.length },
          "-",
          { label: allStarred ? "Unstar" : "Star", run: () => props.onStarSelected?.(!allStarred, selectedClips.map((c) => c.path)), off: !selectedClips.length || !props.onStarSelected },
          { label: "Add a tag…", run: () => (setTagText(""), setTagAsk("add")), off: !selectedClips.length || !props.onTagSelected },
          { label: "Remove a tag…", run: () => (setTagText(""), setTagAsk("remove")), off: !selectedClips.length || !props.onTagSelected },
          { label: selectedClips.length > 1 ? `Join ${selectedClips.length} clips into one` : "Join clips (select two or more)", run: () => props.onJoinSelected?.(selectedClips.map((c) => c.path)), off: selectedClips.length < 2 || !props.onJoinSelected || props.shareProgress?.has("join") },
          "-",
          { label: "Move to…", key: ck("move-to"), run: () => setPicker({ mode: "move", paths: selection }), off: !canChange },
          { label: "Copy to…", key: ck("copy-to"), run: () => setPicker({ mode: "copy", paths: selection }), off: !hasSel },
          { label: "Copy path", key: ck("copy-path"), run: () => copyPath(hasSel ? selection : [currentDir]) },
          "-",
          { label: "Add a folder…", run: () => void pickAndLink(), off: !props.onLinkFolders },
          { label: "Repair a video…", run: () => void pickAndRepair(), off: !native },
          { label: "Show in folder", run: () => props.onReveal(single ? X.entryPath(single) : currentDir) },
          { label: "Clips statistics", run: () => setShowStats(true) },
          ...(native ? [{ label: "Properties", key: ck("properties"), run: () => properties(single ? X.entryPath(single) : currentDir) } as DropItem] : []),
        ];
    }
  };
  const shareSel = () => {
    if (selectedClips.length === 1) props.onShare(selectedClips[0]);
    else if (selectedClips.length > 1) props.onCopyForDiscord(selectedClips.map((c) => c.path));
  };
  const placeLabel = crumbs[crumbs.length - 1]?.label ?? "";
  const recentPlaces = useMemo(() => [...hist.back.slice(-12), ...(hist.fwd.length ? [] : [])].filter((l, i, a) => a.findIndex((m) => X.sameLoc(m, l)) === i), [hist]);

  // Row 1: up / refresh, the address bar and search (back / forward are the
  // tab's, on the window's toolbar; with a host, this whole row sits there).
  const addressRow = (
      <div className={cn("flex items-center gap-1", props.addressHost ? "h-full w-full" : side ? "px-1.5 pb-1 pt-1.5" : "px-2 pb-1 pt-2")} data-testid="explorer-address-row">
        {side && (
          <>
            <button type="button" className={iconBtn} title="Back (Alt+Left, mouse back)" aria-label="Back" disabled={!hist.back.length} onClick={() => setHist((h) => X.goBack(h))}>
              <Ic name="up" className="-rotate-90" />
            </button>
            <button type="button" className={iconBtn} title="Forward (Alt+Right, mouse forward)" aria-label="Forward" disabled={!hist.fwd.length} onClick={() => setHist((h) => X.goForward(h))}>
              <Ic name="up" className="rotate-90" />
            </button>
          </>
        )}
        <button type="button" className={iconBtn} title={tip("Up one level", "up")} aria-label="Up a folder" disabled={!X.upOf(loc, saveDir, externals)} onClick={up}>
          <Ic name="up" />
        </button>
        <button type="button" className={iconBtn} title={tip("Refresh", "refresh")} aria-label="Refresh" onClick={refresh}>
          <Ic name="refresh" />
        </button>
        <ExplorerAddress
          loc={loc}
          saveDir={saveDir}
          externals={externals}
          pins={pins}
          drives={drives}
          known={dirs}
          native={native}
          recent={recentPlaces}
          editing={addr}
          onEditing={setAddr}
          onGo={navigate}
          onSubmit={goAddress}
          dropProps={dropProps}
          dropOn={dropOn}
          onFocusList={() => rootRef.current?.focus({ preventScroll: true })}
        />
        <div className={cn("flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-line bg-surface px-2 focus-within:border-accent", side ? "w-24 transition-[width] focus-within:w-44" : "w-60")}>
          <Ic name="search" className="h-3.5 w-3.5 text-ink-3" />
          <input
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                if (query) setQuery("");
                else rootRef.current?.focus({ preventScroll: true });
              }
              if (e.key === "Enter" || e.key === "ArrowDown") {
                e.preventDefault();
                rootRef.current?.focus({ preventScroll: true });
                if (order[0]) select(order[0], { ctrlKey: false, shiftKey: false });
              }
            }}
            placeholder={everywhere || loc.kind !== "folder" ? "Search everything" : `Search ${placeLabel}`}
            title={tip("Search names, games and tags", "search")}
            aria-label="Search"
            className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-ink-3"
          />
          {query && (
            <button type="button" aria-label="Clear search" title="Clear the search" className="text-[11px] text-ink-3 hover:text-ink" onClick={() => setQuery("")}>
              ✕
            </button>
          )}
          <button
            type="button"
            aria-pressed={everywhere}
            onClick={() => setEverywhere((v) => !v)}
            title="Search all folders in Clips, not only this one"
            className={cn("shrink-0 rounded px-1 text-[10px]", everywhere ? "bg-accent/20 text-accent-fg" : "text-ink-3 hover:text-ink")}
          >
            {side ? "All" : "All folders"}
          </button>
        </div>
      </div>
  );

  return (
    <div
      ref={rootRef}
      tabIndex={0}
      onKeyDown={onKeyDown}
      // After a mouse click on a button (Sort, Refresh, Delete...) the keys (Delete, F2, Ctrl+A, Enter, type-ahead) go back to the list, as in File Explorer. A keyboard activation (detail 0) keeps its focus.
      onClick={(e) => {
        if (e.detail === 0 || !(e.target instanceof Element) || !e.target.closest("button") || X.keepsOwnFocus(e.target)) return;
        setTimeout(() => {
          const a = document.activeElement;
          if (a instanceof HTMLButtonElement && rootRef.current?.contains(a)) rootRef.current.focus({ preventScroll: true });
        }, 0);
      }}
      onChange={(e) => {
        if (e.target instanceof HTMLSelectElement) rootRef.current?.focus({ preventScroll: true });
      }}
      className={cn("flex min-h-0 flex-1 flex-col overflow-hidden outline-none explorer-root", side ? "bg-surface" : "rounded-xl border border-line bg-surface-2/30")}
      onMouseUp={(e) => {
        if (!side || (e.button !== 3 && e.button !== 4)) return;
        if (e.button === 3 ? !hist.back.length : !hist.fwd.length) return;
        // The mouse's back / forward buttons step through this list's folders, not the viewer tab's files.
        e.preventDefault();
        e.stopPropagation();
        setHist((h) => (e.button === 3 ? X.goBack(h) : X.goForward(h)));
      }}
      data-testid="clips-explorer"
      aria-label="Clips"
    >
      {props.addressHost ? createPortal(addressRow, props.addressHost) : addressRow}

      {/* Row 2: the command bar */}
      <div className="flex flex-wrap items-center gap-0.5 border-b border-line px-2 pb-1.5 pt-0.5" data-testid="explorer-commands" role="toolbar" aria-label="Commands">
        <button type="button" className={cmdBtn} onClick={newFolder} disabled={!mine} title={mine ? tip("New folder", "new-folder") : "Windows' own folders can't be changed here"}>
          <Ic name="newfolder" />
          {lab("New folder")}
        </button>
        <span className={cn("mx-1 h-4 w-px bg-line", side && "hidden")} />
        <button type="button" className={cn(iconBtn, side && "hidden")} aria-label="Cut" title={canChange ? tip("Cut", "cut") : hasSel ? "Windows' own folders can't be changed here" : "Select something to cut"}  disabled={!canChange} onClick={() => copySel(true)}>
          <Ic name="cut" />
        </button>
        <button type="button" className={iconBtn} aria-label="Copy" title={hasSel ? tip("Copy (paste it in Discord or any folder)", "copy") : "Select something to copy"} disabled={!hasSel} onClick={() => copySel(false)}>
          <Ic name="copy" />
        </button>
        <button type="button" className={iconBtn} aria-label="Paste" title={!mine ? "Windows' own folders can't be changed here" : tip(cutPaths.length ? "Paste (moves them here)" : "Paste", "paste")} disabled={!mine} onClick={paste}>
          <Ic name="paste" />
        </button>
        <button type="button" className={iconBtn} aria-label="Rename" title={selection.length !== 1 ? "Select one item to rename" : canChange ? tip("Rename", "rename") : "Windows' own folders can't be changed here"} disabled={selection.length !== 1 || !canChange} onClick={() => startRename(selection[0])}>
          <Ic name="rename" />
        </button>
        <button
          type="button"
          // The viewer's narrow side list keeps one row: Share and Cut are in the right-click menu (and Ctrl+X) there.
          className={cn(iconBtn, side && "hidden")}
          aria-label="Share"
          title={!selectedClips.length ? "Select a clip to share" : selectedClips.length > 1 ? "Copy these clips, ready to paste into Discord" : "Share: copy the clip ready to paste (made smaller first only if it is too big)"}
          disabled={!selectedClips.length}
          onClick={shareSel}
        >
          <Ic name="share" />
        </button>
        <button type="button" className={cn(iconBtn, "hover:text-danger")} aria-label="Delete" title={!hasSel ? "Select something to delete" : !canChange ? "Windows' own folders can't be changed here" : tip(shiftDown ? "Delete permanently (no Recycle Bin)" : "Delete (to the Recycle Bin). Hold Shift to delete permanently", "delete")} disabled={!canChange} onClick={(e) => recycle(selection, e.shiftKey)}>
          <Ic name="trash" />
        </button>
        <span className={cn("mx-1 h-4 w-px bg-line", side && "hidden")} />
        <button type="button" className={cmdBtn} aria-haspopup="menu" aria-expanded={cmdMenu?.id === "sort"} onMouseDown={noMouseDown} onClick={(e) => openCmd(e, "sort")} title="Sort by">
          <Ic name="sort" />
          {lab("Sort")}
          {!side && <span className="text-ink-4">{COLS.find((c) => c.col === prefs.sort.col)?.label} {prefs.sort.desc ? "↓" : "↑"}</span>}
        </button>
        <button type="button" className={cmdBtn} aria-haspopup="menu" aria-expanded={cmdMenu?.id === "view"} onMouseDown={noMouseDown} onClick={(e) => openCmd(e, "view")} title="Picture size, details, panes">
          <Ic name={prefs.view === "grid" ? "grid" : "details"} />
          {lab("View")}
        </button>
        <button
          type="button"
          className={cn(cmdBtn, prefs.kind !== "all" && "bg-accent/15 text-accent-fg")}
          aria-haspopup="menu"
          aria-expanded={cmdMenu?.id === "filter"}
          onMouseDown={noMouseDown}
          onClick={(e) => openCmd(e, "filter")}
          title="Show only one kind of file"
        >
          <Ic name="filter" />
          {side ? lab(prefs.kind === "all" ? "Filter" : KIND_LABEL[prefs.kind]) : prefs.kind === "all" ? "Filter" : KIND_LABEL[prefs.kind]}
        </button>
        <button type="button" className={iconBtn} aria-label="More" aria-haspopup="menu" aria-expanded={cmdMenu?.id === "more"} onMouseDown={noMouseDown} onClick={(e) => openCmd(e, "more")} title="More: select, star, tag, join, add a folder, statistics">
          <Ic name="more" />
        </button>
        <div className="flex-1" />
        <button type="button" className={cn(cmdBtn, side && !undo.length && "hidden")} onClick={doUndo} disabled={!undo.length} title={undo.length ? tip(`Undo ${undo[undo.length - 1].label.toLowerCase()}`, "undo") : "Nothing to undo"}>
          <Ic name="undo" />
          {lab("Undo")}
        </button>
        <button type="button" className={cn(iconBtn, showNav && "bg-surface-3 text-ink")} aria-label="Navigation pane" aria-pressed={showNav} title="Navigation pane (folders on the left)" onClick={toggleNav}>
          <Ic name="nav" />
        </button>
        {!side && (
          <button type="button" className={cn(iconBtn, prefs.preview && "bg-surface-3 text-ink")} aria-label="Preview pane" aria-pressed={prefs.preview} title={tip("Preview pane", "preview")} onClick={() => setPrefs((p) => ({ ...p, preview: !p.preview }))}>
            <Ic name="pane" />
          </button>
        )}
      </div>

      {tagAsk && (
        <form
          className="flex flex-wrap items-center gap-2 border-b border-line bg-accent/5 px-3 py-1.5 text-[12px] text-ink"
          onSubmit={(e) => {
            e.preventDefault();
            const t = tagText.trim().replace(/^#/, "");
            if (t) props.onTagSelected?.(t, tagAsk === "add", selectedClips.map((c) => c.path));
            setTagAsk(null);
            rootRef.current?.focus({ preventScroll: true });
          }}
        >
          <span>
            {tagAsk === "add" ? "Add a tag to" : "Remove a tag from"} {plural(selectedClips.length, "clip")}:
          </span>
          <input
            autoFocus
            value={tagText}
            onChange={(e) => setTagText(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Escape") {
                setTagAsk(null);
                rootRef.current?.focus({ preventScroll: true });
              }
            }}
            list="explorer-tags"
            placeholder="tag"
            aria-label="Tag"
            className="w-40 rounded border border-line bg-surface px-2 py-0.5 text-[12px] text-ink outline-none focus:border-accent"
          />
          <datalist id="explorer-tags">
            {tagList.map((t) => (
              <option key={t.tag} value={t.tag} />
            ))}
          </datalist>
          <button type="submit" className="rounded bg-accent px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-accent-hover">
            {tagAsk === "add" ? "Add" : "Remove"}
          </button>
          <button type="button" className="rounded border border-line px-2 py-0.5 text-[11px] text-ink-3 hover:text-ink" onClick={() => setTagAsk(null)}>
            Cancel
          </button>
        </form>
      )}

      {loc.kind === "folder" && !mine && !shownErr && (
        <div className="flex flex-wrap items-center gap-2 border-b border-line bg-accent/5 px-3 py-1.5 text-[12px] text-ink" data-testid="explorer-readonly">
          <span className="min-w-0 flex-1 truncate">
            A Windows folder: look, open and copy from it. Lastshot doesn't change files here (File Explorer can, as administrator).
          </span>
          <button type="button" className="shrink-0 rounded-md border border-line px-2 py-0.5 text-[11px] text-ink-2 hover:text-ink" onClick={() => props.onReveal(currentDir)} data-testid="explorer-readonly-reveal">
            Show in folder
          </button>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {showNav && (
          <>
            <div style={{ width: prefs.navW }} className="min-h-0 shrink-0 border-r border-line bg-surface/40">
              <ExplorerNav
                loc={loc}
                saveDir={saveDir}
                externals={externals}
                pins={pins}
                tags={tagList}
                counts={{ all: clips.length, recent: X.recentClips(clips).length, starred: clips.filter((c) => c.favorite).length }}
                drives={drives}
                known={dirs}
                native={native}
                tick={tick}
                disk={props.disk ?? null}
                clipBytes={clips.reduce((a, c) => a + c.size_bytes, 0)}
                dropProps={dropProps}
                dropOn={dropOn}
                inLibrary={inRoots}
                onGo={navigate}
                onLink={() => void pickAndLink()}
                onUnlink={(d) => void unlink(d)}
                onTogglePin={(p) => togglePin(p)}
                onReveal={props.onReveal}
                onCopyPath={(p) => copyPath([p])}
                onNewFolder={(parent) => newFolderIn(parent)}
                onStats={() => setShowStats(true)}
              />
            </div>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize the navigation pane"
              title="Drag to resize (double-click: reset)"
              className="-ml-1 w-2 shrink-0 cursor-col-resize hover:bg-accent/30"
              onDoubleClick={() => setPrefs((p) => ({ ...p, navW: DEFAULT_PREFS.navW }))}
              onMouseDown={(e) => {
                e.preventDefault();
                const x0 = e.clientX;
                const w0 = prefs.navW;
                const move = (ev: MouseEvent) => setPrefs((p) => ({ ...p, navW: Math.min(420, Math.max(150, w0 + ev.clientX - x0)) }));
                const upH = () => {
                  window.removeEventListener("mousemove", move);
                  window.removeEventListener("mouseup", upH);
                };
                window.addEventListener("mousemove", move);
                window.addEventListener("mouseup", upH);
              }}
            />
          </>
        )}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {prefs.view === "details" && (
            <div ref={headRef} className="shrink-0 overflow-hidden">
              <ListHeader
                cols={dcols}
                template={template}
                minWidth={tableW}
                gap={COL_GAP}
                pad={ROW_PAD}
                sort={prefs.sort}
                onSort={(col) => setSort(col as X.SortCol, prefs.sort.col === col ? !prefs.sort.desc : undefined)}
                onResize={(col, w, done) => {
                  // Drawn live while dragging; written (and sent to other windows) once, on release.
                  if (!done) return setLiveW({ id: col, w: Math.round(Math.max(40, w)) });
                  setLiveW(null);
                  setCols((c) => setWidth(colDefs, c, col, w));
                }}
                onFit={fitCol}
                onMove={(col, before) => setCols((c) => moveColumn(colDefs, c, col, before))}
                onMenu={(e) => setCmdMenu({ id: "colmenu", x: e.clientX, y: e.clientY })}
              />
            </div>
          )}

          <div className="flex min-h-0 flex-1">
            <div className="relative flex min-h-0 min-w-0 flex-1">
            {newAbove.length > 0 && (
              <button
                type="button"
                onClick={jumpToNew}
                data-testid="new-clips-chip"
                className="animate-pop absolute left-1/2 top-2 z-20 -translate-x-1/2 rounded-full border border-accent/50 bg-surface-2/95 px-3 py-1 text-[11px] font-medium text-ink shadow-lg hover:bg-accent/20"
              >
                ↑ {newAbove.length === 1 ? "1 new clip" : `${newAbove.length} new clips`}
              </button>
            )}
            <div
              ref={scrollRef}
              onScroll={onScroll}
              onMouseDown={onBgMouseDown}
              onClick={() => {
                if (bandedRef.current) bandedRef.current = false;
                else onSelection([], null);
              }}
              onContextMenu={(e) => openMenu(e, null)}
              {...(loc.kind === "folder" ? dropProps(currentDir) : {})}
              role="listbox"
              aria-multiselectable
              aria-label="Clips"
              className={cn("relative min-h-[200px] min-w-0 flex-1 overflow-y-auto", prefs.view === "details" ? "overflow-x-auto" : "overflow-x-hidden", dropOn === currentDir && "ring-1 ring-inset ring-accent")}
            >
              <div style={{ height: rows * pitch + 16, position: "relative", minWidth: prefs.view === "details" ? tableW : undefined }}>{visible.map(entryView)}</div>
              {band && (
                <div
                  className="pointer-events-none absolute border border-accent bg-accent/15"
                  style={{ left: 8 + Math.min(band.x0, band.x1), top: 8 + Math.min(band.y0, band.y1), width: Math.abs(band.x1 - band.x0), height: Math.abs(band.y1 - band.y0) }}
                />
              )}
              {shownErr ? (
                <div className={cn("absolute inset-0 grid place-items-center-safe overflow-y-auto", side ? "p-2" : "p-6")} data-testid="explorer-error">
                  <ErrorCard
                    title="Could not open this folder"
                    error={shownErr}
                    path={folderPath ?? undefined}
                    compact={!!side}
                    onRetry={refresh}
                    actions={[
                      ...(X.upOf(loc, saveDir, externals) ? [{ label: "Go up", run: up, testid: "explorer-error-up" }] : []),
                      ...(errIsLink && folderPath && props.onUnlinkFolder
                        ? [{ label: "Remove from Clips", run: () => void unlink(externals.find((x) => X.samePath(x, folderPath) || X.isInside(folderPath, x)) ?? folderPath), testid: "explorer-error-unlink" }]
                        : []),
                    ]}
                  />
                </div>
              ) : (
                !entries.length &&
                (loc.kind === "pc" && (drivesErr || drivesBusy) ? (
                  <div className="absolute inset-0 grid place-items-center-safe overflow-y-auto px-6 text-ink-3" data-testid="explorer-drives-error">
                    {drivesErr ? (
                      <ErrorCard title="Could not read the drives" error={drivesErr} compact={!!side} onRetry={() => setDrivesTry((n) => n + 1)} />
                    ) : (
                      <LoadState what="Reading the drives…" onRetry={() => setDrivesTry((n) => n + 1)} />
                    )}
                  </div>
                ) : readingFolder ? (
                  // A folder still being read is not "empty" (a slow drive or share takes a moment).
                  <div className="absolute inset-0 grid place-items-center px-6 text-ink-3" data-testid="explorer-folder-reading">
                    <LoadState what="Reading this folder…" onRetry={refresh} />
                  </div>
                ) : (
                  <div className="pointer-events-none absolute inset-0 grid place-items-center">
                    <EmptyState title={emptyText} compact={!!side} actions={emptyActions} testid="explorer-empty" />
                  </div>
                ))
              )}
            </div>
            </div>
            {prefs.preview && (
              <PreviewPane
                entry={shown}
                count={selection.length}
                bytes={selBytes}
                native={native}
                onOpen={(e) => openEntry(e)}
                onReveal={props.onReveal}
                onCopy={hasSel ? () => copySel(false) : undefined}
                onDelete={canChange ? (shift) => recycle(selection, shift) : undefined}
              />
            )}
          </div>
        </div>
      </div>

      {/* Status bar: counts on the left, size and view on the right */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 border-t border-line px-3 py-1 text-[11px] text-ink-3" data-testid="explorer-status">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2">
          <span>{plural(entries.length, "item")}</span>
          {selection.length > 0 && (
            <>
              <span className="text-ink-4">|</span>
              <span>
                {selection.length} selected{selBytes ? `  ${formatBytes(selBytes)}` : ""}
              </span>
            </>
          )}
          {!selection.length && totalBytes > 0 && <span className="text-ink-4">{formatBytes(totalBytes)}</span>}
          {[...repairs].map(([p, v]) => (
            <span key={p} className="text-accent-fg">
              {/\.mkv$/i.test(p) ? "Converting" : "Repairing"} {X.baseName(p)} {repairText(v)}
            </span>
          ))}
          {cutPaths.length > 0 && <span className="text-ink-3">{`${cutPaths.length} to move: ${ck("paste") || "Paste"} in a folder`}</span>}
        </span>
        <span className="flex items-center gap-1">
          {prefs.view === "grid" && (
            <input
              type="range"
              min={120}
              max={360}
              step={10}
              value={prefs.size}
              onChange={(e) => setPrefs((p) => ({ ...p, size: Number(e.target.value) }))}
              title="Picture size (Ctrl + mouse wheel)"
              aria-label="Picture size"
              className="mr-1 w-24 accent-[var(--color-accent,#7c5cff)]"
            />
          )}
          {(["details", "grid"] as const).map((v) => (
            <button
              key={v}
              type="button"
              aria-label={v === "grid" ? "Pictures" : "Details"}
              aria-pressed={prefs.view === v}
              title={tip(v === "grid" ? "Pictures" : "Details", v === "grid" ? "view-grid" : "view-details")}
              onClick={() => setPrefs((p) => ({ ...p, view: v }))}
              className={cn("grid h-6 w-6 place-items-center rounded", prefs.view === v ? "bg-surface-4 text-ink" : "text-ink-3 hover:bg-surface-3 hover:text-ink")}
            >
              <Ic name={v} className="h-3.5 w-3.5" />
            </button>
          ))}
        </span>
      </div>

      {cmdMenu && (
        <DropMenu
          x={cmdMenu.x}
          y={cmdMenu.y}
          items={cmdItems(cmdMenu.id)}
          width={cmdMenu.id === "more" ? 250 : 232}
          label={cmdMenu.id}
          onClose={(refocus) => {
            setCmdMenu(null);
            if (refocus) rootRef.current?.focus({ preventScroll: true });
          }}
        />
      )}

      {permDel && (
        <PermanentDelete
          names={permDel.map((p) => X.baseName(p))}
          folders={permDel.filter((p) => find(p)?.kind === "folder").length}
          onConfirm={() => deleteForGood(permDel)}
          onCancel={() => {
            setPermDel(null);
            rootRef.current?.focus({ preventScroll: true });
          }}
        />
      )}
      {showStats && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-6" role="dialog" aria-modal="true" aria-label="Clips statistics" onMouseDown={() => setShowStats(false)} onKeyDown={(e) => e.key === "Escape" && setShowStats(false)}>
          <div className="max-h-full w-full max-w-3xl overflow-y-auto rounded-xl border border-line-3 bg-surface-2 p-4 shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-[14px] font-semibold text-ink">Clips statistics</h3>
              <CloseX autoFocus onClick={() => setShowStats(false)} />
            </div>
            <StatsPanel clips={clips} />
          </div>
        </div>
      )}

      {menu && (
        <div
          ref={menuRef}
          role="menu"
          onMouseDown={(e) => e.stopPropagation()}
          onKeyDown={onMenuKey}
          style={{ left: menu.x, top: menu.y }}
          className="fixed z-50 w-56 rounded-lg border border-line-3 bg-surface-2 py-1 text-[12px] shadow-xl"
        >
          {menuItems().map((m, i) =>
            m === "-" ? (
              <div key={i} className="my-1 h-px bg-line" />
            ) : (
              <button
                key={i}
                type="button"
                role={m.check === undefined ? "menuitem" : "menuitemcheckbox"}
                aria-checked={m.check}
                disabled={m.off}
                onClick={(e) => {
                  closeMenu();
                  m.run({ shiftKey: e.shiftKey });
                }}
                className={cn(
                  "flex w-full items-center justify-between px-3 py-1.5 text-left outline-none hover:bg-surface-3 focus:bg-surface-3 disabled:opacity-35",
                  m.danger ? "text-danger" : "text-ink",
                )}
              >
                <span>
                  {m.check !== undefined && <span className="inline-block w-4">{m.check ? "✓" : ""}</span>}
                  {m.label}
                </span>
                {m.key && <span className="font-mono text-[10px] text-ink-3">{m.key}</span>}
              </button>
            ),
          )}
        </div>
      )}

      {picker && (
        <FolderPicker
          title={`${picker.mode === "move" ? "Move" : "Copy"} ${plural(picker.paths.length, "item")} to`}
          saveDir={saveDir}
          dirs={[...dirs, ...externals, ...pins.map((p) => p.path)]}
          onCancel={() => {
            setPicker(null);
            rootRef.current?.focus({ preventScroll: true });
          }}
          onError={(what, err) => onToast("err", what, friendly(err))}
          onPick={(dest) => {
            setPicker(null);
            rootRef.current?.focus({ preventScroll: true });
            transfer(picker.paths, dest, picker.mode);
          }}
        />
      )}
    </div>
  );
}

/** What is selected, larger: a video plays (muted until you unmute), a picture shows. */
function PreviewPane({
  entry,
  count,
  bytes,
  native,
  onOpen,
  onReveal,
  onCopy,
  onDelete,
}: {
  entry: X.Entry | null;
  count: number;
  bytes: number;
  native: boolean;
  onOpen: (e: X.Entry) => void;
  onReveal: (p: string) => void;
  /** With several selected: the same Copy and Delete as the toolbar. */
  onCopy?: () => void;
  onDelete?: (permanent: boolean) => void;
}) {
  const box = "w-[280px] shrink-0 overflow-y-auto rounded-lg border border-line bg-surface-2/40 p-3 text-[11px] text-ink-2";
  if (count > 1)
    return (
      <aside className={box} aria-label="Preview">
        <p className="text-[13px] font-semibold text-ink">{count} items selected</p>
        <p className="mt-1 font-mono text-ink-3">{formatBytes(bytes)}</p>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {onCopy && (
            <button type="button" onClick={onCopy} className="rounded border border-line bg-surface-2 px-2.5 py-1 text-[11px] text-ink hover:border-accent">
              Copy
            </button>
          )}
          {onDelete && (
            <button type="button" onClick={(e) => onDelete(e.shiftKey)} title="Delete (hold Shift to delete permanently)" className="rounded border border-line bg-surface-2 px-2.5 py-1 text-[11px] text-ink hover:border-danger hover:text-danger">
              Delete
            </button>
          )}
        </div>
      </aside>
    );
  if (!entry)
    return (
      <aside className={cn(box, "grid place-items-center text-ink-3")} aria-label="Preview">
        Select a file to preview it
      </aside>
    );
  const path = X.entryPath(entry);
  const c = entry.kind === "clip" ? entry.clip : null;
  const video = c || (entry.kind === "file" && fileKind(entry.name) === "video");
  const pic = entry.kind === "file" && isShowablePicture(entry.name);
  const rows: [string, string][] = c
    ? [
        ["Game", X.clipGame(c) || "—"],
        ["Date", fmtDate(c.created_unix_ms)],
        ["Length", formatDuration(c.duration_seconds)],
        // The clip's own sound check, in full ("The mic was missing until 0:07: ...").
        ...(c.sound_badge ? ([["Audio", c.sound_note ?? c.sound_badge]] as [string, string][]) : []),
        ["Size", formatBytes(c.size_bytes)],
        ["Resolution", c.width ? `${c.width}×${c.height}${c.fps ? ` · ${Math.round(c.fps)} fps` : ""}` : "—"],
      ]
    : entry.kind === "file"
      ? [
          ["Modified", fmtDate(entry.modified)],
          ["Size", formatBytes(entry.size)],
          ...(entry.readonly ? ([["Access", "Read-only"]] as [string, string][]) : []),
        ]
      : entry.kind === "folder"
        ? [
            ["Clips", String(entry.count)],
            ["Size", formatBytes(entry.bytes)],
            ...(entry.latest ? ([["Newest", fmtDate(entry.latest.created_unix_ms)]] as [string, string][]) : []),
          ]
        : [];
  return (
    <aside className={box} aria-label="Preview" data-testid="explorer-preview">
      <div className="relative mb-3 aspect-video overflow-hidden rounded-md bg-black">
        {c?.writing ? (
          <SavingBadge clip={c} />
        ) : video && native ? (
          <video key={path} src={assetUrl(path)} controls muted autoPlay loop playsInline className="h-full w-full object-contain" />
        ) : pic && native ? (
          <img src={assetUrl(path)} alt="" className="h-full w-full object-contain" />
        ) : entry.kind === "folder" ? (
          <Thumb path={entry.latest?.path ?? null} have={entry.latest?.thumbnail} />
        ) : c ? (
          <Thumb path={path} have={c.thumbnail} />
        ) : (
          <KindIcon name={path} />
        )}
      </div>
      <p className="break-words text-[12px] font-semibold text-ink">{c ? c.file_name : entry.kind === "clip" ? "" : entry.name}</p>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {rows.map(([k, v], i) => (
          <div key={i} className="contents">
            <dt className="text-ink-3">{k}</dt>
            <dd className="truncate text-ink-2">{v}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 break-all font-mono text-[10px] text-ink-3">{path}</p>
      <div className="mt-3 flex flex-wrap gap-1.5">
        <button type="button" className="rounded-md border border-line px-2 py-1 text-[11px] text-ink-3 hover:text-ink" onClick={() => onOpen(entry)}>
          Open
        </button>
        <button type="button" className="rounded-md border border-line px-2 py-1 text-[11px] text-ink-3 hover:text-ink" onClick={() => onReveal(path)}>
          Show in folder
        </button>
      </div>
    </aside>
  );
}

function FolderPicker({ title, saveDir, dirs, onPick, onCancel, onError }: { title: string; saveDir: string; dirs: string[]; onPick: (d: string) => void; onCancel: () => void; onError: (what: string, err: unknown) => void }) {
  useEscClose(onCancel);
  const [pick, setPick] = useState(saveDir);
  // Folders made here (New folder) join the tree at once.
  const [made, setMade] = useState<string[]>([]);
  const [naming, setNaming] = useState<string | null>(null);
  const list = useMemo(() => {
    const seen = new Set<string>([X.normPath(saveDir)]);
    const rest = [...dirs, ...made].filter((d) => {
      const k = X.normPath(d);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    return [saveDir, ...rest.sort((a, b) => X.normPath(a).localeCompare(X.normPath(b)))];
  }, [saveDir, dirs, made]);
  // A tree: a folder sits under every listed folder that holds it.
  const depth = (d: string) => list.reduce((n, a) => n + (X.isInside(d, a) ? 1 : 0), 0);
  const label = (d: string) => (X.samePath(d, saveDir) ? "Clips (main folder)" : depth(d) > 0 ? X.baseName(d) : d);
  const at = list.findIndex((d) => X.samePath(d, pick));
  // Set once the name is made or dropped, so the blur that follows the field going away does nothing.
  const nameDone = useRef(false);
  const create = () => {
    if (nameDone.current) return;
    nameDone.current = true;
    const name = (naming ?? "").trim();
    setNaming(null);
    if (!name) return;
    lastshot.createClipFolder(pick, name).then(
      (p) => {
        setMade((m) => [...m, p]);
        setPick(p);
      },
      (err) => onError("Could not make a folder", err),
    );
  };
  // Focus once when it opens (an inline ref would pull focus back on every render).
  const boxRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => boxRef.current?.focus(), []);
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/50" onMouseDown={onCancel}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (naming !== null) return; // the name field answers Enter and Escape itself
          if (e.key === "Escape") onCancel();
          else if (e.key === "Enter" && ((e.target as HTMLElement).tagName !== "BUTTON" || (e.target as HTMLElement).getAttribute("role") === "treeitem")) onPick(pick);
          else if (e.key === "ArrowDown") setPick(list[Math.min(list.length - 1, at + 1)]);
          else if (e.key === "ArrowUp") setPick(list[Math.max(0, at - 1)]);
          else return;
          e.preventDefault();
        }}
        tabIndex={-1}
        ref={boxRef}
        className="relative w-[420px] max-w-[92vw] rounded-xl border border-line-3 bg-surface-2 p-4 shadow-2xl outline-none"
      >
        <CloseX corner onClick={onCancel} />
        <h3 className="mb-2 pr-8 text-[13px] font-semibold text-ink">{title}</h3>
        <div className="max-h-72 overflow-y-auto rounded-md border border-line" role="tree">
          {list.map((d) => (
            <button
              key={d}
              type="button"
              role="treeitem"
              aria-selected={X.samePath(d, pick)}
              onClick={() => setPick(d)}
              onDoubleClick={() => onPick(d)}
              style={{ paddingLeft: 8 + depth(d) * 14 }}
              title={d}
              className={cn("flex w-full items-center gap-2 py-1.5 pr-2 text-left text-[12px]", X.samePath(d, pick) ? "bg-accent/20 text-ink" : "text-ink-2 hover:bg-surface-3")}
            >
              <FolderIcon className="h-4 w-4 shrink-0 text-amber-400/90" />
              <span className="truncate">{label(d)}</span>
            </button>
          ))}
        </div>
        {naming !== null && (
          <input
            autoFocus
            value={naming}
            onChange={(e) => setNaming(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") create();
              else if (e.key === "Escape") {
                nameDone.current = true;
                setNaming(null);
              }
            }}
            // Clicking a tree row keeps the name (the folder is made where it was typed); only Cancel drops it.
            onBlur={(e) => (e.relatedTarget instanceof Element && e.relatedTarget.hasAttribute("data-cancel") ? ((nameDone.current = true), setNaming(null)) : create())}
            aria-label={`Name of the new folder in ${label(pick)}`}
            className="mt-2 w-full rounded-md border border-accent bg-surface px-2 py-1.5 text-[12px] text-ink outline-none"
          />
        )}
        <div className="mt-3 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => {
              nameDone.current = false;
              setNaming("New folder");
            }}
            disabled={X.systemPath(pick)}
            title={X.systemPath(pick) ? "Windows' own folders can't be changed here" : `Make a folder inside ${label(pick)}`}
            className="mr-auto rounded-md border border-line px-3 py-1.5 text-[12px] text-ink-3 hover:text-ink disabled:opacity-40"
          >
            New folder
          </button>
          <button type="button" data-cancel onClick={onCancel} className="rounded-md border border-line px-3 py-1.5 text-[12px] text-ink-3 hover:text-ink">
            Cancel
          </button>
          <button type="button" onClick={() => onPick(pick)} className="rounded-md border border-accent bg-accent px-3 py-1.5 text-[12px] font-semibold text-white">
            {title.startsWith("Move") ? "Move here" : "Copy here"}
          </button>
        </div>
      </div>
    </div>
  );
}

export default memo(ClipsExplorer);

/** The Open (viewer) and Edit (editor) buttons on a clip, shown on hover. */
function TileBtn({ kind, onClick }: { kind: "open" | "edit"; onClick: () => void }) {
  if (kind === "edit") return <EditBtn onClick={onClick} />;
  return (
    <button
      type="button"
      title="Open: watch it, cut a part, copy or share (double-click, Enter; middle-click for a new tab)"
      onClick={(ev) => {
        ev.stopPropagation();
        onClick();
      }}
      onDoubleClick={(ev) => ev.stopPropagation()}
      className="inline-flex h-5 shrink-0 items-center gap-1 rounded bg-black/70 px-1.5 text-[10px] font-semibold text-white hover:bg-accent"
      data-testid="tile-open"
    >
      <svg viewBox="0 0 16 16" className="h-3 w-3 fill-current">
        <path d="M4 2.5v11l9-5.5z" />
      </svg>
      Open
    </button>
  );
}

function EditBtn({ onClick, className }: { onClick: () => void; className?: string }) {
  return (
    <button
      type="button"
      title="Open in editor: trim, cut, crop, draw, export"
      onClick={(ev) => {
        ev.stopPropagation();
        onClick();
      }}
      onDoubleClick={(ev) => ev.stopPropagation()}
      className={cn("inline-flex h-5 shrink-0 items-center gap-1 rounded bg-black/70 px-1.5 text-[10px] font-semibold text-white hover:bg-accent", className)}
    >
      <svg viewBox="0 0 16 16" className="h-3 w-3 fill-none stroke-current" strokeWidth="1.6" strokeLinecap="round">
        <path d="M2 14l2.5-.5 8-8-2-2-8 8zM9.5 4.5l2 2" />
      </svg>
      Edit
    </button>
  );
}
