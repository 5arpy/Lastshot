import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import * as X from "../lib/explorer";
import { FILTERS, activeFilters, filterValue, setFilter, type FilterKey } from "../lib/fileSearch";
import type { IndexStatus } from "../lib/files";
import { attachDismiss } from "../lib/popupDismiss";
import { cn } from "../utils/cn";
import FloatPop from "./FloatPop";
import { useMenuKeys } from "../lib/menuKeys";
import { CloseX } from "./Popup";

/**
 * The Files search box (Everything's speed, Explorer's filters, Files' scope):
 * - the scope as a labelled pill: This folder, This folder and subfolders,
 *   All clips (the library), This PC (the index); Alt+1..4 while typing;
 * - Filters (kind, date, size, game) that write plain words into the query
 *   (`kind:video date:7d`), so what is in force is always readable and saved
 *   with the search;
 * - on focus, recent searches and the syntax, in a popup of its own;
 * - Enter: the first result; Ctrl+Enter: the results in a new tab; Down: into
 *   the list; Esc: clear, then back to the list.
 */

interface Props {
  query: string;
  onQuery: (v: string) => void;
  /** The scope in force here. */
  scope: X.SearchScope;
  onScope: (s: X.SearchScope) => void;
  inFolder: boolean;
  /** The folder above this one, while Backspace on the empty box may still step up to it (once), then on to all clips and this PC. */
  parent?: { name: string; go: () => void } | null;
  placeLabel: string;
  searching: boolean;
  /** Stops a running search (Esc while it runs); what was found stays. */
  onStop?: () => void;
  side: boolean;
  compact: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  /** Grows when a key asks for the box (Ctrl+F, F3): it comes out and takes the focus. */
  focusTick?: number;
  onEnter: () => void;
  onNewTab?: () => void;
  onFocusList: () => void;
  games: readonly string[];
  index: IndexStatus | null;
  /** The tooltip (with the key). */
  tip: string;
}

const SCOPE_HELP: Record<X.SearchScope, string> = {
  here: "Only what is in this folder, filtered as you type",
  below: "This folder and every folder inside it",
  library: "Every clip, recording and file in your Save folder and linked folders",
  pc: "Your folders, then every drive (instant with the index in Settings › Files)",
};

function ScopeGlyph({ s, className }: { s: X.SearchScope; className?: string }) {
  const c = cn("h-3.5 w-3.5 shrink-0", className);
  if (s === "pc")
    return (
      <svg viewBox="0 0 24 24" className={c} fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
        <rect x="3" y="4" width="18" height="12" rx="1.5" />
        <path d="M8 20h8M12 16v4" strokeLinecap="round" />
      </svg>
    );
  if (s === "library")
    return (
      <svg viewBox="0 0 24 24" className={c} fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
        <rect x="3" y="5" width="18" height="14" rx="2" />
        <path d="m10 9 5 3-5 3z" fill="currentColor" />
      </svg>
    );
  return (
    <svg viewBox="0 0 24 24" className={c} fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
      <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2H19.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" />
      {s === "below" && <path d="M8 12h8M12 9v6" strokeLinecap="round" />}
    </svg>
  );
}

export default function ExplorerSearch(p: Props) {
  const [focused, setFocused] = useState(false);
  const [open, setOpen] = useState(false); // compact: the box is out
  const [menu, setMenu] = useState<"scope" | "filters" | null>(null);
  const [recent, setRecent] = useState<string[]>(() => X.readRecentSearches());
  const [hi, setHi] = useState(-1);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const filters = activeFilters(p.query);
  const q = p.query.trim();
  // What the query asks for, as chips (a plain word is not one): click removes that part. Filter | Find: filter this list, or find in the folder and below.
  const parts = useMemo(() => X.describeQuery(q).chips.filter((c) => !q.toLowerCase().split(/\s+/).includes(c.label.toLowerCase())), [q]);
  const find = p.scope !== "here";
  const flip = () => p.onScope(find ? "here" : "below");
  // In the viewer side panel the box is an icon until it is wanted, then it takes a row of its own under the path (it never covers the breadcrumb or leaves the panel).
  const showBox = !(p.compact || p.side) || open || !!p.query || focused;

  useEffect(() => {
    if (!menu) return;
    return attachDismiss({ close: () => setMenu(null), inside: (t) => !!menuRef.current?.contains(t as Node) });
  }, [menu]);
  // The scope menu: arrows, Home and End walk its rows (T11 keys), Esc is the popup layer.
  const menuKeys = useMenuKeys(menuRef, () => setMenu(null));
  useEffect(() => setHi(-1), [p.query, focused]);
  useEffect(() => {
    if (!p.focusTick) return;
    setOpen(true);
    const id = window.setTimeout(() => p.inputRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
  }, [p.focusTick]); // eslint-disable-line react-hooks/exhaustive-deps

  const remember = (text = q) => {
    if (text.length >= 2) setRecent(X.rememberSearch(text));
  };
  const forget = (text: string) => {
    const next = recent.filter((r) => r !== text);
    setRecent(next);
    try {
      localStorage.setItem(X.RECENT_KEY, JSON.stringify(next));
    } catch {
      /* not remembered */
    }
  };
  const scopes: { s: X.SearchScope; off: boolean }[] = X.SCOPES.map((s) => ({ s, off: !p.inFolder && (s === "here" || s === "below") }));
  const pick = (s: X.SearchScope) => {
    if (scopes.find((x) => x.s === s)?.off) return;
    p.onScope(s);
    setMenu(null);
    p.inputRef.current?.focus();
  };
  const recentShown = focused && !q && !menu && recent.length > 0;
  const helpShown = focused && !q && !menu;

  const placeholder = p.scope === "pc" ? "Search this PC" : p.scope === "library" ? "Search all clips" : p.scope === "below" ? `Search ${p.placeLabel}` : `Filter ${p.placeLabel}`;
  const indexNote =
    p.scope === "pc" && p.index
      ? p.index.state === "building" || p.index.state === "loading"
        ? p.index.paused
          ? "Indexing paused while a full-screen app is in front (searching live meanwhile)"
          : `Indexing this PC… ${p.index.scanned.toLocaleString()} looked at (searching live meanwhile)`
        : p.index.state === "ready"
          ? null
          : "Searches your folders first, then every drive, as you type (2+ letters)"
      : null;

  return (
    <div className={cn("relative flex items-center", p.side ? (showBox ? "order-last mt-1 basis-full" : "w-[30px] shrink-0") : p.compact ? "shrink-0" : cn("shrink basis-64 min-[1280px]:basis-80", p.query ? "min-w-[22rem]" : "min-w-[12rem]"))} data-testid="explorer-search">
      {!showBox ? (
        <button
          type="button"
          title={p.tip}
          aria-label="Search"
          className="grid h-[30px] w-[30px] place-items-center rounded-lg text-ink-3 hover:bg-surface-4 hover:text-ink"
          onClick={() => {
            setOpen(true);
            window.setTimeout(() => p.inputRef.current?.focus(), 0);
          }}
        >
          <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
            <path d="M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14zm9 2-4-4" strokeLinecap="round" />
          </svg>
        </button>
      ) : (
        <div
          ref={boxRef}
          className={cn(
            "@container flex h-[30px] items-center gap-1 rounded-lg border bg-surface-2 pl-2 pr-0.5 transition-colors",
            focused ? "border-accent bg-surface ring-2 ring-accent/25" : q ? "border-accent/60" : "border-line hover:border-line-3",
            !p.side && (p.compact ? (focused || q ? "w-64 max-w-[45vw]" : "w-48 max-w-[45vw]") : "w-full"),
            p.side && "w-full",
          )}
        >
          <svg viewBox="0 0 24 24" className={cn("h-3.5 w-3.5 shrink-0", q ? "text-accent-fg" : "text-ink-3")} fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
            <path d="M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14zm9 2-4-4" strokeLinecap="round" />
          </svg>
          <input
            ref={p.inputRef}
            value={p.query}
            onChange={(e) => p.onQuery(e.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => {
              setFocused(false);
              if (!p.query) setOpen(false);
              remember();
            }}
            onKeyDown={(e) => {
              if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === "f" && p.inFolder && (p.scope === "here" || p.scope === "below")) {
                e.preventDefault();
                e.stopPropagation();
                flip();
                return;
              }
              // Backspace on an empty box (a fresh press, not the one that emptied it) widens the search one step: this folder, below, all clips, this PC.
              if (e.key === "Backspace" && !e.repeat && !p.query && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
                if (p.scope === "below" && p.parent) {
                  e.preventDefault();
                  p.parent.go();
                  return;
                }
                const i = X.SCOPES.indexOf(p.scope);
                const next = X.SCOPES.slice(i + 1).find((x) => !scopes.find((y) => y.s === x)?.off);
                if (next) {
                  e.preventDefault();
                  p.onScope(next);
                }
                return;
              }
              if (e.altKey && /^[1-4]$/.test(e.key)) {
                e.preventDefault();
                e.stopPropagation();
                pick(X.SCOPES[Number(e.key) - 1]);
                return;
              }
              if (recentShown && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                e.preventDefault();
                setHi((h) => (e.key === "ArrowDown" ? Math.min(recent.length - 1, h + 1) : Math.max(-1, h - 1)));
                return;
              }
              if (recentShown && e.key === "Enter" && hi >= 0) {
                e.preventDefault();
                p.onQuery(recent[hi]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                // While a search runs, Esc stops it (like a browser's); the next Esc clears and hands the keys to the list.
                if (p.searching && p.onStop) return p.onStop();
                // Esc clears and hands the keys to the list in one press (the app-wide rule for boxes); an empty box just goes to the list.
                if (p.query) p.onQuery("");
                p.onFocusList();
              } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && q && p.onNewTab) {
                e.preventDefault();
                remember();
                p.onNewTab();
              } else if (e.key === "Enter" || e.key === "ArrowDown") {
                e.preventDefault();
                if (q) remember();
                p.onEnter();
              }
            }}
            placeholder={placeholder}
            title={p.tip}
            data-widen={p.scope === "below" && p.parent ? p.parent.name : undefined}
            aria-label={`Search: ${X.SCOPE_LABEL[p.scope]}`}
            spellCheck={false}
            data-testid="search-input"
            className="h-full min-w-[5rem] flex-1 bg-transparent text-[12.5px] text-ink outline-none placeholder:text-ink-4"
          />
          {p.searching && <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-accent" title="Searching" data-testid="search-busy" />}
          {p.query && (
            <button
              type="button"
              aria-label="Clear search"
              title="Clear the search"
              className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-[11px] text-ink-3 hover:bg-surface-4 hover:text-ink"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => p.onQuery("")}
            >
              ✕
            </button>
          )}
          {parts.length > 0 && !p.side && (
            <button
              type="button"
              title={`${parts.map((c) => c.label).join(", ")}. Click to remove ${parts[0].label}`}
              data-testid="search-type-chip"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => p.onQuery(parts[0].remove)}
              className="h-5 min-w-0 max-w-[7rem] shrink truncate @max-[420px]:hidden rounded bg-accent/15 px-1.5 text-[10.5px] font-medium text-accent-fg hover:bg-accent/25"
            >
              {parts[0].label}{parts.length > 1 ? ` +${parts.length - 1}` : ""} ✕
            </button>
          )}
          {p.inFolder && (p.scope === "here" || p.scope === "below") && (
            <button
              type="button"
              role="switch"
              aria-checked={find}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                flip();
                p.inputRef.current?.focus();
              }}
              title={find ? "Find: this folder and subfolders. Click or Ctrl+F to only filter this list" : "Filter: this list only. Click or Ctrl+F to find in subfolders too"}
              data-testid="search-mode"
              className={cn("flex h-5 shrink-0 overflow-hidden rounded border border-line text-[10.5px] font-medium", !p.side && "@max-[236px]:hidden")}
            >
              <span className={cn("px-1.5 leading-[18px]", !find ? "bg-accent/20 text-accent-fg" : "text-ink-4")}>Filter</span>
              <span className={cn("px-1.5 leading-[18px]", find ? "bg-accent/20 text-accent-fg" : "text-ink-4")}>Find</span>
            </button>
          )}
          {!p.side && (
            <button
              type="button"
              aria-label="Filters"
              aria-haspopup="dialog"
              aria-expanded={menu === "filters"}
              title="Search options: kind, size, date, game, recent searches"
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                // The mouse-down keeps the field focused; the button takes focus here so the popup reads it as its opener and Esc gives it back (as Sort by and More do).
                if (menu !== "filters") e.currentTarget.focus({ preventScroll: true });
                setMenu(menu === "filters" ? null : "filters");
              }}
              data-testid="search-filters"
              className={cn("relative grid h-6 w-6 shrink-0 place-items-center rounded-md hover:bg-surface-4 @max-[260px]:hidden", filters.length ? "text-accent-fg" : "text-ink-3", menu === "filters" && "bg-surface-4")}
            >
              <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill={filters.length ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden>
                <path d="M4 5h16l-6 8v6l-4-2v-4z" />
              </svg>
              {filters.length > 0 && <span className="absolute -right-0.5 -top-0.5 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-accent px-0.5 text-[9px] font-semibold text-white">{filters.length}</span>}
            </button>
          )}
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setMenu(menu === "scope" ? null : "scope")}
            aria-haspopup="menu"
            aria-expanded={menu === "scope"}
            title={`Searching: ${X.SCOPE_LABEL[p.scope]}. Click to change (Alt+1..4 while typing)`}
            data-testid="search-scope"
            className={cn(
              "flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium",
              p.scope === "here" ? "text-ink-3 hover:bg-surface-4 hover:text-ink" : "bg-accent/15 text-accent-fg hover:bg-accent/25",
              menu === "scope" && "ring-1 ring-accent",
            )}
          >
            <ScopeGlyph s={p.scope} />
            {!p.side && !(p.inFolder && (p.scope === "here" || p.scope === "below")) && <span className="max-[1100px]:hidden">{X.SCOPE_SHORT[p.scope]}</span>}
            <svg viewBox="0 0 12 12" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
              <path d="m2.5 4.5 3.5 3.5 3.5-3.5" />
            </svg>
          </button>
        </div>
      )}

      {menu === "scope" && (
        <FloatPop anchor={boxRef} popRef={menuRef} onEsc={() => setMenu(null)} role="menu" label="Where to search" testid="search-scope-menu" width={340} align="right" onMouseDown={(e) => e.stopPropagation()} onKeyDown={menuKeys}>
          <div className="px-3 pb-1 pt-1 text-[10.5px] font-semibold uppercase tracking-wide text-ink-4">Search in</div>
          {scopes.map(({ s, off }, i) => (
            <button
              key={s}
              type="button"
              role="menuitemradio"
              aria-checked={p.scope === s}
              disabled={off}
              onClick={() => pick(s)}
              className={cn("mx-1 flex w-[calc(100%-0.5rem)] items-start gap-2.5 rounded-md px-2 py-1.5 text-left outline-none hover:bg-pop-hover focus:bg-pop-hover disabled:opacity-40 disabled:hover:bg-transparent", p.scope === s && "bg-accent/10")}
            >
              <ScopeGlyph s={s} className={cn("mt-0.5 h-4 w-4", p.scope === s ? "text-accent-fg" : "text-ink-3")} />
              <span className="min-w-0 flex-1">
                <span className={cn("block text-[12.5px]", p.scope === s ? "font-semibold text-ink" : "text-ink")}>{X.SCOPE_LABEL[s]}</span>
                <span className="block text-[11px] leading-snug text-ink-4">{off ? "Open a folder to search in it" : SCOPE_HELP[s]}</span>
              </span>
              <span className="shrink-0 pt-0.5 text-[10.5px] text-ink-4">Alt+{i + 1}</span>
            </button>
          ))}
          {p.index && p.index.state === "ready" && (
            <div className="mx-3 mt-1 border-t border-pop-line/50 pt-1 text-[10.5px] text-ink-4">
              PC index: {p.index.entries.toLocaleString()} items{p.index.full ? " (full: some names left out)" : ", kept up to date"}
            </div>
          )}
        </FloatPop>
      )}

      {menu === "filters" && (
        <FloatPop anchor={boxRef} popRef={menuRef} onEsc={() => setMenu(null)} role="dialog" label="Search filters" testid="search-filters-pop" width={360} align="right" onMouseDown={(e) => e.stopPropagation()}>
          <div className="flex items-center justify-between px-3 pb-1 pt-1">
            <span className="text-[10.5px] font-semibold uppercase tracking-wide text-ink-4">Search options</span>
            <span className="flex items-center gap-1">
              {filters.length > 0 && (
                <button
                  type="button"
                  className="rounded px-1.5 text-[11px] text-accent-fg hover:bg-pop-hover"
                  onClick={() => p.onQuery((Object.keys(FILTERS) as FilterKey[]).reduce((t, k) => setFilter(t, k, null), p.query))}
                >
                  Clear filters
                </button>
              )}
              <CloseX onClick={() => setMenu(null)} className="h-5 w-5" testid="search-filters-x" />
            </span>
          </div>
          {(Object.keys(FILTERS) as FilterKey[]).map((k) => {
            const cur = filterValue(p.query, k);
            const opts = k === "game" ? p.games.slice(0, 14).map((g) => ({ v: g.toLowerCase(), label: g })) : FILTERS[k].options;
            if (!opts.length) return null;
            return (
              <div key={k} className="px-3 py-1.5">
                <div className="mb-1 text-[11px] font-medium text-ink-3">{FILTERS[k].label}</div>
                <div className="flex flex-wrap gap-1">
                  {opts.map((o) => {
                    const on = cur === o.v || (k === "kind" && o.v === "folder" && cur === "folders");
                    return (
                      <button
                        key={o.v}
                        type="button"
                        aria-pressed={on}
                        onClick={() => p.onQuery(setFilter(p.query, k, on ? null : o.v))}
                        className={cn("rounded-full border px-2 py-0.5 text-[11.5px]", on ? "border-accent bg-accent text-white" : "border-pop-line text-ink-2 hover:border-accent/60 hover:text-ink")}
                      >
                        {o.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
          {recent.length > 0 && (
            <div className="px-3 py-1.5" data-testid="search-options-recent">
              <div className="mb-1 text-[11px] font-medium text-ink-3">Recent searches</div>
              <div className="flex flex-wrap gap-1">
                {recent.slice(0, 6).map((r) => (
                  <button key={r} type="button" title={r} onClick={() => { p.onQuery(r); setMenu(null); p.inputRef.current?.focus(); }} className="max-w-[10rem] truncate rounded-full border border-pop-line px-2 py-0.5 text-[11.5px] text-ink-2 hover:border-accent/60 hover:text-ink">
                    {r}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="mx-3 mt-1 border-t border-pop-line/50 pb-1 pt-1.5 text-[10.5px] leading-relaxed text-ink-4">
            Or type them: <code>kind:video</code> <code>date:7d</code> <code>size:&gt;100mb</code> <code>game:valorant</code> <code>ext:png</code> <code>-word</code> <code>"a phrase"</code> <code>*.mp4</code>
          </div>
        </FloatPop>
      )}

      {helpShown && boxRef.current && (
        <FloatPop anchor={boxRef} role="listbox" label="Recent searches" testid="recent-searches" minWidth={300} maxWidth={460} onMouseDown={(e) => e.preventDefault()}>
          <div className="flex items-center gap-1.5 px-3 pb-1 pt-1 text-[11px] text-ink-3">
            <ScopeGlyph s={p.scope} className="text-accent-fg" />
            <span>
              Searching <span className="font-medium text-ink">{X.SCOPE_LABEL[p.scope]}</span>
            </span>
          </div>
          {indexNote && <div className="mx-3 mb-1 rounded-md bg-accent/10 px-2 py-1 text-[11px] text-ink-2">{indexNote}</div>}
          {recentShown && (
            <>
              <div className="px-3 pb-0.5 pt-1 text-[10.5px] font-semibold uppercase tracking-wide text-ink-4">Recent searches</div>
              {recent.map((r, i) => (
                <div key={r} role="option" aria-selected={i === hi} className={cn("group mx-1 flex items-center rounded-md", i === hi ? "bg-pop-hover" : "hover:bg-pop-hover")}>
                  <button type="button" onClick={() => p.onQuery(r)} className="min-w-0 flex-1 truncate px-2 py-1.5 text-left text-[12.5px] text-ink">
                    {r}
                  </button>
                  <button type="button" aria-label={`Forget "${r}"`} title="Forget this search" onClick={() => forget(r)} className="mr-1 grid h-5 w-5 place-items-center rounded text-[10px] text-ink-4 opacity-0 hover:bg-surface-4 hover:text-ink group-hover:opacity-100">
                    ✕
                  </button>
                </div>
              ))}
            </>
          )}
          <div className="mx-3 mt-1 border-t border-pop-line/50 pb-1 pt-1.5 text-[10.5px] leading-relaxed text-ink-4">
            Words in any order · <code>"a phrase"</code> · <code>-not</code> · <code>*.mp4</code> · <code>kind:video</code> · <code>date:7d</code> · <code>size:&gt;100mb</code>
            <br />
            Enter: first result · Ctrl+Enter: results in a new tab · Alt+1..4: where
          </div>
        </FloatPop>
      )}
    </div>
  );
}
