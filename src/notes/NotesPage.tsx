/**
 * The Notes tab (Free): quick Markdown notes that know your clips and files.
 * The tab's address says what it shows: `lastshot://notes` is the list and a
 * start page, `lastshot://notes/<folder>/<note>` is one note (Ctrl+click or
 * middle-click a note anywhere to open it in a new tab, like a web page).
 */
import { whileBlocking } from "../lib/uiGuard";
import { isTextField } from "../lib/keyFocus";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { withKeys } from "../lib/shortcuts";
import { cn } from "../utils/cn";
import { Banner } from "../components/Popup";
import { confirmAsk } from "../lib/confirm";
import { askText } from "../lib/textAsk";
import { useShortcuts } from "../lib/useShortcuts";
import { formatRelativeTime } from "../lib/format";
import { useLibrary } from "../lib/libraryStore";
import { errText } from "../lib/errors";
import EmptyState from "../components/EmptyState";
import { HostCtx, type NotesHost } from "./host";
import { externalNotePath } from "../lib/fileKinds";
import { notesApi, noteAddress, type Hit, type NoteInfo, type NoteList } from "./api";
import { NOTES_SCOPE } from "./notesKeys";
import NoteEditor, { cardForPath, type EditorHandle } from "./NoteEditor";
import NoteTree from "./NoteTree";
import { NotesMenuHost, popMenu } from "./menu";
import { Switcher } from "./pickers";
import FindBar from "./find";
import { NameBox } from "../components/NameBox";
import { TEMPLATES, dayName } from "./templates";
import { useNote } from "./useNote";
import { exportMarkdown, headings, parseDoc, tagsOf } from "./md";
import { Portal } from "../lib/layers";

export interface NotesPageProps {
  /** The tab's address (`lastshot://notes[/<note>]`) and the part after `notes/`. */
  sub: string | undefined;
  hash?: string;
  active: boolean;
  host: Omit<NotesHost, "clips" | "libReady" | "active">;
  /** Navigates this tab (`here`) or opens a tab. */
  go: (address: string, newTab: boolean) => void;
  /** The note the address names, decoded; null for the list. */
  noteId: string | null;
}

const Ico = ({ d, className }: { d: string; className?: string }) => (
  <svg viewBox="0 0 16 16" className={cn("h-4 w-4", className)} fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

const TBtn = ({ children, onClick, title, on, disabled, testid }: { children: React.ReactNode; onClick: (e: React.MouseEvent<HTMLButtonElement>) => void; title: string; on?: boolean; disabled?: boolean; testid?: string }) => (
  <button type="button" onClick={onClick} title={title} aria-label={title} aria-pressed={on} disabled={disabled} data-testid={testid} className={cn("flex h-7 items-center gap-1 rounded-md px-2 text-[12px] font-medium disabled:opacity-35", on ? "bg-accent-wash text-accent-fg" : "text-ink-3 hover:bg-surface-4")}>
    {children}
  </button>
);

export default function NotesPage({ hash, active, host: hostIn, go, noteId }: NotesPageProps) {
  const lib = useLibrary();
  const host = useMemo<NotesHost>(() => ({ ...hostIn, clips: lib.clips, libReady: lib.status === "ready", active }), [hostIn, lib.clips, lib.status, active]);
  const [list, setList] = useState<NoteList | null>(null);
  const [listError, setListError] = useState("");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem("lastshot.notes.collapsed") ?? "[]"));
    } catch {
      return new Set();
    }
  });
  const [wide, setWide] = useState(true);
  const [showList, setShowList] = useState(() => {
    try {
      return localStorage.getItem("lastshot.notes.sbshow") !== "0";
    } catch {
      return true;
    }
  });
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const [find, setFind] = useState<"" | "find" | "replace">("");
  useEffect(() => setFind(""), [noteId]);
  const [sbw, setSbw] = useState(() => {
    try {
      return Math.min(420, Math.max(180, Number(localStorage.getItem("lastshot.notes.sbw")) || 250));
    } catch {
      return 250;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("lastshot.notes.sbw", String(sbw));
      if (wide) localStorage.setItem("lastshot.notes.sbshow", showList ? "1" : "0");
    } catch {
      /* no storage */
    }
  }, [sbw, showList, wide]);
  const dragSb = (e: React.PointerEvent) => {
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = sbw;
    const mv = (ev: PointerEvent) => setSbw(Math.min(420, Math.max(180, w0 + ev.clientX - x0)));
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  };
  const [focus, setFocus] = useState(false);
  const [panel, setPanel] = useState<"" | "history" | "outline">("");
  const [switcher, setSwitcher] = useState(false);
  const [switchHits, setSwitchHits] = useState<Hit[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<EditorHandle>(null);
  const noteRef = useRef<HTMLDivElement>(null);
  const note = useNote(noteId, active);

  // ---- the list
  const loadedAt = useRef(0);
  const reload = useCallback(async () => {
    const t0 = Date.now();
    try {
      const l = await notesApi.list();
      setList(l);
      setListError("");
    } catch (e) {
      setListError(errText(e));
    }
    loadedAt.current = Date.now() - t0;
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(() => document.visibilityState === "visible" && loadedAt.current < 400 && void reload(), 20000);
    const vis = () => document.visibilityState === "visible" && void reload();
    document.addEventListener("visibilitychange", vis);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", vis);
    };
  }, [active, reload]);
  // A saved note moves up the list: read it again a moment after a save.
  useEffect(() => {
    if (note.save === "saved" && noteId) {
      const t = window.setTimeout(() => void reload(), 400);
      return () => window.clearTimeout(t);
    }
  }, [note.save, noteId, reload]);

  const notes = list?.notes ?? [];
  const current = notes.find((n) => n.id === noteId) ?? null;
  const tagCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const n of notes) for (const t of n.tags) m.set(t, (m.get(t) ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [notes]);

  // ---- width: the list becomes a drawer on a narrow window
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWide(el.clientWidth >= 720));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const listVisible = !focus && (wide ? showList : !noteId || showList);

  // ---- search across notes
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setHits(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    let alive = true;
    const t = window.setTimeout(() => {
      notesApi
        .search(q)
        .then((h) => alive && (setHits(h), setSearching(false)))
        .catch(() => alive && (setHits([]), setSearching(false)));
    }, 160);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [query]);

  // ---- opening notes
  const open = useCallback(
    (id: string, newTab: boolean, line?: number) => {
      go(noteAddress(id, line), newTab);
    },
    [go],
  );
  const openByName = useCallback(
    async (name: string, newTab: boolean) => {
      const n = notes.find((x) => x.name.toLowerCase() === name.toLowerCase() || x.id.toLowerCase() === name.toLowerCase());
      if (n) return open(n.id, newTab);
      try {
        const id = await notesApi.create(note.loaded && current ? current.folder : "", name, `# ${name}\n\n`);
        await reload();
        open(id, newTab);
      } catch (e) {
        host.toast("err", "Could not make the note", errText(e));
      }
    },
    [notes, open, reload, host, note.loaded, current],
  );
  const newNote = useCallback(
    async (folder = "", tpl = "blank") => {
      const t = TEMPLATES.find((x) => x.id === tpl) ?? TEMPLATES[0];
      const d = new Date();
      const name = t.title(d);
      try {
        const id = await notesApi.create(folder, name, t.body(name, d));
        await reload();
        open(id, false);
        window.setTimeout(() => document.querySelector<HTMLInputElement>('[data-testid="note-title"]')?.select(), 200);
      } catch (e) {
        host.toast("err", "Could not make the note", errText(e));
      }
    },
    [open, reload, host],
  );
  const openToday = useCallback(async () => {
    try {
      const t = TEMPLATES.find((x) => x.id === "daily")!;
      const d = new Date();
      const id = await notesApi.today(t.body(dayName(d), d));
      await reload();
      open(id, false);
    } catch (e) {
      host.toast("err", "Could not open today's note", errText(e));
    }
  }, [open, reload, host]);

  // ---- note operations
  const pinNote = async (n: NoteInfo) => {
    try {
      if (n.id === noteId) note.setSidecar({ ...note.sidecar, pinned: !note.sidecar.pinned });
      else {
        const f = await notesApi.read(n.id);
        const sc = (() => {
          try {
            return JSON.parse(f.sidecar || "{}");
          } catch {
            return {};
          }
        })();
        await notesApi.write(n.id, f.text, JSON.stringify({ ...sc, pinned: !n.pinned }), f.modifiedMs, false);
      }
      window.setTimeout(() => void reload(), 500);
    } catch (e) {
      host.toast("err", "Could not pin", errText(e));
    }
  };
  const fixLinks = async (from: string, to: string) => {
    if (from.toLowerCase() === to.toLowerCase()) return;
    try {
      const hs = await notesApi.search(`[[${from}`, 200);
      let n = 0;
      for (const h of hs) {
        if (h.id === noteId) continue;
        const f = await notesApi.read(h.id);
        const re = new RegExp(`\\[\\[${from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\||\\]\\])`, "gi");
        if (!re.test(f.text)) continue;
        await notesApi.write(h.id, f.text.replace(re, (_m, e) => `[[${to}${e}`), undefined, f.modifiedMs, false);
        n++;
      }
      if (n) host.toast("info", `Updated ${n} link${n === 1 ? "" : "s"} to "${to}" in other notes`);
    } catch {
      /* the rename itself worked */
    }
  };
  const renameNote = async (n: NoteInfo, to?: string) => {
    const name = to ?? (await askText({ title: "Rename note", ok: "Rename", value: n.name, rules: {} }));
    if (!name || !name.trim() || name.trim() === n.name) return;
    try {
      if (n.id === noteId) {
        // A first line that is just the old name follows the new one: one title.
        const t = note.text;
        const nl = t.indexOf("\n");
        const first = nl < 0 ? t : t.slice(0, nl);
        if (first.trim().toLowerCase() === `# ${n.name}`.toLowerCase()) note.setText(`# ${name.trim()}` + (nl < 0 ? "" : t.slice(nl)));
        await note.saveNow();
      }
      const id = await notesApi.rename(n.id, name.trim());
      await fixLinks(n.name, id.split("/").pop() ?? name);
      await reload();
      if (n.id === noteId) go(noteAddress(id), false);
    } catch (e) {
      host.toast("err", "Could not rename", errText(e));
    }
  };
  const moveNote = async (n: NoteInfo, folder: string) => {
    try {
      if (n.id === noteId) await note.saveNow();
      const id = await notesApi.move(n.id, folder);
      await reload();
      if (n.id === noteId) go(noteAddress(id), false);
    } catch (e) {
      host.toast("err", "Could not move", errText(e));
    }
  };
  const deleteNote = async (n: NoteInfo) => {
    const ok = await confirmAsk({ title: `Move "${n.name}" to the Recycle Bin?`, body: "You can put it back from the Recycle Bin. Clips and files it points to are not touched.", confirmLabel: "Move to Recycle Bin", danger: true });
    if (!ok) return;
    try {
      await notesApi.recycle(n.id);
      await reload();
      if (n.id === noteId) go(noteAddress(null), false);
      host.toast("ok", `"${n.name}" is in the Recycle Bin`);
    } catch (e) {
      host.toast("err", "Could not delete", errText(e));
    }
  };
  const newFolder = async (parent: string) => {
    const name = await askText({ title: parent ? `New folder in ${parent}` : "New folder", ok: "Create", placeholder: "Folder name", rules: {} });
    if (!name?.trim()) return;
    try {
      await notesApi.folderNew(parent, name.trim());
      await reload();
    } catch (e) {
      host.toast("err", "Could not make the folder", errText(e));
    }
  };
  const renameFolder = async (f: string) => {
    const name = await askText({ title: "Rename folder", ok: "Rename", value: f.split("/").pop(), rules: {} });
    if (!name?.trim()) return;
    try {
      await notesApi.folderRename(f, name.trim());
      await reload();
    } catch (e) {
      host.toast("err", "Could not rename", errText(e));
    }
  };
  const deleteFolder = async (f: string) => {
    const inside = notes.filter((n) => n.id.startsWith(`${f}/`)).length;
    const ok = await confirmAsk({ title: `Move the folder "${f.split("/").pop()}" to the Recycle Bin?`, body: inside ? `It holds ${inside} note${inside === 1 ? "" : "s"}. You can put them back from the Recycle Bin.` : undefined, confirmLabel: "Move to Recycle Bin", danger: true });
    if (!ok) return;
    try {
      await notesApi.folderRecycle(f);
      await reload();
    } catch (e) {
      host.toast("err", "Could not delete", errText(e));
    }
  };
  const revealNote = (id: string) => {
    const outside = externalNotePath(id);
    if (outside) return host.reveal(outside);
    const root = list?.root ?? "";
    host.reveal(`${root}\\${id.replace(/\//g, "\\")}${id.toLowerCase().endsWith(".md") ? "" : ".lsnote"}`);
  };

  // ---- the title
  const [title, setTitle] = useState("");
  // A Markdown file opened from anywhere keeps its own file name here (renaming it is a job for Files).
  const outsidePath = noteId ? externalNotePath(noteId) : null;
  useEffect(() => setTitle(current?.name ?? (noteId?.split("/").pop() ?? "").replace(outsidePath ? /\.(md|markdown)$/i : /$^/, "")), [current?.name, noteId, outsidePath]);

  // ---- keys
  useShortcuts(
    NOTES_SCOPE,
    [
      { id: "switcher", keys: "Ctrl+P", label: "Go to a note, clip or word", run: () => setSwitcher(true), inText: true },
      { id: "search", keys: "Ctrl+Shift+F", label: "Search all notes", run: () => (setShowList(true), setFocus(false), window.setTimeout(() => searchRef.current?.focus(), 30)), inText: true },
      { id: "new-note", keys: "Alt+N", label: "New note", run: () => void newNote(current?.folder ?? ""), inText: true },
      { id: "today", keys: "Alt+T", label: "Today's note", run: () => void openToday(), inText: true },
      { id: "save", keys: "Ctrl+S", label: "Save now", run: () => void note.saveNow(), inText: true },
      { id: "sidebar", keys: "Alt+B | Ctrl+\\", label: "Show or hide the note list", run: () => setShowList((v) => !v), inText: true },
      { id: "find", keys: "Ctrl+F", label: "Find in this note", run: () => setFind("find"), when: () => !!noteId && note.status === "ready", inText: true },
      { id: "replace", keys: "Ctrl+H", label: "Find and replace in this note", run: () => setFind("replace"), when: () => !!noteId && note.status === "ready", inText: true },
      { id: "rename", keys: "F2", label: "Rename this note", run: () => current && void renameNote(current), when: () => !!current, inText: true },
      { id: "outline", keys: "Alt+O", label: "Headings in this note", run: () => setPanel((p) => (p === "outline" ? "" : "outline")), when: () => !!noteId, inText: true },
      { id: "history", keys: "Alt+H", label: "Earlier versions of this note", run: () => setPanel((p) => (p === "history" ? "" : "history")), when: () => !!noteId, inText: true },
      { id: "focus", keys: "F8", label: "Focus mode: only the text (Esc leaves)", run: () => setFocus((v) => !v), when: () => !!noteId, inText: true },
    ],
    active,
  );
  useEffect(() => {
    if (!focus) return;
    const k = (e: KeyboardEvent) => e.key === "Escape" && !isTextField(e.target) && setFocus(false);
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [focus]);

  // The line a search result or link points to: the block that holds it.
  useEffect(() => {
    const m = /^L(\d+)$/.exec(hash ?? "");
    if (!m || note.status !== "ready") return;
    const line = Number(m[1]);
    const d = parseDoc(note.text);
    let at = 0;
    let found = 0;
    for (let k = 0; k < d.blocks.length; k++) {
      const n = d.blocks[k].raw.split("\n").length;
      if (line <= at + d.lead + n) {
        found = k;
        break;
      }
      at += n + d.blocks[k].gap;
      found = k;
    }
    window.setTimeout(() => editorRef.current?.scrollToBlock(found), 60);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hash, noteId, note.status]);

  const outline = useMemo(() => (note.status === "ready" ? headings(parseDoc(note.text)) : []), [note.text, note.status]);
  const tags = useMemo(() => (note.status === "ready" ? tagsOf(note.text) : []), [note.text, note.status]);

  const printNote = () => {
    // The print dialog blocks the page: the UI watchdog must not take it for a hang.
    void whileBlocking(() => window.print());
  };

  // ---- pieces
  const statusText =
    note.save === "saving" ? "Saving..." : note.save === "dirty" ? "Unsaved" : note.save === "error" ? "Not saved" : current ? `Saved · ${formatRelativeTime(current.modifiedMs)}` : "Saved";

  const banner = (tone: "warn" | "info", children: React.ReactNode) => (
    <div role="status" className={cn("mx-6 mb-2 mt-1 flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-[12.5px]", tone === "warn" ? "border-amber-300 bg-amber-50 text-amber-900" : "border-line-2 bg-surface-2 text-ink-2")}>{children}</div>
  );
  const bbtn = (label: string, run: () => void, primary = false) => (
    <button type="button" onClick={run} className={cn("h-6 rounded-md px-2 text-[12px] font-semibold", primary ? "bg-accent text-white hover:bg-accent-hover" : "border border-line-2 bg-surface text-ink-2 hover:bg-surface-4")}>
      {label}
    </button>
  );

  const header = noteId && note.status === "ready" && !focus && (
    <div className="flex shrink-0 flex-wrap items-center gap-x-1 gap-y-1 border-b border-line px-3 py-1.5">
      {(!wide || !showList) && <TBtn title={withKeys("Show the note list", "notes", "sidebar")} onClick={() => setShowList((v) => !v)} on={showList}><Ico d="M2.5 4h11M2.5 8h11M2.5 12h11" /></TBtn>}
      <span className={cn("rounded-full px-2 py-px text-[11px]", note.save === "error" ? "bg-red-100 text-red-800" : note.save === "dirty" || note.save === "saving" ? "bg-amber-100 text-amber-800" : "bg-surface-4 text-ink-4")} data-testid="note-status" role="status">
        {statusText}
      </span>
      <div className="ml-auto flex items-center gap-0.5">
        <TBtn title={note.sidecar.pinned ? "Unpin" : "Pin to the top of the list"} onClick={() => current && void pinNote(current)} on={!!note.sidecar.pinned}><Ico d="M9.5 2.5l4 4-2 .8-2.2 2.2.4 3-1 1-2.6-2.6-3.4 3.4M7 7l-.5-.5 1-1 3 .5" /></TBtn>
        <TBtn title={withKeys("Headings in this note", "notes", "outline")} onClick={() => setPanel(panel === "outline" ? "" : "outline")} on={panel === "outline"} disabled={outline.length === 0}><Ico d="M2.5 4h11M5 8h8.5M7.5 12h6" /></TBtn>
        <TBtn title={withKeys("Earlier versions", "notes", "history")} onClick={() => setPanel(panel === "history" ? "" : "history")} on={panel === "history"}><Ico d="M3 8a5 5 0 1 0 1.6-3.7M3 3v2.5h2.5M8 5.5V8l1.8 1.2" /></TBtn>
        <TBtn title="Undo" onClick={note.undo} disabled={!note.canUndo}><Ico d="M4 7h6a3 3 0 0 1 0 6H6M4 7l2.5-2.5M4 7l2.5 2.5" /></TBtn>
        <TBtn title="Redo" onClick={note.redo} disabled={!note.canRedo}><Ico d="M12 7H6a3 3 0 0 0 0 6h4M12 7l-2.5-2.5M12 7l-2.5 2.5" /></TBtn>
        <TBtn title={withKeys("Focus mode: only the text", "notes", "focus")} onClick={() => setFocus(true)}><Ico d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" /></TBtn>
        <TBtn
          title="More: copy as Markdown, print, show in folder, move, delete"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const n = current;
            popMenu(r.right - 190, r.bottom + 4, [
              { label: "Copy as Markdown", run: () => void navigator.clipboard?.writeText(exportMarkdown(note.text)).then(() => host.toast("ok", "Copied as Markdown")) },
              { label: "Print or save as PDF", run: printNote },
              { label: "Show in folder", run: () => noteId && revealNote(noteId), off: !noteId },
              { label: "Open with Windows app", run: () => outsidePath && host.openDefault(outsidePath), off: !outsidePath },
              { label: "Copy path", run: () => outsidePath && void navigator.clipboard?.writeText(outsidePath).then(() => host.toast("ok", "Path copied")), off: !outsidePath },
              "-",
              { label: "Rename", run: () => n && void renameNote(n), off: !n },
              { label: "Move to", sub: ["", ...(list?.folders ?? [])].filter((f) => f !== (n?.folder ?? "")).slice(0, 40).map((f) => ({ label: f || "Notes (top)", run: () => n && void moveNote(n, f) })), off: !n },
              { label: "Move to the Recycle Bin", danger: true, run: () => n && void deleteNote(n), off: !n },
            ] as never);
          }}
        >
          <Ico d="M3.5 8h.01M8 8h.01M12.5 8h.01" className="stroke-[2.4]" />
        </TBtn>
      </div>
    </div>
  );

  const landing = (
    <div className="mx-auto w-full max-w-[760px] px-6 py-8" data-testid="notes-home">
      <h1 className="text-[22px] font-bold text-ink">Notes</h1>
      <p className="mt-1 text-[13px] text-ink-3">Plain Markdown files in a folder you own. Drop clips and files in; type [1:42] to jump to a time.</p>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => void newNote("")} className="h-8 rounded-lg bg-accent px-4 text-[13px] font-semibold text-white hover:bg-accent-hover" title={withKeys("New note", "notes", "new-note")}>
          New note
        </button>
        <button type="button" onClick={() => void openToday()} className="h-8 rounded-lg border border-line-2 bg-surface-3 px-3 text-[13px] text-ink-2 hover:bg-surface-4" title={withKeys("Today's page", "notes", "today")}>
          Today's page
        </button>
        <button
          type="button"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            popMenu(r.left, r.bottom + 4, TEMPLATES.filter((x) => x.id !== "blank" && x.id !== "daily").map((x) => ({ label: x.name, title: x.about, run: () => void newNote("", x.id) })) as never);
          }}
          className="h-8 rounded-lg px-2 text-[12.5px] text-ink-3 hover:bg-surface-4"
          aria-haspopup="menu"
        >
          From a template
        </button>
      </div>
      {notes.length > 0 ? (
        <>
          <h2 className="mb-1 mt-7 text-[12px] font-semibold uppercase tracking-wide text-ink-4">Recent</h2>
          <div className="grid gap-2 sm:grid-cols-2">
            {notes.slice(0, 6).map((n) => (
              <button key={n.id} type="button" onClick={(e) => open(n.id, e.ctrlKey || e.metaKey)} onAuxClick={(e) => e.button === 1 && open(n.id, true)} className="rounded-lg border border-line-2 bg-surface-3 p-3 text-left hover:bg-surface-4">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink">{n.name}</span>
                  <span className="shrink-0 text-[11px] text-ink-4">{formatRelativeTime(n.modifiedMs)}</span>
                </div>
                <div className="mt-0.5 line-clamp-2 text-[12px] leading-snug text-ink-3">{n.preview || "Empty note"}</div>
                {(n.total > 0 || n.clips > 0 || n.folder) && (
                  <div className="mt-1.5 flex items-center gap-2 text-[11px] text-ink-4">
                    {n.folder && <span>{n.folder}</span>}
                    {n.total > 0 && <span>{n.done}/{n.total} done</span>}
                    {n.clips > 0 && <span>{n.clips} clip{n.clips === 1 ? "" : "s"}</span>}
                  </div>
                )}
              </button>
            ))}
          </div>
        </>
      ) : (
        list && <EmptyState title="No notes yet" why="Start with a blank note, or today's note. When you play, Lastshot can write a page for each session with your saved clips on it (Settings › Clips & storage › Notes)." className="mt-6 !items-start !text-left" />
      )}
    </div>
  );

  const gap = (
    <div className="flex h-full flex-1 items-center justify-center text-[13px] text-ink-4">
      {note.status === "loading" ? "Opening the note..." : ""}
    </div>
  );

  const noteView =
    note.status === "error" ? (
      <div className="mx-auto mt-16 max-w-[460px] px-6 text-center">
        <div className="text-[14px] font-semibold text-ink">This note cannot be opened</div>
        <p className="mt-1 text-[12.5px] text-ink-3">{note.loadError}</p>
        <div className="mt-3 flex justify-center gap-2">
          {bbtn("Back to the list", () => go(noteAddress(null), false))}
          {bbtn("Try again", () => void note.reload(), true)}
        </div>
      </div>
    ) : note.status !== "ready" ? (
      gap
    ) : (
      <>
        {note.recovered !== null && banner("info", <><span className="min-w-0 flex-1">Lastshot kept words you typed just before it last closed. Put them back?</span>{bbtn("Put them back", note.restoreDraft, true)}{bbtn("Discard", note.discardDraft)}</>)}
        {note.conflict && banner("warn", <><span className="min-w-0 flex-1">This note was changed outside Lastshot while you were editing it too (a sync tool or another editor).</span>{bbtn("Keep mine", note.keepMine)}{bbtn("Use theirs (mine is kept as a note)", () => void note.useTheirs(async (mine) => { await notesApi.create(current?.folder ?? "", `${current?.name ?? "Note"} (my edits ${dayName(new Date())})`, mine); void reload(); }), true)}</>)}
        {note.gone && banner("warn", <><span className="min-w-0 flex-1">This note's file is gone (deleted, moved or its drive is not connected). Your text is still here.</span>{bbtn("Save it again", note.saveAgain, true)}</>)}
        {note.save === "error" && banner("warn", <><span className="min-w-0 flex-1">{note.saveError} Your words are still here and will be saved when this works.</span>{bbtn("Try again", note.retry, true)}</>)}
        {note.loaded?.readonly && banner("info", <span>This file is read-only: you can read it here, but not change it.</span>)}
        <div className="mx-auto w-full max-w-[760px] px-6 pt-5">
          <div className="flex w-full">
            <NameBox
              key={noteId ?? ""}
              testid="note-title"
              value={title}
              title={outsidePath ?? undefined}
              autoFocus={false}
              all
              rules={{ taken: current ? notes.filter((n) => n.folder === current.folder && n.id !== current.id).map((n) => n.name) : [], current: current?.name }}
              onCommit={(v) => current && v !== current.name && void renameNote(current, v)}
              onEnd={(how) => how === "commit" && editorRef.current?.focusBlock(0, 0)}
              readOnly={note.loaded?.readonly || !!outsidePath}
              label="Note name"
              placeholder="Untitled"
              className="w-full truncate border-0 bg-transparent p-0 text-[26px] font-bold leading-tight text-ink outline-none placeholder:text-ink-5 focus-visible:ring-2 focus-visible:ring-accent"
            />
          </div>
          {tags.length > 0 && (
            <div className="mt-1 flex flex-wrap gap-1">
              {tags.map((t) => (
                <button key={t} type="button" onClick={() => (setShowList(true), setQuery(`#${t}`))} className="rounded-full bg-surface-4 px-1.5 py-px text-[11px] text-ink-3 hover:bg-accent-wash hover:text-accent-fg">#{t}</button>
              ))}
            </div>
          )}
        </div>
        <NoteEditor
          key={noteId ?? "none"}
          ref={editorRef}
          text={note.text}
          onChange={note.setText}
          noteId={noteId!}
          dir={note.loaded?.dir ?? ""}
          sidecar={note.sidecar}
          onSidecar={note.setSidecar}
          notes={notes}
          readOnly={note.loaded?.readonly}
          onOpenNote={(n, t) => void openByName(n, t)}
          onTag={(t) => (setShowList(true), setFocus(false), setQuery(`#${t}`))}
          onUndo={note.undo}
          onRedo={note.redo}
          focusReq={note.focusReq}
          titleName={current?.name}
        />
      </>
    );

  // ---- side panels (outline, history)
  const [versions, setVersions] = useState<{ ms: number; bytes: number }[] | null>(null);
  const [pick, setPick] = useState<{ ms: number; text: string } | null>(null);
  useEffect(() => {
    if (panel !== "history" || !noteId) return;
    setVersions(null);
    setPick(null);
    notesApi.versions(noteId).then(setVersions).catch(() => setVersions([]));
  }, [panel, noteId]);

  const sidePanel =
    panel && noteId && !focus ? (
      <aside className="flex h-full w-[260px] shrink-0 flex-col border-l border-line bg-surface-2" aria-label={panel === "history" ? "Earlier versions" : "Headings"}>
        <div className="flex items-center justify-between px-3 py-2">
          <span className="text-[12px] font-semibold text-ink">{panel === "history" ? "Earlier versions" : "Headings"}</span>
          <button type="button" onClick={() => setPanel("")} aria-label="Close" className="flex h-6 w-6 items-center justify-center rounded text-ink-4 hover:bg-surface-4"><Ico d="M4 4l8 8M12 4l-8 8" className="h-3 w-3" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {panel === "outline" ? (
            outline.length === 0 ? (
              <div className="px-1 text-[12px] text-ink-4">No headings yet. Start a line with # to make one.</div>
            ) : (
              outline.map((h, k) => (
                <button key={k} type="button" onClick={() => editorRef.current?.scrollToBlock(h.block)} className="block w-full truncate rounded px-2 py-1 text-left text-[12.5px] text-ink-2 hover:bg-surface-4" style={{ paddingLeft: `${8 + (h.level - 1) * 12}px` }}>
                  {h.text}
                </button>
              ))
            )
          ) : versions === null ? (
            <div className="px-1 text-[12px] text-ink-4">Reading...</div>
          ) : versions.length === 0 ? (
            <div className="px-1 text-[12px] leading-relaxed text-ink-4">No earlier versions yet. Lastshot keeps one every few minutes while you write, so you can always go back.</div>
          ) : (
            <>
              {versions.map((v) => (
                <button key={v.ms} type="button" onClick={() => notesApi.versionText(noteId, v.ms).then((t) => setPick({ ms: v.ms, text: t }))} className={cn("block w-full rounded px-2 py-1 text-left text-[12.5px] hover:bg-surface-4", pick?.ms === v.ms && "bg-accent-wash")}>
                  <div className="text-ink">{new Date(v.ms).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</div>
                  <div className="text-[11px] text-ink-4">{(v.bytes / 1024).toFixed(1)} KB</div>
                </button>
              ))}
              {pick && (
                <div className="mt-2 rounded-md border border-line-2 bg-surface p-2">
                  <pre className="max-h-[220px] overflow-auto whitespace-pre-wrap text-[11px] leading-snug text-ink-3">{pick.text.slice(0, 3000)}</pre>
                  <div className="mt-2 flex gap-1.5">
                    {bbtn("Put this back", () => (note.restoreText(pick.text), setPick(null), host.toast("ok", "Version put back", "Ctrl+Z undoes it.")), true)}
                    {bbtn("Copy", () => void navigator.clipboard?.writeText(pick.text))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </aside>
    ) : null;

  return (
    <HostCtx.Provider value={host}>
      <div ref={rootRef} className="notes-page relative flex h-full min-h-0 w-full bg-surface" data-testid="notes-page">
        {listVisible && (
          <aside className={cn("shrink-0 border-r border-line bg-surface-2", !wide && noteId && "absolute inset-y-0 left-0 z-20 shadow-xl", !wide && !noteId && "w-full")} style={wide || noteId ? { width: sbw } : undefined} aria-label="Notes">
            <NoteTree
              notes={notes}
              folders={list?.folders ?? []}
              currentId={noteId}
              query={query}
              onQuery={setQuery}
              hits={hits}
              searching={searching}
              onOpen={(id, t, line) => (open(id, t, line), !wide && !t && setShowList(false))}
              onNew={(f) => void newNote(f)}
              onNewTpl={(f, t) => void newNote(f, t)}
              onNewFolder={(p) => void newFolder(p)}
              onToday={() => void openToday()}
              onPin={(n) => void pinNote(n)}
              onRename={(n) => void renameNote(n)}
              onMove={(n, f) => void moveNote(n, f)}
              onDelete={(n) => void deleteNote(n)}
              onRenameFolder={(f) => void renameFolder(f)}
              onDeleteFolder={(f) => void deleteFolder(f)}
              onReveal={revealNote}
              searchRef={searchRef}
              tagCounts={tagCounts}
              collapsed={collapsed}
              onToggleFolder={(f) =>
                setCollapsed((c) => {
                  const n = new Set(c);
                  n.has(f) ? n.delete(f) : n.add(f);
                  try {
                    localStorage.setItem("lastshot.notes.collapsed", JSON.stringify([...n]));
                  } catch {
                    /* no storage */
                  }
                  return n;
                })
              }
            />
          </aside>
        )}
        {listVisible && wide && (
          <div role="separator" aria-orientation="vertical" aria-label="Resize the note list" title="Drag to resize (double-click: reset)" onPointerDown={dragSb} onDoubleClick={() => setSbw(250)} className="-ml-1 h-full w-2 shrink-0 cursor-col-resize hover:bg-accent/30" />
        )}
        <div ref={noteRef} className="flex min-w-0 flex-1 flex-col" onClick={() => !wide && noteId && showList && setShowList(false)}>
          {list?.missing && (
            <Banner className="mx-6 mt-3"><div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 py-2 pl-3 pr-9 text-[12.5px] text-amber-900">
              The notes folder is not there (its drive may be unplugged). Nothing was lost. Plug the drive in, or choose another folder in Settings, Clips &amp; storage.
            </div></Banner>
          )}
          {listError && !list && (
            <Banner className="mx-6 mt-3"><div role="alert" className="rounded-lg border border-red-300 bg-red-50 py-2 pl-3 pr-9 text-[12.5px] text-red-900">
              Cannot read the notes folder: {listError}
            </div></Banner>
          )}
          {focus && noteId && (
            <Portal>
<button type="button" onClick={() => setFocus(false)} className="fixed right-4 top-14 z-[800] rounded-full bg-surface-4/90 px-3 py-1 text-[11.5px] text-ink-3 shadow hover:bg-surface-4">Esc: leave focus mode</button>
</Portal>
          )}
          {!noteId ? (
            <div className="min-h-0 flex-1 overflow-y-auto">{!wide && listVisible ? null : landing}</div>
          ) : (
            <>
              {header}
              {find && note.status === "ready" && !focus && <FindBar root={scrollEl} text={note.text} replace={find === "replace"} onReplaceMode={(v) => setFind(v ? "replace" : "find")} onText={note.restoreText} onClose={() => setFind("")} version={noteId} />}
              <div className="flex min-h-0 flex-1">
                <div ref={setScrollEl} className="min-w-0 flex-1 overflow-y-auto" data-testid="note-scroll">
                  {noteView}
                </div>
                {sidePanel}
              </div>
            </>
          )}
        </div>
        <NotesMenuHost />
        {switcher && (
          <Switcher
            notes={notes}
            clips={lib.clips}
            hits={switchHits}
            onQuery={(q) => {
              if (!q.trim()) return setSwitchHits([]);
              void notesApi.search(q, 20).then(setSwitchHits).catch(() => setSwitchHits([]));
            }}
            onNote={(id, t, line) => open(id, t, line)}
            onClip={(c, t) => host.openViewer(c.path, { newTab: t })}
            onClose={() => setSwitcher(false)}
          />
        )}
      </div>
    </HostCtx.Provider>
  );
}

export { cardForPath };
