/**
 * The playlist panel: the queue as a list you can reorder by dragging, add
 * files to (button or drop), remove from, shuffle and repeat. Hidden by
 * default (P). Long lists are windowed, so 5000 files stay light.
 */
import { VIEWER_PLAIN_KEYS } from "./clipKeys";
import { isTextField } from "../lib/keyFocus";
import { openCompare } from "../lib/compareUi";
import { useEffect, useMemo, useRef, useState } from "react";
import PopMenu, { type PopMenuItem } from "../components/PopMenu";
import { buildClipMenuTree, subjectOf, type ClipHandlers } from "../lib/clipActions";
import { cn } from "../utils/cn";
import { baseName, dirOf, findByTyping, kindOf, type Repeat } from "./playlist";
import { DESC_FIRST, NO_SORT, SORT_LABEL, isSortedBy, nextSpec, restoreOrder, sortByColumn, type SortCtx, type Stat } from "./playlistSort";
import { loadStats, onStats, statOf } from "./playlistStats";
import { MediaThumb } from "../fileview/thumbs";
import { NameCell } from "../fileview/NameCell";
import { factsOfPath, requestFacts, useFacts } from "../fileview/facts";
import { REVEAL_ROW } from "./useQueue";
import { modulePrefs, rowHeight, THUMB_MAX, THUMB_MIN, useModulePrefs } from "../fileview/prefs";
import { formatBytes, formatDuration } from "../lib/format";
import ListHeader from "../fileview/ListHeader";
import { gridTemplate, isShown, moveColumn, setWidth, toggleColumn, visibleColumns, type ColumnDef } from "../fileview/columns";
import { listKey, sendList, LIST_KEY, ROW_KEYS } from "./listKeys";
import EmptyState from "../components/EmptyState";
import { describeQuery } from "../lib/searchQuery";
import { duplicatesOf, filterRows, rangeBetween, totalLength } from "./playlistFind";

const folderName = (path: string) => baseName(dirOf(path)) || dirOf(path);
const KIND_WORD = { video: "Video", audio: "Audio", picture: "Picture" } as const;
const shortDate = (ms: number) => {
  const d = new Date(ms);
  const now = new Date();
  return d.toDateString() === now.toDateString()
    ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { year: d.getFullYear() === now.getFullYear() ? undefined : "2-digit", month: "short", day: "numeric" });
};
/** The playlist's columns (the same model as Files and the Folder tab): the name, then what you choose. Every one sorts. */
const sortable = () => 0;
const QCOLS: ColumnDef<string>[] = [
  { id: "name", label: "Name", width: 120, min: 80, fixed: true, sortValue: sortable, text: (x) => baseName(x) },
  { id: "length", label: "Length", width: 54, min: 40, max: 120, align: "right", sortValue: sortable, descFirst: true },
  { id: "date", label: "Date", width: 62, min: 44, max: 160, align: "right", sortValue: sortable, descFirst: true },
  { id: "size", label: "Size", width: 62, min: 44, max: 120, align: "right", hiddenByDefault: true, sortValue: sortable, descFirst: true },
  { id: "folder", label: "Folder", width: 110, min: 50, max: 400, hiddenByDefault: true, sortValue: sortable, text: folderName },
  { id: "kind", label: "Kind", width: 60, min: 40, max: 120, hiddenByDefault: true, sortValue: sortable, text: (x) => KIND_WORD[kindOf(x) as keyof typeof KIND_WORD] ?? "" },
];
/** The order before the first sort, so "Unsorted" brings your own order back. */
let beforeSort: string[] | null = null;
/** Changes when more facts become known, so the "is it still sorted" check runs again for dates, sizes and lengths. */
const bumpKey = (items: string[], col: string) => (col === "date" || col === "size" || col === "length" ? items.reduce((n, x) => n + (statOf(x) || factsOfPath(x) ? 1 : 0), 0) : 0);
const QGAP = 8;
const QPAD = 8;

/** Said by the slideshow button and menu row while a video is on screen. */
export const SLIDE_PAUSED_TIP = "Slideshow: paused on a video, resumes on the next picture";

export interface PlaylistPanelProps {
  /** Esc in the list with nothing chosen: the picture has the keys again. */
  onLeave?: () => void;
  /** The row menu's file verbs for one path (star, share, rename, open in a tab, delete): the window says how it does each. */
  rowOps?: (path: string) => ClipHandlers;
  /** Whether a row is a library clip, and starred. */
  rowFacts?: (path: string) => { library: boolean; starred: boolean };
  items: string[];
  current: string;
  /** Items that could not be opened (shown struck out). */
  missing: ReadonlySet<string>;
  /** Following the folder (true) or a list the user made. */
  folderMode: boolean;
  shuffle: boolean;
  repeat: Repeat;
  slideshow: { on: boolean; interval: number };
  /** The slideshow is on, but a video is on screen: it waits (nothing advances) and resumes on the next picture. */
  slidePaused?: boolean;
  hasPictures: boolean;
  tip: (label: string, id: string) => string;
  onPlay: (path: string) => void;
  onMove: (from: number, to: number) => void;
  onRemove: (index: number) => void;
  /** Takes several rows off as one undo step (Ctrl+A, Delete). */
  onRemoveMany?: (paths: string[]) => void;
  /** Why a struck-out row could not play. */
  missingWhy?: ReadonlyMap<string, string>;
  onPlayNext: (path: string) => void;
  onReveal: (path: string) => void;
  onAdd: () => void;
  onShuffle: () => void;
  onRepeat: () => void;
  onSlideshow: () => void;
  onInterval: (text: string) => void;
  onOpenList: () => void;
  onSaveList: () => void;
  onClear: () => void;
  onReset: () => void;
  /** In the side panel: back to the folder's order and its tab (said on the count row, so the panel needs no row of its own for it). */
  onFolderOrder?: () => void;
  onAddFolder: () => void;
  /** Puts the list in this order (one undoable step). */
  onReorder: (list: string[], label: string) => void;
  /** A short message under the picture (what was sorted, what could not be). */
  onNote?: (message: string) => void;
  /** A library clip's size and date, known without reading the folder. */
  clipStat?: (path: string) => Stat | undefined;
  onShuffleNow: () => void;
  stopAfter: boolean;
  onStopAfter: () => void;
  canUndo: boolean;
  onUndo: () => void;
  canRedo: boolean;
  onRedo: () => void;
  hasLast: boolean;
  onRestoreLast: () => void;
  onCopyPath: (path: string) => void;
  onClose: () => void;
  /** Inside the side panel (its tabs carry the title and the close button). */
  embedded?: boolean;
  /** A length known without reading the file (library clips). */
  lengthOf?: (path: string) => number | null | undefined;
  className?: string;
}

const KindIcon = ({ path }: { path: string }) => {
  const k = kindOf(path);
  return (
    <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 fill-none stroke-current text-ink-4" strokeWidth="1.3" aria-hidden="true">
      {k === "picture" ? (
        <>
          <rect x="2" y="3" width="12" height="10" rx="1.2" />
          <path d="M2.5 11.5l3.5-3.5 3 3 2-2 2.5 2.5" />
        </>
      ) : k === "audio" ? (
        <path d="M6 12V3.5l7-1.3V10M6 12a1.7 1.7 0 11-3.4 0A1.7 1.7 0 016 12zm7-2a1.7 1.7 0 11-3.4 0 1.7 1.7 0 013.4 0z" />
      ) : (
        <>
          <rect x="2" y="3" width="12" height="10" rx="1.2" />
          <path d="M7 6.2v3.6L10 8z" className="fill-current" />
        </>
      )}
    </svg>
  );
};

export default function PlaylistPanel(p: PlaylistPanelProps) {
  const lq = useModulePrefs().lists.queue;
  const ROW = rowHeight(lq);
  const [hot, setHot] = useState(-1);
  const box = useRef<HTMLDivElement | null>(null);
  const [scroll, setScroll] = useState(0);
  const [h, setH] = useState(400);
  /** The list's scrollbar: the header keeps clear of it so the columns line up with the rows. */
  const [sbw, setSbw] = useState(0);
  /** A wide list shows Size by default (F143); a narrow one keeps Name, Length and Date. */
  const [boxW, setBoxW] = useState(0);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; i: number } | null>(null);
  const [listMenu, setListMenu] = useState<{ x: number; y: number } | null>(null);
  const [colMenu, setColMenu] = useState<{ x: number; y: number } | null>(null);
  const [liveW, setLiveW] = useState<{ id: string; w: number } | null>(null);
  const effCols = boxW >= 400 && !lq.cols.hidden.includes("size") && !lq.cols.shown.includes("size") ? { ...lq.cols, shown: [...lq.cols.shown, "size"] } : lq.cols;
  const qcols = visibleColumns(QCOLS, effCols).map((c) => (liveW && liveW.id === c.def.id ? { ...c, width: liveW.w, set: true } : c));
  // A widened name gives way when the panel is narrower than the columns (never a sideways scroll that slides the row's x over the last column).
  const template = qcols.map((c) => (c.def.fixed && c.set ? `minmax(${Math.min(c.width, 96)}px, ${c.width}px)` : gridTemplate([c]))).join(" ");
  const setCols = (f: (c: typeof lq.cols) => typeof lq.cols) => modulePrefs.setList("queue", (l) => ({ cols: f(l.cols) }));
  /** The row with the keyboard cursor (an index into the rows shown; -1: none). */
  const [sel, setSel] = useState(-1);
  /** The rows highlighted: one click, Shift/Ctrl click, Shift+arrows or Ctrl+A. Delete takes exactly these off. */
  const [many, setMany] = useState<ReadonlySet<string>>(new Set());
  // Rows that left the list (Clear, a delete elsewhere, Undo) are no longer chosen: the count and Delete follow the list.
  useEffect(() => {
    setMany((m) => {
      if (!m.size) return m;
      const have = new Set(p.items);
      const keep = [...m].filter((x) => have.has(x));
      return keep.length === m.size ? m : new Set(keep);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.items]);
  /** Where a Shift click or Shift+arrow starts from. */
  const anchor = useRef(-1);
  /** The search box: filter as you type, on the shared grammar (.mp3, OR, -word, size and date terms). */
  const [find, setFind] = useState("");
  const findBox = useRef<HTMLInputElement | null>(null);
  /** The row that was already in the list flashes for a moment. */
  const [flash, setFlash] = useState("");
  // ---- sorting: a column click sorts the list itself (undoable); the arrow shows while it is still in that order.
  const [statTick, bumpStats] = useState(0);
  useEffect(() => onStats(() => bumpStats((n) => n + 1)), []);
  const itemsRef = useRef(p.items);
  itemsRef.current = p.items;
  // Dates and sizes of rows that came from a drop or Add files (no library entry): read from their folders once, so the Date column is never empty (F111).
  const wantsStats = qcols.some((c) => c.def.id === "date" || c.def.id === "size");
  useEffect(() => {
    if (!wantsStats) return;
    const todo = p.items.filter((x) => !p.clipStat?.(x) && !statOf(x));
    if (todo.length) void loadStats(todo);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.items, wantsStats]);
  const ctx: SortCtx = {
    stat: (x) => p.clipStat?.(x) ?? statOf(x),
    length: (x) => p.lengthOf?.(x) ?? factsOfPath(x)?.length,
  };
  const rowFacts = (x: string) => {
    const st = ctx.stat(x);
    return { size: st?.size, modified: st?.modifiedMs, length: ctx.length(x) ?? undefined };
  };
  // A length term (`length:>1m`) needs every file's length, not only the rows on screen: ask for them, and filter again as they come.
  const wantsLength = /\b(length|duration|len):/i.test(find);
  useEffect(() => {
    if (!wantsLength) return;
    const need = p.items.filter((x) => p.lengthOf?.(x) == null && factsOfPath(x)?.length == null);
    if (need.length) requestFacts(need.map((path) => ({ path })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantsLength, p.items]);
  const knownLengths = wantsLength ? p.items.reduce((n, x) => n + (ctx.length(x) != null ? 1 : 0), 0) : 0;
  /** The rows shown: the whole list, or what the search box keeps. */
  const rows = useMemo(
    () => filterRows(p.items, find, rowFacts),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [p.items, find, statTick, knownLengths],
  );
  const finding = find.trim() !== "" && rows.length !== p.items.length;
  const spec = lq.sort;
  // Is the list still in the order the remembered sort gives? A hand move, an undo or an add says no.
  const sortedNow = useMemo(
    () => !!spec.col && p.items.length > 1 && isSortedBy(p.items, spec, ctx),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [p.items, spec.col, spec.desc, bumpKey(p.items, spec.col)],
  );
  const wasSorted = useRef(false);
  const sorting = useRef(0);
  /** The columns' facts for the whole list (dates and sizes from the folders, lengths from the files), then the list in order. */
  const applySort = async (col: string, desc?: boolean) => {
    if (itemsRef.current.length < 2) return;
    const want = desc === undefined ? nextSpec(sortedNow ? spec : null, col) : { col, desc };
    const run = ++sorting.current;
    let missing = 0;
    if (col === "date" || col === "size") {
      await loadStats(itemsRef.current.filter((x) => !p.clipStat?.(x)), () => run !== sorting.current);
      missing = itemsRef.current.filter((x) => !ctx.stat(x)).length;
    } else if (col === "length") {
      const list = itemsRef.current;
      const need = list.filter((x) => p.lengthOf?.(x) == null && factsOfPath(x)?.length == null);
      if (need.length) {
        requestFacts(need.map((path) => ({ path })));
        for (let i = 0; i < 40 && run === sorting.current && need.some((x) => factsOfPath(x)?.length == null); i++) await new Promise((r) => setTimeout(r, 150));
      }
      missing = list.filter((x) => !(ctx.length(x) && (ctx.length(x) as number) > 0)).length;
    }
    if (run !== sorting.current) return;
    const cur = itemsRef.current;
    const out = sortByColumn(cur, want, ctx);
    if (!sortedNow) beforeSort = cur;
    modulePrefs.setList("queue", { sort: want });
    wasSorted.current = true;
    if (out.some((x, i) => x !== cur[i])) p.onReorder(out, `Sort by ${SORT_LABEL[col] ?? col}`);
    const way = col === "name" || col === "folder" ? (want.desc ? "Z to A" : "A to Z") : col === "kind" ? "video, sound, pictures" : want.desc ? (col === "date" ? "newest first" : col === "size" ? "biggest first" : "longest first") : col === "date" ? "oldest first" : col === "size" ? "smallest first" : "shortest first";
    p.onNote?.(`Sorted by ${SORT_LABEL[col] ?? col}, ${way}${missing ? ` \u00B7 ${missing} without a ${SORT_LABEL[col]} at the end` : ""}`);
  };
  /** Your own order: a hand move turns the sort off, and what you had before the sort is what "Unsorted" brings back. */
  const handOrder = () => {
    sorting.current++;
    wasSorted.current = false;
    beforeSort = null;
    if (modulePrefs.get().lists.queue.sort.col) modulePrefs.setList("queue", { sort: NO_SORT });
  };
  const unsort = () => {
    sorting.current++;
    const back = beforeSort;
    modulePrefs.setList("queue", { sort: NO_SORT });
    wasSorted.current = false;
    beforeSort = null;
    if (back) {
      const out = restoreOrder(back, itemsRef.current);
      if (out.some((x, i) => x !== itemsRef.current[i])) p.onReorder(out, "Back to your own order");
      p.onNote?.("Unsorted: your own order is back");
    }
  };
  const reverseList = () => {
    if (sortedNow) return void applySort(spec.col, !spec.desc);
    handOrder();
    p.onReorder(itemsRef.current.slice().reverse(), "Reverse the order");
  };
  // Files added while the list is sorted slot in where the sort puts them (the arrow stays true).
  const prevLen = useRef(p.items.length);
  useEffect(() => {
    const grew = p.items.length > prevLen.current;
    prevLen.current = p.items.length;
    if (grew && wasSorted.current && spec.col && !sortedNow) void applySort(spec.col, spec.desc);
    else wasSorted.current = sortedNow;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.items]);
  const moveRow = (from: number, to: number) => {
    handOrder();
    p.onMove(from, to);
  };
  const [interval, setIntervalText] = useState(String(p.slideshow.interval));
  useEffect(() => setIntervalText(String(p.slideshow.interval)), [p.slideshow.interval]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      setH(el.clientHeight);
      setSbw(Math.max(0, el.offsetWidth - el.clientWidth));
      setBoxW(el.clientWidth);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);

  const cur = rows.indexOf(p.current);
  // The playing item comes into view when the file on show changes, or when the tab becomes visible (the list is mounted while hidden, 0 px high).
  // Not on every render: the user's own scroll while browsing stays. A file on show that is no row: the list opens at its top.
  const followed = useRef<string | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el || h <= 0) return;
    if (followed.current === p.current) return;
    followed.current = p.current;
    if (cur < 0) {
      el.scrollTop = 0;
      return;
    }
    const top = cur * ROW;
    if (top < el.scrollTop || top + ROW > el.scrollTop + el.clientHeight) el.scrollTop = Math.max(0, top - el.clientHeight / 2 + ROW);
  }, [cur, p.current, h, ROW]);
  // "Already in the list": the row that is there gets selected and scrolled to (the Playlist tab comes forward).
  useEffect(() => {
    const on = (ev: Event) => {
      const path = (ev as CustomEvent<{ path: string }>).detail?.path;
      const j = path ? itemsRef.current.indexOf(path) : -1;
      if (j < 0) return;
      if (!modulePrefs.get().side.tab || modulePrefs.get().side.tab !== "queue") modulePrefs.setSide({ tab: "queue" });
      setSel(j);
      setFlash(path!);
      window.setTimeout(() => setFlash((f) => (f === path ? "" : f)), 1600);
      window.setTimeout(() => {
        const el = box.current;
        if (el) el.scrollTop = Math.max(0, j * ROW - el.clientHeight / 2 + ROW);
      }, 0);
    };
    window.addEventListener(REVEAL_ROW, on);
    return () => window.removeEventListener(REVEAL_ROW, on);
  }, []);

  const first = Math.max(0, Math.floor(scroll / ROW) - 4);
  const last = Math.min(rows.length, Math.ceil((scroll + h) / ROW) + 4);
  const onScreen = rows.slice(first, last);
  // Lengths of the rows on screen that the library does not know.
  useFacts(onScreen.filter((x) => p.lengthOf?.(x) == null).map((path) => ({ path })));
  const lengthText = (path: string) => {
    // A picture has no length: the slideshow time it stays on screen.
    if (kindOf(path) === "picture") return `${p.slideshow.interval} s`;
    const l = p.lengthOf?.(path) ?? factsOfPath(path)?.length;
    return l == null || !Number.isFinite(l) || l <= 0 ? "" : formatDuration(l);
  };
  // Ctrl + wheel: bigger or smaller pictures on the rows (and they turn on).
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      modulePrefs.setList("queue", (l) => ({ thumbs: "always", thumbSize: Math.min(THUMB_MAX, Math.max(THUMB_MIN, (l.thumbs === "always" ? l.thumbSize : THUMB_MIN) + (e.deltaY < 0 ? 6 : -6))) }));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);

  const startDrag = (e: React.PointerEvent, from: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = box.current!;
    const target = (ev: PointerEvent) => {
      const r = el.getBoundingClientRect();
      return Math.max(0, Math.min(rows.length - 1, Math.floor((ev.clientY - r.top + el.scrollTop) / ROW)));
    };
    let to = from;
    let lastY = e.clientY;
    let raf = 0;
    const auto = () => {
      const r = el.getBoundingClientRect();
      if (lastY < r.top + 24) el.scrollTop -= 12;
      else if (lastY > r.bottom - 24) el.scrollTop += 12;
      raf = requestAnimationFrame(auto);
    };
    raf = requestAnimationFrame(auto);
    setDrag({ from, to });
    const mv = (ev: PointerEvent) => {
      lastY = ev.clientY;
      to = target(ev);
      setDrag({ from, to });
    };
    const up = () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setDrag(null);
      if (to !== from) moveRow(from, to);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const typed = useRef({ text: "", at: 0 });
  const reveal = (j: number) => {
    const el = box.current;
    if (!el) return;
    if (j * ROW < el.scrollTop) el.scrollTop = j * ROW;
    else if ((j + 1) * ROW > el.scrollTop + el.clientHeight) el.scrollTop = (j + 1) * ROW - el.clientHeight;
  };
  /** Chooses row j: alone, or (extend) everything from where the last plain choice was. */
  const choose = (j: number, extend = false) => {
    if (j < 0 || j >= rows.length) return;
    if (extend && anchor.current >= 0) setMany(new Set(rangeBetween(rows, anchor.current, j)));
    else {
      anchor.current = j;
      setMany(new Set([rows[j]]));
    }
    setSel(j);
    reveal(j);
  };
  const clearChoice = () => {
    setMany(new Set());
    setSel(-1);
    anchor.current = -1;
  };
  /** Delete: exactly what is highlighted comes off the list (one undo step); nothing highlighted, nothing goes. */
  const removeChosen = () => {
    const gone = rows.filter((x) => many.has(x));
    if (!gone.length) return p.onNote?.("Nothing chosen: click a row first (Ctrl+A chooses every row)");
    const keepRows = rows.filter((x) => !many.has(x));
    const next = keepRows[Math.min(Math.max(0, sel), keepRows.length - 1)];
    if (gone.length === 1) p.onRemove(p.items.indexOf(gone[0]));
    else if (p.onRemoveMany) p.onRemoveMany(gone);
    else p.onReorder(p.items.filter((x) => !many.has(x)), `Remove ${gone.length} files`);
    if (next !== undefined && gone.length === 1) {
      const j = keepRows.indexOf(next);
      anchor.current = j;
      setSel(j);
      setMany(new Set([next]));
    } else clearChoice();
  };
  const playRow = (path: string) => {
    p.onPlay(path);
  };
  const onKey = (e: React.KeyboardEvent) => {
    const n = rows.length;
    // The menu key and Shift+F10 open the selected row's menu at the row (Explorer's habit).
    if ((e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) && n) {
      const i = sel >= 0 ? sel : Math.max(0, cur);
      const row = box.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(rows[i])}"]`)?.getBoundingClientRect();
      e.preventDefault();
      e.stopPropagation();
      setMenu({ x: row ? row.left + 24 : 0, y: row ? row.bottom : 0, i });
      return;
    }
    // Letters typed here find a file by name; they never reach the viewer's own keys (P, X, Q, M...).
    const printable = e.key.length === 1 && e.key !== " " && !VIEWER_PLAIN_KEYS.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey;
    if (printable) {
      e.preventDefault();
      e.stopPropagation();
      if (!n) return;
      const now = Date.now();
      const t = typed.current;
      t.text = now - t.at > 900 ? e.key : t.text + e.key;
      t.at = now;
      const from = t.text.length === 1 ? (sel < 0 ? Math.max(0, cur) : sel) + 1 : Math.max(0, sel);
      const j = findByTyping(rows, t.text, from % n);
      if (j >= 0) choose(j);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === "a" || e.key === "A") && n) {
      e.preventDefault();
      e.stopPropagation();
      anchor.current = 0;
      setMany(new Set(rows));
      p.onNote?.(`${n} ${n === 1 ? "row" : "rows"} chosen${finding ? " (the ones the search shows)" : ""}: Delete takes them off the list`);
      return;
    }
    // Esc: first the chosen rows let go, then the picture has the keys again (P, Space, arrows), as in the Folder tab.
    if (e.key === "Escape" && !e.ctrlKey && !e.altKey) {
      if (many.size || sel >= 0) clearChoice();
      else if (find) setFind("");
      else if (p.onLeave) p.onLeave();
      else return;
      e.stopPropagation();
      e.preventDefault();
      return;
    }
    // Ctrl+Z / Ctrl+Y here put the list back (Delete, the row x, Alt+Up/Down, a drag and a column sort are all steps).
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "z" || e.key === "Z" || e.key === "y" || e.key === "Y")) {
      const redo = e.key === "y" || e.key === "Y" || e.shiftKey;
      e.preventDefault();
      e.stopPropagation();
      if (redo ? p.canRedo : p.canUndo) (redo ? p.onRedo : p.onUndo)();
      else p.onNote?.(redo ? "Nothing to redo in the list" : "Nothing to undo in the list");
      return;
    }
    const cmd = listKey(e, { items: rows, sel, cur, many });
    if (cmd) {
      e.preventDefault();
      e.stopPropagation();
      sendList(cmd);
      return;
    }
    if (!n) return;
    const i = sel < 0 ? Math.max(0, cur) : sel;
    const reorderOk = !finding;
    if (e.key === "Home" && e.altKey) {
      if (!reorderOk) return;
      moveRow(i, 0);
      choose(0);
    } else if (e.key === "End" && e.altKey) {
      if (!reorderOk) return;
      moveRow(i, n - 1);
      choose(n - 1);
    } else if (e.key === "ArrowDown" && e.altKey) {
      if (!reorderOk) return;
      moveRow(i, i + 1);
      choose(i + 1);
    } else if (e.key === "ArrowUp" && e.altKey) {
      if (!reorderOk) return;
      moveRow(i, i - 1);
      choose(i - 1);
    } else if (e.key === "ArrowDown") choose(Math.min(n - 1, i + (sel < 0 && cur < 0 ? 0 : 1)), e.shiftKey);
    else if (e.key === "ArrowUp") choose(Math.max(0, i - 1), e.shiftKey);
    else if (e.key === "Home") choose(0, false);
    else if (e.key === "End") choose(n - 1);
    else if (e.key === "Enter") playRow(rows[i]);
    else if (e.key === "Delete" && !e.shiftKey) removeChosen();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  // A playlist row's menu: the registry's verbs for this surface (lib/clipActions.ts); the list only says how it does each.
  const rowHandlers = (i: number): ClipHandlers => ({ // i: the row shown; the list's own place is `at`

    open: () => p.onPlay(rows[i]),
    "play-next": () => {
      handOrder();
      p.onPlayNext(rows[i]);
    },
    "show-folder": () => p.onReveal(rows[i]),
    "copy-path": () => p.onCopyPath(rows[i]),
    // This row next to the one playing (the list selects one row at a time).
    compare: () => p.current && openCompare({ a: p.current, b: rows[i] }),
    "list-top": () => moveRow(p.items.indexOf(rows[i]), 0),
    "list-end": () => moveRow(p.items.indexOf(rows[i]), p.items.length - 1),
    "remove-from-list": () => {
      // Right-click inside a highlighted group takes the whole group off; on another row, that row.
      if (many.size > 1 && many.has(rows[i])) removeChosen();
      else p.onRemove(p.items.indexOf(rows[i]));
    },
    ...(p.rowOps?.(rows[i]) ?? {}),
  });
  const rowItems = (i: number): PopMenuItem[] =>
    buildClipMenuTree("viewer-list", subjectOf([rows[i]], { library: (x) => !!p.rowFacts?.(x).library, starred: !!p.rowFacts?.(rows[i]).starred, busy: { ...(rows[i] !== p.current && p.items.indexOf(p.current) === p.items.indexOf(rows[i]) - 1 ? { "play-next": "It is next already" } : {}), ...(rows[i] === p.current ? { "play-next": "It is the one playing", compare: "It is the one playing: pick another row" } : {}), ...(p.items.indexOf(rows[i]) === 0 ? { "list-top": "It is at the top already" } : {}), ...(p.items.indexOf(rows[i]) === p.items.length - 1 ? { "list-end": "It is at the end already" } : {}) } }), rowHandlers(i)).map((m) => (typeof m !== "string" && m.label.startsWith("Remove from the list") ? { ...m, key: "Delete" } : m)) as PopMenuItem[];
  const rowMenu = (i: number): PopMenuItem[] => [
    ...rowItems(i).map((m) => (typeof m !== "string" && m.label.startsWith("Move to the top") ? { ...m, key: "Alt+Home" } : typeof m !== "string" && m.label.startsWith("Move to the end") ? { ...m, key: "Alt+End" } : m)),
    "-",
    { label: "Move up", key: "Alt+Up", off: i === 0 || finding, run: () => moveRow(i, i - 1) },
    { label: "Move down", key: "Alt+Down", off: i === rows.length - 1 || finding, run: () => moveRow(i, i + 1) },
    { label: "Undo the last change to the list", key: "Ctrl+Z", off: !p.canUndo, run: p.onUndo },
    { label: "Redo", key: "Ctrl+Y", off: !p.canRedo, run: p.onRedo },
  ];

  /** The list holds only the file on show: nothing to save, nothing to clear. */
  const onlyShown = p.items.length === 0 || (p.items.length === 1 && p.items[0] === p.current);
  const total = totalLength(rows, (x) => ctx.length(x) ?? undefined, (x) => kindOf(x) === "picture");
  const dupes = duplicatesOf(p.items, p.current, rowFacts);
  const btn = "grid h-7 w-7 shrink-0 place-items-center rounded-md text-ink-3 transition-colors hover:bg-surface-2 hover:text-ink";

  return (
    <div onKeyDown={(e) => {
      // Ctrl+Z / Ctrl+Y from the header, a button or the row x (outside the list itself) undo the list too.
      if (e.target === box.current || isTextField(e.target) || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (["z", "Z", "y", "Y"].includes(e.key)) onKey(e);
    }} className={cn("flex min-h-0 flex-col bg-surface text-ink", p.embedded ? "flex-1" : "w-[300px] max-w-[85%] shrink-0 border-l border-line", p.className)} data-testid="viewer-playlist" data-playlist>
      <div className={cn("flex shrink-0 items-center gap-0.5 border-b border-line px-2", p.embedded ? "h-8" : "h-10")}>
        <div className={cn("min-w-0 flex-1 truncate", p.embedded ? "text-[11px] text-ink-3" : "text-[12.5px] font-semibold")}>
          {!p.embedded && "Playlist "}
          <span className="font-normal text-ink-4" title={p.folderMode ? "The playlist is the folder, in the same order. Change it and it becomes your own list." : "Your own list. Back to the folder's order: More, Back to the folder's order"}>
            {finding ? `${rows.length} of ${p.items.length} shown` : `${p.items.length} ${p.items.length === 1 ? "item" : "items"}`}
            {total.seconds > 0 ? ` · ${formatDuration(total.seconds)}${total.unknown ? "+" : ""}` : ""}
            {many.size > 1 ? ` · ${many.size} chosen` : ""}
            {p.shuffle ? (p.folderMode ? " · shuffled" : " · your list, shuffled") : p.folderMode ? " · the folder" : " · your list"}
          </span>
          {!p.folderMode && p.onFolderOrder && (
            <button type="button" className="ml-1.5 rounded px-1 font-medium text-accent-fg hover:bg-surface-3" onClick={p.onFolderOrder} title="Back to the folder's order: drops this list (Ctrl+Z in the list brings it back)" data-testid="viewer-side-own-list">
              Folder's order
            </button>
          )}
        </div>
        <button type="button" className={cn(btn, p.shuffle && "bg-accent/15 text-accent-fg")} onClick={p.onShuffle} title={p.tip(p.shuffle ? "Shuffle: on" : "Shuffle: off", "shuffle")} aria-pressed={p.shuffle} aria-label="Shuffle" data-testid="viewer-shuffle">
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M2 4.5h2.5c3 0 4 7 7 7H14M2 11.5h2.5c1 0 1.8-.8 2.5-2M9 6.5c.7-1.2 1.5-2 2.5-2H14M12.5 3l1.8 1.5-1.8 1.5M12.5 10l1.8 1.5-1.8 1.5" /></svg>
        </button>
        <button type="button" className={cn(btn, p.repeat !== "off" && "bg-accent/15 text-accent-fg")} onClick={p.onRepeat} title={p.tip(p.repeat === "off" ? "Repeat: off" : p.repeat === "one" ? "Repeat: this one" : "Repeat: the whole list", "repeat")} aria-label={`Repeat ${p.repeat}`} aria-pressed={p.repeat !== "off"} data-testid="viewer-repeat">
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M3 7V6a2 2 0 012-2h8M11 1.5L13.2 4 11 6.5M13 9v1a2 2 0 01-2 2H3M5 9.5L2.8 12 5 14.5" /></svg>
          {p.repeat === "one" && <span className="pointer-events-none absolute -mt-3 ml-3 text-[9px] font-bold">1</span>}
        </button>
        <button
          type="button"
          className={btn}
          aria-label="More playlist actions"
          title="More: open or save a playlist, sort, mix, stop after this one, undo, clear"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setListMenu({ x: Math.max(8, r.right - 250), y: r.bottom + 4 });
          }}
          data-testid="viewer-playlist-more"
        >
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><circle cx="3.5" cy="8" r="1.3" /><circle cx="8" cy="8" r="1.3" /><circle cx="12.5" cy="8" r="1.3" /></svg>
        </button>
        {!p.embedded && (
          <button type="button" className={btn} onClick={p.onClose} title={p.tip("Close the playlist", "playlist")} aria-label="Close the playlist" data-testid="viewer-playlist-close">
            <svg viewBox="0 0 10 10" className="h-2.5 w-2.5 stroke-current" strokeWidth="1.4"><path d="M2 2l6 6M8 2l-6 6" /></svg>
          </button>
        )}
      </div>

      {p.items.length > 1 && (
        <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1">
          <input
            ref={findBox}
            value={find}
            onChange={(e) => {
              setFind(e.currentTarget.value);
              clearChoice();
              if (box.current) box.current.scrollTop = 0;
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                if (rows[0]) {
                  choose(0);
                  playRow(rows[0]);
                }
              } else if (e.key === "Escape") {
                e.preventDefault();
                if (find) setFind("");
                else box.current?.focus({ preventScroll: true });
              } else if (e.key === "ArrowDown" && rows.length) {
                e.preventDefault();
                box.current?.focus({ preventScroll: true });
                choose(0);
              }
            }}
            placeholder="Search the list (.mp3, a OR b, -word)"
            aria-label="Search the playlist"
            title="Filter as you type: a word, .mp3 for a type, a OR b, -word, >20mb. Enter plays the first match, Esc clears, Down goes to the list"
            className="h-6 min-w-0 flex-1 rounded border border-line bg-app px-2 text-[11.5px] text-ink outline-none placeholder:text-ink-4 focus:border-accent"
            data-testid="playlist-search"
            spellCheck={false}
          />
          {find && <span className="shrink-0 text-[10.5px] text-ink-4" data-testid="playlist-search-count" title={describeQuery(find).sentence || undefined}>{rows.length} of {p.items.length}</span>}
        </div>
      )}
      {p.items.length > 0 && (
        <ListHeader
          cols={qcols}
          template={template}
          minWidth={0}
          gap={QGAP}
          pad={QPAD}
          sort={sortedNow ? spec : null}
          // A click sorts the list by that column (again: the other way round); Ctrl+Z puts the old order back.
          onSort={(col) => {
            void applySort(col);
            box.current?.focus({ preventScroll: true });
          }}
          endPad={sbw + 24}
          onResize={(col, w, done) => {
            if (!done) return setLiveW({ id: col, w: Math.round(Math.max(40, w)) });
            setLiveW(null);
            setCols((c) => setWidth(QCOLS, c, col, w));
          }}
          onFit={(col) => {
            const d = QCOLS.find((c) => c.id === col);
            if (d?.text) setCols((c) => setWidth(QCOLS, c, col, Math.min(d.max ?? 600, 12 + Math.max(...p.items.slice(0, 2000).map((x) => d.text!(x).length * 6.6), d.label.length * 7))));
          }}
          onMove={(col, before) => setCols((c) => moveColumn(QCOLS, c, col, before))}
          onMenu={(e) => setColMenu({ x: e.clientX, y: e.clientY })}
          className="shrink-0 border-b border-line"
        />
      )}
      <div
        ref={box}
        className="relative min-h-0 flex-1 overflow-y-auto outline-none"
        tabIndex={0}
        role="listbox"
        aria-label="Playlist"
        onScroll={(e) => setScroll(e.currentTarget.scrollTop)}
        onKeyDown={onKey}
        data-testid="viewer-playlist-list"
      >
        {p.items.length > 0 && rows.length === 0 ? (
          <div className="grid h-full place-items-center">
            <EmptyState
              testid="viewer-playlist-nomatch"
              title={`Nothing in the list matches ${find.trim()}`}
              why={describeQuery(find).sentence || "Try fewer words."}
              actions={[{ label: "Clear the search", run: () => setFind("") }]}
            />
          </div>
        ) : p.items.length === 0 ? (
          <div className="grid h-full place-items-center">
            <EmptyState
              testid="viewer-playlist-empty"
              title="Nothing here yet."
              why="Add files, or drop them on this panel."
              actions={[
                { label: "Add files", run: p.onAdd },
                { label: "Add a folder", run: p.onAddFolder },
              ]}
            />
          </div>
        ) : (
          <div style={{ height: rows.length * ROW, position: "relative" }}>
            {onScreen.map((path, k) => {
              const i = first + k;
              const playing = i === cur;
              const gone = p.missing.has(path);
              return (
                <div
                  key={path}
                  role="option"
                  aria-selected={many.has(path) || sel === i}
                  style={{ position: "absolute", top: i * ROW, height: ROW, left: 0, right: 0, display: "grid", gridTemplateColumns: template, columnGap: QGAP, paddingLeft: QPAD / 2, paddingRight: QPAD / 2 + 24 }}
                  className={cn(
                    "group/row cursor-pointer items-center text-[12px]",
                    playing ? "bg-accent/15 text-ink" : "text-ink-2 hover:bg-surface-2",
                    (sel === i || many.has(path)) && "ring-1 ring-inset ring-accent/60",
                    many.has(path) && !playing && "bg-accent/15",
                    flash === path && "bg-accent/30",
                    drag?.from === i && "opacity-40",
                  )}
                  onClick={(e) => {
                    box.current?.focus({ preventScroll: true });
                    if (e.ctrlKey || e.metaKey) {
                      anchor.current = i;
                      setSel(i);
                      setMany((m) => {
                        const x = new Set(m);
                        if (x.has(path)) x.delete(path);
                        else x.add(path);
                        return x;
                      });
                    } else choose(i, e.shiftKey);
                  }}
                  onDoubleClick={() => {
                    choose(i);
                    playRow(path);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    if (!many.has(path)) choose(i);
                    setMenu({ x: e.clientX, y: e.clientY, i });
                  }}
                  onMouseEnter={() => setHot(i)}
                  onMouseLeave={() => setHot((x) => (x === i ? -1 : x))}
                  data-testid="viewer-playlist-row"
                  data-path={path}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    className="grid h-6 w-4 shrink-0 cursor-grab touch-none place-items-center text-ink-4 opacity-40 hover:opacity-100 group-hover/row:opacity-100"
                    onPointerDown={(e) => (finding ? e.stopPropagation() : startDrag(e, i))}
                    onClick={(e) => e.stopPropagation()}
                    title="Drag to reorder (Alt+Up / Alt+Down)"
                    data-testid="viewer-playlist-grip"
                  >
                    <svg viewBox="0 0 8 12" className="h-3 w-2 fill-current"><circle cx="2" cy="2" r="1" /><circle cx="6" cy="2" r="1" /><circle cx="2" cy="6" r="1" /><circle cx="6" cy="6" r="1" /><circle cx="2" cy="10" r="1" /><circle cx="6" cy="10" r="1" /></svg>
                  </span>
                  {lq.thumbs === "always" ? (
                    <span className="relative shrink-0 overflow-hidden rounded-sm bg-surface-3" style={{ height: lq.thumbSize, width: Math.round((lq.thumbSize * 16) / 9) }}>
                      <MediaThumb path={path} />
                      {playing && (
                        <span className="absolute inset-0 grid place-items-center bg-black/45">
                          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-current text-white" aria-label="Playing"><path d="M4.5 2.8v10.4L13 8z" /></svg>
                        </span>
                      )}
                    </span>
                  ) : playing ? (
                    <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 fill-current text-accent-fg" aria-label="Playing"><path d="M4.5 2.8v10.4L13 8z" /></svg>
                  ) : (
                    <KindIcon path={path} />
                  )}
                  <NameCell
                    text={lq.extensions ? baseName(path) : baseName(path).replace(/[.][^.]+$/, "")}
                    mode={lq.names}
                    active={hot === i || (sel === i && document.activeElement === box.current)}
                    title={`${path}${gone && p.missingWhy?.get(path) ? `\nCould not play: ${p.missingWhy.get(path)}` : ""}\n${ROW_KEYS}`}
                    className={cn(gone && "text-ink-4 line-through", playing && "font-semibold")}
                  />
                  {playing && p.stopAfter && <span data-testid="viewer-stop-mark" title="Stops after this one" className="ml-1 inline-block h-2 w-2 shrink-0 rounded-[2px] bg-danger" />}
                  </span>
                  {qcols.slice(1).map((c) =>
                    c.def.id === "length" ? (
                      <span key="length" className="truncate text-right font-mono text-[10.5px] tabular-nums text-ink-4">{lengthText(path)}</span>
                    ) : c.def.id === "date" ? (
                      <span key="date" className="truncate text-right text-[10.5px] tabular-nums text-ink-4" title={ctx.stat(path) ? new Date(ctx.stat(path)!.modifiedMs).toLocaleString() : undefined}>{ctx.stat(path) ? shortDate(ctx.stat(path)!.modifiedMs) : ""}</span>
                    ) : c.def.id === "size" ? (
                      <span key="size" className="truncate text-right text-[10.5px] tabular-nums text-ink-4">{ctx.stat(path) ? formatBytes(ctx.stat(path)!.size) : ""}</span>
                    ) : (
                      <span key={c.def.id} className="truncate text-[11px] text-ink-4" title={c.def.id === "folder" ? dirOf(path) : undefined}>{c.def.text?.(path)}</span>
                    ),
                  )}
                  <button
                    type="button"
                    className="absolute right-1 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded bg-surface-2 text-ink-4 opacity-0 hover:bg-surface-3 hover:text-ink focus:opacity-100 group-hover/row:opacity-100"
                    onClick={(e) => {
                      e.stopPropagation();
                      p.onRemove(p.items.indexOf(path));
                      box.current?.focus({ preventScroll: true });
                    }}
                    title="Remove from the list (the file stays)"
                    aria-label={`Remove ${baseName(path)} from the list`}
                    data-testid="viewer-playlist-remove"
                  >
                    <svg viewBox="0 0 10 10" className="h-2.5 w-2.5 stroke-current" strokeWidth="1.4"><path d="M2 2l6 6M8 2l-6 6" /></svg>
                  </button>
                </div>
              );
            })}
            {drag && drag.to !== drag.from && (
              <div
                className="pointer-events-none absolute left-0 right-0 z-10 h-0.5 bg-accent"
                style={{ top: (drag.to > drag.from ? drag.to + 1 : drag.to) * ROW - 1 }}
                data-testid="viewer-playlist-dropline"
              />
            )}
          </div>
        )}
      </div>

      {/* One footer row: the slideshow (when the list has pictures) and Add files / Add folder, so a short panel keeps its rows for the list. */}
      <div className="@container flex shrink-0 items-center gap-1 border-t border-line px-2 py-1.5 text-[12px]">
      {p.hasPictures && (
        <>
          <button
            type="button"
            className={cn("flex h-7 items-center gap-1.5 rounded-md px-2 font-medium hover:bg-surface-2", p.slideshow.on && !p.slidePaused ? "bg-accent/15 text-accent-fg" : p.slideshow.on ? "text-accent-fg ring-1 ring-inset ring-accent/40" : "text-ink-2")}
            onClick={p.onSlideshow}
            title={p.tip(p.slidePaused ? SLIDE_PAUSED_TIP : "Slideshow: pictures advance by themselves", "slideshow")}
            aria-pressed={p.slideshow.on && p.slidePaused ? "mixed" : p.slideshow.on}
            data-testid="viewer-slideshow"
          >
            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-current"><path d="M4.5 2.8v10.4L13 8z" /></svg>
            Slideshow
          </button>
          <label className="ml-1 flex items-center gap-1 text-ink-3">
            every
            <input
              value={interval}
              onChange={(e) => setIntervalText(e.currentTarget.value)}
              onBlur={() => p.onInterval(interval)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") {
                  p.onInterval(interval);
                  e.currentTarget.blur();
                }
              }}
              className="h-6 w-11 rounded border border-line bg-app px-1 text-center font-mono text-[11.5px] text-ink outline-none focus:border-accent"
              aria-label="Seconds per picture"
              title="Seconds per picture (type any value, 0.5 to 600)"
              data-testid="viewer-slideshow-interval"
            />
            s
          </label>
        </>
      )}
        <button type="button" className={cn("flex h-7 items-center justify-center gap-1.5 rounded-md bg-surface-2 px-2 text-[12px] font-medium text-ink-2 hover:text-ink", p.hasPictures ? "ml-auto shrink-0" : "flex-1")} onClick={p.onAdd} title="Add files (or drop them on this panel)" aria-label="Add files" data-testid="viewer-playlist-add">
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 fill-none stroke-current" strokeWidth="1.5"><path d="M8 3v10M3 8h10" /></svg>
          <span className={cn(p.hasPictures && "@max-[420px]:hidden")}>Add files</span>
        </button>
        <button type="button" className={cn("flex h-7 items-center justify-center gap-1.5 rounded-md bg-surface-2 px-2 text-[12px] font-medium text-ink-2 hover:text-ink", p.hasPictures ? "shrink-0" : "flex-1")} onClick={p.onAddFolder} title="Add a folder and the folders inside it" aria-label="Add folder" data-testid="viewer-playlist-add-folder">
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 fill-none stroke-current" strokeWidth="1.4"><path d="M2 4.5h4l1.3 1.5H14v6.5H2zM8 8v3M6.5 9.5h3" /></svg>
          <span className={cn(p.hasPictures && "@max-[420px]:hidden")}>Add folder</span>
        </button>
      </div>

      {menu && <PopMenu at={menu} label="Playlist item" items={rowMenu(menu.i)} onClose={() => setMenu(null)} />}
      {colMenu && (
        <PopMenu
          at={colMenu}
          label="Playlist columns"
          onClose={() => setColMenu(null)}
          items={[
            ...QCOLS.filter((c) => !c.fixed).map((c) => ({ label: `${c.label}${isShown(QCOLS, effCols, c.id) ? "  ✓" : ""}`, run: () => setCols((x) => (c.id === "size" ? (isShown(QCOLS, effCols, "size") ? { ...x, shown: x.shown.filter((i) => i !== "size"), hidden: [...x.hidden.filter((i) => i !== "size"), "size"] } : { ...x, hidden: x.hidden.filter((i) => i !== "size"), shown: [...x.shown.filter((i) => i !== "size"), "size"] }) : toggleColumn(QCOLS, x, c.id))) })),
            "-" as const,
            { label: `Unsorted: your own order${!sortedNow ? "  \u2713" : ""}`, run: unsort, off: !sortedNow || !beforeSort },
            { label: "Reset the columns", run: () => modulePrefs.setList("queue", { cols: { order: [], hidden: [], shown: [], widths: {} } }) },
          ]}
        />
      )}
      {listMenu && (
        <PopMenu
          at={listMenu}
          label="Playlist"
          onClose={() => setListMenu(null)}
          items={[
            { label: "Open a playlist file (M3U)…", key: LIST_KEY.open, run: p.onOpenList },
            { label: "Save the playlist as M3U…", key: LIST_KEY.save, run: p.onSaveList, off: onlyShown },
            { label: dupes.length ? `Remove duplicates (${dupes.length})` : "Remove duplicates", run: () => {
              if (!dupes.length) return p.onNote?.("No duplicates: no file is in the list twice");
              const drop = new Set(dupes);
              p.onReorder(p.items.filter((_, i) => !drop.has(i)), `Remove ${dupes.length} ${dupes.length === 1 ? "duplicate" : "duplicates"}`);
              p.onNote?.(`Removed ${dupes.length} ${dupes.length === 1 ? "duplicate" : "duplicates"} (Ctrl+Z puts them back)`);
            }, off: p.items.length < 2 },
            { label: p.missing.size ? `Remove all missing files (${p.items.filter((x) => p.missing.has(x)).length})` : "Remove all missing files", key: LIST_KEY.removeMissing, run: () => sendList({ kind: "remove-missing" }), off: p.items.length < 1 },
            { label: "Bring back the list from last time", run: p.onRestoreLast, off: !p.hasLast },
            "-",
            { label: `Stop after the one playing${p.stopAfter ? "  ✓" : ""}`, run: p.onStopAfter },
            { label: "Mix the list once (shuffle the order)", run: () => {
              handOrder();
              p.onShuffleNow();
            }, off: p.items.length < 2 },
            { label: "Sort by", sub: [
              ...(["name", "folder", "kind", "date", "size", "length"] as const).map((c) => ({
                label: `Sort by ${c === "folder" ? "folder, then name" : c === "kind" ? "kind: video, sound, pictures" : c}${sortedNow && spec.col === c ? (spec.desc ? "  \u25BC" : "  \u25B2") : ""}`,
                run: () => void applySort(c, sortedNow && spec.col === c ? undefined : DESC_FIRST.has(c) ? true : false),
                off: p.items.length < 2,
              })),
              { label: "Reverse the order", run: reverseList, off: p.items.length < 2 },
              { label: `Unsorted: your own order${!sortedNow ? "  \u2713" : ""}`, run: unsort, off: !sortedNow || !beforeSort },
            ] },
            "-",
            { label: "Undo the last change to the list", run: p.onUndo, off: !p.canUndo },
            { label: "Redo", run: p.onRedo, off: !p.canRedo },
            { label: "Back to the folder's order", run: p.onReset, off: p.folderMode },
            { label: "Clear the list", run: p.onClear, off: onlyShown, danger: true },
            "-",
            { label: "Show", sub: [
              { label: `Pictures on rows (Ctrl+wheel: size)${lq.thumbs === "always" ? "  ✓" : ""}`, run: () => modulePrefs.setList("queue", { thumbs: lq.thumbs === "always" ? "off" : "always" }) },
              { label: `Compact rows${lq.density === "compact" ? "  ✓" : ""}`, run: () => modulePrefs.setList("queue", { density: lq.density === "compact" ? "comfortable" : "compact" }) },
              { label: `File extensions${lq.extensions ? "  ✓" : ""}`, run: () => { modulePrefs.setList("queue", { extensions: !lq.extensions }); modulePrefs.setList("browse", { extensions: !lq.extensions }); } },
              { label: `Long names: cut the ${lq.names === "middle" ? "start" : lq.names === "start" ? "end" : "middle"} instead`, run: () => modulePrefs.setList("queue", { names: lq.names === "middle" ? "start" : lq.names === "start" ? "end" : "middle" }) },
            ] },
          ]}
        />
      )}
    </div>
  );
}
