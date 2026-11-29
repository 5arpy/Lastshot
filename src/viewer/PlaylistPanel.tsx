/**
 * The playlist panel: the queue as a list you can reorder by dragging, add
 * files to (button or drop), remove from, shuffle and repeat. Hidden by
 * default (P). Long lists are windowed, so 5000 files stay light.
 */
import { useEffect, useRef, useState } from "react";
import PopMenu, { type PopMenuItem } from "../components/PopMenu";
import { cn } from "../utils/cn";
import { baseName, dirOf, findByTyping, kindOf, type Repeat, type SortBy } from "./playlist";
import { MediaThumb } from "../fileview/thumbs";
import { NameCell } from "../fileview/NameCell";
import { factsOfPath, useFacts } from "../fileview/facts";
import { modulePrefs, rowHeight, THUMB_MAX, THUMB_MIN, useModulePrefs } from "../fileview/prefs";
import { formatDuration } from "../lib/format";
import ListHeader from "../fileview/ListHeader";
import { gridTemplate, isShown, moveColumn, setWidth, toggleColumn, visibleColumns, type ColumnDef } from "../fileview/columns";
import EmptyState from "../components/EmptyState";

const folderName = (path: string) => baseName(dirOf(path)) || dirOf(path);
const KIND_WORD = { video: "Video", audio: "Audio", picture: "Picture" } as const;
/** The playlist's columns (the same model as Files and the Folder tab): the name, then what you choose. */
const QCOLS: ColumnDef<string>[] = [
  { id: "name", label: "Name", width: 120, min: 80, fixed: true, sortValue: (x) => baseName(x).toLowerCase(), text: (x) => baseName(x) },
  { id: "length", label: "Length", width: 54, min: 40, max: 120, align: "right" },
  { id: "folder", label: "Folder", width: 110, min: 50, max: 400, hiddenByDefault: true, sortValue: (x) => folderName(x).toLowerCase(), text: folderName },
  { id: "kind", label: "Kind", width: 60, min: 40, max: 120, hiddenByDefault: true, sortValue: (x) => kindOf(x), text: (x) => KIND_WORD[kindOf(x) as keyof typeof KIND_WORD] ?? "" },
];
const QGAP = 8;
const QPAD = 8;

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
  onSort: (by: SortBy) => void;
  onShuffleNow: () => void;
  stopAfter: boolean;
  onStopAfter: () => void;
  canUndo: boolean;
  onUndo: () => void;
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
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; i: number } | null>(null);
  const [listMenu, setListMenu] = useState<{ x: number; y: number } | null>(null);
  const [colMenu, setColMenu] = useState<{ x: number; y: number } | null>(null);
  const [liveW, setLiveW] = useState<{ id: string; w: number } | null>(null);
  const qcols = visibleColumns(QCOLS, lq.cols).map((c) => (liveW && liveW.id === c.def.id ? { ...c, width: liveW.w } : c));
  const template = gridTemplate(qcols);
  const setCols = (f: (c: typeof lq.cols) => typeof lq.cols) => modulePrefs.setList("queue", (l) => ({ cols: f(l.cols) }));
  const [sel, setSel] = useState(-1);
  const [interval, setIntervalText] = useState(String(p.slideshow.interval));
  useEffect(() => setIntervalText(String(p.slideshow.interval)), [p.slideshow.interval]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setH(el.clientHeight));
    ro.observe(el);
    setH(el.clientHeight);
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
      if (to !== from) p.onMove(from, to);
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
      p.onMove(i, i + 1);
      go(i + 1);
    } else if (e.key === "ArrowUp" && e.altKey) {
      p.onMove(i, i - 1);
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

  const rowItems = (i: number): PopMenuItem[] => [
    { label: "Play now", run: () => p.onPlay(p.items[i]) },
    { label: "Play next", run: () => p.onPlayNext(p.items[i]), off: p.items[i] === p.current },
    { label: "Show in folder", run: () => p.onReveal(p.items[i]) },
    { label: "Copy the path", run: () => p.onCopyPath(p.items[i]) },
    "-",
    { label: "Move to the top", run: () => p.onMove(i, 0), off: i === 0 },
    { label: "Move to the end", run: () => p.onMove(i, p.items.length - 1), off: i === p.items.length - 1 },
    "-",
    { label: "Remove from the list (the file stays)", run: () => p.onRemove(i) },
  ];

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
          sort={null}
          // A playlist is your order: a column click sorts it once (Ctrl+Z puts it back).
          onSort={(col) => p.items.length > 1 && p.onSort(col === "folder" ? "folder" : col === "kind" ? "type" : "name")}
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
            className={cn("flex h-7 items-center gap-1.5 rounded-md px-2 font-medium hover:bg-surface-2", p.slideshow.on ? "bg-accent/15 text-accent-fg" : "text-ink-2")}
            onClick={p.onSlideshow}
            title={p.tip("Slideshow: pictures advance by themselves", "slideshow")}
            aria-pressed={p.slideshow.on}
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
            { label: "Mix the list once (shuffle the order)", run: p.onShuffleNow, off: p.items.length < 2 },
            { label: "Sort by name", run: () => p.onSort("name"), off: p.items.length < 2 },
            { label: "Sort by folder, then name", run: () => p.onSort("folder"), off: p.items.length < 2 },
            { label: "Sort by kind: video, audio, pictures", run: () => p.onSort("type"), off: p.items.length < 2 },
            { label: "Reverse the order", run: () => p.onSort("reverse"), off: p.items.length < 2 },
            "-",
            { label: "Undo the last change to the list", run: p.onUndo, off: !p.canUndo },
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
