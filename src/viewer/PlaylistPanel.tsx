/**
 * The playlist panel: the queue as a list you can reorder by dragging, add
 * files to (button or drop), remove from, shuffle and repeat. Hidden by
 * default (P). Long lists are windowed, so 5000 files stay light.
 */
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
import { modulePrefs, rowHeight, THUMB_MAX, THUMB_MIN, useModulePrefs } from "../fileview/prefs";
import { formatBytes, formatDuration } from "../lib/format";
import ListHeader from "../fileview/ListHeader";
import { gridTemplate, isShown, moveColumn, setWidth, toggleColumn, visibleColumns, type ColumnDef } from "../fileview/columns";
import EmptyState from "../components/EmptyState";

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
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; i: number } | null>(null);
  const [listMenu, setListMenu] = useState<{ x: number; y: number } | null>(null);
  const [colMenu, setColMenu] = useState<{ x: number; y: number } | null>(null);
  const [liveW, setLiveW] = useState<{ id: string; w: number } | null>(null);
  const qcols = visibleColumns(QCOLS, lq.cols).map((c) => (liveW && liveW.id === c.def.id ? { ...c, width: liveW.w } : c));
  const template = gridTemplate(qcols);
  const setCols = (f: (c: typeof lq.cols) => typeof lq.cols) => modulePrefs.setList("queue", (l) => ({ cols: f(l.cols) }));
  const [sel, setSel] = useState(-1);
  // ---- sorting: a column click sorts the list itself (undoable); the arrow shows while it is still in that order.
  const [, bumpStats] = useState(0);
  useEffect(() => onStats(() => bumpStats((n) => n + 1)), []);
  const itemsRef = useRef(p.items);
  itemsRef.current = p.items;
  const ctx: SortCtx = {
    stat: (x) => p.clipStat?.(x) ?? statOf(x),
    length: (x) => p.lengthOf?.(x) ?? factsOfPath(x)?.length,
  };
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
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);

  const cur = p.items.indexOf(p.current);
  // Open with the playing item in view.
  useEffect(() => {
    const el = box.current;
    if (!el || cur < 0) return;
    const top = cur * ROW;
    if (top < el.scrollTop || top + ROW > el.scrollTop + el.clientHeight) el.scrollTop = Math.max(0, top - el.clientHeight / 2 + ROW);
  }, [cur]);

  const first = Math.max(0, Math.floor(scroll / ROW) - 4);
  const last = Math.min(p.items.length, Math.ceil((scroll + h) / ROW) + 4);
  const onScreen = p.items.slice(first, last);
  // Lengths of the rows on screen that the library does not know.
  useFacts(onScreen.filter((x) => p.lengthOf?.(x) == null).map((path) => ({ path })));
  const lengthText = (path: string) => {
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
      return Math.max(0, Math.min(p.items.length - 1, Math.floor((ev.clientY - r.top + el.scrollTop) / ROW)));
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
  const onKey = (e: React.KeyboardEvent) => {
    const n = p.items.length;
    // Letters typed here find a file by name; they never reach the viewer's own keys (P, X, Q, M...).
    const printable = e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey;
    if (printable) {
      e.preventDefault();
      e.stopPropagation();
      if (!n) return;
      const now = Date.now();
      const t = typed.current;
      t.text = now - t.at > 900 ? e.key : t.text + e.key;
      t.at = now;
      const from = t.text.length === 1 ? (sel < 0 ? Math.max(0, cur) : sel) + 1 : Math.max(0, sel);
      const j = findByTyping(p.items, t.text, from % n);
      if (j >= 0) {
        setSel(j);
        const el = box.current;
        if (el) {
          if (j * ROW < el.scrollTop) el.scrollTop = j * ROW;
          else if ((j + 1) * ROW > el.scrollTop + el.clientHeight) el.scrollTop = (j + 1) * ROW - el.clientHeight;
        }
      }
      return;
    }
    if (!n) return;
    // Nothing selected and nothing playing from this list: arrows start at the top, Delete does nothing.
    const i = sel < 0 ? Math.max(0, cur) : sel;
    const go = (k: number) => {
      const j = Math.max(0, Math.min(n - 1, k));
      setSel(j);
      const el = box.current;
      if (el) {
        if (j * ROW < el.scrollTop) el.scrollTop = j * ROW;
        else if ((j + 1) * ROW > el.scrollTop + el.clientHeight) el.scrollTop = (j + 1) * ROW - el.clientHeight;
      }
    };
    if (e.key === "ArrowDown" && e.altKey) {
      moveRow(i, i + 1);
      go(i + 1);
    } else if (e.key === "ArrowUp" && e.altKey) {
      moveRow(i, i - 1);
      go(i - 1);
    } else if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(n - 1);
    else if (e.key === "Enter") p.onPlay(p.items[i]);
    else if (e.key === "Delete" && !e.shiftKey) {
      // Only what is highlighted: with nothing selected, Delete never removes a row you cannot see chosen.
      if (sel < 0 && cur < 0) return;
      p.onRemove(i);
      go(Math.min(i, n - 2));
    } else if (e.key === "a" && e.ctrlKey) return;
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  // A playlist row's menu: the registry's verbs for this surface (lib/clipActions.ts); the list only says how it does each.
  const rowHandlers = (i: number): ClipHandlers => ({
    open: () => p.onPlay(p.items[i]),
    "play-next": () => {
      handOrder();
      p.onPlayNext(p.items[i]);
    },
    "show-folder": () => p.onReveal(p.items[i]),
    "copy-path": () => p.onCopyPath(p.items[i]),
    // This row next to the one playing (the list selects one row at a time).
    compare: () => p.current && openCompare({ a: p.current, b: p.items[i] }),
    "list-top": () => moveRow(i, 0),
    "list-end": () => moveRow(i, p.items.length - 1),
    "remove-from-list": () => p.onRemove(i),
  });
  const rowItems = (i: number): PopMenuItem[] =>
    buildClipMenuTree("viewer-list", subjectOf([p.items[i]], { busy: { ...(p.items[i] === p.current ? { "play-next": "It is the one playing", compare: "It is the one playing: pick another row" } : {}), ...(i === 0 ? { "list-top": "It is at the top already" } : {}), ...(i === p.items.length - 1 ? { "list-end": "It is at the end already" } : {}) } }), rowHandlers(i)) as PopMenuItem[];

  const btn = "grid h-7 w-7 shrink-0 place-items-center rounded-md text-ink-3 transition-colors hover:bg-surface-2 hover:text-ink";

  return (
    <div className={cn("flex min-h-0 flex-col bg-surface text-ink", p.embedded ? "flex-1" : "w-[300px] max-w-[85%] shrink-0 border-l border-line", p.className)} data-testid="viewer-playlist" data-playlist>
      <div className={cn("flex shrink-0 items-center gap-0.5 border-b border-line px-2", p.embedded ? "h-8" : "h-10")}>
        <div className={cn("min-w-0 flex-1 truncate", p.embedded ? "text-[11px] text-ink-3" : "text-[12.5px] font-semibold")}>
          {!p.embedded && "Playlist "}
          <span className="font-normal text-ink-4" title={p.folderMode ? "The playlist is the folder, in the same order. Change it and it becomes your own list." : "Your own list. Back to the folder: More, Back to this folder"}>
            {p.items.length} {p.items.length === 1 ? "item" : "items"}
            {p.folderMode ? " · the folder" : " · your list"}
          </span>
        </div>
        <button type="button" className={cn(btn, p.shuffle && "bg-accent/15 text-accent-fg")} onClick={p.onShuffle} title={p.tip(p.shuffle ? "Shuffle: on" : "Shuffle: off", "shuffle")} aria-pressed={p.shuffle} aria-label="Shuffle" data-testid="viewer-shuffle">
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M2 4.5h2.5c3 0 4 7 7 7H14M2 11.5h2.5c1 0 1.8-.8 2.5-2M9 6.5c.7-1.2 1.5-2 2.5-2H14M12.5 3l1.8 1.5-1.8 1.5M12.5 10l1.8 1.5-1.8 1.5" /></svg>
        </button>
        <button type="button" className={cn(btn, p.repeat !== "off" && "bg-accent/15 text-accent-fg")} onClick={p.onRepeat} title={p.tip(p.repeat === "off" ? "Repeat: off" : p.repeat === "one" ? "Repeat: this one" : "Repeat: the whole list", "repeat")} aria-label={`Repeat ${p.repeat}`} data-testid="viewer-repeat">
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

      {p.items.length > 0 && (
        <ListHeader
          cols={qcols}
          template={template}
          minWidth={0}
          gap={QGAP}
          pad={QPAD}
          sort={sortedNow ? spec : null}
          // A click sorts the list by that column (again: the other way round); Ctrl+Z puts the old order back.
          onSort={(col) => void applySort(col)}
          endPad={sbw}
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
        {p.items.length === 0 ? (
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
          <div style={{ height: p.items.length * ROW, position: "relative" }}>
            {onScreen.map((path, k) => {
              const i = first + k;
              const playing = i === cur;
              const gone = p.missing.has(path);
              return (
                <div
                  key={path}
                  role="option"
                  aria-selected={playing}
                  style={{ position: "absolute", top: i * ROW, height: ROW, left: 0, right: 0, display: "grid", gridTemplateColumns: template, columnGap: QGAP, paddingLeft: QPAD / 2, paddingRight: QPAD / 2 }}
                  className={cn(
                    "group/row cursor-pointer items-center text-[12px]",
                    playing ? "bg-accent/15 text-ink" : "text-ink-2 hover:bg-surface-2",
                    sel === i && "ring-1 ring-inset ring-accent/60",
                    drag?.from === i && "opacity-40",
                  )}
                  onClick={() => {
                    setSel(i);
                    p.onPlay(path);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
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
                    onPointerDown={(e) => startDrag(e, i)}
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
                    title={path}
                    className={cn(gone && "text-ink-4 line-through", playing && "font-semibold")}
                  />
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
                      p.onRemove(i);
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

      {p.hasPictures && (
        <div className="flex shrink-0 items-center gap-2 border-t border-line px-2 py-1.5 text-[12px]">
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
          <label className="ml-auto flex items-center gap-1 text-ink-3">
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
        </div>
      )}
      <div className="flex shrink-0 items-center gap-1 border-t border-line p-2">
        <button type="button" className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-md bg-surface-2 text-[12px] font-medium text-ink-2 hover:text-ink" onClick={p.onAdd} data-testid="viewer-playlist-add">
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5"><path d="M8 3v10M3 8h10" /></svg>
          Add files
        </button>
        <button type="button" className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-md bg-surface-2 text-[12px] font-medium text-ink-2 hover:text-ink" onClick={p.onAddFolder} title="Add a folder and the folders inside it" data-testid="viewer-playlist-add-folder">
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.4"><path d="M2 4.5h4l1.3 1.5H14v6.5H2zM8 8v3M6.5 9.5h3" /></svg>
          Add folder
        </button>
      </div>

      {menu && <PopMenu at={menu} label="Playlist item" items={rowItems(menu.i)} onClose={() => setMenu(null)} />}
      {colMenu && (
        <PopMenu
          at={colMenu}
          label="Playlist columns"
          onClose={() => setColMenu(null)}
          items={[
            ...QCOLS.filter((c) => !c.fixed).map((c) => ({ label: `${c.label}${isShown(QCOLS, lq.cols, c.id) ? "  ✓" : ""}`, run: () => setCols((x) => toggleColumn(QCOLS, x, c.id)) })),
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
            { label: "Open a playlist file (M3U)…", run: p.onOpenList },
            { label: "Save the playlist as M3U…", run: p.onSaveList, off: p.items.length === 0 },
            { label: "Bring back the list from last time", run: p.onRestoreLast, off: !p.hasLast },
            "-",
            { label: `Stop after the one playing${p.stopAfter ? "  ✓" : ""}`, run: p.onStopAfter },
            { label: "Mix the list once (shuffle the order)", run: () => {
              handOrder();
              p.onShuffleNow();
            }, off: p.items.length < 2 },
            ...(["name", "folder", "kind", "date", "size", "length"] as const).map((c) => ({
              label: `Sort by ${c === "folder" ? "folder, then name" : c === "kind" ? "kind: video, sound, pictures" : c}${sortedNow && spec.col === c ? (spec.desc ? "  \u25BC" : "  \u25B2") : ""}`,
              run: () => void applySort(c, sortedNow && spec.col === c ? undefined : DESC_FIRST.has(c) ? true : false),
              off: p.items.length < 2,
            })),
            { label: "Reverse the order", run: reverseList, off: p.items.length < 2 },
            { label: `Unsorted: your own order${!sortedNow ? "  \u2713" : ""}`, run: unsort, off: !sortedNow || !beforeSort },
            "-",
            { label: "Undo the last change to the list", run: p.onUndo, off: !p.canUndo },
            { label: "Redo", run: p.onRedo, off: !p.canRedo },
            { label: "Back to this folder", run: p.onReset, off: p.folderMode },
            { label: "Clear the list", run: p.onClear, off: p.items.length === 0, danger: true },
            "-",
            { label: `Pictures on rows (Ctrl+wheel: size)${lq.thumbs === "always" ? "  ✓" : ""}`, run: () => modulePrefs.setList("queue", { thumbs: lq.thumbs === "always" ? "off" : "always" }) },
            { label: `Compact rows${lq.density === "compact" ? "  ✓" : ""}`, run: () => modulePrefs.setList("queue", { density: lq.density === "compact" ? "comfortable" : "compact" }) },
            { label: `File extensions${lq.extensions ? "  ✓" : ""}`, run: () => modulePrefs.setList("queue", { extensions: !lq.extensions }) },
            { label: `Long names: cut the ${lq.names === "middle" ? "start" : lq.names === "start" ? "end" : "middle"} instead`, run: () => modulePrefs.setList("queue", { names: lq.names === "middle" ? "start" : lq.names === "start" ? "end" : "middle" }) },
          ]}
        />
      )}
    </div>
  );
}
