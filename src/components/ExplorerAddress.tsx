import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { attachDismiss, useFitInWindow } from "../lib/popupDismiss";
import { fs, type DriveInfo } from "../lib/files";
import { cn } from "../utils/cn";
import * as X from "../lib/explorer";
import { withKeys } from "../lib/shortcuts";

/**
 * The address bar, like File Explorer's: the real path as pieces you can click
 * (each with an arrow that lists the folders inside it), click the empty part or
 * press F4 to type, and the box always holds the current path, with the folders
 * that match what you type. Long paths fold their first pieces into a menu.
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
  onSubmit: (text: string) => void;
  dropProps: (dest: string) => Record<string, unknown>;
  dropOn: string | null;
  onFocusList: () => void;
}

interface Item {
  label: string;
  sub?: string;
  loc: X.Loc;
  current?: boolean;
}

/** The folders directly inside `path` (or the drives for This PC). */
async function childFolders(path: string, native: boolean, known: readonly string[], drives: readonly DriveInfo[]): Promise<Item[]> {
  if (!path) return drives.map((d) => ({ label: `${d.label || "Local Disk"} (${d.root.replace(/\\$/, "")})`, loc: { kind: "folder" as const, path: d.root } }));
  const by = (a: Item, b: Item) => a.label.localeCompare(b.label, undefined, { numeric: true });
  if (!native) return known.filter((d) => X.samePath(X.parentOf(d), path)).map((d) => ({ label: X.baseName(d), loc: { kind: "folder" as const, path: d } })).sort(by);
  const items = await fs.listDir(path);
  return items
    .filter((i) => i.dir && !i.hidden)
    .map((i) => ({ label: i.name, loc: { kind: "folder" as const, path: i.path } }))
    .sort(by);
}

export default function ExplorerAddress(props: Props) {
  const { loc, saveDir, externals, pins, drives, known, native, editing } = props;
  const crumbs = X.breadcrumb(loc, saveDir, externals);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(600);
  const [pop, setPop] = useState<{ x: number; y: number; items: Item[]; busy?: boolean; title?: string; key: string } | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const m = () => setWidth(el.clientWidth);
    m();
    const ro = new ResizeObserver(m);
    ro.observe(el);
    return () => ro.disconnect();
  }, [editing]);

  // How many pieces fit (by a width guess); the first ones fold into the "…" menu.
  const est = (c: X.Crumb) => Math.min(220, c.label.length * 6.8 + 26);
  let used = 90;
  let from = crumbs.length - 1;
  while (from > 0 && used + est(crumbs[from - 1]) < width - 70) {
    used += est(crumbs[from - 1]);
    from--;
  }
  used += est(crumbs[crumbs.length - 1]);
  const hidden = crumbs.slice(0, from);
  const shownCrumbs = crumbs.slice(from);

  useEffect(() => {
    if (!pop) return;
    return attachDismiss({ close: () => setPop(null), inside: (t) => !!popRef.current?.contains(t as Node) });
  }, [pop]);
  useFitInWindow(popRef, !!pop, [pop]);
  useEffect(() => {
    if (pop && !pop.busy) popRef.current?.querySelector<HTMLButtonElement>("button[data-cur], button")?.focus();
  }, [pop?.key, pop?.busy]); // eslint-disable-line react-hooks/exhaustive-deps

  const openPop = (e: React.MouseEvent | React.KeyboardEvent, key: string, title: string, items: Item[] | (() => Promise<Item[]>)) => {
    e.stopPropagation();
    if (pop?.key === key) return setPop(null);
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const at = { x: Math.min(r.left, window.innerWidth - 260), y: r.bottom + 2, key, title };
    if (typeof items !== "function") return setPop({ ...at, items });
    setPop({ ...at, items: [], busy: true });
    void items()
      .then((list) => setPop((p) => (p?.key === key ? { ...p, items: list, busy: false } : p)))
      .catch(() => setPop((p) => (p?.key === key ? { ...p, items: [], busy: false } : p)));
  };

  const places: Item[] = useMemo(
    () => [
      { label: "Recent", loc: { kind: "recent" } },
      { label: "All clips", loc: { kind: "all" } },
      { label: "Starred", loc: { kind: "starred" } },
      { label: `Clips (${X.baseName(saveDir)})`, loc: { kind: "folder", path: saveDir } },
      ...externals.map((x) => ({ label: X.baseName(x), sub: "linked", loc: { kind: "folder" as const, path: x } })),
      ...pins.map((p) => ({ label: p.name, sub: "pinned", loc: { kind: "folder" as const, path: p.path } })),
      { label: "This PC", loc: { kind: "pc" } },
    ],
    [saveDir, externals, pins],
  );

  // ------------------------------------------------------------ typing
  const [text, setText] = useState("");
  const [sugg, setSugg] = useState<Item[]>([]);
  const [hi, setHi] = useState(-1);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (editing === null) return;
    setText(editing);
    setHi(-1);
    // The text arrives a render after the box takes the focus: select it then,
    // so typing (after F4, Ctrl+L, Alt+D) replaces the path, like Explorer.
    const id = requestAnimationFrame(() => inputRef.current?.select());
    return () => cancelAnimationFrame(id);
    // Starts again each time typing starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing === null]);
  useEffect(() => {
    if (editing === null) return;
    let alive = true;
    const t = window.setTimeout(async () => {
      const raw = text.replace(/^"|"$/g, "");
      const slash = Math.max(raw.lastIndexOf("\\"), raw.lastIndexOf("/"));
      let list: Item[] = [];
      try {
        if (slash < 0) {
          const q = raw.trim().toLowerCase();
          list = [...places, ...drives.map((d) => ({ label: d.root, sub: d.label, loc: { kind: "folder" as const, path: d.root } }))].filter((i) => !q || i.label.toLowerCase().startsWith(q) || (i.loc.kind === "folder" && X.baseName(i.loc.path).toLowerCase().startsWith(q)));
        } else {
          const parent = raw.slice(0, slash + 1);
          const leaf = raw.slice(slash + 1).toLowerCase();
          const dir = /^[A-Za-z]:\\?$/.test(parent) ? parent.replace(/^([A-Za-z]:)\\?$/, "$1\\") : parent.replace(/[\\/]+$/, "");
          list = (await childFolders(dir, native, known, drives)).filter((i) => !leaf || i.label.toLowerCase().startsWith(leaf));
        }
      } catch {
        list = [];
      }
      if (alive) {
        setSugg(list.slice(0, 40));
        setHi(-1);
      }
    }, 90);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [text, editing === null, native]); // eslint-disable-line react-hooks/exhaustive-deps

  const pathOf = (i: Item) => (i.loc.kind === "folder" ? i.loc.path : i.label.replace(/ \(.*\)$/, ""));

  const popEl = pop && (
    <div
      ref={popRef}
      role="menu"
      aria-label={pop.title}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        const btns = Array.from(popRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
        const i = btns.indexOf(document.activeElement as HTMLButtonElement);
        if (e.key === "Escape") {
          setPop(null);
          props.onFocusList();
        } else if (e.key === "ArrowDown") btns[(i + 1) % btns.length]?.focus();
        else if (e.key === "ArrowUp") btns[(i - 1 + btns.length) % btns.length]?.focus();
        else if (e.key === "Home") btns[0]?.focus();
        else if (e.key === "End") btns[btns.length - 1]?.focus();
        else if (e.key === "Tab") setPop(null);
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
      style={{ left: Math.max(4, pop.x), top: pop.y }}
      className="fixed z-50 max-h-80 min-w-44 max-w-xs overflow-y-auto rounded-lg border border-line-3 bg-surface-2 py-1 text-[12px] shadow-xl"
    >
      {pop.busy ? (
        <div className="px-3 py-1.5 text-ink-3">Reading…</div>
      ) : !pop.items.length ? (
        <div className="px-3 py-1.5 text-ink-3">No folders</div>
      ) : (
        pop.items.map((it, i) => (
          <button
            key={i}
            type="button"
            role="menuitem"
            data-cur={it.current ? "" : undefined}
            onClick={() => {
              setPop(null);
              props.onGo(it.loc);
            }}
            {...(it.loc.kind === "folder" ? props.dropProps(it.loc.path) : {})}
            className={cn("flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left outline-none hover:bg-surface-3 focus:bg-surface-3", it.current ? "font-semibold text-accent-fg" : "text-ink")}
          >
            <span className="truncate">{it.label}</span>
            {it.sub && <span className="shrink-0 text-[10px] text-ink-3">{it.sub}</span>}
          </button>
        ))
      )}
    </div>
  );

  if (editing !== null) {
    return (
      <div className="relative min-w-0 flex-1" data-testid="explorer-address">
        <input
          ref={inputRef}
          autoFocus
          value={text}
          aria-label="Folder path"
          aria-autocomplete="list"
          spellCheck={false}
          onChange={(e) => setText(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          onBlur={() => props.onEditing(null)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
              e.preventDefault();
              props.onSubmit(text);
            } else if (e.key === "Escape") {
              e.preventDefault();
              props.onEditing(null);
              props.onFocusList();
            } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && sugg.length) {
              e.preventDefault();
              const n = (hi + (e.key === "ArrowDown" ? 1 : -1) + sugg.length) % sugg.length;
              setHi(n);
              const p = pathOf(sugg[n]);
              setText(p);
            } else if (e.key === "Tab" && sugg.length && (hi >= 0 || sugg.length === 1)) {
              e.preventDefault();
              const p = pathOf(sugg[Math.max(0, hi)]);
              setText(/^[A-Za-z]:\\?$/.test(p) || sugg[Math.max(0, hi)].loc.kind === "folder" ? `${p.replace(/\\$/, "")}\\` : p);
            }
          }}
          className="w-full rounded-md border border-accent bg-surface px-2.5 py-1 font-mono text-[12px] text-ink outline-none"
        />
        {sugg.length > 0 && (
          <div role="listbox" className="absolute left-0 right-0 top-full z-50 mt-1 max-h-72 overflow-y-auto rounded-lg border border-line-3 bg-surface-2 py-1 text-[12px] shadow-xl">
            {sugg.map((s, i) => (
              <button
                key={i}
                type="button"
                role="option"
                aria-selected={i === hi}
                // Clicking must not take focus from the box (that would end typing before the click lands).
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => props.onSubmit(pathOf(s))}
                className={cn("flex w-full items-center justify-between gap-3 px-3 py-1 text-left", i === hi ? "bg-accent/20 text-ink" : "text-ink hover:bg-surface-3")}
              >
                <span className="truncate font-mono">{s.loc.kind === "folder" ? s.loc.path : s.label}</span>
                {s.sub && <span className="shrink-0 text-[10px] text-ink-3">{s.sub}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      ref={boxRef}
      className="relative flex min-w-0 flex-1 cursor-text items-center overflow-hidden rounded-md border border-line bg-surface px-1 py-0.5 text-[12px] hover:border-line-3"
      role="navigation"
      aria-label="Path"
      title={withKeys("Click the empty part to type a path", "clips", "address")}
      data-testid="explorer-address"
      onClick={(e) => e.target === e.currentTarget && props.onEditing(X.locText(loc))}
    >
      <button
        type="button"
        title="Places: Recent, All clips, Starred, your folders, This PC"
        aria-label="Places"
        aria-haspopup="menu"
        className="grid h-6 w-6 shrink-0 place-items-center rounded text-ink-3 hover:bg-surface-3 hover:text-ink"
        onClick={(e) => openPop(e, "places", "Places", places.map((p) => ({ ...p, current: X.sameLoc(p.loc, loc) })))}
      >
        <svg viewBox="0 0 24 24" className="h-4 w-4 text-amber-400/90" fill="currentColor" aria-hidden>
          <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2H19.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" />
        </svg>
      </button>
      {hidden.length > 0 && (
        <button
          type="button"
          aria-label="Earlier folders"
          title="Earlier folders in the path"
          aria-haspopup="menu"
          className="shrink-0 rounded px-1.5 py-0.5 text-ink-3 hover:bg-surface-3 hover:text-ink"
          onClick={(e) => openPop(e, "hidden", "Earlier folders", hidden.map((c) => ({ label: c.label, loc: c.loc })))}
        >
          «
        </button>
      )}
      {shownCrumbs.map((c, i) => {
        const last = i === shownCrumbs.length - 1;
        const isFolder = c.loc.kind === "folder" || c.loc.kind === "pc";
        const path = c.loc.kind === "folder" ? c.loc.path : "";
        const next = crumbs[from + i + 1];
        return (
          <span key={`${from + i}`} className="flex min-w-0 shrink-0 items-center" style={last ? { flexShrink: 1 } : undefined}>
            {(i > 0 || from > 0 || true) && i > 0 && <span className="sr-only">›</span>}
            <button
              type="button"
              data-crumb={c.loc.kind === "folder" ? c.loc.path : c.label}
              onClick={() => props.onGo(c.loc)}
              {...(c.loc.kind === "folder" ? props.dropProps(c.loc.path) : {})}
              title={c.loc.kind === "folder" ? c.loc.path : c.label}
              className={cn(
                "cursor-default truncate rounded px-1.5 py-0.5 hover:bg-surface-3",
                last ? "font-semibold text-ink" : "text-ink-2",
                c.loc.kind === "folder" && props.dropOn && X.samePath(props.dropOn, c.loc.path) && "ring-1 ring-accent",
              )}
            >
              {c.label}
            </button>
            {isFolder && (
              <button
                type="button"
                aria-label={`Folders in ${c.label}`}
                aria-haspopup="menu"
                title={`Folders in ${c.label}`}
                className="grid h-5 w-4 shrink-0 place-items-center rounded text-ink-4 hover:bg-surface-3 hover:text-ink"
                onClick={(e) =>
                  openPop(e, `c${from + i}`, `Folders in ${c.label}`, async () => {
                    const list = await childFolders(path, native, known, drives);
                    return list.map((it) => ({ ...it, current: !!next && it.loc.kind === "folder" && next.loc.kind === "folder" && X.samePath(it.loc.path, next.loc.path) }));
                  })
                }
              >
                <svg viewBox="0 0 12 12" className={cn("h-2.5 w-2.5 transition-transform", pop?.key === `c${from + i}` && "rotate-90")} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="m4.5 2.5 3.5 3.5-3.5 3.5" />
                </svg>
              </button>
            )}
            {!isFolder && !last && <span className="px-0.5 text-ink-4">›</span>}
          </span>
        );
      })}
      <span className="min-w-[24px] flex-1 self-stretch" onClick={() => props.onEditing(X.locText(loc))} />
      <button
        type="button"
        title="Recent places"
        aria-label="Recent places"
        aria-haspopup="menu"
        disabled={!props.recent.length}
        className="grid h-6 w-5 shrink-0 place-items-center rounded text-ink-3 hover:bg-surface-3 hover:text-ink disabled:opacity-30"
        onClick={(e) =>
          openPop(
            e,
            "recent",
            "Recent places",
            [...props.recent].reverse().map((l) => ({ label: X.breadcrumb(l, saveDir)[Math.max(0, X.breadcrumb(l, saveDir).length - 1)].label, sub: l.kind === "folder" ? X.parentOf(l.path) : undefined, loc: l })),
          )
        }
      >
        <svg viewBox="0 0 12 12" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="m2.5 4.5 3.5 3.5 3.5-3.5" />
        </svg>
      </button>
      {popEl}
    </div>
  );
}
