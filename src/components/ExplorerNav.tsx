import { openInTab } from "../lib/openGesture";
import { usePopupLayer } from "./Popup";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { attachDismiss, useFitInWindow } from "../lib/popupDismiss";
import { fs, type DriveInfo } from "../lib/files";
import { formatBytes } from "../lib/format";
import { cn } from "../utils/cn";
import * as X from "../lib/explorer";
import type { Pin } from "../lib/pins";
import type { DiskInfo } from "../lib/types";
import { Portal } from "../lib/layers";

/**
 * The navigation pane of the Clips explorer, like File Explorer's: Quick access
 * (Recent, All clips, Starred, pinned folders), your clips folder and the linked
 * folders as trees you can open level by level, tags, and This PC with its
 * drives. Folders are read only when you open them.
 */

const OPEN_KEY = "lastshot.explorer.nav.v1";
const ROW = 26;

interface Props {
  loc: X.Loc;
  saveDir: string;
  externals: readonly string[];
  pins: readonly Pin[];
  tags: readonly { tag: string; count: number }[];
  counts: { all: number; recent: number; starred: number };
  drives: readonly DriveInfo[];
  /** Folders known from the library scan (for the browser preview, which cannot list folders). */
  known: readonly string[];
  native: boolean;
  /** Changes when files changed (open nodes are read again). */
  tick: number;
  disk: DiskInfo | null;
  /** Bytes the clips take (for the storage bar). */
  clipBytes: number;
  /** Drag and drop onto a folder (copy / move into it). */
  dropProps: (dest: string) => Record<string, unknown>;
  dropOn: string | null;
  /** Whether Lastshot may change files in this folder (it is in the library). */
  inLibrary: (path: string) => boolean;
  onGo: (loc: X.Loc) => void;
  onLink: () => void;
  onUnlink: (dir: string) => void;
  onTogglePin: (path: string) => void;
  onReveal: (path: string) => void;
  onCopyPath: (path: string) => void;
  onNewFolder: (parent: string) => void;
  onStats: () => void;
}

type Kids = { path: string; name: string }[] | "loading" | "error";
type Row =
  | { key: string; type: "place"; depth: 0; label: string; icon: IconName; count?: number; loc: X.Loc; hint?: string }
  | { key: string; type: "header"; depth: 0; label: string; action?: { label: string; run: () => void; title: string }; toggle?: string }
  | { key: string; type: "node"; depth: number; label: string; icon: IconName; path: string; loc: X.Loc; root?: "clips" | "linked" | "pin" | "drive" | "pc"; hint?: string; sub?: string }
  | { key: string; type: "tag"; depth: 0; label: string; count: number; loc: X.Loc };

type IconName = "recent" | "all" | "star" | "folder" | "pin" | "link" | "pc" | "drive" | "tag" | "clips";

function Icon({ name, className }: { name: IconName; className?: string }) {
  const c = cn("h-4 w-4 shrink-0", className);
  switch (name) {
    case "recent":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-sky-300")} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 7.5V12l3 2" />
        </svg>
      );
    case "all":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-violet-300")} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden>
          <rect x="3.5" y="5" width="17" height="14" rx="2" />
          <path d="M10 9.5v5l4.5-2.5z" fill="currentColor" />
        </svg>
      );
    case "star":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-amber-300")} fill="currentColor" aria-hidden>
          <path d="m12 3.5 2.6 5.5 6 .8-4.4 4.2 1.1 6-5.3-2.9-5.3 2.9 1.1-6L3.4 9.8l6-.8z" />
        </svg>
      );
    case "pin":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-rose-300")} fill="currentColor" aria-hidden>
          <path d="M9 3.5h6l-.8 6 3 3.5v1.5h-4.7V20l-.5.8-.5-.8v-5.5H6.8V13l3-3.5z" />
        </svg>
      );
    case "tag":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-teal-300")} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden>
          <path d="M3.5 12.2V4.5h7.7l9 9a1.5 1.5 0 0 1 0 2.1l-5.6 5.6a1.5 1.5 0 0 1-2.1 0z" />
          <circle cx="8" cy="9" r="1.2" fill="currentColor" />
        </svg>
      );
    case "pc":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-ink-2")} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" aria-hidden>
          <rect x="3.5" y="4.5" width="17" height="11" rx="1.5" />
          <path d="M9 19.5h6M12 15.5v4" />
        </svg>
      );
    case "drive":
      return (
        <svg viewBox="0 0 24 24" className={cn(c, "text-ink-2")} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden>
          <rect x="3" y="9" width="18" height="8" rx="1.5" />
          <circle cx="17" cy="13" r="1" fill="currentColor" />
          <path d="M5 9 7 5.5h10L19 9" />
        </svg>
      );
    case "clips":
    case "link":
    case "folder":
    default:
      return (
        <svg viewBox="0 0 24 24" className={cn(c, name === "link" ? "text-sky-300" : "text-amber-400/90")} fill="currentColor" aria-hidden>
          <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2H19.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" />
          {name === "link" && <path d="M12.5 12.2h3.6M14.3 10.4v3.6" stroke="var(--color-surface-2, #1b1d27)" strokeWidth="1.6" fill="none" />}
        </svg>
      );
  }
}

const Chevron = ({ open }: { open: boolean }) => (
  <svg viewBox="0 0 12 12" className={cn("h-3 w-3 transition-transform", open && "rotate-90")} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="m4.5 2.5 3.5 3.5-3.5 3.5" />
  </svg>
);

function loadOpen(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(OPEN_KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

function ExplorerNav(props: Props) {
  const { loc, saveDir, externals, pins, tags, counts, drives, known, native, tick } = props;
  const [open, setOpen] = useState<Record<string, boolean>>(loadOpen);
  const [kids, setKids] = useState<Record<string, Kids>>({});
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; row: Extract<Row, { type: "node" }> } | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const loadedAt = useRef<Record<string, number>>({});
  const typed = useRef({ text: "", at: 0 });

  useEffect(() => {
    try {
      localStorage.setItem(OPEN_KEY, JSON.stringify(open));
    } catch {
      /* per-viewer convenience */
    }
  }, [open]);

  // Which section shows the current folder highlighted (and opens its way): Clips first, then linked, then This PC.
  const home = useMemo(() => {
    if (loc.kind !== "folder") return null;
    if (X.samePath(loc.path, saveDir) || X.isInside(loc.path, saveDir)) return { sect: "clips", root: saveDir };
    const ext = externals.find((e) => X.samePath(loc.path, e) || X.isInside(loc.path, e));
    if (ext) return { sect: `linked:${X.normPath(ext)}`, root: ext };
    const r = X.rootOf(loc.path);
    return r ? { sect: `drive:${X.normPath(r)}`, root: r } : null;
  }, [loc, saveDir, externals]);

  const nodeKey = (sect: string, path: string) => `${sect}|${X.normPath(path)}`;

  // Open the way to the current folder.
  useEffect(() => {
    if (!home || loc.kind !== "folder") return;
    const chain: string[] = [];
    let p = loc.path;
    for (let i = 0; i < 40 && !X.samePath(p, home.root); i++) {
      p = X.parentOf(p);
      chain.push(p);
      if (X.isRoot(p)) break;
    }
    const keys = chain.filter((c) => X.samePath(c, home.root) || X.isInside(c, home.root)).map((c) => nodeKey(home.sect, c));
    const pcKey = home.sect.startsWith("drive:") ? ["pc|this"] : [];
    setOpen((o) => (keys.concat(pcKey).every((k) => o[k]) ? o : { ...o, ...Object.fromEntries(keys.concat(pcKey).map((k) => [k, true])) }));
    // Only when the place changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loc.kind === "folder" ? X.normPath(loc.path) : loc.kind]);

  const load = useCallback(
    (path: string, force = false) => {
      const k = X.normPath(path);
      if (!force && (loadedAt.current[k] ?? 0) > 0) return;
      loadedAt.current[k] = Date.now();
      if (!native) {
        const list = known
          .filter((d) => X.samePath(X.parentOf(d), path))
          .map((d) => ({ path: d, name: X.baseName(d) }))
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
        setKids((m) => ({ ...m, [k]: list }));
        return;
      }
      setKids((m) => (m[k] && m[k] !== "error" ? m : { ...m, [k]: "loading" }));
      fs.listDir(path)
        .then((items) => {
          const list = items
            .filter((i) => i.dir && !i.hidden)
            .map((i) => ({ path: i.path, name: i.name }))
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
          setKids((m) => ({ ...m, [k]: list }));
        })
        .catch(() => setKids((m) => ({ ...m, [k]: "error" })));
    },
    [native, known],
  );

  const pathByKey = useRef(new Map<string, string>());
  const toggle = (key: string, path?: string, on?: boolean) => {
    if (path) pathByKey.current.set(key, path);
    setOpen((o) => ({ ...o, [key]: on ?? !o[key] }));
  };

  // ---------------------------------------------------------------- rows
  const rows = useMemo(() => {
    const out: Row[] = [];
    pathByKey.current.clear();
    out.push({ key: "p:recent", type: "place", depth: 0, label: "Recent", icon: "recent", count: counts.recent, loc: { kind: "recent" }, hint: "Clips from the last 7 days" });
    out.push({ key: "p:all", type: "place", depth: 0, label: "All clips", icon: "all", count: counts.all, loc: { kind: "all" }, hint: "Every clip, from all your folders" });
    out.push({ key: "p:starred", type: "place", depth: 0, label: "Starred", icon: "star", count: counts.starred, loc: { kind: "starred" }, hint: "Starred clips are never auto-deleted" });

    const addTree = (sect: string, path: string, depth: number, label: string, icon: IconName, root: Extract<Row, { type: "node" }>["root"], hint?: string) => {
      const key = nodeKey(sect, path);
      pathByKey.current.set(key, path);
      out.push({ key, type: "node", depth, label, icon, path, loc: { kind: "folder", path }, root, hint: hint ?? path });
      if (!open[key]) return;
      const k = kids[X.normPath(path)];
      if (Array.isArray(k)) for (const c of k) addTree(sect, c.path, depth + 1, c.name, "folder", undefined);
    };

    if (pins.length) {
      out.push({ key: "h:pins", type: "header", depth: 0, label: "Pinned" });
      for (const p of pins) addTree(`pin:${X.normPath(p.path)}`, p.path, 0, p.name, "pin", "pin");
    }
    out.push({ key: "h:clips", type: "header", depth: 0, label: "Clips" });
    addTree("clips", saveDir, 0, X.baseName(saveDir) || "Clips", "clips", "clips");
    out.push({ key: "h:linked", type: "header", depth: 0, label: "Linked folders", action: { label: "+", title: "Link a folder: its videos show up here (nothing is copied)", run: props.onLink } });
    if (!externals.length) out.push({ key: "linked:none", type: "place", depth: 0, label: "Link a folder…", icon: "link", loc: { kind: "folder", path: "" }, hint: "OBS, ShadowPlay, Downloads…" });
    for (const e of externals) addTree(`linked:${X.normPath(e)}`, e, 0, X.baseName(e), "link", "linked");
    if (tags.length) {
      out.push({ key: "h:tags", type: "header", depth: 0, label: "Tags", toggle: "tags" });
      if (open["h:tags"] !== false) for (const t of tags) out.push({ key: `t:${t.tag}`, type: "tag", depth: 0, label: t.tag, count: t.count, loc: { kind: "tag", tag: t.tag } });
    }
    out.push({ key: "h:pc", type: "header", depth: 0, label: "Drives" });
    out.push({ key: "pc|this", type: "node", depth: 0, label: "This PC", icon: "pc", path: "", loc: { kind: "pc" }, root: "pc", hint: "All drives" });
    if (open["pc|this"]) {
      for (const d of drives) {
        const letter = d.root.replace(/\\$/, "");
        addTree(`drive:${X.normPath(d.root)}`, d.root, 1, `${d.label || (d.kind === "network" ? "Network drive" : d.kind === "removable" ? "Removable drive" : d.kind === "disc" ? "Disc drive" : "Local Disk")} (${letter})`, "drive", "drive", d.root);
      }
    }
    return out;
  }, [open, kids, pins, saveDir, externals, tags, counts, drives, props.onLink]);

  // The same folder under different places is read once; changed files read the open ones again.
  const lastTick = useRef(tick);
  useEffect(() => {
    const changed = lastTick.current !== tick;
    lastTick.current = tick;
    const done = new Set<string>();
    for (const key of Object.keys(open)) {
      if (!open[key] || key.startsWith("pc|") || key.startsWith("h:")) continue;
      const stored = pathByKey.current.get(key);
      if (!stored || done.has(X.normPath(stored))) continue;
      done.add(X.normPath(stored));
      load(stored, changed);
    }
  }, [rows, open, tick, load]);

  const isHere = (r: Row): boolean => {
    if (r.type === "place") return r.key !== "linked:none" && X.sameLoc(r.loc, loc);
    if (r.type === "tag") return X.sameLoc(r.loc, loc);
    if (r.type === "node") {
      if (r.root === "pc") return loc.kind === "pc";
      if (loc.kind !== "folder" || !X.samePath(r.path, loc.path)) return false;
      const sect = r.key.split("|")[0];
      return home ? sect === home.sect || (sect.startsWith("pin:") && false) : false;
    }
    return false;
  };

  const focusRows = rows.filter((r) => r.type !== "header");
  const go = (r: Row) => {
    if (r.type === "header") return;
    if (r.key === "linked:none") return props.onLink();
    props.onGo(r.loc);
  };

  const moveFocus = (key: string) => {
    setFocusKey(key);
    boxRef.current?.querySelector<HTMLElement>(`[data-nav="${CSS.escape(key)}"]`)?.scrollIntoView({ block: "nearest" });
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    // The tree owns the keys that move around and the file keys (Delete, F2, Ctrl+C...), so they never act on the
    // files in the list; app-wide keys (Ctrl+W, F1...) and the explorer's address / search / refresh go on.
    const own =
      (!e.ctrlKey && !e.altKey && !e.metaKey && (e.key.length === 1 || /^(Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown|Enter|Delete|Backspace|F2|ContextMenu)$/.test(e.key))) ||
      (e.ctrlKey && !e.shiftKey && /^[acxvzACXVZ]$/.test(e.key)) ||
      (e.altKey && e.key === "Enter");
    if (own) e.stopPropagation();
    if (!focusRows.length) return;
    let i = focusRows.findIndex((r) => r.key === focusKey);
    if (i < 0) i = Math.max(0, focusRows.findIndex(isHere));
    const cur = focusRows[i];
    let handled = true;
    switch (e.key) {
      case "ArrowDown":
        moveFocus(focusRows[Math.min(focusRows.length - 1, i + 1)].key);
        break;
      case "ArrowUp":
        moveFocus(focusRows[Math.max(0, i - 1)].key);
        break;
      case "Home":
        moveFocus(focusRows[0].key);
        break;
      case "End":
        moveFocus(focusRows[focusRows.length - 1].key);
        break;
      case "ArrowRight":
        if (cur.type === "node") {
          if (!open[cur.key]) toggle(cur.key, cur.path);
          else if (focusRows[i + 1]?.depth > cur.depth) moveFocus(focusRows[i + 1].key);
        }
        break;
      case "ArrowLeft":
        if (cur.type === "node" && open[cur.key] && cur.root !== "clips") toggle(cur.key, cur.path, false);
        else {
          const up = [...focusRows.slice(0, i)].reverse().find((r) => r.depth < cur.depth);
          if (up) moveFocus(up.key);
        }
        break;
      case "Enter":
      case " ":
        go(cur);
        break;
      case "Backspace":
      case "Delete":
      case "F2":
        break;
      case "ContextMenu":
        if (cur.type === "node" && cur.root !== "pc") {
          const el = boxRef.current?.querySelector<HTMLElement>(`[data-nav="${CSS.escape(cur.key)}"]`)?.getBoundingClientRect();
          if (el) setMenu({ x: el.left + 30, y: el.bottom, row: cur });
        }
        break;
      default:
        handled = false;
        if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey && /\S/.test(e.key)) {
          const t = typed.current;
          const now = Date.now();
          t.text = now - t.at > 800 ? e.key.toLowerCase() : t.text + e.key.toLowerCase();
          t.at = now;
          const names = focusRows.map((r) => (r.type === "tag" ? `#${r.label}` : r.label).toLowerCase());
          const n = names.findIndex((x, j) => j > (t.text.length === 1 ? i : i - 1) && x.startsWith(t.text));
          const hit = n >= 0 ? n : names.findIndex((x) => x.startsWith(t.text));
          if (hit >= 0) moveFocus(focusRows[hit].key);
          handled = true;
        }
    }
    if (handled) e.preventDefault();
  };

  // ---------------------------------------------------------------- menu
  useEffect(() => {
    if (!menu) return;
    return attachDismiss({ close: () => setMenu(null) });
  }, [menu]);
  usePopupLayer(() => setMenu(null), menuRef, !!menu, { capture: true });
  useFitInWindow(menuRef, !!menu, [menu]);
  useEffect(() => {
    if (menu) menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [menu]);

  const menuItems = (r: Extract<Row, { type: "node" }>) => {
    const pinned = pins.some((p) => X.samePath(p.path, r.path));
    const isLinked = externals.some((x) => X.samePath(x, r.path));
    const mine = props.inLibrary(r.path);
    const items: ({ label: string; run: () => void; off?: boolean } | "-")[] = [
      { label: "Open", run: () => props.onGo(r.loc) },
      { label: "Open in new tab", run: () => openInTab(X.locText(r.loc), "background", r.label) },
      { label: "Open in new tab (front)", run: () => openInTab(X.locText(r.loc), "front", r.label) },
      { label: "Open in new window", run: () => openInTab(X.locText(r.loc), "window", r.label) },
      { label: "Copy link", run: () => void navigator.clipboard?.writeText(X.locText(r.loc)).catch(() => undefined) },
      { label: open[r.key] ? "Collapse" : "Expand", run: () => toggle(r.key, r.path) },
      "-",
      { label: pinned ? "Unpin from Quick access" : "Pin to Quick access", run: () => props.onTogglePin(r.path) },
      ...(mine ? [{ label: "New folder", run: () => props.onNewFolder(r.path) }] : [{ label: "Link this folder", run: () => props.onLink() }]),
      ...(isLinked ? [{ label: "Remove link (keeps the files)", run: () => props.onUnlink(r.path) }] : []),
      "-",
      { label: "Show in folder", run: () => props.onReveal(r.path) },
      { label: "Copy path", run: () => props.onCopyPath(r.path) },
      { label: "Refresh", run: () => load(r.path, true) },
    ];
    return items;
  };

  const rowEl = (r: Row) => {
    if (r.type === "header") {
      return (
        <div key={r.key} className="mt-2 flex items-center justify-between px-2 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-ink-3" style={{ height: ROW - 4 }}>
          {r.toggle ? (
            <button type="button" className="flex items-center gap-1 hover:text-ink" onClick={() => setOpen((o) => ({ ...o, [`h:${r.toggle}`]: o[`h:${r.toggle}`] === false }))} aria-expanded={open[`h:${r.toggle}`] !== false}>
              <Chevron open={open[`h:${r.toggle}`] !== false} />
              {r.label}
            </button>
          ) : (
            <span>{r.label}</span>
          )}
          {r.action && (
            <button type="button" title={r.action.title} aria-label={r.action.title} onClick={r.action.run} className="rounded px-1.5 text-[13px] font-medium normal-case text-accent-fg hover:bg-accent/10">
              {r.action.label}
            </button>
          )}
        </div>
      );
    }
    const here = isHere(r);
    const focused = focusKey === r.key;
    const base = cn(
      "group flex cursor-default select-none items-center gap-1.5 rounded-md pr-2 text-[12px]",
      here ? "bg-accent/20 text-ink" : "text-ink-2 hover:bg-surface-3",
      focused && "outline outline-1 -outline-offset-1 outline-accent/60",
    );
    if (r.type === "node") {
      const k = r.root === "pc" ? undefined : kids[X.normPath(r.path)];
      const known0 = r.root === "pc" ? drives.length > 0 : true;
      const empty = Array.isArray(k) && k.length === 0;
      const dropTarget = r.root !== "pc" && r.path !== "";
      return (
        <div
          key={r.key}
          data-nav={r.key}
          role="treeitem"
          aria-level={r.depth + 1}
          aria-selected={here}
          aria-expanded={empty || !known0 ? undefined : !!open[r.key]}
          title={r.hint}
          data-open={X.locText(r.loc)}
          data-open-menu="own"
          className={cn(base, dropTarget && props.dropOn && X.samePath(props.dropOn, r.path) && "ring-1 ring-accent")}
          style={{ height: ROW, paddingLeft: 4 + r.depth * 14 }}
          onClick={() => {
            setFocusKey(r.key);
            go(r);
          }}
          onDoubleClick={() => toggle(r.key, r.path)}
          onContextMenu={(e) => {
            if (r.root === "pc") return;
            e.preventDefault();
            e.stopPropagation();
            setFocusKey(r.key);
            setMenu({ x: e.clientX, y: e.clientY, row: r });
          }}
          {...(dropTarget ? props.dropProps(r.path) : {})}
        >
          <button
            type="button"
            tabIndex={-1}
            aria-label={open[r.key] ? "Collapse" : "Expand"}
            className={cn("grid h-4 w-4 shrink-0 place-items-center rounded text-ink-3 hover:bg-surface-4 hover:text-ink", (empty || !known0) && "invisible")}
            onClick={(e) => {
              e.stopPropagation();
              toggle(r.key, r.path);
            }}
          >
            {k === "loading" ? <span className="h-2 w-2 animate-pulse rounded-full bg-ink-3" /> : <Chevron open={!!open[r.key]} />}
          </button>
          <Icon name={r.icon} />
          <span className="min-w-0 flex-1 truncate">{r.label}</span>
          {r.root === "pin" && (
            <button
              type="button"
              tabIndex={-1}
              title="Unpin"
              aria-label="Unpin"
              className="hidden h-4 w-4 place-items-center rounded text-ink-3 hover:bg-surface-4 hover:text-ink group-hover:grid"
              onClick={(e) => {
                e.stopPropagation();
                props.onTogglePin(r.path);
              }}
            >
              ✕
            </button>
          )}
        </div>
      );
    }
    if (r.type === "tag") {
      return (
        <div key={r.key} data-nav={r.key} data-open={X.locText(r.loc)} role="treeitem" aria-selected={here} className={base} style={{ height: ROW, paddingLeft: 24 }} onClick={() => { setFocusKey(r.key); go(r); }}>
          <Icon name="tag" />
          <span className="min-w-0 flex-1 truncate">#{r.label}</span>
          <span className="font-mono text-[10px] text-ink-4">{r.count}</span>
        </div>
      );
    }
    return (
      <div
        key={r.key}
        data-nav={r.key}
        data-open={r.key === "linked:none" ? undefined : X.locText(r.loc)}
        role="treeitem"
        aria-selected={here}
        title={r.hint}
        className={cn(base, r.key === "linked:none" && "text-ink-3")}
        style={{ height: ROW, paddingLeft: 24 }}
        onClick={() => {
          setFocusKey(r.key);
          go(r);
        }}
      >
        <Icon name={r.icon} />
        <span className="min-w-0 flex-1 truncate">{r.label}</span>
        {r.count !== undefined && <span className="font-mono text-[10px] text-ink-4">{r.count}</span>}
      </div>
    );
  };

  const disk = props.disk;
  const low = !!disk && (disk.freeBytes < 5e9 || disk.freeBytes / Math.max(1, disk.totalBytes) < 0.05);
  const total = Math.max(1, disk?.totalBytes ?? 1);

  return (
    <nav className="flex h-full min-h-0 flex-col" aria-label="Navigation pane">
      <div
        ref={boxRef}
        role="tree"
        aria-label="Folders"
        tabIndex={0}
        onKeyDown={onKeyDown}
        onFocus={(e) => e.target === e.currentTarget && !focusKey && setFocusKey(focusRows.find(isHere)?.key ?? focusRows[0]?.key ?? null)}
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-1.5 py-1 outline-none"
        data-testid="explorer-nav"
      >
        {rows.map(rowEl)}
      </div>
      {disk && (
        <button
          type="button"
          onClick={props.onStats}
          title="Clips statistics: space per game, this week"
          className="m-1.5 mt-0 space-y-1 rounded-md border border-line bg-surface px-2.5 py-2 text-left hover:border-line-3"
        >
          <span className="flex items-baseline justify-between gap-2 text-[11px]">
            <span className="min-w-0 truncate font-semibold text-ink">Drive {disk.root.replace(/\\$/, "")}</span>
            <span className={cn("shrink-0 whitespace-nowrap font-mono", low ? "text-warn" : "text-ink-3")}>{formatBytes(disk.freeBytes)} free</span>
          </span>
          <span className="flex h-1.5 overflow-hidden rounded-full bg-surface-4">
            <span className="h-full bg-accent" style={{ width: `${Math.max(0.5, (props.clipBytes / total) * 100)}%` }} />
            <span className={cn("h-full", low ? "bg-amber-500/70" : "bg-ink-4/60")} style={{ width: `${(Math.max(0, disk.totalBytes - disk.freeBytes - props.clipBytes) / total) * 100}%` }} />
          </span>
          <span className="block text-[10px] text-ink-3">Clips take {formatBytes(props.clipBytes)}</span>
        </button>
      )}
      {menu && (
        <Portal>
<div
          ref={menuRef}
          role="menu"
          onMouseDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
            const i = items.indexOf(document.activeElement as HTMLButtonElement);
            if (e.key === "Escape" || e.key === "Tab") setMenu(null);
            else if (e.key === "ArrowDown") items[(i + 1) % items.length]?.focus();
            else if (e.key === "ArrowUp") items[(i - 1 + items.length) % items.length]?.focus();
            else return;
            e.preventDefault();
            e.stopPropagation();
          }}
          style={{ left: menu.x, top: menu.y }}
          className="fixed z-[1000] w-52 rounded-lg border border-line-3 bg-surface-2 py-1 text-[12px] shadow-xl"
        >
          {menuItems(menu.row).map((m, i) =>
            m === "-" ? (
              <div key={i} className="my-1 h-px bg-line" />
            ) : (
              <button
                key={i}
                type="button"
                role="menuitem"
                disabled={m.off}
                onClick={() => {
                  setMenu(null);
                  m.run();
                }}
                className="flex w-full items-center px-3 py-1.5 text-left text-ink outline-none hover:bg-surface-3 focus:bg-surface-3 disabled:opacity-35"
              >
                {m.label}
              </button>
            ),
          )}
        </div>
</Portal>
      )}
    </nav>
  );
}

export default memo(ExplorerNav);
