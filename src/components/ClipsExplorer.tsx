import { openInTab } from "../lib/openGesture";
import pro from "lastshot-pro";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { mayOpenInOtherApp } from "../viewer/openOther";
import { createPortal } from "react-dom";
import SoundBadge from "./SoundBadge";
import { assetUrl, isTauri, lastshot } from "../lib/bridge";
import type { ClipMetadata } from "../lib/types";
import { formatBytes, formatDuration } from "../lib/format";
import { cn } from "../utils/cn";
import * as X from "../lib/explorer";
import { dragHasFiles, droppedPaths, dropMode, fileKind, fs, isClipVideo, isShowablePicture, splitExt, type DroppedItem } from "../lib/files";
import { isPinned, togglePin, repointPin, usePins } from "../lib/pins";
import { type BinData, type MoveData, type RenameData, FILES_SCOPE, filesScope, linkHandlers, onFilesMoved, recordFiles } from "../lib/history/ops";
import { setFocusScope } from "../lib/history/scope";
import { describeStep, panel as historyPanel, useScopeVersion } from "../lib/history/panel";
import { useTabActive } from "../lib/tabActive";
import { APP_SCOPE } from "../lib/appKeys";
import { shownPath } from "../lib/pathDisplay";
import { useShortcuts } from "../lib/useShortcuts";
import { activeShortcuts, comboFromEvent, isTextField, keyHint, splitKeys, withKeys } from "../lib/shortcuts";
import { CLIPS_KEYS, NAV_KEYS } from "./clipsKeys";
import { ShareButton } from "./ShareMenu";
import { shareVerbHandlers, useClipShare } from "../lib/shareHub";
import { sharedAt, sharingLog, sharingLogOn } from "../lib/shareLog";
import { DATE_CHIPS, LENGTH_CHIPS, NO_CHIPS, chipsOn, chipsText, clipPasses, gamesOf, readChips, tagsOf, type Chips } from "../lib/clipFilters";
import { CLIP_ICONS, buildClipMenuTree, clipRow, subjectOf, type ClipActionId, type ClipHandlers, type Row, type Subject, type Surface } from "../lib/clipActions";
import { sharedHandlers } from "../lib/clipOps";
import ExplorerNav from "./ExplorerNav";
import ExplorerAddress from "./ExplorerAddress";
import ExplorerSearch from "./ExplorerSearch";
import { depthBelow, rustQuery, displayPath, expandTyped, rankScore, worthPcSearch } from "../lib/fileSearch";
import type { IndexStatus } from "../lib/files";
import SearchStatus from "./SearchStatus";
import { advance, NO_PROGRESS, runningText, type SearchProgress } from "../lib/searchProgress";
import { folderWord, looksLikePath, resolvePath } from "../lib/pathResolve";
import { driveRoots, listWithTimeout, loadKnown, pinnedRoots } from "../lib/pathResolveCtx";
import StatsPanel from "./StatsPanel";
import { Ic, DropMenu, type DropItem } from "./ExplorerUi";
import { NameBox } from "./NameBox";
import type { DiskInfo } from "../lib/types";
import { CloseX, useEscClose } from "./Popup";
import PermanentDelete from "./PermanentDelete";
import PopMenu, { type PopMenuItem } from "./PopMenu";
import LoadState from "./LoadState";
import ErrorCard from "./ErrorCard";
import EmptyState, { type EmptyAction } from "./EmptyState";
import { errText, explainError } from "../lib/errors";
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
import { VIEWER_PLAIN_KEYS } from "../viewer/clipKeys";
import { isDocRoute } from "../lib/fileKinds";
import { takeReturnFile } from "../fileview/returnTo";
import { Slider } from "./ValueControl";
import { Portal } from "../lib/layers";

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
  /** The list's order; filtered: a search, a kind or a filter chip hides some of the folder (the viewer then keeps the whole folder as its play order). */
  onOrder?: (paths: string[], filtered: boolean) => void;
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
  /** Join the selected clips and shrink the result for Discord, onto the clipboard: one file. */
  onCopyAsOne?: (paths: string[]) => void;
  /** Opens any video file (not only library clips) in the viewer. */
  onOpenPath?: (path: string) => void;
  /** Opens a document (Markdown, text, code, PDF) in Lastshot through the open router. */
  onOpenFile?: (path: string, o: { newTab: boolean }) => void;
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
const entryDate = (e: X.Entry) => (e.kind === "clip" ? e.clip.created_unix_ms : e.kind === "folder" ? (e.latest?.created_unix_ms ?? e.modified ?? 0) : e.modified);
function entryType(e: X.Entry): string {
  if (e.kind === "clip") return X.clipGame(e.clip);
  if (e.kind === "folder") return e.count ? plural(e.count, "clip") : "Folder";
  return `${splitExt(e.name)[1].slice(1).toUpperCase() || "File"} ${fileKind(e.name) === "other" ? "file" : fileKind(e.name)}`;
}
/** The length of a clip, or of a plain media file once its header was read. */
function entryLength(e: X.Entry): number | null {
  if (e.kind === "clip") return e.clip.duration_seconds;
  // A still picture has no length (a probe can still answer one); a gif or webp may move, so it keeps its own.
  if (e.kind === "file" && /\.(png|jpe?g|bmp|tiff?|ico|heic|avif)$/i.test(e.path)) return null;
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
/** Rust tests the words it knows; the page checks every hit against the whole query (OR, path:, folders...). */
/** Find shows this many hits first; "Show more" asks for five times as many. */
const FIND_CAP = 2000;
const diskKeep = (pq: X.SearchQuery, items: X.Listed[]) => items.filter((x) => X.matchDiskEntry(pq, { name: x.name, path: x.path, dir: x.dir, size: x.size, modified: x.modifiedMs > 0 ? x.modifiedMs : undefined, created: x.createdMs && x.createdMs > 0 ? x.createdMs : undefined }));
/** What a search may test besides the name: size, date, a clip's game and its other words. */
function searchFacts(e: X.Entry): X.Facts {
  if (e.kind === "clip") return X.clipFacts(e.clip);
  if (e.kind === "file") return { path: e.path, size: e.size, modified: e.modified };
  return { path: e.path, modified: e.modified ?? e.latest?.created_unix_ms };
}

/** Details columns (sorting itself stays in lib/explorer: folders first, games, live clips). */
function entryColumns(side: boolean): ColumnDef<X.Entry>[] {
  const sortable = () => 0;
  return [
    { id: "name", label: "Name", width: side ? 140 : 260, min: 100, fixed: true, sortValue: sortable, text: (e) => (e.kind === "clip" ? X.displayName(e.clip) : e.name) },
    { id: "game", label: "Game / type", width: 130, min: 60, max: 400, hiddenByDefault: side, sortValue: sortable, text: entryType },
    { id: "date", label: "Date", width: side ? 84 : 160, min: 60, max: 300, sortValue: sortable, descFirst: true, text: (e) => (side ? shortDate(entryDate(e)) : fmtDate(entryDate(e))) },
    { id: "length", label: "Length", width: 64, min: 48, max: 160, align: "right", sortValue: sortable, descFirst: true, text: (e) => { const l = entryLength(e); return l == null ? "" : formatDuration(l); } },
    { id: "size", label: "Size", width: side ? 70 : 84, min: 50, max: 200, align: "right", hiddenByDefault: side, sortValue: sortable, descFirst: true, text: (e) => (e.kind === "folder" && !e.count ? "" : formatBytes(entrySize(e))) },
    { id: "folder", label: "Folder", width: 240, min: 80, max: 700, hiddenByDefault: true, text: (e) => shownPath(displayPath(X.parentOf(X.entryPath(e)))) },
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

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

interface Menu {
  x: number;
  y: number;
  target: X.Entry | null;
}
type MenuItem = { id?: string; title?: string; label: string; key?: string; run: (ev?: { shiftKey: boolean }) => void; danger?: boolean; off?: boolean; check?: boolean } | "-";
/** A right-click row, which may open a panel at its side. */
type CtxItem = MenuItem | { label: string; sub: CtxItem[]; off?: boolean; title?: string };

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
  // A search a "results in a new tab" asked this tab to start with.
  const [startSearch] = useState(() => (props.side ? null : X.takePendingSearch()));
  const [hist, setHist] = useState<X.History>(() => X.historyStart(props.startLoc ?? startSearch?.loc ?? { kind: "recent" }));
  const loc = hist.cur;
  const [dirs, setDirs] = useState<string[]>([]);
  const keepQuery = useRef(!!startSearch);
  const [query, setQuery] = useState(startSearch?.q ?? "");
  // A scope pick belongs to the place it was made in and is never sticky: a folder starts at "it and below", All clips at all clips.
  const placeKey = JSON.stringify(loc);
  const [pick, setPick] = useState<{ at: string; s: X.SearchScope } | null>(() => (startSearch ? { at: JSON.stringify(startSearch.loc), s: startSearch.scope } : null));
  const scope: X.SearchScope = pick && pick.at === placeKey ? pick.s : loc.kind === "folder" ? X.readLooksIn() : "below";
  const setScope = (v: X.SearchScope) => setPick({ at: placeKey, s: v });
  useEffect(() => {
    setPick((p) => (p && p.at !== placeKey ? null : p));
  }, [placeKey]);
  // The scope in force here (a library place searches the library, This PC the PC).
  const eff = X.scopeAt(scope, loc);
  // Group by (Details): header rows for type, date or folder.
  const [group, setGroupRaw] = useState<X.GroupBy>(() => X.readGroup());
  const setGroup = (v: X.GroupBy) => {
    setGroupRaw(v);
    if (v !== "none") setPrefs((p) => ({ ...p, view: "details" }));
    try {
      localStorage.setItem(X.GROUP_KEY, v);
    } catch {
      /* not remembered */
    }
  };
  const grouped: X.GroupBy = prefs.view === "details" && !props.side ? group : "none";
  // Under about 1000 px the search is an icon that opens over the address bar, so the folder name stays readable.
  const [narrowWin, setNarrowWin] = useState(() => window.innerWidth < 1000);
  const compactSearch = narrowWin && !props.side;
  // Ctrl+F / F3 on a narrow window: the box comes out and takes the keys.
  const [searchTick, setSearchTick] = useState(0);
  // A column picked while searching sorts the results; none = best match first.
  const [searchSort, setSearchSort] = useState<X.SortSpec | null>(null);
  useEffect(() => {
    if (!query.trim()) setSearchSort(null);
  }, [query]);
  useEffect(() => {
    const on = () => setNarrowWin(window.innerWidth < 1000);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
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
  // Files has one history for the app (rename, move, delete, copy, link, stars, tags, pins): a tree, kept across restarts.
  const fhist = filesScope();
  useScopeVersion(fhist);
  const tabOn = useTabActive();
  const canUndo = fhist.canUndo;
  const canRedo = fhist.canRedo;
  const undoLabel = fhist.tree.undoLabel;
  const redoLabel = fhist.tree.redoLabel;
  useEffect(() => {
    if (!side && tabOn) setFocusScope(FILES_SCOPE);
  }, [side, tabOn]);
  // The viewer side list follows items a step moved or renamed; the app folder list is how Link / Remove run.
  useEffect(() => (side ? onFilesMoved((pairs) => side.onMoved?.(pairs)) : undefined), [side]);
  useEffect(() => {
    if (side) return;
    linkHandlers.link = (dirs) => props.onLinkFolders?.(dirs) ?? Promise.resolve();
    linkHandlers.unlink = (dir) => props.onUnlinkFolder?.(dir) ?? Promise.resolve();
  });
  const [tick, setTick] = useState(0);
  // Clips that just arrived (highlight), from this window's live library.
  const { fresh } = useLibrary();
  // New clips that arrived above the part of the list on screen ("2 new" chip).
  const [newAbove, setNewAbove] = useState<string[]>([]);
  const [listing, setListing] = useState<{ dir: string; items: X.Listed[] } | null>(null);
  const [listErr, setListErr] = useState<{ dir: string; msg: string } | null>(null);
  const [findCap, setFindCap] = useState({ q: "", n: FIND_CAP });
  // The query whose search the user stopped (what was found stays; "Search again" runs it anew).
  const [stopped, setStopped] = useState("");
  const [diskHits, setDiskHits] = useState<{ q: string; items: X.Listed[]; done: boolean; scanned: number; raw?: number; prog?: SearchProgress }>({ q: "", items: [], done: true, scanned: 0 });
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
  // Filter chips (Starred, Game, Date, Length, Tag): kept between runs, one set for the library.
  const [chips, setChipsState] = useState<Chips>(() => {
    try { return readChips(JSON.parse(localStorage.getItem("lastshot.explorer.chips") ?? "null")); } catch { return NO_CHIPS; }
  });
  const setChips = (f: Chips) => {
    setChipsState(f);
    try { localStorage.setItem("lastshot.explorer.chips", JSON.stringify(f)); } catch { /* no storage */ }
  };
  const chipsActive = chipsOn(chips) && !side;
  const logVer = useSyncExternalStore(sharingLog.subscribe, sharingLog.version, sharingLog.version);
  const [tagAsk, setTagAsk] = useState<"add" | "remove" | null>(null);
  const tagDropped = useRef(false);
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
    // The viewer's side list stays on the folder of the file on show (card playlist T32: a late Settings load sent it to the save folder).
    if (props.startLoc) return;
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
    if (keepQuery.current) keepQuery.current = false;
    else setQuery("");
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

  // Search: clips by name / game / tags at once, the open folder filtered in place at once, and
  // (below / everywhere) every folder and file on disk streamed in from Rust as it is found.
  const q = query.trim();
  const pq = useMemo(() => X.parseQuery(q), [q]);
  // What the query asks for, in words (".mp3 or .wav, over 20 MB, song"): the result line and the path bar say it.
  const qSentence = useMemo(() => X.describeQuery(q).sentence || q, [q]);
  // Where it looks, in words, lower case mid-sentence: "in Documents", "in Documents and below", "in all clips", "on this PC".
  const qPlace =
    eff === "here" && loc.kind === "folder"
      ? `in ${X.baseName(loc.path) || loc.path}`
      : eff === "below" && loc.kind === "folder"
        ? `in ${X.baseName(loc.path) || loc.path} and below`
        : eff === "pc"
          ? "on this PC"
          : eff === "library"
            ? "in all clips"
            : `in ${X.SCOPE_LABEL[eff].toLowerCase()}`;
  const searchRoots = useMemo(
    () => (eff === "below" && loc.kind === "folder" ? [loc.path] : [saveDir, ...externals]),
    [eff, loc, saveDir, externals],
  );
  const rootsKey = searchRoots.join("|");
  const rootsRef = useRef(searchRoots);
  rootsRef.current = searchRoots;
  // Below and All clips walk the folders (streamed); This PC asks the index; This folder only filters.
  const deep = eff === "below" || eff === "library";
  useEffect(() => {
    if (!native || X.queryEmpty(pq) || !deep) {
      setDiskHits((h) => (h.q === "" && h.done ? h : { q: "", items: [], done: true, scanned: 0 }));
      return;
    }
    if (stopped === q) {
      setDiskHits((h) => (h.q === q ? { ...h, done: true } : h));
      return;
    }
    setDiskHits({ q, items: [], done: false, scanned: 0 });
    let cancel = () => undefined as void;
    let acc: X.Listed[] = [];
    let raw = 0;
    let prog = NO_PROGRESS;
    const cap = findCap.q === q ? findCap.n : FIND_CAP;
    const t = window.setTimeout(() => {
      cancel = fs.searchStream(rootsRef.current, rustQuery(q), (b) => {
        raw += b.items.length;
        acc = b.items.length ? acc.concat(diskKeep(pq, b.items)) : acc;
        prog = advance(prog, b);
        setDiskHits({ q, items: acc, done: b.done, scanned: prog.scanned, raw, prog });
      }, { limit: cap });
    }, 100);
    return () => {
      window.clearTimeout(t);
      cancel();
    };
  }, [q, pq, rootsKey, native, deep, findCap, stopped]);
  // This PC: the index when the user turned it on and it is ready (instant); else a live search
  // (your own folders first, then every chosen drive), streamed and cancelled by the next key.
  const [index, setIndex] = useState<IndexStatus | null>(null);
  useEffect(() => (native ? fs.onIndexStatus(setIndex) : undefined), [native]);
  useEffect(() => {
    // Only reads where it is: opening This PC never starts an index.
    if (native && eff === "pc") void fs.pcIndexStatus(false).then(setIndex).catch(() => undefined);
  }, [native, eff]);
  const pcWorth = worthPcSearch(pq);
  const pcWanted = eff === "pc" && native && !X.queryEmpty(pq) && pcWorth;
  const indexReady = index?.state === "ready";
  const indexWaiting = !!index?.on && index.state === "off";
  const [pcHits, setPcHits] = useState<{ q: string; items: X.Listed[]; total: number; done: boolean; scanned: number; live: boolean; prog?: SearchProgress }>({ q: "", items: [], total: 0, done: true, scanned: 0, live: false });
  useEffect(() => {
    if (!pcWanted) {
      setPcHits((h) => (h.q === "" && h.done ? h : { q: "", items: [], total: 0, done: true, scanned: 0, live: false }));
      return;
    }
    if (stopped === q) {
      setPcHits((h) => (h.q === q ? { ...h, done: true } : h));
      return;
    }
    // A search in This PC with the index on but not loaded yet (the first minute after start): load it now.
    if (indexWaiting) void fs.pcIndexStatus(true).then(setIndex).catch(() => undefined);
    setPcHits({ q, items: [], total: 0, done: false, scanned: 0, live: !indexReady });
    let alive = true;
    let cancel = () => undefined as void;
    const live = () => {
      let acc: X.Listed[] = [];
      let prog = NO_PROGRESS;
      cancel = fs.searchStream(
        [],
        rustQuery(q),
        (b) => {
          acc = b.items.length ? acc.concat(diskKeep(pq, b.items)) : acc;
          prog = advance(prog, b);
          if (alive) setPcHits({ q, items: acc, total: acc.length, done: b.done, scanned: prog.scanned, live: true, prog });
        },
        { pc: true, limit: 2000 },
      );
    };
    const t = window.setTimeout(
      () => {
        if (!indexReady) return live();
        void fs
          .pcSearch(rustQuery(q), 800)
          .then((r) => {
            if (!alive) return;
            setIndex(r.status);
            if (r.partial) return live(); // the index went (turned off, rebuilding): live instead
            setPcHits({ q, items: diskKeep(pq, r.items), total: r.total, done: true, scanned: 0, live: false });
          })
          .catch(() => alive && live());
      },
      indexReady ? 60 : 160,
    );
    return () => {
      alive = false;
      window.clearTimeout(t);
      cancel();
    };
    // Runs again when the index becomes ready or goes, not on every change it takes in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, pcWanted, indexReady, stopped]);
  const [offerGone, setOfferGone] = useState(false);
  const turnIndexOn = () =>
    void fs
      .pcIndexConfigure({ on: true })
      .then((s) => setIndex(s))
      .catch((e) => onToast("err", "Could not turn the index on", String(e)));
  // Find stopped at its first N hits ("Show more" asks for five times as many).
  const capped = deep && !!q && diskHits.q === q && diskHits.done && (diskHits.raw ?? 0) >= (findCap.q === q ? findCap.n : FIND_CAP);
  const searching = !!q && native && !X.queryEmpty(pq) && ((deep && (diskHits.q !== q || !diskHits.done)) || (pcWanted && (pcHits.q !== q || !pcHits.done)));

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
  const [sortMap, setSortMap] = useState(() => X.readSortMap());
  const storedSort = loc.kind === "folder" ? sortMap[X.normPath(loc.path)] : undefined;
  const sortRef = useRef<X.SortSpec>(prefs.sort);
  const entries = useMemo(() => {
    let list: X.Entry[];
    if (q) {
      const inFolder = loc.kind === "folder";
      // The open folder, filtered in place: instant, folders and files, no disk search needed.
      let local: X.Entry[] = [];
      if (inFolder && (eff === "here" || eff === "below") && !shownErr) {
        let base = X.folderContents(clips, dirs, loc.path, atRoot ? externals : []);
        if (listing && X.samePath(listing.dir, loc.path)) base = X.mergeListing(base, listing.items, loc.path);
        local = base.filter((e) => X.entryMatches(pq, X.entryName(e), e.kind === "folder", searchFacts(e)));
      }
      const clipHits = eff === "here" ? [] : X.searchClips(clips, q, eff === "below" && inFolder ? loc.path : null);
      const head = X.dedupeEntries([...local, ...clipHits]);
      const disk = eff === "pc" ? (pcHits.q === q ? pcHits.items : []) : diskHits.q === q ? diskHits.items : [];
      list = [...head, ...X.extraHits(head, disk, clipPaths)];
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
    const kinded = X.filterKind(list, prefs.kind);
    const shown = chipsActive ? kinded.filter((e) => e.kind === "folder" || (e.kind === "clip" && clipPasses(e.clip, chips, Date.now(), (p) => sharedAt(p) !== undefined))) : kinded;
    // Search results: best match first (exact name, start, word start; media and recent up; deep down), unless you picked a column.
    if (q && !searchSort) {
      sortRef.current = { col: "relevance" as X.SortCol, desc: true };
      const base = eff === "below" && loc.kind === "folder" ? loc.path : null;
      const now = Date.now();
      const scored = shown.map((e) => {
        const f = searchFacts(e);
        return { e, s: rankScore(pq, X.entryName(e), e.kind === "folder", { depth: depthBelow(X.entryPath(e), base), modified: f.modified, now, extra: f.extra }) };
      });
      // Same order as Rust's: score, then the shorter name, then by name.
      scored.sort((a, b) => b.s - a.s || X.entryName(a.e).length - X.entryName(b.e).length || X.entryName(a.e).localeCompare(X.entryName(b.e), undefined, { numeric: true }));
      return X.groupSort(scored.map((x) => x.e), grouped);
    }
    // A plain folder opens on Name; a media place on Date. A sort you picked is remembered per folder.
    const spec = q && searchSort ? searchSort : loc.kind === "folder" ? (storedSort ?? X.autoSort(shown)) : prefs.sort;
    sortRef.current = spec;
    return X.groupSort(X.sortEntries(shown, spec), grouped);
  }, [grouped, storedSort, clips, dirs, loc, q, pq, eff, externals, atRoot, prefs.sort, prefs.kind, chips, chipsActive, logVer, listing, diskHits, pcHits, searchSort, clipPaths, shownErr, drives]);
  /** The sort in force here (the open folder's own, or the default for what it holds). */
  const sort: X.SortSpec = q || loc.kind === "folder" ? sortRef.current : prefs.sort;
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
  const filtered = !!q || prefs.kind !== "all" || !!chipsActive;
  useEffect(() => onOrder?.(order, filtered), [order, filtered, onOrder]);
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
      const p = order[indexAtRow(r)];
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
  // Grouped Details: a flat list of header rows and entries; every row is one `rowH`.
  const flat = useMemo(() => (grouped === "none" ? null : X.groupRows(entries, grouped)), [entries, grouped]);
  const flatRowOf = useMemo(() => {
    const m: number[] = [];
    flat?.forEach((r, row) => "index" in r && (m[r.index] = row));
    return m;
  }, [flat]);
  /** The row an entry (by its place in the list) is drawn in. */
  const rowOfIndex = (i: number) => (flat ? (flatRowOf[i] ?? 0) : Math.floor(i / perRow));
  /** The entry at or just after a row (a header row has none of its own). */
  const indexAtRow = (r: number): number => {
    if (!flat) return r * perRow;
    for (let k = Math.min(r, flat.length - 1); k < flat.length; k++) {
      const x = flat[k];
      if (x && "index" in x) return x.index;
    }
    return entries.length;
  };
  const rows = flat ? flat.length : Math.ceil(entries.length / perRow);
  const first = Math.max(0, Math.floor(box.top / pitch) - 2);
  const last = Math.min(rows, Math.ceil((box.top + box.h) / pitch) + 2);
  const visibleRows = flat ? flat.slice(first, last) : null;
  const visible = visibleRows ? visibleRows.flatMap((r) => ("index" in r ? [entries[r.index]] : [])) : entries.slice(first * perRow, last * perRow);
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
  const anchorCtx = `${locKey}|${q}|${prefs.view}|${perRow}|${sort.col}${sort.desc}|${prefs.kind}`;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const a = scrollAnchor.current;
    if (a && a.ctx === anchorCtx && el.scrollTop > 2) {
      const i = order.findIndex((p) => keyOf(p) === a.key);
      const row = i >= 0 ? rowOfIndex(i) : a.row;
      if (row !== a.row) el.scrollTop = Math.max(0, el.scrollTop + (row - a.row) * pitch);
    }
    // Fresh clips that landed above the rows on screen.
    const topRow = Math.floor(el.scrollTop / pitch);
    const above: string[] = [];
    for (const k of fresh) {
      if (counted.current.has(k)) continue;
      counted.current.add(k);
      const i = order.findIndex((p) => keyOf(p) === k);
      if (i >= 0 && topRow > 0 && rowOfIndex(i) < topRow) above.push(order[i]);
    }
    if (above.length) setNewAbove((n) => [...n, ...above.filter((p) => !n.includes(p))]);
    if (counted.current.size > 500) counted.current = new Set(fresh);
    const r = Math.ceil(el.scrollTop / pitch);
    const p = order[indexAtRow(r)];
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
    const row = rowOfIndex(i);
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
  const stepFiles = (verb: "Undo" | "Redo") => {
    const label = verb === "Undo" ? undoLabel : redoLabel;
    if (!(verb === "Undo" ? canUndo : canRedo)) return onToast("info", verb === "Undo" ? "Nothing to undo" : "Nothing to redo");
    void (verb === "Undo" ? fhist.undo() : fhist.redo()).then((r) => {
      const d = describeStep(verb, r, "");
      if (r.moved > 0 && !r.skipped?.length) onToast("ok", `${verb === "Undo" ? "Undone" : "Redone"}: ${label ?? "last step"}`);
      else onToast(r.moved > 0 ? "warn" : "info", d.text);
      refresh();
    });
  };
  const doUndo = () => stepFiles("Undo");
  const doRedo = () => stepFiles("Redo");

  /** Several selected + Enter: the songs, clips and pictures among them play as one playlist (a viewer tab); folders and the rest are named, never silently dropped. */
  const playTogether = (list: X.Entry[]) => {
    const media = list.filter((e) => e.kind !== "folder" && (e.kind === "clip" || VIEWABLE.test(e.name))).map((e) => X.entryPath(e));
    const rest = list.length - media.length;
    if (!media.length) return onToast("info", "Nothing to play in what is selected", "Select songs, clips or pictures, or one folder or file to open it.");
    if (side) {
      side.onQueue(media, "add");
      return onToast("ok", `${media.length} added to the playlist`, rest ? `${rest} selected ${rest === 1 ? "item" : "items"} can't be played and stayed out.` : undefined);
    }
    window.dispatchEvent(new CustomEvent("lastshot:play-together", { detail: { paths: media } }));
    if (rest) onToast("info", `${media.length} play as a playlist`, `${rest} selected ${rest === 1 ? "item" : "items"} can't be played and stayed out.`);
  };
  const openEntry = (e: X.Entry, newTab = false) => {
    if (e.kind === "folder") return newTab ? openInTab(e.path, "background", e.name) : navigate({ kind: "folder", path: e.path });
    // The viewer's side list: everything it lists plays there (it explains what it cannot decode).
    if (side && !newTab && (e.kind === "clip" || LISTED.test(e.name))) return side.onPlay(X.entryPath(e));
    if (e.kind === "clip") return props.onOpen(e.clip, { newTab });
    // A song, picture or other video: its own viewer tab (middle-click, "Open in a new tab").
    if (newTab && e.kind === "file" && (VIEWABLE.test(e.name) || (isDocRoute(e.name) && modulePrefs.get().openOthers === "viewer"))) return openInTab(e.path, "background", e.name);
    // Markdown opens in the Notes editor, text and code in the text tab, a PDF in a PDF tab (the setting "Windows apps" sends them out).
    if (e.kind === "file" && props.onOpenFile && isDocRoute(e.name) && modulePrefs.get().openOthers === "viewer") return props.onOpenFile(e.path, { newTab: !!side });
    // Videos, songs and pictures open in the viewer (with their folder as the list); the rest in their app. A picture is pinned to the screen only from the menu.
    if (e.kind === "file" && props.onOpenPath && VIEWABLE.test(e.name) && (isClipVideo(e.name) || /[.]webm$/i.test(e.name) || modulePrefs.get().openOthers === "viewer")) return props.onOpenPath(e.path);
    // The viewer's list asks before it hands a file to another app (programs always ask).
    if (side) {
      void mayOpenInOtherApp(e.name).then((ok) => ok && openDefault(e.path));
      return;
    }
    openDefault(e.path);
  };
  const openDefault = (path: string) => void lastshot.openClip(path).catch((err) => onToast("err", "Could not open it", friendly(err)));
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
        recordFiles(`New folder “${X.baseName(p)}”`, { kind: "fs.bin", data: { paths: [p], deleted: false } satisfies BinData });
        onToast("ok", "Folder created", p, undefined, undefined, p);
        return;
      }
      recordFiles(`New folder “${X.baseName(p)}”`, { kind: "fs.bin", data: { paths: [p], deleted: false } satisfies BinData });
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
        recordFiles(`Delete ${plural(back0.length, "item")}`, { kind: "fs.bin", data: { paths: back0, deleted: true } satisfies BinData });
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
      if (mode === "move") recordFiles(`Move ${plural(pairs.length, "item")}`, { kind: "fs.move", data: { pairs } satisfies MoveData });
      else recordFiles(`Copy ${plural(pairs.length, "item")}`, { kind: "fs.bin", data: { paths: pairs.map((p) => p[1]), deleted: false } satisfies BinData });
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
    recordFiles(`Link ${plural(fresh.length, "folder")}`, { kind: "files.link", data: { dirs: fresh, linked: true } });
  };
  const unlink = async (dir: string) => {
    if (!props.onUnlinkFolder) return;
    await props.onUnlinkFolder(dir);
    if (loc.kind === "folder" && (X.samePath(loc.path, dir) || X.isInside(loc.path, dir))) navigate({ kind: "folder", path: saveDir });
    recordFiles(`Remove ${X.baseName(dir)} from Clips`, { kind: "files.link", data: { dirs: [dir], linked: false } });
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
        recordFiles(`Rename “${old}” to “${X.baseName(p)}”`, { kind: "fs.rename", data: { from: path, to: p } satisfies RenameData });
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
  // A place in a new Files tab (Ctrl+Enter in the address, middle-click a piece).
  const openPlaceTab = (to: X.Loc, how: "background" | "front" = "front") => {
    openInTab(to.kind === "folder" ? to.path : X.locText(to), how);
  };
  // The user folder (C:\Users\<name>) for shell:downloads, %USERPROFILE%, ~ (from the save folder; none when it is elsewhere).
  const home = useMemo(() => /^([A-Za-z]:\\Users\\[^\\]+)(\\|$)/i.exec(displayPath(saveDir))?.[1] ?? null, [saveDir]);
  /** The shared path resolver (same as the tab's address bar): "documents/lastshot", "docs\las", "c:\us\me". True when it settled the text. */
  const resolveTyped = async (text: string, go: (to: X.Loc) => void): Promise<boolean> => {
    const kf = await loadKnown();
    const r = await resolvePath(text, {
      known: kf.folders,
      env: kf.env,
      clips: saveDir,
      drives: driveRoots(drives),
      roots: [...pinnedRoots(), ...externals.map((x) => ({ name: X.baseName(x), path: x, why: "linked" }))],
      cwd: loc.kind === "folder" ? loc.path : null,
      listDir: listWithTimeout,
    });
    const best = r.exact ?? (r.missing ? undefined : r.folders[0]?.path);
    if (best) {
      go({ kind: "folder", path: best });
      return true;
    }
    if (r.missing) {
      onToast("warn", `No folder named “${r.missing.name}” in ${r.missing.parentName}`, `${displayPath(r.missing.parent)}\nThe folders there are in the list under the address bar.`);
      return true;
    }
    if (r.unreachable) {
      onToast("err", "Can't open that place", `${r.unreachable} did not answer. Is the computer on, and is the name right?`);
      return true;
    }
    return false;
  };
  /** The path bar's Files rows: names matching the typed words in this folder and below (all clips elsewhere). */
  const findForAddress = (text: string, stale: () => boolean, push: (hits: X.Listed[], st?: { done: boolean; scanned: number }) => void) => {
    const tq = X.parseQuery(text);
    if (X.queryEmpty(tq)) return () => undefined;
    let acc: X.Listed[] = [];
    return fs.searchStream(loc.kind === "folder" ? [loc.path] : [saveDir, ...externals], rustQuery(text), (b) => {
      if (stale()) return;
      acc = acc.concat(diskKeep(tq, b.items));
      push(acc, { done: b.done, scanned: b.scanned });
    }, { limit: 30 });
  };
  const openHit = (h: X.Listed, opts?: { newTab?: boolean }) => {
    rootRef.current?.focus({ preventScroll: true });
    openEntry(h.dir ? { kind: "folder", path: h.path, name: h.name, modified: h.modifiedMs } as X.Entry : { kind: "file", path: h.path, name: h.name, size: h.size, modified: h.modifiedMs, readonly: h.readonly || undefined }, !!opts?.newTab);
  };
  const searchFor = (text: string, opts?: { newTab?: boolean }) => {
    const sc: X.SearchScope = loc.kind === "folder" ? X.readLooksIn() : X.scopeAt("below", loc);
    if (opts?.newTab) {
      X.setPendingSearch(text, sc, loc);
      window.dispatchEvent(new CustomEvent("lastshot:search-tab", { detail: { loc } }));
      return;
    }
    setScope(sc);
    setQuery(text);
    rootRef.current?.focus({ preventScroll: true });
  };
  const goAddress = (raw: string, opts?: { newTab?: boolean }) => {
    const typed = expandTyped(raw, home);
    setAddr(null);
    rootRef.current?.focus({ preventScroll: true });
    const p = typed.replace(/[\\/]+$/, "");
    if (!p) return;
    const go = (to: X.Loc) => (opts?.newTab ? openPlaceTab(to) : navigate(to));
    if (/^clips$/i.test(p)) return go({ kind: "folder", path: saveDir });
    const place = X.placeOfText(p);
    if (place) return go(place);
    if (/^file:/i.test(p)) {
      let local: string;
      try {
        local = decodeURIComponent(p.replace(/^file:\/\/\/?/i, ""));
      } catch {
        return onToast("err", "That address is not valid", "A file: address with a broken % code.");
      }
      return goAddress(local.replace(/\//g, "\\"), opts);
    }
    if (p.startsWith("#") && tagList.some((t) => t.tag === p.slice(1))) return go({ kind: "tag", tag: p.slice(1) });
    const absolute = /^([a-z]:([\\/]|$)|\\\\)/i.test(p);
    // A path as people type it (relative, partial, Windows' folder names): find the real folder first.
    if (native && !absolute && (looksLikePath(p) || folderWord(p) !== null)) {
      void resolveTyped(typed, go).then((ok) => {
        if (ok) return;
        if (props.onOtherAddress) props.onOtherAddress(typed);
        else onToast("err", "Can't open that folder", `Nothing called “${p}” was found.`);
      });
      return;
    }
    if (props.onOtherAddress && !absolute) return props.onOtherAddress(typed);
    const full = /^[A-Za-z]:$/.test(p) ? `${p}\\` : p.replace(/\//g, "\\");
    if (!native) return go({ kind: "folder", path: full });
    // A network name can take long to answer (or never): say so, and give up after a while.
    const net = full.startsWith("\\\\");
    const slow = window.setTimeout(() => onToast("info", `Looking for ${full}…`), 700);
    const listed = net
      ? Promise.race([
          fs.listDir(full),
          new Promise<never>((_, no) => window.setTimeout(() => no(new Error(`${full} did not answer (is the computer on, and is the name right?)`)), 12000)),
        ])
      : fs.listDir(full);
    void listed
      .finally(() => window.clearTimeout(slow))
      .then(() => go({ kind: "folder", path: full }))
      .catch((err) => {
        if (net && /did not answer/.test(String(err))) return onToast("err", "Can't open that place", friendly(err));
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
          .catch(() => void resolveTyped(full, go).then((ok) => ok || onToast("err", "Can't open that folder", friendly(err))));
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
    search: [() => { setSearchTick((n) => n + 1); window.setTimeout(() => searchRef.current?.focus(), 0); }, keysHere],
    refresh: [refresh, keysHere],
    "new-folder": [newFolder, keysHere],
    open: [() => (selectedEntries.length === 1 ? openEntry(selectedEntries[0]) : playTogether(selectedEntries)), () => onItems() && selectedEntries.length > 0],
    "open-default": [() => single && single.kind !== "folder" && openDefault(X.entryPath(single)), () => onItems() && !!single],
    "open-editor": [() => single && single.kind !== "folder" && props.onEdit?.(clipOf(X.entryPath(single))), () => onItems() && !!single && single.kind !== "folder" && !!props.onEdit],
    "copy-discord": [() => shareSel(), () => onItems() && selectedClips.length > 0],
    rename: [() => (selection.length === 1 ? startRename(selection[0]) : onToast("info", "Select one item to rename")), () => onItems() && selection.length > 0],
    delete: [() => recycle(selection), () => onItems() && selection.length > 0],
    "delete-permanent": [() => recycle(selection, true), () => onItems() && selection.length > 0],
    copy: [() => copySel(false), () => onItems() && selection.length > 0],
    cut: [() => copySel(true), () => onItems() && selection.length > 0],
    paste: [paste, () => onItems() && mine],
    "move-to": [() => setPicker({ mode: "move", paths: selection }), () => onItems() && selection.length > 0 && !selection.some((p) => X.systemPath(p, true))],
    "copy-to": [() => setPicker({ mode: "copy", paths: selection }), () => onItems() && selection.length > 0],
    "copy-path": [() => copyPath(selection.length ? selection : [currentDir]), onItems],
    "show-folder": [() => props.onReveal(selection[0] ?? currentDir), () => onItems() && native],
    undo: [doUndo, () => onItems() && canUndo],
    redo: [doRedo, () => onItems() && canRedo],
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
  // Beside the viewer, Left and Right belong to the viewer (seek); the list keeps Up, Down, Home, End, PageUp, PageDown.
  const sideLR = (k: string) => !!side && (k === "Left" || k === "Right");
  for (const k of NAV_KEYS) {
    acts[`focus-${k.toLowerCase()}`] = [() => moveTo(k, false), () => onItems() && !sideLR(k)];
    acts[`extend-${k.toLowerCase()}`] = [() => moveTo(k, true), () => onItems() && !sideLR(k)];
  }
  useShortcuts(
    "clips",
    CLIPS_KEYS.map((s) => ({ ...s, run: () => acts[s.id]?.[0](), when: () => !!acts[s.id]?.[1]() })),
  );
  const tip = (label: string, id: string) => withKeys(label, "clips", id);
  /** The key in effect for a Clips action (menus follow rebinding). */
  const ck = (id: string) => keyHint("clips", id);
  // These keys are shown on the menu rows the registry builds (lib/clipActions.ts keyFor); listed here so the mouse-path audit sees them.
  void [ck("open"), ck("open-default"), ck("open-editor"), ck("move-to"), ck("copy-to"), ck("copy-path"), ck("show-folder"), ck("properties")];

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
    // Beside the viewer the list keeps only its own keys: a key the viewer uses (J K L , . and its letters) is never type-ahead.
    if (side && VIEWER_PLAIN_KEYS.test(e.key)) return;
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
          : X.tilesInRect({ x0: 0, y0: rect.y0 + 8, x1: 1, y1: rect.y1 + 8 }, flat ? flat.length : entries.length, 1, 1, rowH, 0).flatMap((r) => (flat ? (flat[r] && "index" in flat[r] ? [(flat[r] as { index: number }).index] : []) : [r]))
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
  const closeMenu = () => {
    setMenu(null);
    rootRef.current?.focus({ preventScroll: true });
  };

  const isLinkRoot = (p: string) => externals.some((x) => X.samePath(x, p));
  /**
   * Files' way of doing each verb. The words, keys, order and the "why not" come
   * from the one registry (lib/clipActions.ts); nothing here names a verb.
   */
  const shared = sharedHandlers({ say: (tone, title, body) => onToast(tone, title, body), changed: onChanged });
  const clipOf = (p: string): ClipMetadata => {
    const e = find(p);
    return e?.kind === "clip" ? e.clip : ({ path: p, file_name: X.baseName(p), title: X.baseName(p) } as ClipMetadata);
  };
  const fileHandlers: ClipHandlers = {
    ...shared,
    open: (s) => {
      const e = find(s.paths[0]);
      if (e) openEntry(e);
    },
    "open-new-tab": (s) => {
      const e = find(s.paths[0]);
      if (e) openEntry(e, true);
    },
    "open-new-tab-front": (s) => {
      if (s.paths[0]) openInTab(s.paths[0], "front");
    },
    "open-new-window": (s) => {
      if (s.paths[0]) openInTab(s.paths[0], "window");
    },
    ...(side ? {} : { "play-together": (s: Subject) => playTogether(s.paths.map((p) => find(p)).filter((e): e is X.Entry => !!e)) }),
    ...(props.onEdit ? { "open-editor": (s: Subject) => props.onEdit?.(clipOf(s.paths[0])) } : {}),
    ...(props.onAddToEditor ? { "add-to-edit": (s: Subject) => props.onAddToEditor?.(s.paths) } : {}),
    ...(side
      ? {
          "play-here": (s: Subject) => side.onPlay(s.paths[0]),
          "play-next": (s: Subject) => side.onQueue(s.paths, "next"),
          "queue-add": (s: Subject) => side.onQueue(s.paths, "add"),
        }
      : {}),
    copy: () => copySel(false),
    "copy-discord": (s) => (s.paths.length === 1 && s.library[0] ? props.onShare(clipOf(s.paths[0])) : props.onCopyForDiscord(s.paths)),
    ...(props.onStarSelected ? { star: (s: Subject) => props.onStarSelected?.(!s.starred, s.paths) } : {}),
    ...(props.onTagSelected
      ? {
          tag: () => ((tagDropped.current = false), setTagAsk("add")),
          untag: () => ((tagDropped.current = false), setTagAsk("remove")),
        }
      : {}),
    ...shareVerbHandlers((p) => { const e = find(p); return e?.kind === "clip" ? e.clip : undefined; }),
    ...(props.onCopyAsOne ? { "copy-one": (s: Subject) => props.onCopyAsOne?.(s.paths) } : {}),
    ...(props.onJoinSelected ? { join: (s: Subject) => props.onJoinSelected?.(s.paths) } : {}),
    repair: (s) => repair(s.paths),
    cut: () => copySel(true),
    rename: (s) => startRename(s.paths[0]),
    "move-to": (s) => setPicker({ mode: "move", paths: s.paths }),
    "copy-to": (s) => setPicker({ mode: "copy", paths: s.paths }),
    "pin-folder": (s) => togglePin(s.paths[0]),
    "show-folder": (s) => props.onReveal(s.paths[0]),
    "remove-link": (s) => void unlink(s.paths[0]),
    delete: (s, ev) => recycle(s.paths, !!ev?.shiftKey),
    properties: (s) => properties(s.paths[0]),
  };
  const surface: Surface = side ? "files-side" : "files";
  /** What the clip actions act on: the picked items (or the folder you are in). */
  const filesSubject = (paths: string[], more: { starred?: boolean; busy?: Subject["busy"] } = {}): Subject =>
    subjectOf(paths, {
      folder: (p) => find(p)?.kind === "folder" || X.samePath(p, currentDir),
      library: (p) => find(p)?.kind === "clip",
      native,
      shift: shiftDown,
      starred: more.starred ?? (paths.length > 0 && paths.every((p) => { const e = find(p); return e?.kind === "clip" && e.clip.favorite; })),
      busy: more.busy,
    });
  /** One registry verb as a menu row, for the folder you are in. */
  const dirRows = (...ids: ClipActionId[]): MenuItem[] => ids.flatMap((id) => clipRow(id, surface, filesSubject([currentDir], { starred: isPinned(currentDir, pins) }), fileHandlers) ?? []);
  const menuItems = (): CtxItem[] => {
    const t = menu?.target ?? null;
    if (!t) {
      const folder = loc.kind === "folder";
      const view: MenuItem[] = [
        { label: "Large pictures view", check: prefs.view === "grid", run: () => setPrefs((p) => ({ ...p, view: "grid" })) },
        { label: "Details list view", check: prefs.view === "details", run: () => setPrefs((p) => ({ ...p, view: "details" })) },
        "-",
        { label: "Preview pane", key: ck("preview"), check: prefs.preview, run: () => setPrefs((p) => ({ ...p, preview: !p.preview })) },
        { label: "Play videos on hover", check: prefs.hoverPlay, run: () => setPrefs((p) => ({ ...p, hoverPlay: !p.hoverPlay })) },
      ];
      const here: MenuItem[] = [...(folder ? [...dirRows("pin-folder"), ...(isLinkRoot(loc.path) ? dirRows("remove-link") : [])] : []), ...dirRows("show-folder", "copy-path"), ...(native ? dirRows("properties") : [])];
      return [
        { label: "New folder", key: ck("new-folder"), run: newFolder, off: !folder },
        { label: cutPaths.length ? "Paste (move here)" : "Paste", key: ck("paste"), run: paste, off: !folder },
        { label: "Select all", key: ck("select-all"), run: () => onSelection(order, order[0] ?? null), off: !order.length },
        { label: "Refresh", key: ck("refresh"), run: refresh },
        "-",
        { label: "View", sub: view },
        { label: "This folder", sub: here },
        {
          label: "Undo and history",
          sub: [
            { label: undoLabel ? `Undo ${undoLabel.toLowerCase()}` : "Undo", key: ck("undo"), run: doUndo, off: !canUndo },
            { label: redoLabel ? `Redo ${redoLabel.toLowerCase()}` : "Redo", key: ck("redo"), run: doRedo, off: !canRedo },
            { label: "History tree…", key: keyHint(APP_SCOPE, "history-panel"), run: () => historyPanel.open("tab", FILES_SCOPE) },
          ],
        },
        {
          label: "Tools",
          sub: [
            { label: "Add a folder…", run: () => void pickAndLink(), off: !props.onLinkFolders },
            { label: "Repair a video…", run: () => void pickAndRepair(), off: !native },
          ],
        },
      ];
    }
    const path = X.entryPath(t);
    const isRoot = roots.some((r) => X.samePath(r, path));
    const linkRoot = isRoot && isLinkRoot(path);
    const queued = selected.has(path) ? selection : [path];
    const videos = queued.filter((p) => fileKind(X.baseName(p)) === "video");
    // Same rule as before: a row is off, with its reason, when the thing cannot be done to this pick.
    const busy: Subject["busy"] = {
      ...(isRoot ? { cut: "An added folder can't be moved: remove it from Clips instead", "move-to": "An added folder can't be moved: remove it from Clips instead" } : {}),
      ...(videos.length && videos.every((p) => repairOf(p) !== undefined) ? { repair: "Already being repaired" } : {}),
      ...(queued.length === 1 ? { compare: "Select a second clip (Ctrl+click) to compare" } : {}),
    };
    const s = filesSubject(queued, { starred: t.kind === "folder" ? isPinned(path, pins) : undefined, busy });
    // The side list's "Show here" stands in for Open on a playable file (a folder still opens as a folder).
    const skip: ClipActionId[] = [
      ...(side && t.kind !== "folder" && s.kinds.every((k) => k === "video" || k === "picture" || k === "sound") ? (["open"] as ClipActionId[]) : []),
      ...(linkRoot ? (["delete"] as ClipActionId[]) : (["remove-link"] as ClipActionId[])),
      ...(queued.length < 2 ? (["join", "copy-one"] as ClipActionId[]) : []),
    ];
    return buildClipMenuTree(surface, s, fileHandlers, skip);
  };

  // ------------------------------------------------------------ render
  const crumbs = X.breadcrumb(loc, saveDir, externals);
  const colDefs = side ? COLS_SIDE : COLS_MAIN;
  // While searching, hits say which folder they are in (the Folder column shows by itself).
  const dcols = visibleColumns(colDefs, q && !side ? { ...lp.cols, shown: [...lp.cols.shown, "folder"] } : lp.cols)
    .filter((c) => !stacked || c.def.id === "name" || c.def.id === "length")
    .map((c) => (liveW && liveW.id === c.def.id ? { ...c, width: liveW.w, set: true } : c));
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

  /** The names already used beside `path` (a rename must not take one: card T20). */
  const sameFolderNames = (path: string) => {
    const dir = X.parentOf(path);
    return entries.filter((o) => X.samePath(X.parentOf(X.entryPath(o)), dir)).map((o) => X.baseName(X.entryPath(o)));
  };

  const nameEl = (e: X.Entry, path: string) => {
    if (renaming && X.samePath(renaming.path, path)) {
      const full = renaming.draft ?? X.baseName(path);
      const stem = splitExt(full, e.kind === "folder")[0].length;
      return (
        <NameBox
          value={full}
          stem={stem}
          label="New name"
          rules={{ taken: sameFolderNames(path), current: X.baseName(path) }}
          onCommit={(v) => commitRename(path, v)}
          onEnd={() => setRenaming(null)}
          returnTo={() => rootRef.current}
          className="w-full rounded border border-accent bg-app px-1 text-[11px] text-ink outline-none"
        />
      );
    }
    const name = e.kind === "clip" ? X.displayName(e.clip) : e.name;
    const shown = !lp.extensions && e.kind === "file" ? splitExt(e.name)[0] : name;
    return <NameCell text={shown} mode={lp.names} marks={q ? pq : null} active={(!!hot && X.samePath(hot, path)) || (!!focus && X.samePath(focus, path) && document.activeElement === rootRef.current)} title={shownPath(displayPath(path))} />;
  };

  // Backspace on the empty box steps up to the parent folder once (Search Music), then widens to all clips and this PC.
  const climbed = useRef(0);
  useEffect(() => {
    if (q) climbed.current = 0;
  }, [q]);
  const parentOfHere = loc.kind === "folder" ? X.parentOf(loc.path) : "";
  const parentStep =
    loc.kind === "folder" && !side && climbed.current < 1 && parentOfHere && !X.samePath(loc.path, parentOfHere) && !/^[A-Za-z]:\?$/.test(loc.path)
      ? {
          name: X.baseName(parentOfHere) || parentOfHere,
          go: () => {
            climbed.current += 1;
            navigate({ kind: "folder", path: parentOfHere });
          },
        }
      : null;
  /** In a search: where a hit is, as a path under the searched folder ("Projects\Notes · "); nothing when it is right here. */
  const whereTag = (path: string) => {
    const parent = X.parentOf(path);
    const base = loc.kind === "folder" && eff !== "pc" && eff !== "library" ? loc.path : saveDir;
    if (X.samePath(parent, base)) return "";
    const rel = X.isInside(parent, base) ? parent.slice(base.replace(/[\\/]+$/, "").length + 1) : shownPath(displayPath(parent));
    return rel ? rel + " · " : "";
  };
  /** A search hit's folder: there, with the hit selected (Explorer's "Open file location"). */
  const goToHit = (path: string) => {
    pendingSelect.current = path;
    setQuery("");
    navigate({ kind: "folder", path: X.parentOf(path) });
  };

  const picture = (e: X.Entry, small = false) => {
    const path = X.entryPath(e);
    if (e.kind === "folder")
      return (
        <>
          <Thumb path={e.latest?.path ?? null} have={e.latest?.thumbnail} className={e.latest ? "opacity-60" : "opacity-0"} />
          {!small && e.latest && <div className="absolute inset-0 bg-gradient-to-t from-black/60 to-transparent" />}
          {!small && !e.latest && <FolderIcon className="absolute left-1/2 top-1/2 h-14 w-14 -translate-x-1/2 -translate-y-[55%] text-amber-400/90" />}
        </>
      );
    if (e.kind === "clip") return e.clip.writing ? <SavingBadge clip={e.clip} small={small} /> : <Thumb path={path} have={e.clip.thumbnail} />;
    if (isShowablePicture(e.name)) return <FileThumb path={path} small={small} />;
    if (fileKind(e.name) === "video") return <Thumb path={path} />;
    return <FileThumb path={path} icon small={small} />;
  };

  const entryView = (e: X.Entry, i: number, row?: number) => {
    const path = X.entryPath(e);
    const sel = selected.has(path);
    const focused = !!focus && X.samePath(focus, path);
    const isCut = cutPaths.some((p) => X.samePath(p, path));
    const isRenaming = !!renaming && X.samePath(renaming.path, path);
    const isFresh = e.kind === "clip" && fresh.has(keyOf(path));
    const common = {
      "data-entry": path,
      // Every row is a named control (a screen reader, the driver and the guards read its name).
      "aria-label": e.kind === "folder" ? `${X.baseName(path)}, folder` : X.baseName(path),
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
        if (ev.button === 1 && (e.kind === "clip" || (side && e.kind !== "folder") || (!side && (e.kind === "folder" || VIEWABLE.test(e.name) || isDocRoute(e.name))))) ev.preventDefault();
      },
      onAuxClick: (ev: React.MouseEvent) => {
        if (ev.button !== 1 || isRenaming) return;
        // The side list: middle-click adds to the playlist (a folder: everything in it).
        if (side && (e.kind === "folder" || e.kind === "clip" || LISTED.test(e.name))) {
          ev.preventDefault();
          side.onQueue(sel ? selection : [path], "add");
        } else if (e.kind === "clip" || (!side && (e.kind === "folder" || VIEWABLE.test(e.name) || isDocRoute(e.name)))) {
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
          style={{ position: "absolute", top: (row ?? first * perRow + i) * rowH, left: 0, right: 0, minWidth: tableW, height: rowH, gridTemplateColumns: template, columnGap: COL_GAP }}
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
                        {c.duration_seconds > 0 && <ShareTile clip={c} />}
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
              case "folder":
                // A search hit's folder: click to go there with it selected.
                return q ? (
                  <button
                    key="folder"
                    type="button"
                    title={`Show in folder: ${shownPath(displayPath(X.parentOf(path)))}`}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      goToHit(path);
                    }}
                    onDoubleClick={(ev) => ev.stopPropagation()}
                    className="min-w-0 truncate rounded px-1 text-left text-ink-3 hover:bg-surface-4 hover:text-accent-fg hover:underline"
                    style={{ direction: "rtl" }}
                  >
                    {/* A long path keeps its end (the folder the file is in). */}
                    <bdi dir="ltr">{col.text?.(e)}</bdi>
                  </button>
                ) : (
                  <span key="folder" className="truncate text-ink-3" style={{ direction: "rtl", textAlign: "left" }}>
                    <bdi dir="ltr">{col.text?.(e)}</bdi>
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
              {e.latest && <FolderIcon className="absolute left-2 top-2 h-6 w-6 text-amber-400 drop-shadow" />}
              {(e.count > 0 || e.latest) && (
                <span className="absolute bottom-1.5 left-2 font-mono text-[10px] text-white/90">
                  {e.count ? `${plural(e.count, "clip")} · ${formatBytes(e.bytes)}` : "Folder"}
                </span>
              )}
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
                {e.clip.duration_seconds > 0 && <ShareTile clip={e.clip} />}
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
          <span className="flex min-w-0 text-[10px] text-ink-3">
            {q && whereTag(path) && (
              // Where it is matters most in a search: the path keeps its END (the nearest folders) and gives way last.
              <>
                <span className="max-w-full shrink-0 truncate" style={{ direction: "rtl", textAlign: "left" }} title={whereTag(path).replace(/ · $/, "")}>
                  <bdi dir="ltr">{whereTag(path).replace(/ · $/, "")}</bdi>
                </span>
                <span className="shrink-0 px-1" aria-hidden="true">
                  ·
                </span>
              </>
            )}
            <span className="min-w-0 flex-1 truncate">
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
          </span>
        </div>
      </div>
    );
  };

  const shown = single ?? (focus ? find(focus) : undefined) ?? null;
  const emptyText = props.loading
    ? "Reading your clips…"
    : q
      ? searching
        ? runningText(eff === "pc" && pcHits.live ? "your folders, then every drive" : qPlace.replace(/^(in|on) /, ""), (eff === "pc" ? pcHits.prog : diskHits.prog) ?? NO_PROGRESS, 0)
        : X.queryEmpty(pq)
          ? "Type a name to find"
          : eff === "pc" && !pcWorth
            ? "Type 2 or more letters to search this PC"
          : !native && (eff === "pc" || eff === "library" || eff === "below")
            ? `Nothing found in your clips (${X.SCOPE_LABEL[eff]} on disk needs the Lastshot app)`
          : stopped === q
            ? `Stopped after ${(((eff === "pc" ? pcHits.prog : diskHits.prog) ?? NO_PROGRESS).scanned).toLocaleString("en-US")} files, nothing matched ${qSentence} yet`
            : `Nothing matches ${qSentence} ${qPlace}`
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
      ? [
          ...(searching ? [{ label: "Stop", run: () => setStopped(q), testid: "empty-search-stop" }] : []),
          { label: "Clear search", run: () => setQuery(""), testid: "empty-clear-search" },
          // Wider scopes, one click each (the ones that would look further).
          ...(eff === "here" && loc.kind === "folder" ? [{ label: "Search subfolders too", run: () => setScope("below") }] : []),
          ...(loc.kind === "folder" && !X.samePath(loc.path, X.parentOf(loc.path)) && X.parentOf(loc.path) && !/^[A-Za-z]:\?$/.test(loc.path) && (eff === "here" || eff === "below") ? [{ label: `Search ${X.baseName(X.parentOf(loc.path)) || X.parentOf(loc.path)}`, run: () => { const to = X.parentOf(loc.path); keepQuery.current = true; navigate({ kind: "folder", path: to }); }, testid: "empty-search-parent" }] : []),
          ...(stopped === q && q ? [{ label: "Search again", run: () => setStopped(""), testid: "empty-search-again" }] : []),
          ...(loc.kind === "folder" && eff !== "pc" && eff !== "library" && /^[A-Za-z]:/.test(loc.path) && X.parentOf(loc.path).length > 3 && X.parentOf(loc.path) !== loc.path && (drives?.length ?? 0) > 1 ? [{ label: `Search drive ${loc.path.slice(0, 2).toUpperCase()}`, run: () => { keepQuery.current = true; navigate({ kind: "folder", path: loc.path.slice(0, 2) + "\\" }); }, testid: "empty-search-drive" }] : []),
          ...(eff !== "library" && eff !== "pc" ? [{ label: "Search all clips", run: () => setScope("library") }] : []),
          ...(eff !== "pc" ? [{ label: "Search this PC", run: () => setScope("pc"), testid: "empty-search-pc" }] : []),
        ]
      : loc.kind === "recent" || loc.kind === "starred" || loc.kind === "tag"
        ? [showAll]
        : prefs.kind !== "all" && loc.kind !== "pc"
          ? [{ label: "Show all files", run: () => setPrefs((p) => ({ ...p, kind: "all" })), testid: "empty-all-kinds" }]
          : [];
  const goneSide = !!side && !!shownErr && ["missing", "drive-gone"].includes(explainError(shownErr, { path: folderPath ?? undefined }).kind ?? "");
  /** Open another folder: the system's folder picker, then this list goes there. */
  const pickFolderHere = async () => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const dir = await open({ directory: true, multiple: false, title: "Open another folder" });
      if (typeof dir === "string" && dir) navigate({ kind: "folder", path: dir });
    } catch (err) {
      onToast("err", "Could not open the folder picker", friendly(err));
    }
  };
  const errIsLink =!!shownErr && !!folderPath && externals.some((x) => X.samePath(x, folderPath) || X.isInside(folderPath, x));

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
  const setSort = (col: X.SortCol, desc?: boolean) => {
    const next = { col, desc: desc ?? (sort.col === col ? sort.desc : col === "date" || col === "size" || col === "length") };
    // While searching, a sort is for these results only ("Best match" puts it back).
    if (q) return setSearchSort(col === ("relevance" as X.SortCol) ? null : next);
    if (loc.kind === "folder") {
      const k = X.normPath(loc.path);
      setSortMap((m) => {
        const n = { ...m };
        delete n[k];
        n[k] = next;
        X.writeSortMap(n);
        return n;
      });
    } else setPrefs((p) => ({ ...p, sort: next }));
  };
  const picSize = (n: number) => setPrefs((p) => ({ ...p, view: "grid", size: n }));
  const KIND_LABEL: Record<X.KindFilter, string> = {
    all: "All files",
    videos: "All videos",
    clips: "Clips (instant replay)",
    recordings: "Recordings",
    edits: "Edits",
    pictures: "Pictures",
    other: "Other files",
  };
  const previewRows = (ids: ClipActionId[]): Row[] => ids.flatMap((id) => clipRow(id, surface, filesSubject(selection.length > 1 || !shown ? selection : [X.entryPath(shown)], { busy: canChange ? undefined : { delete: "Windows' own folders can't be changed here" } }), fileHandlers) ?? []);
  const selRows = (...ids: ClipActionId[]): DropItem[] => ids.flatMap((id) => clipRow(id, surface, filesSubject(selection, { busy: canChange ? undefined : { "move-to": "Windows' own folders can't be changed here" } }), fileHandlers) ?? []);
  const cmdItems = (id: string): DropItem[] => {
    switch (id) {
      case "sort":
        return [
          ...(q ? [{ label: "Best match", check: !searchSort, run: () => setSearchSort(null) }] : []),
          ...COLS.map((c) => ({ label: c.label, check: sort.col === c.col, run: () => setSort(c.col) })),
          "-",
          { label: "Ascending", check: !sort.desc, run: () => setSort(sort.col, false) },
          { label: "Descending", check: sort.desc, run: () => setSort(sort.col, true) },
        ];
      case "view":
        return [
          { label: "Extra large pictures", check: prefs.view === "grid" && prefs.size >= 310, run: () => picSize(360) },
          { label: "Large pictures", check: prefs.view === "grid" && prefs.size >= 230 && prefs.size < 310, run: () => picSize(260) },
          { label: "Medium pictures", check: prefs.view === "grid" && prefs.size >= 170 && prefs.size < 230, run: () => picSize(200) },
          { label: "Small pictures", check: prefs.view === "grid" && prefs.size < 170, run: () => picSize(140) },
          { label: "Details", key: ck("view-details"), check: prefs.view === "details", run: () => setPrefs((p) => ({ ...p, view: "details" })) },
          "-",
          ...(["none", "type", "date", "folder", "game"] as const).map((g) => ({ label: g === "none" ? "Group by: none" : `Group by ${g}`, check: group === g, run: () => setGroup(g) })),
          "-",
          { label: "Navigation pane", check: showNav, run: toggleNav },
          { label: "Preview pane", key: ck("preview"), check: prefs.preview, run: () => setPrefs((p) => ({ ...p, preview: !p.preview })) },
          { label: "Play videos on hover", check: prefs.hoverPlay, run: () => setPrefs((p) => ({ ...p, hoverPlay: !p.hoverPlay })) },
          { label: "Hidden files", check: prefs.showHidden, run: () => setPrefs((p) => ({ ...p, showHidden: !p.showHidden })) },
        ];
      case "chip-game": {
        const gs = gamesOf(clips);
        return gs.length ? gs.map((g) => ({ label: `${g.game}  (${g.count})`, check: chips.game === g.game, run: () => setChips({ ...chips, game: chips.game === g.game ? null : g.game }) })) : [{ label: "No games yet", off: true, run: () => undefined }];
      }
      case "chip-tag": {
        const ts = tagsOf(clips);
        return ts.length ? ts.map((t) => ({ label: `#${t.tag}  (${t.count})`, check: chips.tag === t.tag, run: () => setChips({ ...chips, tag: chips.tag === t.tag ? null : t.tag }) })) : [{ label: "No tags yet", off: true, run: () => undefined }];
      }
      case "chip-date":
        return DATE_CHIPS.map((d) => ({ label: d.label, check: chips.date === d.v, run: () => setChips({ ...chips, date: d.v }) }));
      case "chip-length":
        return LENGTH_CHIPS.map((d) => ({ label: d.label, check: chips.length === d.v, run: () => setChips({ ...chips, length: d.v }) }));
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
          { label: "File extensions", check: lp.extensions, run: () => {
            modulePrefs.setList(listKind, { extensions: !lp.extensions });
            // The viewer's two lists (Folder and Playlist tab) show a name the same way.
            if (listKind === "browse") modulePrefs.setList("queue", { extensions: !lp.extensions });
          } },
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
          ...selRows("star", "tag", "untag", "join"),
          "-",
          ...selRows("move-to", "copy-to", "copy-path"),
          "-",
          { label: "Add a folder…", run: () => void pickAndLink(), off: !props.onLinkFolders },
          { label: "Repair a video…", run: () => void pickAndRepair(), off: !native },
          ...(hasSel ? selRows("show-folder") : dirRows("show-folder")),
          { label: "Clips statistics", run: () => setShowStats(true) },
          ...(native ? (hasSel ? selRows("properties") : dirRows("properties")) : []),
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
      <div className={cn("flex items-center gap-1", props.addressHost ? "h-full w-full" : side ? "flex-wrap px-1.5 pb-1 pt-1.5 [&>[data-testid=explorer-address]]:min-w-[150px]" : "px-2 pb-1 pt-2")} data-testid="explorer-address-row">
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
        <button type="button" className={cn(iconBtn, side && "hidden")} title={tip("Refresh", "refresh")} aria-label="Refresh" onClick={refresh}>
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
          onNewTab={side ? undefined : openPlaceTab}
          onCopy={(t) => void navigator.clipboard?.writeText(t).then(() => onToast("ok", "Path copied", t)).catch((err) => onToast("err", "Could not copy the path", friendly(err)))}
          onReveal={native ? (p) => void lastshot.revealClip(p).catch((err) => onToast("err", "Could not open File Explorer", friendly(err))) : undefined}
          dropProps={dropProps}
          dropOn={dropOn}
          onFocusList={() => rootRef.current?.focus({ preventScroll: true })}
          find={native && !side ? findForAddress : undefined}
          onOpenHit={openHit}
          onSearchFor={searchFor}
          searchPlace={loc.kind === "folder" ? `${placeLabel} and below` : "all clips"}
          search={q && !side ? { text: qSentence, scope: X.SCOPE_LABEL[eff], onClear: () => setQuery("") } : null}
        />
        <ExplorerSearch
          query={query}
          onQuery={setQuery}
          scope={eff}
          onScope={setScope}
          inFolder={loc.kind === "folder"}
          parent={parentStep}
          placeLabel={placeLabel}
          searching={searching}
          onStop={() => setStopped(q)}
          side={!!side}
          compact={compactSearch}
          focusTick={searchTick}
          inputRef={searchRef}
          onEnter={() => {
            rootRef.current?.focus({ preventScroll: true });
            if (order[0]) select(order[0], { ctrlKey: false, shiftKey: false });
          }}
          onNewTab={
            side
              ? undefined
              : () => {
                  // The results as a page of their own, in a new tab (this tab stays as it is).
                  X.setPendingSearch(q, scope, loc);
                  window.dispatchEvent(new CustomEvent("lastshot:search-tab", { detail: { loc } }));
                }
          }
          onFocusList={() => rootRef.current?.focus({ preventScroll: true })}
          games={gamesOf(clips).map((g) => g.game)}
          index={index}
          tip={tip("Search names: words in any order, \"a phrase\", -not, *.mp4, kind:video, date:7d, size:>100mb, game:x. Enter: first result, Ctrl+Enter: a new tab", "search")}
        />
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
      // The viewer's side list keeps the focus a click gave it (keyFocus KEEPS): without this the first arrow
      // released the root to BODY and the viewer turned it into volume; the side list needs focus inside it (keysHere).
      data-key-keep={side ? "" : undefined}
      aria-label={placeLabel || "Clips"}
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
          aria-label="Copy for Discord"
          title={!selectedClips.length ? "Select a clip to copy for Discord" : tip(selectedClips.length > 1 ? "Copy for Discord: these clips, ready to paste" : "Copy for Discord: ready to paste (made smaller first only if it is too big)", "copy-discord")}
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
          {!side && <span className="text-ink-4">{COLS.find((c) => c.col === sort.col) ? `${COLS.find((c) => c.col === sort.col)?.label} ${sort.desc ? "↓" : "↑"}` : "Best match"}</span>}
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
        <button type="button" className={cn(cmdBtn, side && "hidden")} onClick={doUndo} disabled={!canUndo} title={undoLabel ? tip(`Undo ${undoLabel.toLowerCase()}`, "undo") : "Nothing to undo"}>
          <Ic name="undo" />
          {lab("Undo")}
        </button>
        <button type="button" className={cn(cmdBtn, side && "hidden")} onClick={doRedo} disabled={!canRedo} title={redoLabel ? tip(`Redo ${redoLabel.toLowerCase()}`, "redo") : "Nothing to redo"}>
          <Ic name="redo" />
        </button>
        <button type="button" className={cn(iconBtn, side && "hidden")} aria-label="History tree" title={`History tree: every step, every branch (${keyHint(APP_SCOPE, "history-panel")})`} onClick={() => historyPanel.open("tab", FILES_SCOPE)} data-testid="files-history">
          <Ic name="history" />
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

      {/* The bulk bar: what a multi-selection can do, in one place (the same verbs and words as the menus). */}
      {!side && selection.length >= 2 && (() => {
        const ids: ClipActionId[] = ["copy-discord", "copy-one", "compare", "join", "star", "tag", "move-to", "copy-to", "delete"];
        const rows = ids.flatMap((id) => clipRow(id, surface, filesSubject(selection, { busy: canChange ? undefined : { delete: "Windows' own folders can't be changed here", "move-to": "Windows' own folders can't be changed here" } }), fileHandlers) ?? []);
        const secs = selectedClips.reduce((n, c) => n + (c.duration_seconds || 0), 0);
        const bytes = selectedEntries.reduce((n, e) => n + (e.kind === "clip" ? e.clip.size_bytes : e.kind === "file" ? e.size : 0), 0);
        return (
          <div className="flex flex-wrap items-center gap-1 border-b border-line bg-accent/5 px-2 py-1" role="toolbar" aria-label="Selected items" data-testid="bulk-bar">
            <span className="mr-1 text-[11px] font-medium text-ink" data-testid="bulk-count">{selection.length} selected</span>
            <span className="mr-2 text-[11px] text-ink-3">{[secs > 0 ? formatDuration(secs) : "", formatBytes(bytes)].filter(Boolean).join(" · ")}</span>
            {rows.map((r) => (
              <button key={r.id} type="button" disabled={r.off} title={r.title} onClick={(e) => r.run({ shiftKey: e.shiftKey })} className={cn("flex h-6 items-center gap-1 rounded-md border border-line px-2 text-[11px] hover:bg-surface-3 disabled:opacity-40", r.danger ? "text-danger" : "text-ink-2 hover:text-ink")} data-testid={`bulk-${r.id}`}>
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={CLIP_ICONS[r.icon]} /></svg>
                {r.label}
              </button>
            ))}
            <button type="button" className="ml-auto text-[11px] text-ink-3 hover:text-ink" onClick={() => onSelection([], null)} title="Select nothing" data-testid="bulk-clear">Clear selection</button>
          </div>
        );
      })()}

      {/* Filter chips: the quick way to narrow the library (Medal-style); they AND together. */}
      {!side && (
        <div className="flex flex-wrap items-center gap-1 border-b border-line px-2 py-1" role="toolbar" aria-label="Filter chips" data-testid="filter-chips">
          {(() => {
            const chip = (on: boolean) => cn("flex h-6 items-center gap-1 rounded-full border px-2.5 text-[11px] transition-colors", on ? "border-accent bg-accent/15 text-accent-fg" : "border-line text-ink-3 hover:border-ink-4 hover:text-ink");
            const dlabel = DATE_CHIPS.find((d) => d.v === chips.date)?.label ?? "Date";
            const llabel = LENGTH_CHIPS.find((d) => d.v === chips.length)?.label ?? "Length";
            return (
              <>
                <button type="button" className={chip(chips.starred)} aria-pressed={chips.starred} onClick={() => setChips({ ...chips, starred: !chips.starred })} title="Only starred clips" data-testid="chip-starred">★ Starred</button>
                {sharingLogOn() && <button type="button" className={chip(chips.unshared)} aria-pressed={chips.unshared} onClick={() => setChips({ ...chips, unshared: !chips.unshared })} title="Clips you have not copied, shared, dragged out or exported yet (a private note on this PC; Settings turns it off)" data-testid="chip-unshared">Not shared yet</button>}
                <button type="button" className={chip(chips.game !== null)} aria-haspopup="menu" onMouseDown={noMouseDown} onClick={(e) => openCmd(e, "chip-game")} title="Only one game's clips" data-testid="chip-game">{chips.game ?? "Game"} ▾</button>
                <button type="button" className={chip(chips.date !== "any")} aria-haspopup="menu" onMouseDown={noMouseDown} onClick={(e) => openCmd(e, "chip-date")} title="Only clips from a time" data-testid="chip-date">{chips.date === "any" ? "Date" : dlabel} ▾</button>
                <button type="button" className={chip(chips.length !== "any")} aria-haspopup="menu" onMouseDown={noMouseDown} onClick={(e) => openCmd(e, "chip-length")} title="Only short or long clips" data-testid="chip-length">{chips.length === "any" ? "Length" : llabel} ▾</button>
                <button type="button" className={chip(chips.tag !== null)} aria-haspopup="menu" onMouseDown={noMouseDown} onClick={(e) => openCmd(e, "chip-tag")} title="Only clips with a tag" data-testid="chip-tag">{chips.tag ? `#${chips.tag}` : "Tag"} ▾</button>
                {chipsOn(chips) && (
                  <button type="button" className="ml-1 text-[11px] text-ink-3 underline-offset-2 hover:text-ink hover:underline" onClick={() => setChips(NO_CHIPS)} title={`Showing only: ${chipsText(chips)}`} data-testid="chip-clear">Clear filters</button>
                )}
              </>
            );
          })()}
        </div>
      )}

      {tagAsk && (
        <div className="flex flex-wrap items-center gap-2 border-b border-line bg-accent/5 px-3 py-1.5 text-[12px] text-ink" role="group" aria-label="Tag the selection">
          <span>
            {tagAsk === "add" ? "Add a tag to" : "Remove a tag from"} {plural(selectedClips.length, "clip")}:
          </span>
          <NameBox
            value=""
            rules={{ free: true, max: 40 }}
            list="explorer-tags"
            placeholder="tag"
            label="Tag"
            onCommit={(v) => {
              const t = v.replace(/^#/, "");
              if (t && !tagDropped.current) props.onTagSelected?.(t, tagAsk === "add", selectedClips.map((c) => c.path));
            }}
            onEnd={() => setTagAsk(null)}
            returnTo={() => rootRef.current}
            className="w-40 rounded border border-line bg-surface px-2 py-0.5 text-[12px] text-ink outline-none focus:border-accent"
          />
          <datalist id="explorer-tags">
            {tagList.map((t) => (
              <option key={t.tag} value={t.tag} />
            ))}
          </datalist>
          <button type="button" className="rounded bg-accent px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-accent-hover">
            {tagAsk === "add" ? "Add" : "Remove"}
          </button>
          <button type="button" className="rounded border border-line px-2 py-0.5 text-[11px] text-ink-3 hover:text-ink" onMouseDown={() => (tagDropped.current = true)} onClick={() => setTagAsk(null)}>
            Cancel
          </button>
        </div>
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
          {prefs.view === "details" && stacked && (
            // A narrow list shows the date and size under each name, so the sort buttons are one short row: every one still sorts, again reverses.
            <div className="flex h-7 shrink-0 items-center gap-0.5 border-b border-line bg-surface px-2 text-[11px] text-ink-3" role="row" data-testid="fv-header" onContextMenu={(e) => { e.preventDefault(); setCmdMenu({ id: "colmenu", x: e.clientX, y: e.clientY }); }}>
              <span className="mr-1 text-ink-4">Sort</span>
              {(["name", "date", "size", "length"] as const).map((col) => {
                const on = sort.col === col;
                return (
                  <button
                    key={col}
                    type="button"
                    role="columnheader"
                    data-col={col}
                    aria-sort={on ? (sort.desc ? "descending" : "ascending") : "none"}
                    title={`Sort by ${col} (again: the other way round)`}
                    onClick={() => setSort(col as X.SortCol, on ? !sort.desc : undefined)}
                    className={cn("flex h-6 items-center gap-1 rounded-md px-2 capitalize outline-none hover:bg-surface-2 hover:text-ink focus-visible:ring-1 focus-visible:ring-accent", on && "bg-surface-2 text-ink")}
                  >
                    {col}
                    {on && (
                      <svg viewBox="0 0 10 10" className="h-2.5 w-2.5 shrink-0 fill-current" aria-hidden="true">
                        {sort.desc ? <path d="M1.5 3.5h7L5 7.5z" /> : <path d="M1.5 6.5h7L5 2.5z" />}
                      </svg>
                    )}
                  </button>
                );
              })}
            </div>
          )}
          {prefs.view === "details" && !stacked && (
            <div ref={headRef} className="shrink-0 overflow-hidden" style={prefs.preview ? { marginRight: 280 } : undefined}>
              <ListHeader
                cols={dcols}
                template={template}
                minWidth={tableW}
                gap={COL_GAP}
                pad={ROW_PAD}
                sort={sort}
                onSort={(col) => setSort(col as X.SortCol, sort.col === col ? !sort.desc : undefined)}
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

          {eff === "pc" && native && !!q && !!pro.pcIndex && index && ((!index.on && !offerGone) || (index.on && (index.state === "building" || index.state === "loading"))) && (
            <div className="flex shrink-0 items-center gap-3 border-b border-line bg-accent/10 px-3 py-2 text-[12px] text-ink" data-testid="pc-index-offer" role="status">
              {index.on ? (
                <span>
                  {index.paused ? "Indexing paused while a game is in front" : `Indexing this PC… ${index.scanned.toLocaleString()} names so far`}
                  <span className="text-ink-3"> · searching live meanwhile · Settings › Viewer and files turns it off</span>
                </span>
              ) : (
                <>
                  <span className="min-w-0 flex-1">
                    Make This PC search instant. Keeps a list of file and folder names (about {Math.max(8, index.estimateMb)} MB), built in the background and paused while a game is in front.
                  </span>
                  <button type="button" className="shrink-0 rounded-md bg-accent px-3 py-1 text-[12px] font-medium text-white hover:brightness-110" onClick={turnIndexOn} data-testid="pc-index-on">
                    Turn on
                  </button>
                  <CloseX onClick={() => setOfferGone(true)} className="h-6 w-6" testid="pc-index-offer-x" />
                </>
              )}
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
              aria-label={placeLabel || "Clips"}
              className={cn("relative min-h-[80px] min-w-0 flex-1 overflow-y-auto", prefs.view === "details" ? "overflow-x-auto" : "overflow-x-hidden", dropOn === currentDir && "ring-1 ring-inset ring-accent")}
            >
              <div style={{ height: rows * pitch + 16, position: "relative", minWidth: prefs.view === "details" ? tableW : undefined }}>{visibleRows
                  ? visibleRows.map((r, j) =>
                      "index" in r ? (
                        entryView(entries[r.index], 0, first + j)
                      ) : (
                        <div
                          key={`group:${first + j}`}
                          role="presentation"
                          data-testid="group-header"
                          style={{ position: "absolute", top: (first + j) * rowH, left: 0, right: 0, minWidth: tableW, height: rowH }}
                          className="flex items-end gap-2 border-b border-line/60 px-3 pb-1 text-[12px] font-semibold text-ink"
                        >
                          <span className="truncate">{r.header}</span>
                          <span className="font-normal text-ink-3">{r.count}</span>
                        </div>
                      ),
                    )
                  : visible.map((e, i) => entryView(e, i))}
              </div>
              {band && (
                <div
                  className="pointer-events-none absolute border border-accent bg-accent/15"
                  style={{ left: 8 + Math.min(band.x0, band.x1), top: 8 + Math.min(band.y0, band.y1), width: Math.abs(band.x1 - band.x0), height: Math.abs(band.y1 - band.y0) }}
                />
              )}
              {shownErr ? (
                <div className={cn("absolute inset-0 grid place-items-center-safe overflow-y-auto", side ? "p-2" : "p-6")} data-testid="explorer-error">
                  <ErrorCard
                    onRetry={refresh}
                    // The viewer's side list names the folder that is gone (card playlist T32) and offers another one.
                    title={goneSide && folderPath ? `${folderPath} is not there` : explainError(shownErr, { path: folderPath ?? undefined }).kind === "missing" ? "This folder is not there" : "Could not open this folder"}
                    error={shownErr}
                    text={goneSide ? "It was moved, renamed or deleted, or its drive is not connected." : undefined}
                    path={goneSide ? undefined : (folderPath ?? undefined)}
                    compact={!!side}
                    actions={[
                      ...(goneSide ? [{ label: "Open another folder", run: () => void pickFolderHere(), testid: "explorer-error-another" }] : []),
                      ...(hist.back.length ? [{ label: "Back", run: () => setHist((h) => X.goBack(h)), testid: "explorer-error-back" }] : []),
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
                actions={previewRows(selection.length > 1 ? ["copy", "delete"] : ["open", "open-editor", "copy", "show-folder"])}
              />
            )}
          </div>
        </div>
      </div>

      {/* Status bar: counts on the left, size and view on the right */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 border-t border-line px-3 py-1 text-[11px] text-ink-3" data-testid="explorer-status">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2">
          <span data-testid="status-count">
            {q && !X.queryEmpty(pq) && entries.length === 0
              ? searching
                ? ""
                : "0 results"
              : q && !X.queryEmpty(pq)
              ? `${capped ? "First " : ""}${plural(entries.length, "result")} for ${qSentence} ${qPlace}${eff === "pc" && native ? (index?.on && index.state === "ready" ? " (index)" : " (live)") : ""}`
              : plural(entries.length, "item")}
          </span>
          {capped && (
            <span className="flex items-center gap-1.5 text-ink-2" data-testid="search-capped" title={`Only the first ${(findCap.q === q ? findCap.n : FIND_CAP).toLocaleString("en-US")} are shown; Show more looks for five times as many`}>
              <button type="button" className="rounded border border-line px-1.5 text-accent-fg hover:bg-hover" data-testid="search-show-more" onClick={() => setFindCap({ q, n: (findCap.q === q ? findCap.n : FIND_CAP) * 5 })}>
                Show more
              </button>
            </span>
          )}
          {q && !X.queryEmpty(pq) && (deep || pcWanted) && (
            <SearchStatus
              place={qPlace.replace(/^(in|on) /, "")}
              p={(eff === "pc" ? pcHits.prog : diskHits.prog) ?? NO_PROGRESS}
              found={entries.length}
              running={searching}
              stopped={stopped === q}
              onStop={() => setStopped(q)}
              onAgain={() => setStopped("")}
            />
          )}
          {eff === "pc" && index?.on && index.state === "ready" && index.full && (
            <span className="text-ink-3" title="The index reached its memory limit (Settings › Viewer and files): some names are not in it.">
              Index full
            </span>
          )}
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
            <Slider
              min={120}
              max={360}
              step={10}
              unit=" px"
              readout="none"
              value={prefs.size}
              defaultValue={200}
              aria-label="Picture size"
              title="Picture size (Ctrl + mouse wheel). Double-click for the default."
              onChange={(v) => setPrefs((p) => ({ ...p, size: v }))}
              className="mr-1 w-24"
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
        <Portal>
<div className="fixed inset-0 z-[900] grid place-items-center bg-black/50 p-6" role="dialog" aria-modal="true" aria-label="Clips statistics" onMouseDown={() => setShowStats(false)} onKeyDown={(e) => e.key === "Escape" && setShowStats(false)}>
          <div className="max-h-full w-full max-w-3xl overflow-y-auto rounded-xl border border-line-3 bg-surface-2 p-4 shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-[14px] font-semibold text-ink">Clips statistics</h3>
              <CloseX autoFocus onClick={() => setShowStats(false)} />
            </div>
            <StatsPanel clips={clips} />
          </div>
        </div>
</Portal>
      )}

      {menu && <PopMenu at={menu} label={menu.target ? "File menu" : "Folder menu"} items={menuItems() as PopMenuItem[]} onClose={closeMenu} />}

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
  actions,
}: {
  entry: X.Entry | null;
  count: number;
  bytes: number;
  native: boolean;
  /** The buttons, from the clip action registry (one pick: Open, Copy, ...; several: Copy, Delete). */
  actions: Row[];
}) {
  const box = "w-[280px] shrink-0 overflow-y-auto rounded-lg border border-line bg-surface-2/40 p-3 text-[11px] text-ink-2";
  if (count > 1)
    return (
      <aside className={box} aria-label="Preview">
        <p className="text-[13px] font-semibold text-ink">{count} items selected</p>
        <p className="mt-1 font-mono text-ink-3">{formatBytes(bytes)}</p>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {actions.map((a) => (
            <button key={a.id} type="button" disabled={a.off} title={a.title} onClick={(e) => a.run({ shiftKey: e.shiftKey })} className={cn("rounded border border-line bg-surface-2 px-2.5 py-1 text-[11px] text-ink hover:border-accent disabled:opacity-40", a.danger && "hover:border-danger hover:text-danger")}>
              {a.label}
            </button>
          ))}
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
        {actions.map((a) => (
          <button key={a.id} type="button" disabled={a.off} title={a.title} className="rounded-md border border-line px-2 py-1 text-[11px] text-ink-3 hover:text-ink disabled:opacity-40" onClick={(e) => a.run({ shiftKey: e.shiftKey })}>
            {a.label}
          </button>
        ))}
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
  const dropped = useRef(false);
  const create = (name: string) => {
    if (dropped.current) return;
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
    <Portal>
<div className="fixed inset-0 z-[900] grid place-items-center bg-black/50" onMouseDown={onCancel}>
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
          <NameBox
            value={naming}
            always
            label={`Name of the new folder in ${label(pick)}`}
            rules={{ taken: list.filter((d) => X.samePath(X.parentOf(d), pick)).map((d) => X.baseName(d)), current: "" }}
            onCommit={create}
            onEnd={() => setNaming(null)}
            returnTo={() => boxRef.current}
            className="mt-2 w-full rounded-md border border-accent bg-surface px-2 py-1.5 text-[12px] text-ink outline-none"
          />
        )}
        <div className="mt-3 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => {
              dropped.current = false;
              setNaming("New folder");
            }}
            disabled={X.systemPath(pick)}
            title={X.systemPath(pick) ? "Windows' own folders can't be changed here" : `Make a folder inside ${label(pick)}`}
            className="mr-auto rounded-md border border-line px-3 py-1.5 text-[12px] text-ink-3 hover:text-ink disabled:opacity-40"
          >
            New folder
          </button>
          <button type="button" data-cancel onMouseDown={() => (dropped.current = true)} onClick={onCancel} className="rounded-md border border-line px-3 py-1.5 text-[12px] text-ink-3 hover:text-ink">
            Cancel
          </button>
          <button type="button" onClick={() => onPick(pick)} className="rounded-md border border-accent bg-accent px-3 py-1.5 text-[12px] font-semibold text-white">
            {title.startsWith("Move") ? "Move here" : "Copy here"}
          </button>
        </div>
      </div>
    </div>
</Portal>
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

/** Share on a clip card or row: the one Share menu (Copy, Shrink for Discord with its size, Export, vertical short, GIF, caption). */
function ShareTile({ clip }: { clip: ClipMetadata }) {
  const share = useClipShare(clip);
  if (!share) return null;
  return (
    <ShareButton
      input={share.input}
      ops={share.ops}
      settingsMb={share.settingsMb}
      testid="tile-share"
      title="Share: copy, shrink for Discord, export, make a vertical short, GIF"
      className="inline-flex h-5 shrink-0 items-center gap-1 rounded bg-black/70 px-1.5 text-[10px] font-semibold text-white hover:bg-accent"
    >
      <svg viewBox="0 0 16 16" className="h-3 w-3 fill-none stroke-current" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M8 2v8M4.5 5.5L8 2l3.5 3.5M3 10v3h10v-3" />
      </svg>
      Share
    </ShareButton>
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
