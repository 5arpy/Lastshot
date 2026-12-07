import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { formatDuration, formatRelativeTime } from "../lib/format";
import type { ClipMetadata } from "../lib/types";
import { cn } from "../utils/cn";
import { media } from "./media";
import type { EdProject } from "./project";
import { AUDIO_RE, IMAGE_RE, baseName, urlOf } from "./store";
import { Ico, I, Menu, type MenuItem, usePersist } from "./ui";
import { actTargets, arrowTarget, clickSelect } from "./binSelect";
import { editorTip } from "./keyTables";
import EmptyState from "../components/EmptyState";
import { buildClipMenuTree, subjectOf, type MenuNode, type ClipHandlers } from "../lib/clipActions";
import { describeQuery, matchClip, matchDiskEntry, matchName, parseQuery, queryEmpty } from "../lib/explorer";
import { rustQuery } from "../lib/fileSearch";
import { fs } from "../lib/files";
import { FilterFindSwitch } from "../components/ExplorerUi";
import { sharedHandlers } from "../lib/clipOps";
import { lastshot } from "../lib/bridge";
import SearchStatus from "../components/SearchStatus";
import { advance, NO_PROGRESS, type SearchProgress } from "../lib/searchProgress";

/**
 * The media list: library clips and the files this project uses. Drag one
 * (or several: click, Ctrl+click, Shift+click) onto the timeline (it lands
 * where you drop it), or double-click / Enter / + to put them at the
 * playhead. Cards take the keyboard (arrows, Enter, Delete, the menu key)
 * and a right-click menu.
 */

export const DRAG_TYPE = "application/x-lastshot-paths";

function Thumb({ path, src }: { path: string; src?: string | null }) {
  useSyncExternalStore((l) => media.subscribe(l), () => media.version);
  if (IMAGE_RE.test(path)) return <img src={urlOf(path)} alt="" draggable={false} className="h-full w-full object-cover" />;
  if (AUDIO_RE.test(path))
    return (
      <div className="grid h-full w-full place-items-center bg-emerald-900/40 text-emerald-300">
        <Ico d={I.music} className="h-5 w-5" />
      </div>
    );
  const url = src || media.thumb(path, 1, 1, 72);
  return url ? <img src={url} alt="" draggable={false} className="h-full w-full object-cover" /> : <div className="h-full w-full bg-surface-4" />;
}

type Row = { path: string; name: string; sub: string; thumb: string | null | undefined; fav: boolean; when: number; len: number };

export default function MediaBin({
  clips,
  searchRoots,
  p,
  onAdd,
  onImport,
  onDragPaths,
  focusProject,
  onRemoveFromBin,
  onReveal,
  say,
}: {
  clips: ClipMetadata[];
  /** Where Find looks (the clips folder and the linked folders). */
  searchRoots?: string[];
  p: EdProject;
  /** Changes when clips were sent to the bin: show "In project". */
  focusProject?: number;
  onAdd: (paths: string[]) => void;
  onImport: () => void;
  onDragPaths: (paths: string[] | null) => void;
  onRemoveFromBin?: (paths: string[]) => void;
  onReveal?: (path: string) => void;
  /** Says what a verb did (a toast). */
  say?: (tone: "ok" | "warn" | "err" | "info", title: string, body?: string) => void;
}) {
  const [tab, setTab] = usePersist<"library" | "project">("binTab", "library");
  useEffect(() => {
    if (focusProject) setTab("project");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusProject]);
  const [sort, setSort] = usePersist<"newest" | "name" | "longest" | "starred">("binSort", "newest");
  const [q, setQ] = useState("");
  // Filter (the clips list, in place) or Find (every file below the clips folders: music, pictures, videos not in the library). Never sticky.
  const [find, setFind] = useState(false);
  const [found, setFound] = useState<{ q: string; rows: Row[]; done: boolean; prog: SearchProgress }>({ q: "", rows: [], done: true, prog: NO_PROGRESS });
  // The query whose search was stopped (its results stay).
  const [stoppedQ, setStoppedQ] = useState("");
  const finding = tab === "library" && find && !!q.trim() && !queryEmpty(parseQuery(q)) && !!searchRoots?.length;
  useEffect(() => {
    if (!finding || !searchRoots) return;
    const text = q.trim();
    const pq = parseQuery(text);
    let rows: Row[] = [];
    let prog = NO_PROGRESS;
    if (stoppedQ === text) {
      setFound((f) => (f.q === text ? { ...f, done: true } : f));
      return;
    }
    setFound({ q: text, rows: [], done: false, prog });
    const id = window.setTimeout(() => {
      cancel = fs.searchStream(searchRoots, rustQuery(text), (b) => {
        const root = (path: string) => searchRoots.find((r) => path.toLowerCase().startsWith(r.toLowerCase())) ?? "";
        rows = rows.concat(
          b.items
            .filter((x) => !x.dir && matchDiskEntry(pq, { name: x.name, path: x.path, dir: false, size: x.size, modified: x.modifiedMs > 0 ? x.modifiedMs : undefined, created: x.createdMs && x.createdMs > 0 ? x.createdMs : undefined }))
            .map((x) => ({ path: x.path, name: x.name, sub: x.path.replace(/[\\/][^\\/]*$/, "").slice(root(x.path).length).replace(/^[\\/]+/, "") || baseName(root(x.path)) || "Save folder", thumb: clips.find((c) => c.path === x.path)?.thumbnail ?? null, fav: false, when: x.modifiedMs, len: 0 })),
        );
        prog = advance(prog, b);
        setFound({ q: text, rows: rows.slice(0, 500), done: b.done, prog });
      }, { limit: 500 });
    }, 120);
    let cancel = () => undefined as void;
    return () => {
      window.clearTimeout(id);
      cancel();
    };
  }, [finding, q, stoppedQ, searchRoots?.join("|")]); // eslint-disable-line react-hooks/exhaustive-deps
  const used = useMemo(() => {
    const seen = new Map<string, number>();
    for (const i of p.tl.items) if (i.path) seen.set(i.path, (seen.get(i.path) ?? 0) + 1);
    return seen;
  }, [p.tl.items]);
  const list = useMemo((): Row[] => {
    const pq = parseQuery(q);
    if (finding) return found.q === q.trim() ? found.rows : [];
    if (tab === "library") {
      const rows: Row[] = clips
        .filter((c) => matchClip(pq, c))
        .map((c) => ({ path: c.path, name: c.title, sub: `${formatDuration(c.duration_seconds)} · ${formatRelativeTime(c.created_unix_ms)}`, thumb: c.thumbnail, fav: !!c.favorite, when: c.created_unix_ms, len: c.duration_seconds }));
      const by: Record<typeof sort, (a: Row, b: Row) => number> = {
        newest: (a, b) => b.when - a.when,
        name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }),
        longest: (a, b) => b.len - a.len,
        starred: (a, b) => Number(b.fav) - Number(a.fav) || b.when - a.when,
      };
      return [...rows].sort(by[sort]);
    }
    // Files sent to the bin first (newest last sent on top), then the rest on the timeline.
    const binned = [...(p.bin ?? [])].reverse();
    const all = [...new Set([...binned, ...used.keys()])];
    return all
      .filter((path) => matchName(q, baseName(path)))
      .map((path) => ({ path, name: baseName(path), sub: used.has(path) ? `used ${used.get(path)}×` : "not on the timeline yet", thumb: clips.find((c) => c.path === path)?.thumbnail ?? null, fav: false, when: 0, len: 0 }));
  }, [tab, clips, used, q, p.bin, sort, finding, found]);
  const qSentence = describeQuery(q.trim()).sentence || q.trim();
  const total = tab === "library" ? clips.length : new Set([...(p.bin ?? []), ...used.keys()]).size;

  // Selection (click, Ctrl+click, Shift+click) and one keyboard cursor.
  const order = useMemo(() => list.map((m) => m.path), [list]);
  const [selState, setSelState] = useState<{ sel: string[]; anchor: string | null }>({ sel: [], anchor: null });
  const [cursor, setCursor] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  // Drop picks that left the list (tab, search or the file went away).
  useEffect(() => {
    setSelState((s) => (s.sel.every((x) => order.includes(x)) ? s : { ...s, sel: s.sel.filter((x) => order.includes(x)) }));
  }, [order]);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const cols = () => Math.max(1, (gridRef.current ? getComputedStyle(gridRef.current).gridTemplateColumns : "").split(" ").filter(Boolean).length);
  const focusCard = (path: string) => {
    setCursor(path);
    requestAnimationFrame(() => (gridRef.current?.querySelector(`[data-path="${CSS.escape(path)}"]`) as HTMLElement | null)?.focus());
  };
  const removable = (paths: string[]) => (tab === "project" && onRemoveFromBin ? paths.filter((x) => !used.has(x)) : []);
  const openMenu = (at: { x: number; y: number }, path: string) => {
    const targets = actTargets(order, selState.sel, path);
    if (!selState.sel.includes(path)) setSelState({ sel: [path], anchor: path });
    const rm = removable(targets);
    // The clip's verbs come from the one registry (same words, order and keys as Files, Home and the viewer).
    const handlers: ClipHandlers = {
      ...sharedHandlers({ say: say ?? (() => undefined) }),
      "add-to-edit": () => onAdd(targets),
      ...(onReveal ? { "show-folder": () => onReveal(path) } : {}),
      ...(onRemoveFromBin ? { "remove-from-bin": () => onRemoveFromBin(rm) } : {}),
    };
    const subject = subjectOf(targets, { library: (x) => clips.some((c) => c.path === x), native: lastshot.isTauri(), busy: rm.length ? undefined : { "remove-from-bin": tab === "library" ? "Only the In project list can be edited" : "It is on the timeline" } });
    const conv = (r: MenuNode): MenuItem => (r === "-" ? { sep: true, label: "" } : r.sub ? { label: r.label, disabled: r.off, sub: r.sub.map(conv) } : { label: r.label, key: r.key, disabled: r.off, danger: r.danger, hint: r.title, run: () => r.run() });
    const items: MenuItem[] = buildClipMenuTree("editor-bin", subject, handlers).map(conv);
    setMenu({ ...at, items });
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1 border-b border-line px-2 py-1.5">
        {(["library", "project"] as const).map((t) => (
          <button key={t} type="button" onClick={() => setTab(t)} className={cn("rounded-md px-2 py-1 text-[11.5px] font-medium", tab === t ? "bg-surface-4 text-ink" : "text-ink-3 hover:text-ink")}>
            {t === "library" ? "Clips" : "In project"}
          </button>
        ))}
        <span className="flex-1" />
        <button type="button" onClick={onImport} title={`${editorTip("Add files")}: videos, pictures, music`} className="inline-flex h-7 items-center gap-1 rounded-md bg-accent px-2 text-[11.5px] font-semibold text-white hover:bg-accent-hover">
          <Ico d={I.plus} className="h-3.5 w-3.5" /> Add files
        </button>
      </div>
      <div className="flex items-center gap-1 px-2 py-1.5">
        <span className="relative flex min-w-0 flex-1 items-center">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === "f" && tab === "library" && searchRoots?.length) {
                e.preventDefault();
                e.stopPropagation();
                setFind((v) => !v);
              } else if ((e.key === "Enter" || e.key === "ArrowDown") && list[0]) {
                // Enter or Down: into the cards, on the first one (Enter there adds it at the playhead).
                e.preventDefault();
                setSelState({ sel: [list[0].path], anchor: list[0].path });
                focusCard(list[0].path);
              }
            }}
            placeholder={tab === "project" ? "Filter the project's files" : find ? "Find files in your Save and Added folders" : "Filter clips, games, tags"}
            aria-label="Search the media"
            title={find ? "Find: every file in your Save and Added folders (music, pictures, videos), .mp3, kind:music, >20mb. Ctrl+F: back to filter" : "Filter: the clips list as you type (game:x, tag:y, .mp4, >20mb, -word). Ctrl+F: find files in your Save and Added folders"}
            className="min-w-0 flex-1 rounded-md border border-line bg-surface-2 py-1 pl-2 pr-6 text-[11.5px] text-ink placeholder:text-ink-4 focus:border-accent focus:outline-none"
          />
          {q && (
            <button type="button" aria-label="Clear search" title="Clear the search" onMouseDown={(e) => e.preventDefault()} onClick={() => setQ("")} className="absolute right-1 grid h-5 w-5 place-items-center rounded text-[10px] text-ink-3 hover:bg-surface-4 hover:text-ink">
              ✕
            </button>
          )}
        </span>
        {tab === "library" && !!searchRoots?.length && <FilterFindSwitch find={find} onFlip={() => setFind((v) => !v)} findTip="Find: every file in your Save and Added folders" filterTip="Filter: the clips list only" />}
        {tab === "library" && !find && (
          <select value={sort} onChange={(e) => setSort(e.target.value as typeof sort)} title="Sort the clips" aria-label="Sort the clips" className="w-[72px] shrink-0 rounded-md border border-line bg-surface-2 px-1 py-1 text-[11px] text-ink-2 focus:border-accent focus:outline-none">
            <option value="newest">Newest</option>
            <option value="name">Name</option>
            <option value="longest">Longest</option>
            <option value="starred">Starred</option>
          </select>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {q.trim() && finding && found.q === q.trim() && (
          <div className="mb-1.5 flex min-w-0 text-[10.5px] text-ink-4" data-testid="editor-bin-count" title={qSentence}>
            <SearchStatus
              place="your Save and Added folders"
              p={found.prog}
              found={list.length}
              running={!found.done}
              stopped={stoppedQ === q.trim()}
              onStop={() => setStoppedQ(q.trim())}
              onAgain={() => setStoppedQ("")}
              className={undefined}
              done={`${list.length} found in your Save and Added folders`}
            />
          </div>
        )}
        {q.trim() && !finding && list.length > 0 && (
          <div className="mb-1.5 text-[10.5px] text-ink-4" data-testid="editor-bin-count" title={qSentence}>
            {`${list.length} of ${total}`}
          </div>
        )}
        {list.length === 0 && !(finding && !found.done) && !(finding && found.q !== q.trim()) && !(finding && stoppedQ === q.trim()) && (
          <EmptyState
            compact
            testid="editor-bin-empty"
            title={q ? (finding ? `Nothing matches ${qSentence} in your Save and Added folders` : `No ${tab === "library" ? "clip" : "file"} matches ${qSentence}`) : tab === "library" ? "No clips yet." : "Nothing here yet."}
            why={q ? undefined : tab === "library" ? "Use Save replay, or add videos, pictures and audio." : "Files you send to the editor (Send to editor, in the viewer's menu) and files on the timeline show here."}
            actions={q ? [{ label: "Clear search", run: () => setQ("") }, ...(tab === "library" && !find && searchRoots?.length ? [{ label: "Find files", run: () => setFind(true) }] : [])] : [{ label: "Add files", run: onImport }]}
          />
        )}

        <div ref={gridRef} role="listbox" aria-multiselectable="true" aria-label="Media" className="grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-2">
          {list.map((m, idx) => {
            const picked = selState.sel.includes(m.path);
            return (
              <div
                key={m.path}
                data-path={m.path}
                data-testid="bin-card"
                role="option"
                aria-selected={picked}
                tabIndex={cursor !== null && order.includes(cursor) ? (cursor === m.path ? 0 : -1) : idx === 0 ? 0 : -1}
                draggable
                onDragStart={(e) => {
                  const paths = actTargets(order, selState.sel, m.path);
                  if (!picked) setSelState({ sel: [m.path], anchor: m.path });
                  // Only the app's own type: a text/plain path would paste into any text box.
                  e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(paths));
                  e.dataTransfer.effectAllowed = "copy";
                  onDragPaths(paths);
                }}
                onDragEnd={() => onDragPaths(null)}
                onClick={(e) => {
                  setCursor(m.path);
                  setSelState((s) => clickSelect(order, s, m.path, { ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey }));
                }}
                onDoubleClick={() => onAdd(actTargets(order, selState.sel, m.path))}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  openMenu({ x: e.clientX, y: e.clientY }, m.path);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onAdd(actTargets(order, selState.sel, m.path));
                  } else if (e.key === " " && (e.ctrlKey || e.metaKey)) {
                    // Space plays in the editor, whatever was clicked last; Ctrl+Space picks a card (Ctrl+click's twin).
                    e.preventDefault();
                    e.stopPropagation();
                    setSelState((s) => clickSelect(order, s, m.path, { ctrl: true }));
                  } else if (e.key === "Delete" || e.key === "Backspace") {
                    // Never falls through to the timeline's Delete.
                    e.preventDefault();
                    e.stopPropagation();
                    const rm = removable(actTargets(order, selState.sel, m.path));
                    if (rm.length) onRemoveFromBin?.(rm);
                  } else if ((e.key === "a" || e.key === "A") && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    e.stopPropagation();
                    setSelState({ sel: [...order], anchor: order[0] ?? null });
                  } else if ((e.key === "d" || e.key === "D") && (e.ctrlKey || e.metaKey)) {
                    // Duplicate belongs to the timeline selection, not to a card.
                    e.preventDefault();
                    e.stopPropagation();
                  } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
                    e.preventDefault();
                    e.stopPropagation();
                    const r = e.currentTarget.getBoundingClientRect();
                    openMenu({ x: r.left + 12, y: r.top + 12 }, m.path);
                  } else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) {
                    e.preventDefault();
                    e.stopPropagation();
                    const to = order[arrowTarget(order.length, idx, e.key, cols())];
                    if (!to) return;
                    focusCard(to);
                    setSelState((s) => clickSelect(order, s, to, { shift: e.shiftKey, ctrl: false }));
                  }
                }}
                title={`${m.name}\nDrag onto the timeline, or double-click / Enter to add at the playhead. Ctrl or Shift+click picks several; right-click for more`}
                className={cn(
                  "group relative cursor-grab overflow-hidden rounded-md border bg-surface-2 outline-none hover:border-accent/60 focus-visible:ring-2 focus-visible:ring-accent",
                  picked ? "border-accent ring-1 ring-accent/60" : "border-line",
                )}
              >
                <div className="relative aspect-video w-full overflow-hidden">
                  <Thumb path={m.path} src={m.thumb} />
                  {used.has(m.path) && tab === "library" && <span className="absolute left-1 top-1 rounded bg-black/70 px-1 text-[9px] text-white">in project</span>}
                  {m.fav && (
                    <span className="absolute right-1 top-1 text-[10px] text-amber-400" role="img" aria-label="Starred" title="Starred">
                      ★
                    </span>
                  )}
                  {tab === "project" && onRemoveFromBin && !used.has(m.path) && (
                    <button
                      type="button"
                      tabIndex={-1}
                      title="Remove from the media bin (the file stays)"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemoveFromBin([m.path]);
                      }}
                      aria-label="Remove from the media bin"
                      className="absolute right-1 top-1 grid h-5 w-5 place-items-center rounded-full bg-black/70 text-[11px] text-white opacity-0 outline-none hover:bg-red-500 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent group-focus-within:opacity-100 group-hover:opacity-100"
                    >
                      <span aria-hidden="true">×</span>
                    </button>
                  )}
                  <button
                    type="button"
                    tabIndex={-1}
                    title="Add at the playhead"
                    onClick={(e) => {
                      e.stopPropagation();
                      onAdd([m.path]);
                    }}
                    aria-label="Add at the playhead"
                    className="absolute bottom-1 right-1 grid h-6 w-6 place-items-center rounded-full bg-accent text-white opacity-0 shadow group-focus-within:opacity-100 group-hover:opacity-100 focus:opacity-100"
                  >
                    <Ico d={I.plus} className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="px-1.5 py-1">
                  <div className="truncate text-[11px] font-medium text-ink">{m.name}</div>
                  <div className="truncate font-mono text-[9.5px] text-ink-4">{m.sub}</div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
      {menu && <Menu at={menu} items={menu.items} onClose={() => setMenu(null)} />}
    </div>
  );
}
