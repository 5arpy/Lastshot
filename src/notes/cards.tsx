/**
 * Cards in a note: a clip, a file, a live folder. They are linked, never
 * copied: a clip is found by its library entry (path, else the moment it was
 * made and its size), a file by its NTFS id as well, so a card follows the
 * file when it is renamed or moved and says so plainly when it cannot.
 * A card never runs a program and never decodes video until it is clicked.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { keyOf } from "../lib/libraryStore";
import { fs, type FsEntry } from "../lib/files";
import { clock } from "../lib/timefmt";
import { formatBytes, formatRelativeTime } from "../lib/format";
import { shownPath } from "../lib/pathDisplay";
import { inLastshot } from "../lib/fileKinds";
import { MediaThumb, Thumb } from "../fileview/thumbs";
import { cn } from "../utils/cn";
import { cardFields, cardRaw, parseStamp, type CardKind } from "./md";
import { notesApi, type StatA } from "./api";
import { useHost } from "./host";
import { popMenu } from "./menu";

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
const folderOf = (p: string) => p.replace(/[\\/][^\\/]*$/, "");

export interface CardProps {
  kind: CardKind;
  raw: string;
  /** Replace the card's text (healing a path, a new view setting). */
  onRaw: (raw: string) => void;
  onRemove: () => void;
  /** Hand the user a way to put new text above or below (the gap between blocks). */
  seen?: number;
  onSeen?: (ts: number) => void;
  noteName: string;
}

const Pill = ({ children, tone = "plain", title }: { children: ReactNode; tone?: "plain" | "warn" | "ok" | "err"; title?: string }) => (
  <span title={title} className={cn("rounded-full px-1.5 py-px text-[10.5px] font-medium", tone === "plain" && "bg-surface-4 text-ink-3", tone === "warn" && "bg-amber-100 text-amber-800", tone === "ok" && "bg-emerald-100 text-emerald-800", tone === "err" && "bg-red-100 text-red-800")}>
    {children}
  </span>
);

const Btn = ({ children, onClick, title, primary, disabled }: { children: ReactNode; onClick: (e: React.MouseEvent) => void; title?: string; primary?: boolean; disabled?: boolean }) => (
  <button
    type="button"
    disabled={disabled}
    title={title}
    onClick={onClick}
    className={cn("h-7 rounded-md px-2.5 text-[12px] font-semibold disabled:opacity-40", primary ? "bg-accent text-white hover:bg-accent-hover" : "border border-line-2 bg-surface text-ink-2 hover:bg-surface-4")}
  >
    {children}
  </button>
);

/** What a card knows about its file right now. */
type Where = { state: "checking" } | { state: "ok" } | { state: "moved"; path: string } | { state: "missing" } | { state: "drive"; letter: string };

/**
 * Finds the file a card points at. Library clips first (cheap, in memory),
 * then the disk: by path, by the NTFS id kept in the card.
 */
function useWhere(path: string, fid: string, made: number, size: number, isClip: boolean) {
  const host = useHost();
  const [where, setWhere] = useState<Where>({ state: "checking" });
  const [stat, setStat] = useState<StatA | null>(null);
  const byPath = useMemo(() => {
    const k = keyOf(path);
    return host.clips.find((c) => keyOf(c.path) === k) ?? null;
  }, [host.clips, path]);
  const byMade = useMemo(() => {
    if (byPath || !isClip || !made || !size) return null;
    return host.clips.find((c) => c.created_unix_ms === made && c.size_bytes === size) ?? null;
  }, [host.clips, byPath, isClip, made, size]);
  useEffect(() => {
    let alive = true;
    if (byPath) {
      setWhere({ state: "ok" });
      return;
    }
    if (byMade) {
      setWhere({ state: "moved", path: byMade.path });
      return;
    }
    if (isClip && !host.libReady) return;
    void notesApi
      .stat([{ path, fileId: fid || null }])
      .then(([a]) => {
        if (!alive || !a) return;
        setStat(a);
        if (a.movedTo) setWhere({ state: "moved", path: a.movedTo });
        else if (a.exists) setWhere({ state: "ok" });
        else if (a.driveGone) setWhere({ state: "drive", letter: path.slice(0, 2).toUpperCase() });
        else setWhere({ state: "missing" });
      })
      .catch(() => alive && setWhere({ state: "missing" }));
    return () => {
      alive = false;
    };
  }, [path, fid, byPath, byMade, isClip, host.libReady]);
  return { where, stat, clip: byPath ?? byMade };
}

/** The card's file id is noted once, so a later move can be followed. */
function useKeepId(raw: string, fid: string, id: string | null | undefined, onRaw: (raw: string) => void, kind: CardKind, ready: boolean) {
  const did = useRef(false);
  useEffect(() => {
    if (did.current || fid || !id || !ready) return;
    did.current = true;
    const f = cardFields(raw);
    onRaw(cardRaw(kind, { ...f, fid: id }));
  }, [raw, fid, id, onRaw, kind, ready]);
}

function CardMenu(e: React.MouseEvent, items: { label: string; run: () => void; off?: boolean }[]) {
  e.preventDefault();
  e.stopPropagation();
  popMenu(e.clientX, e.clientY, items);
}

// ------------------------------------------------------------ clip

export function ClipCard({ raw, onRaw, onRemove }: CardProps) {
  const host = useHost();
  const f = useMemo(() => cardFields(raw), [raw]);
  const made = Number(f.made) || 0;
  const size = Number(f.size) || 0;
  const { where, stat, clip } = useWhere(f.path ?? "", f.fid ?? "", made, size, true);
  const [fid, setFid] = useState<string | null>(null);
  useEffect(() => {
    if (!f.path || f.fid || where.state !== "ok") return;
    void notesApi.stat([{ path: clip?.path ?? f.path }]).then(([a]) => setFid(a?.fileId ?? null));
  }, [f.path, f.fid, where.state, clip?.path]);
  useKeepId(raw, f.fid ?? "", fid, onRaw, "clip", true);
  // A moved clip heals the card's path: the note says where it is now.
  useEffect(() => {
    if (where.state === "moved" && where.path && keyOf(where.path) !== keyOf(f.path ?? "")) onRaw(cardRaw("clip", { ...f, path: where.path }));
  }, [where, f, onRaw]);

  const path = clip?.path ?? (where.state === "moved" ? where.path : f.path ?? "");
  const at = f.at ? parseStamp(f.at) ?? Number(f.at) ?? 0 : 0;
  const inT = f.in ? parseStamp(f.in) ?? Number(f.in) : null;
  const outT = f.out ? parseStamp(f.out) ?? Number(f.out) : null;
  const len = clip?.duration_seconds ?? (Number(f.len) || 0);
  const title = clip?.title || f.title || baseName(f.path ?? "");
  const gone = where.state === "missing" || where.state === "drive";
  const open = (e: { ctrlKey?: boolean; metaKey?: boolean; button?: number }, t?: number) => {
    if (gone) return host.toast("info", "This clip is not at its place", where.state === "drive" ? `Plug in drive ${(where as { letter: string }).letter} and try again.` : "Find it again with Locate, or remove the card.");
    host.openViewer(path, { at: t ?? (inT ?? at ?? 0), newTab: !!(e.ctrlKey || e.metaKey || e.button === 1) });
  };
  const marks = (clip?.markers ?? []).slice(0, 8);
  const locate = () => host.openAddress(folderOf(f.path ?? "") || "lastshot://clips", true);
  return (
    <div
      data-testid="note-clip-card"
      className={cn("group/card relative flex gap-3 rounded-lg border bg-surface-3 p-2 pr-3", gone ? "border-amber-300" : "border-line-2")}
      onContextMenu={(e) =>
        CardMenu(e, [
          { label: "Play", run: () => open({}) , off: gone },
          { label: "Open in a new tab", run: () => open({ ctrlKey: true }), off: gone },
          { label: "Show in folder", run: () => host.reveal(path), off: gone },
          { label: "Copy path", run: () => void navigator.clipboard?.writeText(path) },
          { label: "Remove card (the clip stays)", run: onRemove },
        ])
      }
      draggable={!gone}
      onDragStart={(e) => {
        e.preventDefault();
        void fs.startDrag([path]).catch(() => undefined);
      }}
    >
      <button
        type="button"
        onClick={(e) => open(e)}
        onAuxClick={(e) => e.button === 1 && open(e)}
        title={gone ? "Not found" : `Play ${title}${inT ? ` from ${clock(inT)}` : ""} (Ctrl+click: new tab)`}
        className="relative h-[72px] w-[128px] shrink-0 overflow-hidden rounded-md bg-surface-4 outline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        {!gone && <Thumb path={path} have={clip?.thumbnail} />}
        {!gone && (
          <span className="absolute inset-0 flex items-center justify-center bg-black/0 opacity-0 transition group-hover/card:bg-black/25 group-hover/card:opacity-100" aria-hidden="true">
            <svg viewBox="0 0 16 16" className="h-7 w-7 text-white drop-shadow"><path d="M5 3.2v9.6L13 8z" fill="currentColor" /></svg>
          </span>
        )}
        {len > 0 && <span className="absolute bottom-1 right-1 rounded bg-black/70 px-1 text-[10.5px] font-medium text-white">{clock(len)}</span>}
      </button>
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-semibold text-ink">{title}</span>
          {clip?.writing && <Pill tone="warn">recording</Pill>}
          {where.state === "moved" && <Pill tone="ok" title="The file moved; the card found it again">found at its new place</Pill>}
          {where.state === "missing" && <Pill tone="warn">not found</Pill>}
          {where.state === "drive" && <Pill tone="warn">drive {where.letter} not connected</Pill>}
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-ink-4">
          {clip?.game && <span>{clip.game}</span>}
          {(clip?.size_bytes ?? size) > 0 && <span>{formatBytes(clip?.size_bytes ?? size)}</span>}
          {clip && <span>{formatRelativeTime(clip.created_unix_ms)}</span>}
          {clip && clip.height > 0 && <span>{clip.height}p</span>}
          {inT !== null && <Pill title="This card plays this part">{clock(inT)}{outT !== null ? `–${clock(outT)}` : ""}</Pill>}
        </div>
        {marks.length > 0 && (
          <div className="flex flex-wrap items-center gap-1" aria-label="Marked moments">
            <span className="text-[10.5px] text-ink-5">Marks</span>
            {marks.map((m) => (
              <button key={m} type="button" onClick={(e) => open(e, m)} className="rounded bg-accent-wash px-1 font-mono text-[10.5px] font-semibold text-accent-fg hover:bg-accent hover:text-white" title={`Play from ${clock(m)}`}>
                {clock(m)}
              </button>
            ))}
          </div>
        )}
        {gone && (
          <div className="flex items-center gap-1.5 text-[11.5px] text-amber-800">
            <span className="min-w-0 truncate" title={shownPath(f.path)}>{shownPath(f.path)}</span>
            <Btn onClick={locate}>Locate</Btn>
          </div>
        )}
      </div>
      <button type="button" onClick={onRemove} title="Remove this card (the clip stays in your library)" aria-label="Remove card" className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded text-ink-5 opacity-0 hover:bg-surface-4 hover:text-ink focus-visible:opacity-100 group-hover/card:opacity-100">
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M4 4l8 8M12 4l-8 8" /></svg>
      </button>
      {stat?.size === 0 && where.state === "ok" && !clip && <span className="sr-only">empty file</span>}
    </div>
  );
}

// ------------------------------------------------------------ file

export function FileCard({ raw, onRaw, onRemove }: CardProps) {
  const host = useHost();
  const f = useMemo(() => cardFields(raw), [raw]);
  const { where, stat } = useWhere(f.path ?? "", f.fid ?? "", 0, 0, false);
  useKeepId(raw, f.fid ?? "", stat?.fileId, onRaw, "file", where.state === "ok");
  useEffect(() => {
    if (where.state === "moved" && keyOf(where.path) !== keyOf(f.path ?? "")) onRaw(cardRaw("file", { ...f, path: where.path }));
  }, [where, f, onRaw]);
  const path = where.state === "moved" ? where.path : f.path ?? "";
  const dir = !!stat?.dir || f.dir === "1";
  const name = baseName(path);
  const gone = where.state === "missing" || where.state === "drive";
  // The open router decides (a document or video opens in Lastshot; a program is only shown in its folder).
  const shown = !dir && inLastshot(path);
  const open = (e: { ctrlKey?: boolean; metaKey?: boolean }) => {
    if (gone) return;
    if (dir) host.openAddress(path, !!(e.ctrlKey || e.metaKey));
    else host.openFile(path, e.ctrlKey || e.metaKey ? { newTab: true } : undefined);
  };
  return (
    <div
      data-testid="note-file-card"
      className={cn("group/card relative flex items-center gap-3 rounded-lg border bg-surface-3 p-2 pr-3", gone ? "border-amber-300" : "border-line-2")}
      onContextMenu={(e) =>
        CardMenu(e, [
          { label: dir ? "Open folder" : "Open", run: () => open({}), off: gone },
          { label: "Open in a new tab", run: () => open({ ctrlKey: true }), off: gone || (!dir && !shown) },
          { label: "Open with Windows app", run: () => host.openDefault(path), off: gone || dir },
          { label: "Show in folder", run: () => host.reveal(path), off: gone },
          { label: "Copy path", run: () => void navigator.clipboard?.writeText(path) },
          { label: "Remove card (the file stays)", run: onRemove },
        ])
      }
      draggable={!gone}
      onDragStart={(e) => {
        e.preventDefault();
        void fs.startDrag([path]).catch(() => undefined);
      }}
    >
      <button type="button" onClick={open} className="h-[52px] w-[68px] shrink-0 overflow-hidden rounded-md bg-surface-4" title={dir ? "Open the folder" : shown ? "Open" : "Open (a program is only shown in its folder)"}>
        {!gone && <MediaThumb path={path} dir={dir} />}
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-[13px] font-semibold text-ink">{name}</span>
          {where.state === "moved" && <Pill tone="ok" title="The file moved; the card found it again">found at its new place</Pill>}
          {where.state === "missing" && <Pill tone="warn">not found</Pill>}
          {where.state === "drive" && <Pill tone="warn">drive {where.letter} not connected</Pill>}
        </div>
        <div className="truncate text-[11.5px] text-ink-4" title={shownPath(path)}>
          {gone ? shownPath(f.path) : [shownPath(folderOf(path)), !dir && stat ? formatBytes(stat.size) : "", stat?.modifiedMs ? formatRelativeTime(stat.modifiedMs) : ""].filter(Boolean).join("  ·  ")}
        </div>
      </div>
      {gone && <Btn onClick={() => host.openAddress(folderOf(f.path ?? "") || "lastshot://clips", true)}>Locate</Btn>}
      <button type="button" onClick={onRemove} title="Remove this card (the file stays where it is)" aria-label="Remove card" className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-ink-5 opacity-0 hover:bg-surface-4 hover:text-ink focus-visible:opacity-100 group-hover/card:opacity-100">
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M4 4l8 8M12 4l-8 8" /></svg>
      </button>
    </div>
  );
}

// ------------------------------------------------------------ live folder

type SortKey = "date" | "name" | "size" | "type";
const PAGE = 120;

export function sortEntries(list: FsEntry[], key: SortKey, desc: boolean): FsEntry[] {
  const ext = (n: string) => (n.lastIndexOf(".") > 0 ? n.slice(n.lastIndexOf(".") + 1).toLowerCase() : "");
  const cmp = (a: FsEntry, b: FsEntry) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1;
    switch (key) {
      case "name":
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
      case "size":
        return a.size - b.size;
      case "type":
        return ext(a.name).localeCompare(ext(b.name)) || a.name.localeCompare(b.name, undefined, { numeric: true });
      default:
        return a.modifiedMs - b.modifiedMs;
    }
  };
  const s = [...list].sort(cmp);
  if (!desc) return s;
  // Descending keeps folders first.
  return [...s.filter((e) => e.dir), ...s.filter((e) => !e.dir).reverse()];
}

export function filterEntries(list: FsEntry[], text: string): FsEntry[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return list;
  return list.filter((e) => {
    const n = e.name.toLowerCase();
    return words.every((w) => {
      const m = /^([<>])(\d+(?:\.\d+)?)\s*(kb|mb|gb)$/.exec(w);
      if (m) {
        const v = Number(m[2]) * ({ kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }[m[3] as "kb"] ?? 1);
        return m[1] === ">" ? e.size > v : e.size < v;
      }
      return n.includes(w);
    });
  });
}

export function FolderBlock({ raw, onRaw, onRemove, seen, onSeen }: CardProps) {
  const host = useHost();
  const f = useMemo(() => cardFields(raw), [raw]);
  const path = f.path ?? "";
  const sort = (["date", "name", "size", "type"].includes(f.sort) ? f.sort : "date") as SortKey;
  const desc = f.order ? f.order === "desc" : sort === "date" || sort === "size";
  const view = f.view === "grid" ? "grid" : "list";
  const [filter, setFilter] = useState(f.filter ?? "");
  const [entries, setEntries] = useState<FsEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const loadedAt = useRef(0);
  const seenAtOpen = useRef(seen ?? 0);
  const set = (patch: Record<string, string>) => onRaw(cardRaw("folder", { ...f, ...patch }));

  const load = useCallback(() => {
    if (!path) return;
    const t0 = Date.now();
    setBusy(true);
    fs.listDir(path)
      .then((l) => {
        setEntries(l);
        setErr(null);
      })
      .catch((e) => {
        setErr(/not found|cannot find|os error 3|os error 2/i.test(String(e)) ? "This folder is not there (moved, renamed, or its drive is not connected)." : `Cannot read this folder: ${String(e)}`);
      })
      .finally(() => {
        setBusy(false);
        loadedAt.current = Date.now() - t0;
      });
  }, [path]);
  useEffect(() => {
    load();
  }, [load]);
  // Fresh when the window is looked at again, and slowly while this block is on screen (not at all in the background).
  useEffect(() => {
    if (!host.active) return;
    const el = rootRef.current;
    let on = false;
    const io = new IntersectionObserver((e) => (on = !!e[0]?.isIntersecting));
    if (el) io.observe(el);
    const tick = () => {
      if (on && document.visibilityState === "visible" && loadedAt.current < 400) load();
    };
    const id = window.setInterval(tick, 15000);
    const vis = () => document.visibilityState === "visible" && tick();
    document.addEventListener("visibilitychange", vis);
    return () => {
      io.disconnect();
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", vis);
    };
  }, [host.active, load]);
  // "Seen" moves on when the block has been looked at for a moment.
  useEffect(() => {
    if (!entries || !onSeen) return;
    const t = window.setTimeout(() => onSeen(Date.now()), 4000);
    return () => window.clearTimeout(t);
  }, [entries, onSeen]);

  const shown = useMemo(() => filterEntries(entries ?? [], filter), [entries, filter]);
  const sorted = useMemo(() => sortEntries(shown, sort, desc), [shown, sort, desc]);
  const visible = sorted.slice(0, limit);
  const fresh = (e: FsEntry) => seenAtOpen.current > 0 && !e.dir && e.modifiedMs > seenAtOpen.current;
  const newCount = useMemo(() => (entries ?? []).filter(fresh).length, [entries]);
  const openEntry = (e: FsEntry, ev: { ctrlKey?: boolean; metaKey?: boolean }) => {
    if (e.dir) host.openAddress(e.path, !!(ev.ctrlKey || ev.metaKey));
    else host.openFile(e.path, ev.ctrlKey || ev.metaKey ? { newTab: true } : undefined);
  };
  const sortBtn = (k: SortKey, label: string) => (
    <button
      key={k}
      type="button"
      onClick={() => set(k === sort ? { order: desc ? "asc" : "desc" } : { sort: k, order: k === "date" || k === "size" ? "desc" : "asc" })}
      className={cn("rounded px-1.5 py-0.5 text-[11px]", k === sort ? "bg-accent-wash font-semibold text-accent-fg" : "text-ink-4 hover:bg-surface-4")}
      aria-pressed={k === sort}
    >
      {label}
      {k === sort ? (desc ? " ↓" : " ↑") : ""}
    </button>
  );
  return (
    <div ref={rootRef} data-testid="note-folder-block" className="group/card overflow-hidden rounded-lg border border-line-2 bg-surface-3" onContextMenu={(e) => CardMenu(e, [{ label: "Open this folder in Files", run: () => host.openAddress(path, true) }, { label: "Refresh", run: load }, { label: "Remove block (the folder stays)", run: onRemove }])}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-2.5 py-1.5">
        <svg viewBox="0 0 16 16" className="h-4 w-4 shrink-0 text-amber-500" fill="currentColor"><path d="M2 4.5a1 1 0 0 1 1-1h3l1.5 1.7H13a1 1 0 0 1 1 1V11.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" /></svg>
        <button type="button" className="min-w-0 truncate text-[13px] font-semibold text-ink hover:underline" onClick={(e) => host.openAddress(path, e.ctrlKey || e.metaKey)} title={`${shownPath(path)} (opens in Files; Ctrl+click: new tab)`}>
          {baseName(path) || path}
        </button>
        <span className="text-[11.5px] text-ink-4">
          {entries === null ? (err ? "" : "reading...") : filter ? `${shown.length} of ${entries.length}` : `${entries.length} item${entries.length === 1 ? "" : "s"}`}
          {newCount > 0 && <span className="ml-1.5 rounded-full bg-accent px-1.5 py-px text-[10.5px] font-semibold text-white" title="Added since you last looked at this block">{newCount} new</span>}
        </span>
        <div className="ml-auto flex items-center gap-1">
          {sortBtn("date", "Date")}
          {sortBtn("name", "Name")}
          {sortBtn("size", "Size")}
          <button type="button" onClick={() => set({ view: view === "grid" ? "list" : "grid" })} className="rounded px-1.5 py-0.5 text-[11px] text-ink-4 hover:bg-surface-4" title={view === "grid" ? "Show a list" : "Show pictures (reads thumbnails)"}>
            {view === "grid" ? "List" : "Grid"}
          </button>
          <button type="button" onClick={load} className="rounded px-1.5 py-0.5 text-[11px] text-ink-4 hover:bg-surface-4" title="Read the folder again">{busy ? "..." : "Refresh"}</button>
          <button type="button" onClick={onRemove} aria-label="Remove block" title="Remove this block (the folder stays)" className="flex h-5 w-5 items-center justify-center rounded text-ink-5 hover:bg-surface-4 hover:text-ink">
            <svg viewBox="0 0 16 16" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="M4 4l8 8M12 4l-8 8" /></svg>
          </button>
        </div>
      </div>
      <div className="flex items-center gap-1.5 border-b border-line px-2.5 py-1">
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onBlur={() => filter !== (f.filter ?? "") && set({ filter })}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setFilter("");
              set({ filter: "" });
              (e.target as HTMLInputElement).blur();
            }
          }}
          placeholder="Filter: a name, a word, or >20mb"
          aria-label="Filter this folder"
          className="h-6 min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 text-[12px] text-ink placeholder:text-ink-5 focus:border-line-3 focus:bg-surface focus:outline-none"
        />
        {filter && (
          <button type="button" onClick={() => (setFilter(""), set({ filter: "" }))} className="rounded px-1.5 text-[11px] text-accent-fg hover:underline">
            Clear
          </button>
        )}
      </div>
      {err ? (
        <div className="flex items-center gap-2 px-3 py-3 text-[12.5px] text-amber-800">
          <span className="min-w-0 flex-1">{err}</span>
          <Btn onClick={load}>Try again</Btn>
        </div>
      ) : entries === null ? (
        <div className="px-3 py-3 text-[12px] text-ink-4">Reading the folder...</div>
      ) : sorted.length === 0 ? (
        <div className="px-3 py-3 text-[12.5px] text-ink-4">{filter ? "Nothing matches this filter." : "Nothing here yet."}</div>
      ) : (
        <div className={cn("max-h-[320px] overflow-y-auto", view === "grid" ? "grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-2 p-2" : "py-0.5")} role="list">
          {visible.map((e) =>
            view === "grid" ? (
              <button key={e.path} type="button" role="listitem" onClick={(ev) => openEntry(e, ev)} onAuxClick={(ev) => ev.button === 1 && openEntry(e, { ctrlKey: true })} draggable onDragStart={(ev) => (ev.preventDefault(), void fs.startDrag([e.path]).catch(() => undefined))} title={e.name} className="group/e text-left">
                <div className="relative aspect-video overflow-hidden rounded-md bg-surface-4">
                  <MediaThumb path={e.path} dir={e.dir} />
                  {fresh(e) && <span className="absolute left-1 top-1 h-2 w-2 rounded-full bg-accent ring-2 ring-white" />}
                </div>
                <div className="mt-0.5 truncate text-[11.5px] text-ink-2">{e.name}</div>
              </button>
            ) : (
              <button key={e.path} type="button" role="listitem" onClick={(ev) => openEntry(e, ev)} onAuxClick={(ev) => ev.button === 1 && openEntry(e, { ctrlKey: true })} draggable onDragStart={(ev) => (ev.preventDefault(), void fs.startDrag([e.path]).catch(() => undefined))} title={e.name} className="flex w-full items-center gap-2 px-2.5 py-1 text-left hover:bg-surface-4">
                <span className={cn("h-2 w-2 shrink-0 rounded-full", fresh(e) ? "bg-accent" : "bg-transparent")} aria-label={fresh(e) ? "new" : undefined} />
                <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink">{e.dir ? `${e.name}\\` : e.name}</span>
                <span className="w-16 shrink-0 text-right text-[11.5px] text-ink-4">{e.dir ? "" : formatBytes(e.size)}</span>
                <span className="w-20 shrink-0 text-right text-[11.5px] text-ink-4">{formatRelativeTime(e.modifiedMs)}</span>
              </button>
            ),
          )}
          {sorted.length > limit && (
            <button type="button" onClick={() => setLimit((l) => l + PAGE * 2)} className={cn("w-full px-2.5 py-1.5 text-left text-[12px] font-semibold text-accent-fg hover:underline", view === "grid" && "col-span-full")}>
              Show {Math.min(PAGE * 2, sorted.length - limit)} more ({sorted.length - limit} not shown)
            </button>
          )}
        </div>
      )}
    </div>
  );
}
