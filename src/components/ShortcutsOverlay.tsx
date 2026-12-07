/**
 * The cheat sheet (? or F1) and command list (Ctrl+Shift+P): every shortcut that
 * works right now in this window, searchable by name or key. Enter or a
 * click runs the highlighted one; "All" also lists keys for parts of the app
 * that are not open.
 */
import { CloseX, usePopupLayer } from "./Popup";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { activeShortcuts, allShortcuts, keyLabel, onShortcutsChange, splitKeys, type ShortcutInfo } from "../lib/shortcuts";
import { cn } from "../utils/cn";
import { readAddress } from "../lib/pages";
import { shownPath } from "../lib/pathDisplay";
import { parseCommandText, type OmniRow } from "../lib/omnibox";
import TabIcon from "./TabIcon";
import { Portal } from "../lib/layers";

export const SCOPE_NAMES: Record<string, string> = {
  global: "App-wide",
  clips: "Clips",
  viewer: "Viewer",
  frame: "Frame windows",
  snip: "Screenshot",
  editor: "Editor",
};
export const scopeName = (s: string) => SCOPE_NAMES[s] ?? s.charAt(0).toUpperCase() + s.slice(1);

type Row = ShortcutInfo & { run?: () => void; /** Plain grey text instead of keys (a path). */ hint?: string; head?: string; icon?: string };

export function Keys({ keys, dim, mouse }: { keys: string; dim?: boolean; mouse?: boolean }) {
  // Gestures stay as written ("Ctrl+Space+drag" is no key combo).
  const list = mouse ? keys.split("|").map((k) => k.trim()).filter(Boolean) : splitKeys(keys);
  if (!list.length) return <span className="text-[11px] text-ink-4">No key</span>;
  return (
    <span className="flex flex-wrap justify-end gap-1">
      {list.map((k) => (
        <kbd
          key={k}
          className={cn(
            "rounded border border-line-3 bg-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold",
            dim ? "text-ink-4" : "text-ink-2",
          )}
        >
          {mouse ? k : keyLabel(k)}
        </kbd>
      ))}
    </span>
  );
}

export default function ShortcutsOverlay({
  mode,
  initial,
  filterInitial,
  onGo,
  lookup,
  onSearchPc,
  onClose,
  onEdit,
  context,
}: {
  mode: "keys" | "commands";
  /** The address bar: starts on this text (the tab's location), selected. */
  initial?: string;
  /** `initial` is what the user typed (filter by it), not the tab's own address. */
  filterInitial?: boolean;
  /** Folders and files for a typed path or name (the same resolver as the address bar). */
  lookup?: (text: string, stale: () => boolean) => Promise<OmniRow[]>;
  /** "Search the PC for ..." when nothing matches. */
  onSearchPc?: (text: string) => void;
  /** Opens a typed path or `lastshot://` place; false when it is neither. */
  onGo?: (text: string) => Promise<boolean> | boolean;
  onClose: () => void;
  /** Opens Settings → Shortcuts (at this part's keys). */
  onEdit: (scope?: string) => void;
  /** The part of the app it was opened from (a shortcut scope: editor, clips, viewer…): the sheet opens at its keys. */
  context?: string;
}) {
  const [q, setQ] = useState(initial ?? "");
  /** null: what works here now; a scope: that part's keys; "*": every key in the app. */
  const [section, setSection] = useState<string | null>(() =>
    mode === "keys" && context && allShortcuts().some((s) => s.scope === context) ? context : null,
  );
  const [sel, setSel] = useState(0);
  const [ver, setVer] = useState(0);
  const input = useRef<HTMLInputElement | null>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  const uid = useId();
  useEffect(() => onShortcutsChange(() => setVer((v) => v + 1)), []);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  // What works right now, read when the list opens (and when keys change),
  // not on every key typed: the list itself covers the tab, which then looks
  // inactive and would drop out of the search.
  const active = useMemo(() => {
    void ver;
    return activeShortcuts();
  }, [ver]);
  const everything = useMemo(() => {
    void ver;
    return [...active, ...allShortcuts().filter((s) => !active.some((a) => a.scope === s.scope && a.id === s.id))];
  }, [active, ver]);
  // The sections: this part first, then App-wide, then the rest.
  const sections = useMemo(() => {
    const scopes = [...new Set(everything.map((s) => s.scope))];
    const rank = (x: string) => (x === context ? 0 : x === "global" ? 1 : 2);
    return scopes.sort((a, b) => rank(a) - rank(b) || scopeName(a).localeCompare(scopeName(b)));
  }, [everything, context]);
  // The tab's own address (opened without typing) filters nothing; typed words and ">" do.
  const asked = useMemo(() => parseCommandText(filterInitial || q !== initial ? q : ""), [q, initial, filterInitial]);
  const words = useMemo(() => asked.words.toLowerCase().split(/\s+/).filter(Boolean), [asked]);
  // Disk rows (a path, a folder name): after a pause, dropped when the text changes.
  const [disk, setDisk] = useState<OmniRow[]>([]);
  const lookupRef = useRef(lookup);
  lookupRef.current = lookup;
  const hasLookup = !!lookup;
  useEffect(() => {
    const t = q.trim();
    if (!hasLookup || !t || asked.command) {
      setDisk([]);
      return;
    }
    let stale = false;
    const id = window.setTimeout(() => void lookupRef.current?.(t, () => stale).then((r) => !stale && setDisk(r)), 120);
    return () => {
      stale = true;
      window.clearTimeout(id);
    };
  }, [q, hasLookup, asked.command]);
  const match = (s: ShortcutInfo) => {
    const hay = `${s.label} ${s.keys} ${s.group ?? ""} ${scopeName(s.scope)}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  };
  const rows: Row[] = useMemo(() => {
    const base: Row[] = section === null ? active : section === "*" ? everything : everything.filter((s) => s.scope === section);
    const hits = base.filter(match);
    // A path or a lastshot:// place: "Open …" comes first.
    const diskRows: Row[] = disk.map((d, i) => ({ scope: "global", id: `__disk${i}`, label: d.label, keys: "", hint: d.hint, icon: d.icon, head: d.section, active: !d.info, run: d.info ? undefined : d.run }) as Row);
    const go: Row[] =
      onGo && !diskRows.length && !asked.command && q.trim() && "open" in readAddress(q)
        ? [{ scope: "global", id: "__go", label: `Open ${shownPath(q.trim())}`, keys: "Enter", active: true, run: () => void onGo(q) } as Row]
        : [];
    // Commands: things to run first; the cheat sheet keeps groups together.
    const sorted = hits.sort((a, b) =>
      mode === "commands" && !!a.run !== !!b.run
        ? a.run
          ? -1
          : 1
        : sections.indexOf(a.scope) - sections.indexOf(b.scope) || (a.group ?? "").localeCompare(b.group ?? ""),
    );
    // Under folders and files, the commands say what they are.
    const tail = diskRows.length && mode === "commands" ? sorted.map((r) => ({ ...r, head: "Commands" })) : sorted;
    return [...go, ...diskRows, ...tail];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, section, active, everything, mode, onGo, sections, words, disk, asked.command]);
  /** Hits outside the section, for "search everywhere". */
  const elsewhere = useMemo(() => (words.length && section !== "*" ? everything.filter(match).length : 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [words, section, everything]);

  useEffect(() => setSel(0), [q, section]);
  useEffect(() => {
    list.current?.querySelector(`[data-row="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const run = (r: Row | undefined) => {
    if (!r?.run || !r.active) return;
    onClose();
    // After the overlay is gone, so the shortcut acts on the app.
    window.setTimeout(() => r.run?.(), 0);
  };

  // The shared layer: Tab stays inside, Esc closes the topmost popup, focus returns to the opener.
  usePopupLayer(onClose, panel, true, { modal: true });
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") onClose();
    else if (e.key === "ArrowDown") setSel((s) => Math.min(rows.length - 1, s + 1));
    else if (e.key === "ArrowUp") setSel((s) => Math.max(0, s - 1));
    else if (e.key === "PageDown") setSel((s) => Math.min(rows.length - 1, s + 8));
    else if (e.key === "PageUp") setSel((s) => Math.max(0, s - 8));
    else if (e.key === "Enter") run(rows[sel]);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  let lastHead = "";
  return (
    <Portal>
<div
      ref={panel}
      tabIndex={-1}
      data-kind="dialog"
      className="fixed inset-0 z-[900] flex items-start justify-center bg-black/45 p-6 pt-[8vh]"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={onKey}
      role="dialog"
      aria-modal="true"
      aria-label={mode === "commands" ? "Commands" : "Keyboard shortcuts"}
    >
      <div className="panel flex max-h-[78vh] w-full max-w-[640px] flex-col overflow-hidden rounded-xl border border-line-3 shadow-2xl">
        <div className="flex items-center gap-2 border-b border-line px-4 py-3">
          <input
            ref={input}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={mode === "commands" ? (onGo ? "Type a path, a place (lastshot://settings) or a command…" : "Type a command or a key…") : "Search shortcuts…"}
            data-testid="palette-input"
            aria-label="Search"
            role="combobox"
            aria-expanded="true"
            aria-controls={`${uid}-list`}
            aria-activedescendant={rows.length ? `${uid}-row-${Math.min(sel, rows.length - 1)}` : undefined}
            className="min-w-0 flex-1 bg-transparent text-[14px] text-ink outline-none placeholder:text-ink-4"
          />
          <CloseX onClick={onClose} />
        </div>
        {/* Sections: jump to a part of the app (this one first); search stays inside the chosen one. */}
        <div className="flex flex-wrap gap-1 border-b border-line px-3 py-2" role="tablist" aria-label="Sections" data-testid="keys-sections">
          {[null, ...sections, "*"].map((sc) => {
            const on = section === sc;
            const name = sc === null ? "Works here" : sc === "*" ? "Everything" : sc === context ? `${scopeName(sc)} (here)` : scopeName(sc);
            return (
              <button
                key={sc ?? "now"}
                type="button"
                role="tab"
                aria-selected={on}
                data-section={sc ?? "now"}
                onClick={() => {
                  setSection(sc);
                  input.current?.focus();
                }}
                className={cn("rounded-full border px-2.5 py-0.5 text-[11px]", on ? "border-accent bg-accent/15 text-ink" : "border-line text-ink-3 hover:border-line-3 hover:text-ink")}
              >
                {name}
              </button>
            );
          })}
        </div>
        {/* Outside the listbox: a listbox holds options only. */}
        {elsewhere > 0 && (
          <button
            type="button"
            onClick={() => setSection("*")}
            data-testid="keys-widen"
            className="mx-4 my-1.5 block rounded-md border border-dashed border-line-3 px-3 py-1.5 text-left text-[11.5px] text-ink-2 hover:border-accent hover:text-ink"
          >
            {rows.length === 0 ? `Nothing in ${section === null ? "what works here" : scopeName(section)}. ` : ""}Search everywhere: {elsewhere} match{elsewhere === 1 ? "" : "es"} ›
          </button>
        )}
        <div ref={list} id={`${uid}-list`} className="min-h-0 flex-1 overflow-y-auto py-1" role="listbox" aria-label="Shortcuts">
          {rows.length === 0 && !elsewhere && (
            <div className="px-4 py-6 text-center text-[12px] text-ink-3">
              Nothing matches “{q.trim()}”.
              {onSearchPc && q.trim() && !asked.command && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onSearchPc(q.trim());
                  }}
                  data-testid="palette-search-pc"
                  className="mx-auto mt-3 block rounded-md border border-line-3 bg-surface-2 px-3 py-1.5 text-[12px] text-ink hover:border-accent"
                >
                  Search the PC for “{q.trim()}”
                </button>
              )}
            </div>
          )}
          {rows.map((r, i) => {
            const head = r.head ?? (mode === "commands" ? "" : `${scopeName(r.scope)}${r.group ? ` · ${r.group}` : ""}`);
            const showHead = head && head !== lastHead;
            lastHead = head;
            return (
              <div key={`${r.scope}:${r.id}`} role="presentation">
                {showHead && <div role="presentation" className="px-4 pt-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-ink-4">{head}</div>}
                <button
                  type="button"
                  role="option"
                  id={`${uid}-row-${i}`}
                  tabIndex={-1}
                  aria-selected={i === sel}
                  data-row={i}
                  data-go={r.id === "__go" ? "" : undefined}
                  disabled={!r.active || !r.run}
                  onMouseMove={() => setSel(i)}
                  onClick={() => run(r)}
                  className={cn(
                    "flex w-full items-center justify-between gap-4 px-4 py-1.5 text-left text-[12px]",
                    i === sel ? "bg-surface-3" : "",
                    r.active ? "text-ink" : "text-ink-4",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2 truncate">
                    {r.icon && <TabIcon kind={r.icon} className="h-3.5 w-3.5 shrink-0 text-ink-4" />}
                    {r.label}
                    {mode === "commands" && r.id !== "__go" && r.hint === undefined && <span className="ml-2 text-[10px] text-ink-4">{scopeName(r.scope)}</span>}
                  </span>
                  {r.hint !== undefined ? <span className="min-w-0 max-w-[55%] shrink truncate text-[11px] text-ink-4">{r.hint}</span> : <Keys keys={r.keys} dim={!r.active} mouse={r.mouse} />}
                </button>
              </div>
            );
          })}
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-line px-4 py-2 text-[11px] text-ink-3">
          <span>↑↓ choose · Enter run · Esc close</span>
          <button
            type="button"
            onClick={() => {
              onClose();
              onEdit(section && section !== "*" ? section : context);
            }}
            className="rounded-md border border-line bg-surface-2 px-2.5 py-1 font-medium text-ink hover:border-accent"
          >
            Change shortcuts…
          </button>
        </div>
      </div>
    </div>
</Portal>
  );
}
