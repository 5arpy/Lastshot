/** The note list: search box, pinned notes, folders as a tree, tags. */
import { useMemo, useState } from "react";
import { keyHint, withKeys } from "../lib/shortcuts";
import { TEMPLATES } from "./templates";
import { cn } from "../utils/cn";
import { formatRelativeTime } from "../lib/format";
import type { Hit, NoteInfo } from "./api";
import { popMenu } from "./menu";

export interface TreeProps {
  notes: NoteInfo[];
  folders: string[];
  currentId: string | null;
  query: string;
  onQuery: (q: string) => void;
  hits: Hit[] | null;
  searching: boolean;
  onOpen: (id: string, newTab: boolean, line?: number) => void;
  onNew: (folder: string) => void;
  onNewFolder: (parent: string) => void;
  onToday: () => void;
  onNewTpl: (folder: string, tpl: string) => void;
  onPin: (n: NoteInfo) => void;
  onRename: (n: NoteInfo) => void;
  onMove: (n: NoteInfo, folder: string) => void;
  onDelete: (n: NoteInfo) => void;
  onRenameFolder: (f: string) => void;
  onDeleteFolder: (f: string) => void;
  onReveal: (id: string) => void;
  searchRef: React.RefObject<HTMLInputElement | null>;
  tagCounts: [string, number][];
  collapsed: Set<string>;
  onToggleFolder: (f: string) => void;
}

const Icon = ({ d, className }: { d: string; className?: string }) => (
  <svg viewBox="0 0 16 16" className={cn("h-3.5 w-3.5 shrink-0", className)} fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);
const NOTE_D = "M3.5 2.5h6l3 3v8h-9zM9.5 2.5v3h3M5.5 8.5h5M5.5 11h5";
const FOLDER_D = "M2 4.5a1 1 0 0 1 1-1h3l1.5 1.7H13a1 1 0 0 1 1 1V11.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z";
const PIN_D = "M9.5 2.5l4 4-2 .8-2.2 2.2.4 3-1 1-2.6-2.6-3.4 3.4M7 7l-.5-.5 1-1 3 .5";

export default function NoteTree(p: TreeProps) {
  const [dragOver, setDragOver] = useState<string | null>(null);
  const byFolder = useMemo(() => {
    const m = new Map<string, NoteInfo[]>();
    for (const n of p.notes) (m.get(n.folder) ?? m.set(n.folder, []).get(n.folder)!).push(n);
    return m;
  }, [p.notes]);
  const children = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const f of p.folders) {
      const parent = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
      (m.get(parent) ?? m.set(parent, []).get(parent)!).push(f);
    }
    return m;
  }, [p.folders]);
  const pinned = p.notes.filter((n) => n.pinned);

  const noteMenu = (e: React.MouseEvent, n: NoteInfo) => {
    e.preventDefault();
    const targets = ["", ...p.folders].filter((f) => f !== n.folder);
    popMenu(e.clientX, e.clientY, [
      { label: "Open", run: () => p.onOpen(n.id, false) },
      { label: "Open in a new tab", run: () => p.onOpen(n.id, true) },
      "-",
      { label: n.pinned ? "Unpin" : "Pin to the top", run: () => p.onPin(n) },
      { label: "Rename", run: () => p.onRename(n) },
      { label: "Move to", sub: targets.slice(0, 40).map((f) => ({ label: f || "Notes (top)", run: () => p.onMove(n, f) })), off: targets.length === 0 },
      { label: "Show in folder", run: () => p.onReveal(n.id) },
      "-",
      { label: "Move to the Recycle Bin", danger: true, run: () => p.onDelete(n) },
    ] as never);
  };
  const folderMenu = (e: React.MouseEvent, f: string) => {
    e.preventDefault();
    popMenu(e.clientX, e.clientY, [
      { label: "New note here", run: () => p.onNew(f) },
      { label: "New folder here", run: () => p.onNewFolder(f) },
      "-",
      { label: "Rename folder", run: () => p.onRenameFolder(f) },
      { label: "Move folder to the Recycle Bin", danger: true, run: () => p.onDeleteFolder(f) },
    ] as never);
  };

  const row = (n: NoteInfo, depth: number) => {
    const cur = n.id === p.currentId;
    return (
      <button
        key={n.id}
        type="button"
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData("text/lastshot-note", n.id);
          e.dataTransfer.effectAllowed = "move";
        }}
        onClick={(e) => p.onOpen(n.id, e.ctrlKey || e.metaKey)}
        onAuxClick={(e) => e.button === 1 && p.onOpen(n.id, true)}
        onContextMenu={(e) => noteMenu(e, n)}
        title={`${n.name}${n.preview ? `\n${n.preview}` : ""}\n(Ctrl+click or middle-click: new tab)`}
        aria-current={cur ? "page" : undefined}
        className={cn("group flex w-full items-center gap-1.5 rounded-md py-[3px] pr-1.5 text-left text-[12.5px]", cur ? "bg-accent-wash font-semibold text-accent-fg" : "text-ink-2 hover:bg-surface-4")}
        style={{ paddingLeft: `${8 + depth * 14}px` }}
      >
        <Icon d={n.pinned ? PIN_D : NOTE_D} className={cn(n.pinned ? "text-accent-fg" : "text-ink-4")} />
        <span className="min-w-0 flex-1 truncate">{n.name}</span>
        {(n.total > 0 || n.clips > 0) && (
          <span className="ml-2 flex shrink-0 items-center gap-2.5 text-[10.5px] text-ink-4">
            {n.total > 0 && <span className={n.done === n.total ? "text-emerald-700" : ""} title={`${n.done} of ${n.total} to-dos done`}>{n.done}/{n.total}</span>}
            {n.clips > 0 && (
              <span className="flex items-center gap-0.5" title={`${n.clips} clip${n.clips === 1 ? "" : "s"} in this note`}>
                <svg viewBox="0 0 16 16" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="2" y="3.5" width="12" height="9" rx="1.5" /><path d="M7 6.5l3 1.5-3 1.5z" fill="currentColor" /></svg>
                {n.clips}
              </span>
            )}
          </span>
        )}
      </button>
    );
  };

  const folderNode = (f: string, depth: number): React.ReactNode => {
    const name = f.includes("/") ? f.slice(f.lastIndexOf("/") + 1) : f;
    const open = !p.collapsed.has(f);
    const items = byFolder.get(f) ?? [];
    return (
      <div key={`f:${f}`}>
        <button
          type="button"
          onClick={() => p.onToggleFolder(f)}
          onContextMenu={(e) => folderMenu(e, f)}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("text/lastshot-note")) (e.preventDefault(), setDragOver(f));
          }}
          onDragLeave={() => setDragOver((v) => (v === f ? null : v))}
          onDrop={(e) => {
            setDragOver(null);
            const id = e.dataTransfer.getData("text/lastshot-note");
            const n = p.notes.find((x) => x.id === id);
            if (n && n.folder !== f) (e.preventDefault(), p.onMove(n, f));
          }}
          aria-expanded={open}
          className={cn("flex w-full items-center gap-1.5 rounded-md py-[3px] pr-1.5 text-left text-[12.5px] font-medium text-ink-2 hover:bg-surface-4", dragOver === f && "bg-accent-wash ring-1 ring-accent")}
          style={{ paddingLeft: `${4 + depth * 14}px` }}
        >
          <svg viewBox="0 0 8 8" className={cn("h-2 w-2 shrink-0 text-ink-4 transition-transform", open && "rotate-90")} fill="currentColor"><path d="M2 1l4 3-4 3z" /></svg>
          <Icon d={FOLDER_D} className="text-amber-500" />
          <span className="min-w-0 flex-1 truncate">{name}</span>
          <span className="shrink-0 text-[10.5px] text-ink-4">{items.length || ""}</span>
        </button>
        {open && (
          <div>
            {(children.get(f) ?? []).map((c) => folderNode(c, depth + 1))}
            {items.map((n) => row(n, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  const searching = p.query.trim() !== "";
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="notes-sidebar">
      <div className="flex shrink-0 items-center gap-1 px-2 pb-1 pt-2">
        <div className="relative min-w-0 flex-1">
          <input
            data-live-box=""
            ref={p.searchRef}
            value={p.query}
            onChange={(e) => p.onQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") (p.onQuery(""), e.currentTarget.blur());
              else if (e.key === "Enter" && p.hits?.[0]) p.onOpen(p.hits[0].id, e.ctrlKey || e.metaKey, p.hits[0].line);
            }}
            placeholder="Search notes"
            aria-label="Search all notes" title={withKeys("Search all notes", "notes", "search")}
            className="h-7 w-full rounded-md border border-line-2 bg-surface px-2 pr-6 text-[12.5px] text-ink placeholder:text-ink-5 focus:border-accent focus:outline-none"
          />
          {searching && (
            <button type="button" onClick={() => p.onQuery("")} aria-label="Clear the search" className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded text-ink-4 hover:bg-surface-4">
              <svg viewBox="0 0 16 16" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="M4 4l8 8M12 4l-8 8" /></svg>
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            popMenu(r.left, r.bottom + 4, [
              { label: "New note", key: keyHint("notes", "new-note"), run: () => p.onNew("") },
              { label: "New folder", run: () => p.onNewFolder("") },
              { label: "From template", sub: TEMPLATES.filter((x) => x.id !== "blank" && x.id !== "daily").map((x) => ({ label: x.name, run: () => p.onNewTpl("", x.id) })) },
              "-",
              { label: "Today's page", key: keyHint("notes", "today"), run: p.onToday },
            ] as never);
          }}
          title="New: note, folder, from a template, today's page"
          aria-label="New"
          aria-haspopup="menu"
          className="flex h-7 shrink-0 items-center gap-1 rounded-md border border-line-2 bg-surface px-2 text-[12px] font-medium text-ink-2 hover:bg-surface-4"
        >
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="M8 3v10M3 8h10" /></svg>
          New
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3" onDragOver={(e) => e.dataTransfer.types.includes("text/lastshot-note") && e.preventDefault()} onDrop={(e) => {
        const id = e.dataTransfer.getData("text/lastshot-note");
        const n = p.notes.find((x) => x.id === id);
        if (n && n.folder !== "") (e.preventDefault(), p.onMove(n, ""));
      }}>
        {searching ? (
          p.searching && !p.hits ? (
            <div className="px-2 py-3 text-[12px] text-ink-4">Searching...</div>
          ) : (p.hits ?? []).length === 0 ? (
            <div className="px-2 py-3 text-[12px] text-ink-4">No note has all of those words.</div>
          ) : (
            (p.hits ?? []).map((h) => (
              <button key={h.id} type="button" onClick={(e) => p.onOpen(h.id, e.ctrlKey || e.metaKey, h.line)} onAuxClick={(e) => e.button === 1 && p.onOpen(h.id, true, h.line)} className="block w-full rounded-md px-2 py-1.5 text-left hover:bg-surface-4">
                <div className="truncate text-[12.5px] font-medium text-ink">{h.name}</div>
                {h.snippet && <div className="truncate text-[11.5px] text-ink-4">{h.snippet}</div>}
              </button>
            ))
          )
        ) : p.notes.length === 0 && p.folders.length === 0 ? (
          <div className="px-2 py-3 text-[12px] leading-relaxed text-ink-4">No notes yet. New starts one; Today's page makes the day's.</div>
        ) : (
          <>
            {pinned.length > 0 && (
              <div className="mb-1.5">
                <div className="px-2 pb-0.5 pt-1 text-[10.5px] font-semibold uppercase tracking-wide text-ink-4">Pinned</div>
                {pinned.map((n) => row(n, 0))}
              </div>
            )}
            <div className="px-2 pb-0.5 pt-1 text-[10.5px] font-semibold uppercase tracking-wide text-ink-4">Notes</div>
            {(children.get("") ?? []).map((f) => folderNode(f, 0))}
            {(byFolder.get("") ?? []).map((n) => row(n, 0))}
            {p.tagCounts.length > 0 && (
              <div className="mt-3 px-1.5">
                <div className="pb-1 text-[10.5px] font-semibold uppercase tracking-wide text-ink-4">Tags</div>
                <div className="flex flex-wrap gap-1">
                  {p.tagCounts.slice(0, 24).map(([t, c]) => (
                    <button key={t} type="button" onClick={() => p.onQuery(`#${t}`)} className="rounded-full bg-surface-4 px-1.5 py-px text-[11px] text-ink-3 hover:bg-accent-wash hover:text-accent-fg" title={`${c} note${c === 1 ? "" : "s"}`}>
                      #{t} <span className="text-ink-5">{c}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export { formatRelativeTime };
