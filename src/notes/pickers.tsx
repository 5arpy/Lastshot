/** Small pop-up lists for Notes: pick a clip for a card, jump to any note, clip or file (Ctrl+P). */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ClipMetadata } from "../lib/types";
import { clock } from "../lib/timefmt";
import { describeQuery, matchClip, matchName, parseQuery } from "../lib/explorer";
import { formatRelativeTime } from "../lib/format";
import { cn } from "../utils/cn";
import { CloseX } from "../components/Popup";
import { Thumb } from "../fileview/thumbs";
import type { NoteInfo, Hit } from "./api";
import { Portal } from "../lib/layers";

function Frame({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
  }, [onClose]);
  return (
    <Portal>
<div className="fixed inset-0 z-[900] flex items-start justify-center bg-black/30 pt-[12vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()} role="dialog" aria-modal="true" aria-label={title}>
      <div className="relative flex max-h-[70vh] w-[min(560px,92vw)] flex-col overflow-hidden rounded-xl border border-pop-line bg-pop shadow-2xl">{children}<CloseX corner onClick={onClose} /></div>
    </div>
</Portal>
  );
}

export interface Row {
  key: string;
  title: string;
  sub?: string;
  badge?: string;
  thumb?: { path: string; have?: string | null };
  run: (newTab: boolean) => void;
}

/** A search box over a list; Up/Down, Enter (Ctrl+Enter: new tab), Esc. */
export function PickList({ title, placeholder, rows, onQuery, onClose, empty }: { title: string; placeholder: string; rows: Row[]; onQuery?: (q: string) => void; onClose: () => void; empty?: string }) {
  const [q, setQ] = useState("");
  const [i, setI] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => setI(0), [rows.length, q]);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [i]);
  return (
    <Frame title={title} onClose={onClose}>
      <input
        autoFocus
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          onQuery?.(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") (e.preventDefault(), setI((v) => Math.min(rows.length - 1, v + 1)));
          else if (e.key === "ArrowUp") (e.preventDefault(), setI((v) => Math.max(0, v - 1)));
          else if (e.key === "Enter" && rows[i]) (e.preventDefault(), onClose(), rows[i].run(e.ctrlKey || e.metaKey));
        }}
        placeholder={placeholder}
        aria-label={title}
        className="h-11 shrink-0 border-b border-line bg-transparent px-4 text-[14px] text-ink outline-none placeholder:text-ink-5"
      />
      <div ref={list} className="min-h-0 overflow-y-auto py-1" role="listbox">
        {rows.length === 0 ? (
          <div className="px-4 py-4 text-[12.5px] text-ink-4">{empty ?? "Nothing matches."}</div>
        ) : (
          rows.map((r, k) => (
            <button
              key={r.key}
              type="button"
              role="option"
              aria-selected={k === i}
              onMouseEnter={() => setI(k)}
              onClick={(e) => (onClose(), r.run(e.ctrlKey || e.metaKey))}
              onAuxClick={(e) => e.button === 1 && (onClose(), r.run(true))}
              className={cn("flex w-full items-center gap-3 px-4 py-1.5 text-left", k === i && "bg-pop-hover")}
            >
              {r.thumb ? (
                <span className="h-9 w-16 shrink-0 overflow-hidden rounded bg-surface-4"><Thumb path={r.thumb.path} have={r.thumb.have} /></span>
              ) : (
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded bg-surface-4 text-ink-4" aria-hidden="true">
                  <svg viewBox="0 0 16 16" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 2.5h6l3 3v8h-9zM9.5 2.5v3h3M5.5 8.5h5M5.5 11h5" /></svg>
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium text-ink">{r.title}</span>
                {r.sub && <span className="block truncate text-[11.5px] text-ink-4">{r.sub}</span>}
              </span>
              {r.badge && <span className="shrink-0 rounded-full bg-surface-4 px-1.5 py-px text-[10.5px] text-ink-3">{r.badge}</span>}
            </button>
          ))
        )}
      </div>
    </Frame>
  );
}

export function ClipPicker({ clips, onPick, onClose }: { clips: ClipMetadata[]; onPick: (c: ClipMetadata) => void; onClose: () => void }) {
  const [q, setQ] = useState("");
  const rows = useMemo<Row[]>(() => {
    const pq = parseQuery(q);
    return clips
      .filter((c) => !c.writing && matchClip(pq, c))
      .slice(0, 80)
      .map((c) => ({ key: c.path, title: c.title, sub: [c.game, clock(c.duration_seconds), formatRelativeTime(c.created_unix_ms)].filter(Boolean).join("  ·  "), thumb: { path: c.path, have: c.thumbnail }, run: () => onPick(c) }));
  }, [clips, q, onPick]);
  // The picker is the whole library (no folder in view), so it filters only: the same words as every box (game:x, tag:y, .mp4, >20mb, -word).
  return <PickList title="Add a clip to the note" placeholder="Search all your clips: name, game:, tag:, .mp4, >20mb" rows={rows} onQuery={setQ} onClose={onClose} empty={clips.length ? `No clip matches ${describeQuery(q.trim()).sentence || q.trim()}` : "No clips yet. Save one with your replay key, then add it here."} />;
}

/** Ctrl+P: every note, the clips of the library, and the text hits across notes, in one list. */
export function Switcher({ notes, clips, hits, onQuery, onNote, onClip, onClose }: { notes: NoteInfo[]; clips: ClipMetadata[]; hits: Hit[]; onQuery: (q: string) => void; onNote: (id: string, newTab: boolean, line?: number) => void; onClip: (c: ClipMetadata, newTab: boolean) => void; onClose: () => void }) {
  const [q, setQ] = useState("");
  const rows = useMemo<Row[]>(() => {
    const w = q.toLowerCase().split(/\s+/).filter(Boolean);
    const out: Row[] = [];
    const seen = new Set<string>();
    const ns = [...notes].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.modifiedMs - a.modifiedMs);
    for (const n of ns) {
      if (w.length && !matchName(q, n.name, false, [n.title, n.folder, ...n.tags].join(" | "))) continue;
      seen.add(n.id);
      out.push({ key: `n:${n.id}`, title: n.name, sub: n.folder || n.preview, badge: n.pinned ? "pinned" : n.folder ? undefined : undefined, run: (t) => onNote(n.id, t) });
      if (out.length >= 30) break;
    }
    if (w.length) {
      for (const h of hits)
        if (!seen.has(h.id) && out.length < 45) out.push({ key: `h:${h.id}`, title: h.name, sub: h.snippet, badge: `line ${h.line}`, run: (t) => onNote(h.id, t, h.line) });
      let shown = 0;
      for (const c of clips) {
        if (shown >= 8) break;
        if (c.writing || !matchClip(q, c)) continue;
        shown++;
        out.push({ key: `c:${c.path}`, title: c.title, sub: [c.game, clock(c.duration_seconds)].filter(Boolean).join("  ·  "), badge: "clip", thumb: { path: c.path, have: c.thumbnail }, run: (t) => onClip(c, t) });
      }
    }
    return out;
  }, [notes, clips, hits, q, onNote, onClip]);
  return (
    <PickList
      title="Go to a note, clip or word"
      placeholder="Type a note name, a clip, or any word in your notes"
      rows={rows}
      onQuery={(v) => {
        setQ(v);
        onQuery(v);
      }}
      onClose={onClose}
      empty="Nothing matches. Press Esc, then New note."
    />
  );
}
