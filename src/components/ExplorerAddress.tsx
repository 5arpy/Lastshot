import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { attachDismiss } from "../lib/popupDismiss";
import { fs, type DriveInfo } from "../lib/files";
import { cn } from "../utils/cn";
import * as X from "../lib/explorer";
import { addressPieces, displayPath, foldPieces } from "../lib/fileSearch";
import { keyHint, withKeys } from "../lib/shortcuts";
import { NameCell } from "../fileview/NameCell";
import FloatPop from "./FloatPop";
import { resolvePath, folderWordsFor, looksLikePath, type Resolved } from "../lib/pathResolve";
import { NO_PROGRESS, runningText } from "../lib/searchProgress";
import { driveRoots, listWithTimeout, loadKnown, pinnedRoots } from "../lib/pathResolveCtx";

/**
 * The Files address bar (Explorer, Directory Opus, Files): where you are,
 * always, as pieces you can click.
 * - A folder: every piece, the drive first; a long path folds the MIDDLE
 *   pieces into a "…" menu (measured, not guessed), never the drive or the
 *   folder you are in; that one is cut in the middle only when it alone is
 *   too long. Network paths show the server and share; `\\?\` is not shown.
 * - Clips places (Recent, All clips, Starred, a tag) and This PC show as
 *   such, with their `lastshot://` address when you edit.
 * - A search adds a last piece: Results for "x" in <scope>, with its ✕.
 * - Each piece's arrow lists the folders in it (the current one marked).
 * - Click the empty part, F4, Ctrl+L or Alt+D to type: suggestions as you
 *   type, Up/Down, Tab completes, Enter goes, Ctrl+Enter opens a new tab,
 *   Esc closes the list, then puts the path back.
 * - Copy path at the right end; right-click for more.
 * Every list floats in its own solid popup over the page (FloatPop).
 */

interface Props {
  loc: X.Loc;
  saveDir: string;
  externals: readonly string[];
  pins: readonly { path: string; name: string }[];
  drives: readonly DriveInfo[];
  /** Folders known from the library scan (for the browser preview). */
  known: readonly string[];
  native: boolean;
  /** Where you have been (newest last), for the arrow at the right end. */
  recent: readonly X.Loc[];
  /** `null` = showing pieces; a string = typing. */
  editing: string | null;
  onEditing: (text: string | null) => void;
  onGo: (loc: X.Loc) => void;
  onSubmit: (text: string, opts?: { newTab?: boolean }) => void;
  /** A place in a new tab (middle-click a piece, Ctrl+Enter). */
  onNewTab?: (loc: X.Loc, how?: "background" | "front") => void;
  onCopy: (text: string) => void;
  onReveal?: (path: string) => void;
  dropProps: (dest: string) => Record<string, unknown>;
  dropOn: string | null;
  onFocusList: () => void;
  /** Live file hits for typed words (the host searches this folder and below). Returns its cancel. */
  find?: (text: string, stale: () => boolean, push: (hits: X.Listed[], st?: { done: boolean; scanned: number }) => void) => () => void;
  /** A hit chosen: a folder opens, a file opens or shows in its folder. */
  onOpenHit?: (hit: X.Listed, opts?: { newTab?: boolean }) => void;
  /** The "Search for ..." row: the words go to the search box (a results tab with Ctrl+Enter). */
  onSearchFor?: (text: string, opts?: { newTab?: boolean }) => void;
  /** Where that row looks, in words ("Documents and below"). */
  searchPlace?: string;
  /** A search in force: shown as the last piece. */
  search?: { text: string; scope: string; onClear: () => void } | null;
}

interface Item {
  label: string;
  sub?: string;
  loc: X.Loc;
  current?: boolean;
  icon?: Glyph;
  /** Only says something ("No folder named x in Documents"); Enter opens its place. */
  note?: boolean;
  /** A file or folder found by name. */
  hit?: X.Listed;
  /** The "Search for ..." row. */
  search?: boolean;
}

type Glyph = "folder" | "drive" | "pc" | "recent" | "all" | "star" | "tag" | "pin" | "link" | "net" | "search" | "history" | "file";

function GlyphIcon({ g, className }: { g: Glyph; className?: string }) {
  const c = cn("h-4 w-4 shrink-0", className);
  switch (g) {
    case "drive":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-ink-3")} fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden>
          <rect x="3" y="7" width="18" height="10" rx="2" />
          <path d="M7 13h.01M11 13h6" strokeLinecap="round" />
        </svg>
      );
    case "pc":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-sky-400")} fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden>
          <rect x="3" y="4" width="18" height="12" rx="1.5" />
          <path d="M8 20h8M12 16v4" strokeLinecap="round" />
        </svg>
      );
    case "recent":
    case "history":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-emerald-400")} fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
          <circle cx="12" cy="12" r="8" />
          <path d="M12 8v4l3 2" strokeLinecap="round" />
        </svg>
      );
    case "all":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-violet-400")} fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden>
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <path d="m10 9 5 3-5 3z" fill="currentColor" />
        </svg>
      );
    case "star":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-amber-400")} fill="currentColor" aria-hidden>
          <path d="m12 3 2.6 5.6 6.1.6-4.6 4.1 1.3 6L12 16.3 6.6 19.3l1.3-6L3.3 9.2l6.1-.6z" />
        </svg>
      );
    case "tag":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-pink-400")} fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
          <path d="M3 12V4h8l10 10-8 8z" strokeLinejoin="round" />
          <circle cx="7.5" cy="8.5" r="1.3" fill="currentColor" />
        </svg>
      );
    case "net":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-sky-400")} fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden>
          <rect x="4" y="3" width="16" height="7" rx="1.5" />
          <path d="M12 10v5M5 19h14M12 15a2 2 0 1 0 0 4 2 2 0 0 0 0-4" />
        </svg>
      );
    case "search":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-accent-fg")} fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
          <path d="M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14zm9 2-4-4" strokeLinecap="round" />
        </svg>
      );
    case "file":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-ink-3")} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden>
          <path d="M6 3h8l4 4v14H6z" />
          <path d="M14 3v4h4" />
        </svg>
      );
    case "pin":
    case "link":
    case "folder":
    default:
      return (
        <svg viewBox="0 0 24 24" className={cn(c, g === "link" ? "text-teal-400" : "text-amber-400/90")} fill="currentColor" aria-hidden>
          <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2H19.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" />
        </svg>
      );
  }
}

/** The icon of a place. */
export function placeGlyph(loc: X.Loc, drives?: readonly DriveInfo[]): Glyph {
  switch (loc.kind) {
    case "pc":
      return "pc";
    case "recent":
      return "recent";
    case "all":
      return "all";
    case "starred":
      return "star";
    case "tag":
      return "tag";
    default:
      if (/^\\\\/.test(loc.path)) return "net";
      if (X.isRoot(loc.path)) return drives?.find((d) => X.samePath(d.root, loc.path))?.kind === "network" ? "net" : "drive";
      return "folder";
  }
}

const PLACE_NAME: Record<string, string> = { recent: "Recent", all: "All clips", starred: "Starred" };

/** One piece of the bar. */
interface Piece {
  label: string;
  /** Where a click goes (none: a label only, e.g. a network server). */
  loc: X.Loc | null;
  /** What its arrow lists (none: no arrow). */
  list: "children" | "places" | "drives" | null;
  /** The folder its arrow reads. */
  path?: string;
  glyph?: Glyph;
}

/** The folders directly inside `path` (or the drives for This PC). */
async function childFolders(path: string, native: boolean, known: readonly string[], drives: readonly DriveInfo[]): Promise<Item[]> {
  if (!path) return drives.map((d) => ({ label: `${d.label || "Local Disk"} (${d.root.replace(/\\$/, "")})`, loc: { kind: "folder" as const, path: d.root }, icon: d.kind === "network" ? ("net" as const) : ("drive" as const) }));
  const by = (a: Item, b: Item) => a.label.localeCompare(b.label, undefined, { numeric: true });
  if (!native) return known.filter((d) => X.samePath(X.parentOf(d), path)).map((d) => ({ label: X.baseName(d), loc: { kind: "folder" as const, path: d } })).sort(by);
  // An offline drive must not leave the list "Reading…" forever.
  const items = await Promise.race([fs.listDir(path), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("The drive did not answer")), 6000))]);
  return items
    .filter((i) => i.dir && !i.hidden)
    .map((i) => ({ label: i.name, loc: { kind: "folder" as const, path: i.path } }))
    .sort(by);
}

const pieceBtn = "flex h-[26px] shrink-0 cursor-default items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-[12.5px] hover:bg-surface-4";
const chevBtn = "grid h-[26px] w-[18px] shrink-0 place-items-center rounded-md text-ink-4 hover:bg-surface-4 hover:text-ink";

function Chevron({ open }: { open?: boolean }) {
  return (
    <svg viewBox="0 0 12 12" className={cn("h-2.5 w-2.5 transition-transform", open && "rotate-90")} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="m4.5 2.5 3.5 3.5-3.5 3.5" />
    </svg>
  );
}

/** A suggestion's name with the part you typed marked. */
function matched(label: string, typed: string) {
  const slash = Math.max(typed.lastIndexOf("\\"), typed.lastIndexOf("/"));
  const q = (/^lastshot:/i.test(typed) ? "" : typed.slice(slash + 1)).trim().toLowerCase();
  const at = q ? label.toLowerCase().indexOf(q) : -1;
  if (at < 0) return label;
  return (
    <>
      {label.slice(0, at)}
      <mark className="rounded-sm bg-accent/30 text-ink">{label.slice(at, at + q.length)}</mark>
      {label.slice(at + q.length)}
    </>
  );
}

export default function ExplorerAddress(props: Props) {
  const { saveDir, externals, pins, drives, known, native, editing } = props;
  // Searching This PC or All clips from a folder: the bar says where the results come from, not the folder you left.
  const loc: X.Loc = props.search?.scope === X.SCOPE_LABEL.pc ? { kind: "pc" } : props.search?.scope === X.SCOPE_LABEL.library && props.loc.kind === "folder" ? { kind: "all" } : props.loc;
  const boxRef = useRef<HTMLDivElement | null>(null);
  const measureRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [widths, setWidths] = useState<number[]>([]);
  const [pop, setPop] = useState<{ key: string; anchor: HTMLElement; items: Item[]; busy?: boolean; err?: string; title: string } | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const [ctx, setCtx] = useState<{ x: number; y: number } | null>(null);
  const ctxRef = useRef<HTMLDivElement | null>(null);

  // ------------------------------------------------------------ pieces
  // The drive is named as Explorer names it ("Windows (C:)") at every width (card T31); the bar scrolls/collapses the middle instead.
  const pieces: Piece[] = useMemo(() => {
    switch (loc.kind) {
      case "pc":
        return [{ label: "This PC", loc, list: "drives", glyph: "pc" }];
      case "recent":
      case "all":
      case "starred":
        return [
          { label: "Clips", loc: { kind: "all" }, list: "places" },
          { label: PLACE_NAME[loc.kind], loc, list: null, glyph: placeGlyph(loc) },
        ];
      case "tag":
        return [
          { label: "Clips", loc: { kind: "all" }, list: "places" },
          { label: `#${loc.tag}`, loc, list: null, glyph: "tag" },
        ];
      default: {
        const parts = addressPieces(loc.path);
        return parts.map((p, i) => ({
          label: p.root && /^[A-Za-z]:$/.test(p.label) ? (drives.find((d) => X.samePath(d.root, p.path))?.label ? `${drives.find((d) => X.samePath(d.root, p.path))!.label} (${p.label})` : p.label) : p.label,
          loc: p.link === false ? null : { kind: "folder" as const, path: p.path },
          list: p.link === false ? null : ("children" as const),
          path: p.path,
          glyph: i === 0 ? (p.link === false ? ("net" as const) : ("drive" as const)) : undefined,
        }));
      }
    }
  }, [loc, drives]);
  const key = pieces.map((p) => p.label).join("\u0001");

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const m = () => setWidth(el.clientWidth);
    m();
    const ro = new ResizeObserver(m);
    ro.observe(el);
    return () => ro.disconnect();
  }, [editing === null]); // eslint-disable-line react-hooks/exhaustive-deps

  // The real widths of the pieces (font, scale and language included).
  useLayoutEffect(() => {
    const el = measureRef.current;
    if (!el) return;
    const ws = Array.from(el.children).map((c) => (c as HTMLElement).getBoundingClientRect().width);
    setWidths((cur) => (cur.length === ws.length && cur.every((w, i) => Math.abs(w - ws[i]) < 0.5) ? cur : ws));
  }, [key, editing === null, width]); // eslint-disable-line react-hooks/exhaustive-deps

  // A cramped bar (150 %, a narrow window) shows no Results chip: the status line says it and the box has its own x.
  const searchPiece = !!props.search && width >= 520;
  const searchW = searchPiece ? 110 : 0;
  // Fixed parts: place button 30, copy 28, recent 22, room to click 28, padding 8.
  // In a narrow bar (the viewer's side panel) the room to click shrinks so the folder you are in shows whole.
  const room = width < 320 ? 10 : 28;
  const avail = Math.max(0, width - 30 - 28 - 22 - room - 8 - searchW);
  const fold = foldPieces(widths.length === pieces.length ? widths : pieces.map((p) => p.label.length * 7 + 30), avail, 28);
  const hidden = pieces.map((_, i) => i).filter((i) => !fold.keep.includes(i));

  // ------------------------------------------------------------ popups
  useEffect(() => {
    if (!pop) return;
    return attachDismiss({ close: () => setPop(null), inside: (t) => !!popRef.current?.contains(t as Node) });
  }, [pop]);
  useEffect(() => {
    if (!ctx) return;
    return attachDismiss({ close: () => setCtx(null), inside: (t) => !!ctxRef.current?.contains(t as Node) });
  }, [ctx]);
  useEffect(() => {
    if (!pop || pop.busy) return;
    // FloatPop is hidden until it is measured (one frame): a focus() before that is refused and Esc/arrows would never reach the list.
    const id = requestAnimationFrame(() => (popRef.current?.querySelector<HTMLButtonElement>("button[data-cur]") ?? popRef.current?.querySelector<HTMLButtonElement>("button"))?.focus());
    return () => cancelAnimationFrame(id);
  }, [pop?.key, pop?.busy]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!ctx) return;
    const id = requestAnimationFrame(() => ctxRef.current?.querySelector<HTMLButtonElement>("button")?.focus());
    return () => cancelAnimationFrame(id);
  }, [ctx]);

  const places: Item[] = useMemo(
    () => [
      { label: "Recent", loc: { kind: "recent" }, icon: "recent" },
      { label: "All clips", loc: { kind: "all" }, icon: "all" },
      { label: "Starred", loc: { kind: "starred" }, icon: "star" },
      { label: `Save folder`, sub: displayPath(saveDir), loc: { kind: "folder", path: saveDir }, icon: "folder" },
      ...externals.map((x) => ({ label: X.baseName(x), sub: `linked · ${displayPath(x)}`, loc: { kind: "folder" as const, path: x }, icon: "link" as const })),
      ...pins.map((p) => ({ label: p.name, sub: `pinned · ${displayPath(p.path)}`, loc: { kind: "folder" as const, path: p.path }, icon: "pin" as const })),
      { label: "This PC", loc: { kind: "pc" }, icon: "pc" },
      ...drives.map((d) => ({ label: `${d.label || "Local Disk"} (${d.root.replace(/\\$/, "")})`, loc: { kind: "folder" as const, path: d.root }, icon: d.kind === "network" ? ("net" as const) : ("drive" as const) })),
    ],
    [saveDir, externals, pins, drives],
  );

  const openPop = (anchor: HTMLElement, k: string, title: string, items: Item[] | (() => Promise<Item[]>)) => {
    if (pop?.key === k) return setPop(null);
    if (typeof items !== "function") return setPop({ key: k, anchor, title, items });
    setPop({ key: k, anchor, title, items: [], busy: true });
    void items()
      .then((list) => setPop((p) => (p?.key === k ? { ...p, items: list, busy: false } : p)))
      .catch((e: unknown) => setPop((p) => (p?.key === k ? { ...p, items: [], busy: false, err: e instanceof Error ? e.message : String(e) } : p)));
  };
  const listFor = (i: number) => {
    const p = pieces[i];
    const next = pieces[i + 1];
    if (p.list === "places") return () => places.map((it) => ({ ...it, current: X.sameLoc(it.loc, loc) }));
    if (p.list === "drives") return () => places.filter((it) => it.icon === "drive" || it.icon === "net").map((it) => ({ ...it, current: false }));
    return async () => {
      const list = await childFolders(p.path ?? "", native, known, drives);
      return list.map((it) => ({ ...it, current: !!next?.loc && next.loc.kind === "folder" && it.loc.kind === "folder" && X.samePath(it.loc.path, next.loc.path) }));
    };
  };
  const openList = (anchor: HTMLElement, i: number) => {
    const f = listFor(i);
    const r = f();
    openPop(anchor, `c${i}`, `Folders in ${pieces[i].label}`, r instanceof Promise ? () => r : r);
  };

  // Type-ahead inside a folder list.
  const typed = useRef({ text: "", at: 0 });
  const onPopKey = (e: React.KeyboardEvent) => {
    const btns = Array.from(popRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    const i = btns.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      setPop(null); // the focus goes back to the control that opened it (usePopupLayer)
    } else if (e.key === "ArrowDown") btns[(i + 1) % btns.length]?.focus();
    else if (e.key === "ArrowUp") btns[(i - 1 + btns.length) % btns.length]?.focus();
    else if (e.key === "Home") btns[0]?.focus();
    else if (e.key === "End") btns[btns.length - 1]?.focus();
    else if (e.key === "PageDown") btns[Math.min(btns.length - 1, i + 10)]?.focus();
    else if (e.key === "PageUp") btns[Math.max(0, i - 10)]?.focus();
    else if (e.key === "Tab") setPop(null);
    else if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
      const now = Date.now();
      typed.current = { text: (now - typed.current.at < 900 ? typed.current.text : "") + e.key.toLowerCase(), at: now };
      const names = btns.map((b) => (b.dataset.label ?? "").toLowerCase());
      const t = typed.current.text;
      const from = t.length === 1 ? i + 1 : Math.max(0, i);
      const hit = [...names.slice(from), ...names.slice(0, from)].findIndex((n) => n.startsWith(t));
      if (hit >= 0) btns[(hit + from) % btns.length]?.focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const popEl = pop && (
    <FloatPop
      anchor={() => (document.contains(pop.anchor) ? pop.anchor.getBoundingClientRect() : null)}
      popRef={popRef}
      onEsc={() => setPop(null)}
      role="menu"
      label={pop.title}
      testid="address-pop"
      width={pop.key === "hidden" ? 520 : 260}
      minWidth={220}
      maxWidth={600}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={onPopKey}
    >
      <div className="px-3 pb-1 pt-1 text-[10.5px] font-semibold uppercase tracking-wide text-ink-4">{pop.title}</div>
      {pop.busy ? (
        <div className="px-3 py-1.5 text-ink-3">Reading…</div>
      ) : pop.err ? (
        <div className="px-3 py-1.5 text-danger">{pop.err}</div>
      ) : !pop.items.length ? (
        <div className="px-3 py-1.5 text-ink-3">No folders inside</div>
      ) : (
        pop.items.map((it, i) => (
          <button
            key={i}
            type="button"
            role="menuitem"
            data-cur={it.current ? "" : undefined}
            data-label={it.label}
            onClick={(e) => {
              setPop(null);
              if (props.onNewTab && (e.ctrlKey || e.metaKey)) props.onNewTab(it.loc, e.shiftKey ? "front" : "background");
              else props.onGo(it.loc);
            }}
            onAuxClick={(e) => {
              if (e.button === 1 && props.onNewTab) {
                e.preventDefault();
                setPop(null);
                props.onNewTab(it.loc, "background");
              }
            }}
            {...(it.loc.kind === "folder" ? props.dropProps(it.loc.path) : {})}
            title={it.loc.kind === "folder" ? displayPath(it.loc.path) : it.label}
            className={cn("mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-pop-hover focus:bg-pop-hover", it.current ? "font-semibold text-accent-fg" : "text-ink")}
          >
            <GlyphIcon g={it.icon ?? "folder"} />
            <span className="min-w-0 flex-1 truncate">{it.label}</span>
            {it.sub && <span className="max-w-[50%] shrink truncate text-[10.5px] text-ink-4">{it.sub}</span>}
          </button>
        ))
      )}
    </FloatPop>
  );

  // ------------------------------------------------------------ typing
  const [text, setText] = useState("");
  const [sugg, setSugg] = useState<Item[]>([]);
  const [hi, setHi] = useState(-1);
  const [listOpen, setListOpen] = useState(true);
  const [hits, setHits] = useState<X.Listed[]>([]);
  // The live name search under the typed words: running until its last event (never "no match" before that).
  const [finding, setFinding] = useState({ done: true, scanned: 0 });
  const inputRef = useRef<HTMLInputElement | null>(null);
  const editRef = useRef<HTMLDivElement | null>(null);
  const typedText = useRef("");
  const selectWhenFilled = useRef(false);
  // The path lands in the box a render after it opens (a busy page can take longer than a frame):
  // select it the moment it is there, or the caret would sit at its end and typing would append.
  useLayoutEffect(() => {
    const i = inputRef.current;
    if (selectWhenFilled.current && editing !== null && i && i.value === editing) {
      selectWhenFilled.current = false;
      i.select();
    }
  });
  useEffect(() => {
    if (editing === null) return;
    selectWhenFilled.current = true;
    setText(editing);
    typedText.current = editing;
    setHi(-1);
    // The list opens when you type or press Down (a click to read or copy the path shows none).
    setListOpen(false);
    // The text arrives a render after the box takes the focus: select it then,
    // so typing (after F4, Ctrl+L, Alt+D) replaces the path, like Explorer.
    const id = requestAnimationFrame(() => inputRef.current?.select());
    return () => cancelAnimationFrame(id);
    // Starts again each time typing starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing === null]);
  const recentItems: Item[] = useMemo(
    () =>
      [...props.recent]
        .reverse()
        .filter((l, i, a) => a.findIndex((m) => X.sameLoc(m, l)) === i)
        .slice(0, 8)
        .map((l) => ({ label: l.kind === "folder" ? X.baseName(l.path) || l.path : (PLACE_NAME[l.kind] ?? X.locText(l)), sub: l.kind === "folder" ? displayPath(X.parentOf(l.path)) : "Clips", loc: l, icon: l.kind === "folder" ? ("history" as const) : placeGlyph(l) })),
    [props.recent],
  );
  useEffect(() => {
    if (editing === null) return;
    let alive = true;
    const t = window.setTimeout(async () => {
      const raw = typedText.current.replace(/^"|"$/g, "");
      const slash = Math.max(raw.lastIndexOf("\\"), raw.lastIndexOf("/"));
      let list: Item[] = [];
      try {
        if (/^lastshot:/i.test(raw) || raw === editing || (slash < 0 && !folderWordsFor(raw.trim()).length)) {
          const q = raw.trim().toLowerCase();
          // The text as it was (nothing typed yet): recent places first, then every place.
          const pool = raw === editing ? [...recentItems, ...places] : [...places, ...recentItems];
          const seen = new Set<string>();
          list = pool
            .filter((i) => {
              const k = X.locText(i.loc).toLowerCase();
              if (seen.has(k)) return false;
              seen.add(k);
              return raw === editing || !q || i.label.toLowerCase().includes(q) || k.includes(q) || (i.loc.kind === "folder" && X.baseName(i.loc.path).toLowerCase().startsWith(q)); // search-guard-ok: folder-name completion of a typed path, not a file search
            })
            .sort((a, b) => (raw === editing || !q ? 0 : Number(!b.label.toLowerCase().startsWith(q)) - Number(!a.label.toLowerCase().startsWith(q))));
        } else if (!native) {
          const parent = raw.slice(0, slash + 1);
          const leaf = raw.slice(slash + 1).toLowerCase();
          const dir = /^[A-Za-z]:[\\/]?$/.test(parent) ? `${parent.slice(0, 2)}\\` : parent.replace(/[\\/]+$/, "");
          const kids = await childFolders(dir, native, known, drives);
          list = [...kids.filter((i) => i.label.toLowerCase().startsWith(leaf)), ...(leaf ? kids.filter((i) => !i.label.toLowerCase().startsWith(leaf) && i.label.toLowerCase().includes(leaf)) : [])].map((i) => ({ ...i, sub: undefined }));
        } else {
          // The shared resolver (the same as the tab's address bar): every piece fuzzy-matched, one folder read per piece.
          const kf = await loadKnown();
          const r: Resolved = await resolvePath(raw.trim(), {
            known: kf.folders,
            env: kf.env,
            clips: saveDir,
            drives: driveRoots(drives),
            roots: [...pinnedRoots(), ...externals.map((x) => ({ name: X.baseName(x), path: x, why: "linked" })), ...props.recent.filter((l): l is { kind: "folder"; path: string } => l.kind === "folder").map((l) => ({ name: X.baseName(l.path), path: l.path, why: "recent" }))],
            cwd: props.loc.kind === "folder" ? props.loc.path : null,
            listDir: listWithTimeout,
            isStale: () => !alive,
          });
          list = r.folders.map((c) => ({ label: c.name, sub: c.via ? `${c.via} · ${displayPath(c.path)}` : displayPath(c.path), loc: { kind: "folder" as const, path: c.path } }));
          if (r.missing) list.push({ label: `No folder named “${r.missing.name}” in ${r.missing.parentName}`, sub: "the closest folder is above", loc: { kind: "folder", path: r.missing.parent }, note: true });
          if (r.unreachable) list.push({ label: `${displayPath(r.unreachable)} did not answer`, sub: "Is the computer on, and is the name right?", loc: { kind: "folder", path: r.unreachable }, note: true });
        }
      } catch {
        list = [];
      }
      if (alive) {
        setSugg(list.slice(0, 60));
        setHi(-1);
        setHits([]);
        // Plain words (not a path, not a place): a live search of this folder and below, a few hits, never a wait.
        const words = raw.trim();
        if (props.find && raw !== editing && words.length >= 2 && !looksLikePath(words) && !/^lastshot:/i.test(words)) {
          setFinding({ done: false, scanned: 0 });
          stopFind = props.find(words, () => !alive, (h, st) => {
            if (!alive) return;
            setHits(h.slice(0, 6));
            if (st) setFinding((f) => ({ done: st.done, scanned: Math.max(f.scanned, st.scanned) }));
          });
        } else setFinding({ done: true, scanned: 0 });
      }
    }, 70);
    let stopFind: (() => void) | undefined;
    return () => {
      alive = false;
      window.clearTimeout(t);
      stopFind?.();
    };
  }, [typedText.current, editing === null, native, places, recentItems]); // eslint-disable-line react-hooks/exhaustive-deps

  // The typed words, when they are a name to find rather than a path or a place.
  const typedWords = (() => {
    const w = typedText.current.trim().replace(/^"|"$/g, "").trim();
    return editing !== null && props.onSearchFor && w.length >= 2 && w !== editing.trim() && !looksLikePath(w) && !/^lastshot:/i.test(w) && !w.startsWith(">") ? w : "";
  })();
  const hitItems: Item[] = hits.map((h) => ({ label: h.name, sub: displayPath(h.dir ? h.path : X.parentOf(h.path)), loc: { kind: "folder" as const, path: h.dir ? h.path : X.parentOf(h.path) }, icon: h.dir ? ("folder" as const) : ("file" as const), hit: h }));
  const searchWords = typedWords;
  const rows: Item[] = [...sugg, ...hitItems, ...(searchWords ? [{ label: `Search ${props.searchPlace ?? "here"} for “${searchWords}”`, loc: props.loc, icon: "search" as const, search: true }] : [])];
  const textOf = (i: Item) => (i.search ? typedText.current : i.hit ? i.hit.path : i.loc.kind === "folder" ? displayPath(i.loc.path) : X.locText(i.loc));
  const leave = () => {
    props.onEditing(null);
    props.onFocusList();
  };

  if (editing !== null) {
    // Nothing found yet for typed words: say so, never a silent empty box.
    const none = listOpen && !!typedWords && sugg.length === 0 && hitItems.length === 0 && finding.done;
    const looking = listOpen && !!typedWords && !finding.done;
    const showList = listOpen && rows.length > 0;
    return (
      <div ref={editRef} className="relative flex min-w-0 flex-1 items-center" data-testid="explorer-address">
        <input
          ref={inputRef}
          autoFocus
          value={text}
          aria-label="Address: a folder path, a place or a lastshot:// address"
          aria-autocomplete="list"
          aria-expanded={showList}
          aria-controls="files-address-suggestions"
          aria-activedescendant={hi >= 0 ? `files-addr-s${hi}` : undefined}
          role="combobox"
          spellCheck={false}
          data-testid="explorer-address-input"
          onChange={(e) => {
            setText(e.target.value);
            typedText.current = e.target.value;
            setListOpen(true);
          }}
          onFocus={(e) => e.currentTarget.select()}
          // Leaving the window (Alt+Tab) keeps what you typed; clicking elsewhere in it closes the box.
          onBlur={() => {
            if (document.hasFocus()) props.onEditing(null);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
              e.preventDefault();
              const s = hi >= 0 ? rows[hi] : null;
              if (s?.search) {
                props.onEditing(null);
                props.onSearchFor?.(typedText.current.trim(), { newTab: e.ctrlKey });
              } else if (s?.hit) {
                props.onEditing(null);
                props.onOpenHit?.(s.hit, { newTab: e.ctrlKey });
              } else if (s && e.ctrlKey && props.onNewTab) {
                props.onEditing(null);
                props.onNewTab(s.loc);
                props.onFocusList();
              } else if (s && textOf(s) === text) {
                props.onEditing(null);
                props.onGo(s.loc);
                props.onFocusList();
              } else props.onSubmit(text, { newTab: e.ctrlKey });
            } else if (e.key === "Escape") {
              e.preventDefault();
              // First the list goes, then what you typed, then the box.
              if (showList) setListOpen(false);
              else if (text !== editing) {
                setText(editing);
                typedText.current = editing;
                requestAnimationFrame(() => inputRef.current?.select());
              } else leave();
            } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && rows.length) {
              e.preventDefault();
              setListOpen(true);
              const n = hi < 0 ? (e.key === "ArrowDown" ? 0 : rows.length - 1) : (hi + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
              setHi(n);
              setText(textOf(rows[n]));
            } else if (e.key === "Tab" && !e.shiftKey && showList && (hi >= 0 || sugg.length >= 1) && !rows[Math.max(0, hi)]?.hit && !rows[Math.max(0, hi)]?.search) {
              // Completes the folder and goes on inside it.
              e.preventDefault();
              const s = sugg[Math.max(0, hi)];
              const t = s.loc.kind === "folder" ? `${displayPath(s.loc.path).replace(/\\$/, "")}\\` : textOf(s);
              setText(t);
              typedText.current = t;
              setHi(-1);
            }
          }}
          className="h-[30px] w-full rounded-lg border border-accent bg-surface px-2.5 font-mono text-[12.5px] text-ink outline-none ring-2 ring-accent/25"
        />
        {showList && (
          <FloatPop anchor={editRef} role="listbox" id="files-address-suggestions" label="Suggestions" testid="address-suggestions" minWidth={320} maxWidth={720} onMouseDown={(e) => e.preventDefault()}>
            {looking && (
              <div className="flex items-center gap-1.5 px-3 py-1.5 text-[12px] text-accent-fg" data-testid="address-searching">
                <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" aria-hidden />
                <span className="min-w-0 truncate">{runningText(props.searchPlace ?? "here", { ...NO_PROGRESS, scanned: finding.scanned }, hitItems.length)}</span>
              </div>
            )}
            {none && (
              <div className="px-3 py-1.5 text-[12px] text-ink-3" data-testid="address-nothing">
                No folder or file name matches “{typedWords}” yet
              </div>
            )}
            {rows.map((s, i) => (
              <React.Fragment key={i}>
              {s.hit && !rows[i - 1]?.hit && <div className="px-3 pb-0.5 pt-1 text-[10.5px] font-semibold uppercase tracking-wide text-ink-4">Files</div>}
              <button
                id={`files-addr-s${i}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={i === hi}
                onMouseEnter={() => setHi(i)}
                onClick={(e) => {
                  props.onEditing(null);
                  if (s.search) props.onSearchFor?.(typedText.current.trim(), { newTab: e.ctrlKey });
                  else if (s.hit) props.onOpenHit?.(s.hit, { newTab: e.ctrlKey });
                  else if (e.ctrlKey && props.onNewTab) props.onNewTab(s.loc);
                  else props.onGo(s.loc);
                  props.onFocusList();
                }}
                className={cn("mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 rounded-md px-2 py-1.5 text-left", i === hi ? "bg-pop-hover text-ink" : "text-ink-2")}
              >
                <GlyphIcon g={s.icon ?? "folder"} />
                <span className={cn("min-w-0 truncate", s.search ? "flex-1" : "max-w-[45%] shrink-0")}>{s.search ? s.label : matched(s.label, typedText.current)}</span>
                <span className="min-w-0 flex-1 truncate text-right font-mono text-[11px] text-ink-4">{s.search ? "" : s.sub ?? (s.loc.kind === "folder" ? displayPath(s.loc.path) : X.locText(s.loc))}</span>
              </button>
              </React.Fragment>
            ))}
            <div className="mx-3 mt-1 border-t border-pop-line/50 pt-1 text-[10.5px] text-ink-4">↑↓ pick · Tab complete · Enter go · Ctrl+Enter new tab · Esc back</div>
          </FloatPop>
        )}
      </div>
    );
  }

  const here = loc.kind === "folder" ? displayPath(loc.path) : X.locText(loc);
  const glyph = placeGlyph(loc, drives);
  const lastI = pieces.length - 1;
  const renderPiece = (i: number) => {
    const p = pieces[i];
    const last = i === lastI && !props.search;
    const isOpen = pop?.key === `c${i}`;
    return (
      <span key={i} className={cn("flex min-w-0 items-center", i === lastI ? "shrink" : "shrink-0")} data-piece={i}>
        <button
          type="button"
          data-crumb={p.loc?.kind === "folder" ? p.loc.path : p.label}
          aria-current={i === lastI ? "location" : undefined}
          disabled={!p.loc}
          onClick={(e) => {
            if (!p.loc) return;
            const how = props.onNewTab && (e.ctrlKey || e.metaKey) ? (e.shiftKey ? "front" : "background") : null;
            if (how) props.onNewTab!(p.loc, how);
            else props.onGo(p.loc);
          }}
          onAuxClick={(e) => {
            if (e.button === 1 && p.loc && props.onNewTab) {
              e.preventDefault();
              props.onNewTab(p.loc, "background");
            }
          }}
          {...(p.loc?.kind === "folder" ? props.dropProps(p.loc.path) : {})}
          title={p.loc?.kind === "folder" ? displayPath(p.loc.path) : p.label}
          className={cn(
            pieceBtn,
            "min-w-0 disabled:hover:bg-transparent",
            i === lastI ? "max-w-full font-semibold text-ink" : "text-ink-2",
            last && "text-ink",
            p.loc?.kind === "folder" && props.dropOn && X.samePath(props.dropOn, p.loc.path) && "ring-1 ring-accent",
          )}
        >
          {p.glyph && i > 0 && <GlyphIcon g={p.glyph} className="h-3.5 w-3.5" />}
          {i === lastI ? (
            // The full name sets the width; it is cut in the middle only when the bar is too narrow.
            <span className="relative block min-w-[2.5rem] overflow-hidden">
              <span className="invisible block whitespace-nowrap pr-[3px]" aria-hidden="true">
                {p.label}
              </span>
              <NameCell text={p.label} mode="middle" className="absolute inset-0 flex-none" />
            </span>
          ) : (
            <span>{p.label}</span>
          )}
        </button>
        {p.list && (
          <button
            type="button"
            aria-label={p.list === "places" ? "Clips places" : p.list === "drives" ? "Drives" : `Folders in ${p.label}`}
            aria-haspopup="menu"
            aria-expanded={isOpen}
            title={p.list === "places" ? "Clips places" : p.list === "drives" ? "Drives" : `Folders in ${p.label}`}
            className={cn(chevBtn, isOpen && "bg-surface-4 text-ink")}
            onClick={(e) => openList(e.currentTarget, i)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                openList(e.currentTarget, i);
              }
            }}
          >
            <Chevron open={isOpen} />
          </button>
        )}
        {!p.list && i < lastI && <span className="px-0.5 text-ink-4">›</span>}
      </span>
    );
  };
  const ellipsis = hidden.length > 0 && (
    <span className="flex shrink-0 items-center">
      <button
        type="button"
        aria-label="Hidden folders in the path"
        title={`Hidden in the path: ${hidden.map((i) => pieces[i].label).join(" › ")}`}
        aria-haspopup="menu"
        className={cn(pieceBtn, "px-1.5 text-ink-3", pop?.key === "hidden" && "bg-surface-4")}
        onClick={(e) =>
          openPop(
            e.currentTarget,
            "hidden",
            "In the path",
            hidden
              .filter((i) => pieces[i].loc)
              .reverse()
              .map((i) => ({ label: pieces[i].label, sub: pieces[i].path ? displayPath(X.parentOf(pieces[i].path!)) : undefined, loc: pieces[i].loc!, icon: pieces[i].glyph ?? "folder" })),
          )
        }
      >
        …
      </button>
      <span className="text-ink-4">
        <Chevron />
      </span>
    </span>
  );

  return (
    <div
      ref={boxRef}
      className="group/addr relative flex h-[30px] min-w-0 flex-1 cursor-text items-center overflow-hidden rounded-lg border border-line bg-surface-2 px-1 text-[12.5px] hover:border-line-3"
      role="navigation"
      aria-label={`Address: ${here}`}
      title={withKeys(`${here}\nClick the empty part to type a path`, "clips", "address")}
      data-testid="explorer-address"
      data-location={here}
      onClick={(e) => e.target === e.currentTarget && props.onEditing(X.locText(loc))}
      onContextMenu={(e) => {
        e.preventDefault();
        setCtx({ x: e.clientX, y: e.clientY });
      }}
    >
      <button
        type="button"
        title="Places: Recent, All clips, Starred, your folders, This PC, drives"
        aria-label="Places"
        aria-haspopup="menu"
        className={cn("grid h-[26px] w-[26px] shrink-0 place-items-center rounded-md hover:bg-surface-4", pop?.key === "places" && "bg-surface-4")}
        onClick={(e) => openPop(e.currentTarget, "places", "Places", places.map((p) => ({ ...p, current: X.sameLoc(p.loc, loc) })))}
      >
        <GlyphIcon g={glyph} />
      </button>
      {pieces.map((_, i) => (
        <span key={i} className="contents">
          {i === fold.ellipsisAt && ellipsis}
          {fold.keep.includes(i) && renderPiece(i)}
        </span>
      ))}
      {searchPiece && props.search && (
        <span className="@container flex min-w-0 shrink items-center" style={{ maxWidth: searchW }}>
          <span className="px-0.5 text-ink-4">›</span>
          <span className="flex min-w-0 items-center gap-1 rounded-md bg-accent/15 py-0.5 pl-1.5 pr-0.5 text-[12px] text-ink" data-testid="address-search" title={`Results for ${props.search.text} (${props.search.scope.toLowerCase()})`}>
            <GlyphIcon g="search" className="h-3.5 w-3.5" />
            {/* The query is said once, on the status line; here only "you are in results" and the way out. */}
            <span className="min-w-0 truncate @max-[84px]:hidden">Results</span>
            <button type="button" aria-label="Clear the search" title="Clear the search (Esc in the search box)" className="grid h-5 w-5 shrink-0 place-items-center rounded text-ink-3 hover:bg-surface-4 hover:text-ink" onClick={props.search.onClear}>
              ✕
            </button>
          </span>
        </span>
      )}
      <span className={cn("h-full flex-1", room === 10 ? "min-w-[10px]" : "min-w-[28px]")} onClick={() => props.onEditing(X.locText(loc))} />
      <button
        type="button"
        title={`Copy the path\n${here}`}
        aria-label="Copy the path"
        className="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-md text-ink-4 opacity-60 hover:bg-surface-4 hover:text-ink group-hover/addr:opacity-100 focus-visible:opacity-100"
        onClick={() => props.onCopy(here)}
        data-testid="address-copy"
      >
        <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
          <path d="M9 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />
        </svg>
      </button>
      <button
        type="button"
        title="Recent places"
        aria-label="Recent places"
        aria-haspopup="menu"
        disabled={!recentItems.length}
        className={cn("grid h-[26px] w-[20px] shrink-0 place-items-center rounded-md text-ink-3 hover:bg-surface-4 hover:text-ink disabled:opacity-30", pop?.key === "recent" && "bg-surface-4")}
        onClick={(e) => openPop(e.currentTarget, "recent", "Recent places", recentItems)}
      >
        <svg viewBox="0 0 12 12" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="m2.5 4.5 3.5 3.5 3.5-3.5" />
        </svg>
      </button>
      {/* Measures every piece as drawn (invisible), so folding uses real widths. */}
      <div ref={measureRef} aria-hidden className="pointer-events-none invisible absolute left-0 top-0 flex whitespace-nowrap">
        {pieces.map((p, i) => (
          <span key={i} className="flex shrink-0 items-center">
            <span className={cn(pieceBtn, i === lastI && "font-semibold")}>
              {p.glyph && i > 0 && <span className="inline-block h-3.5 w-3.5" />}
              {p.label}
            </span>
            {p.list ? <span className="inline-block w-[18px]" /> : i < lastI ? <span className="px-0.5">›</span> : null}
          </span>
        ))}
      </div>
      {popEl}
      {ctx && (
        <FloatPop
          anchor={() => new DOMRect(ctx.x, ctx.y, 0, 0)}
          popRef={ctxRef}
          onEsc={() => setCtx(null)}
          role="menu"
          label="Address"
          width={240}
          onMouseDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            const btns = Array.from(ctxRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
            const i = btns.indexOf(document.activeElement as HTMLButtonElement);
            if (e.key === "Escape") setCtx(null);
            else if (e.key === "ArrowDown") btns[(i + 1) % btns.length]?.focus();
            else if (e.key === "ArrowUp") btns[(i - 1 + btns.length) % btns.length]?.focus();
            else return;
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          {[
            { label: "Copy path", run: () => props.onCopy(here) },
            { label: "Copy path in quotes", run: () => props.onCopy(`"${here}"`), off: loc.kind !== "folder" },
            { label: "Edit address", key: keyHint("clips", "address"), run: () => props.onEditing(X.locText(loc)) },
            { label: "Open in new tab", run: () => props.onNewTab?.(loc), off: !props.onNewTab },
            { label: "Show in folder", run: () => loc.kind === "folder" && props.onReveal?.(loc.path), off: loc.kind !== "folder" || !props.onReveal },
          ].map((m) => (
            <button
              key={m.label}
              type="button"
              role="menuitem"
              disabled={m.off}
              onClick={() => {
                setCtx(null);
                m.run();
              }}
              className="mx-1 flex w-[calc(100%-0.5rem)] items-center justify-between rounded-md px-2.5 py-1.5 text-left text-ink outline-none hover:bg-pop-hover focus:bg-pop-hover disabled:opacity-40"
            >
              <span>{m.label}</span>
              {m.key && <span className="text-[10.5px] text-ink-4">{m.key}</span>}
            </button>
          ))}
        </FloatPop>
      )}
    </div>
  );
}
