import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { shownPath } from "../lib/pathDisplay";
import { withKeys } from "../lib/shortcuts";
import { cn } from "../utils/cn";
import TabIcon from "./TabIcon";
import FloatPop from "./FloatPop";
import { arrange, firstPick, type OmniRow } from "../lib/omnibox";

/** One row of the address bar's suggestions (sections, ranked: see lib/omnibox.ts). */
export type AddressSuggestion = OmniRow;

interface Props {
  canBack: boolean;
  canForward: boolean;
  onBack: () => void;
  onForward: () => void;
  /** Right-click on back / forward: the tab's history list. */
  onHistory?: (dir: -1 | 1, at: { x: number; y: number }) => void;
  /** Where the tab is: a path or a `lastshot://` place. */
  location: string;
  locationKind: string;
  /** Goes there; false when the text is not a place or a path (the command list takes it). */
  onGo: (text: string) => Promise<boolean>;
  /** Words that are no place or path: the command list, with this text. */
  onSearch: (text: string) => void;
  /** Suggestions for what is typed that need no disk (pages, open tabs, commands, the fallbacks). */
  suggest: (text: string) => AddressSuggestion[];
  /**
   * Suggestions that read the disk (folders by path, files by name). Called after a short
   * pause; `stale()` turns true on the next key (stop reading); `push` may be called more
   * than once, each channel replacing its own earlier rows ("paths" stays until replaced, the others start empty each run).
   */
  suggestAsync?: (text: string, stale: () => boolean, push: (channel: string, rows: AddressSuggestion[]) => void) => Promise<void>;
  inputRef: RefObject<HTMLInputElement | null>;
  /** The page draws its own address bar here (a folder: the Explorer's path pieces and search). */
  pageAddress?: boolean;
  addressHost?: (el: HTMLDivElement | null) => void;
  /** The replay chip, jobs, quick tools: right of the address bar. */
  tools?: ReactNode;
  /** The gear: this module's settings (absent on the Settings page). */
  onSettings?: () => void;
  settingsTitle?: string;
  /** The ⋯ menu. */
  onMenu?: (at: { x: number; y: number }) => void;
}

const btn = "grid h-7 w-7 shrink-0 place-items-center rounded-full text-ink-3 transition-colors hover:bg-surface-4 hover:text-ink disabled:opacity-35";

/**
 * Row 2 of the window, like Chrome's toolbar: back and forward for this
 * tab, the address bar (where the tab is; type a path, a place or words;
 * suggestions as you type), then the tools and the ⋯ menu.
 */
export default function TabToolbar(p: Props) {
  const selectOnUp = useRef(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [pick, setPick] = useState(-1);
  const [remote, setRemote] = useState<Record<string, AddressSuggestion[]>>({});
  const remoteRef = useRef<Record<string, AddressSuggestion[]>>({});
  const pending = useRef<{ promise: Promise<void>; fire: () => void } | null>(null);
  const blurTo = useRef<HTMLElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const shown = p.location ? shownPath(p.location) : "";
  const editing = draft !== null;
  const typing = editing && draft !== shown;
  // The sync rows are read through a ref and worked out once per key (the shell re-renders often; a list of clips is not filtered each time).
  const suggestRef = useRef(p.suggest);
  suggestRef.current = p.suggest;
  const rowsFor = (text: string, extra: Record<string, AddressSuggestion[]>) => arrange([...Object.values(extra).flat(), ...suggestRef.current(text)]);
  const list = useMemo(
    () => (typing ? rowsFor(draft, remote) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [typing, draft, remote],
  );
  const at = pick >= 0 && pick < list.length ? pick : firstPick(list);
  useEffect(() => setPick(-1), [draft]);

  // The disk-reading rows: after a short pause, cancelled by the next key.
  useEffect(() => {
    if (!typing || !p.suggestAsync) {
      remoteRef.current = {};
      setRemote({});
      pending.current = null;
      return;
    }
    let stale = false;
    let started = false;
    const text = draft;
    const state = { promise: Promise.resolve() as Promise<void>, fire: () => undefined as void };
    const push = (ch: string, rows: AddressSuggestion[]) => {
      if (stale) return;
      remoteRef.current = { ...remoteRef.current, [ch]: rows };
      setRemote(remoteRef.current);
    };
    const timer = window.setTimeout(() => state.fire(), 90);
    state.fire = () => {
      if (stale || started) return;
      started = true;
      window.clearTimeout(timer);
      // The folder rows ("paths") stay until the new ones arrive (a quick read); slower channels start empty.
      remoteRef.current = { paths: remoteRef.current.paths ?? [] };
      setRemote(remoteRef.current);
      state.promise = p.suggestAsync!(text, () => stale, push).catch(() => undefined);
    };
    pending.current = state;
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typing, draft]);

  const done = () => {
    setDraft(null);
    const back = blurTo.current;
    p.inputRef.current?.blur();
    if (back && document.contains(back)) back.focus();
  };
  const go = async (newTab = false) => {
    const text = (draft ?? "").trim();
    if (!text || text === shown) return done();
    // A disk read that has not started or not finished: wait for it (a moment), then take the best row.
    let rows = list;
    let idx = at;
    if (p.suggestAsync && pending.current) {
      const cur = pending.current;
      cur.fire();
      await Promise.race([cur.promise, new Promise((r) => window.setTimeout(r, 1100))]);
      rows = rowsFor(text, remoteRef.current);
      idx = pick >= 0 && pick < rows.length ? pick : firstPick(rows);
    }
    const s = rows[idx];
    if (s && !s.info) {
      done();
      if (newTab && s.runNewTab) s.runNewTab();
      else s.run();
      return;
    }
    if (s?.info) return;
    done();
    if (!(await p.onGo(text))) p.onSearch(text);
  };
  const rowsShown = list;
  const nothing = rowsShown.length > 0 && rowsShown.every((r) => r.section === "Search");

  return (
    <div className="relative z-10 flex h-[40px] shrink-0 items-center gap-1 border-b border-line bg-surface px-1.5" data-testid="tab-toolbar">
      <button
        type="button"
        className={btn}
        disabled={!p.canBack}
        onClick={p.onBack}
        onContextMenu={(e) => {
          e.preventDefault();
          p.onHistory?.(-1, { x: e.clientX, y: e.clientY });
        }}
        title={withKeys("Back", "global", "back") + "\nRight-click: the history"}
        aria-label="Back"
        data-testid="nav-back"
      >
        <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M13 8H3.5M7.5 4L3.5 8l4 4" />
        </svg>
      </button>
      <button
        type="button"
        className={btn}
        disabled={!p.canForward}
        onClick={p.onForward}
        onContextMenu={(e) => {
          e.preventDefault();
          p.onHistory?.(1, { x: e.clientX, y: e.clientY });
        }}
        title={withKeys("Forward", "global", "forward") + "\nRight-click: the history"}
        aria-label="Forward"
        data-testid="nav-forward"
      >
        <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 8h9.5M8.5 4l4 4-4 4" />
        </svg>
      </button>

      {/* The address bar: the page's own (a folder) or the shell's. */}
      {p.pageAddress && <div ref={p.addressHost} className="mx-1 flex h-[30px] min-w-[120px] flex-1 items-center" data-testid="address-host" />}
      <div ref={barRef} className={cn("relative mx-1 flex h-[30px] min-w-[120px] flex-1 items-center", p.pageAddress && "hidden")}>
        <div
          className={cn(
            "flex h-full w-full items-center gap-2 rounded-full border bg-surface-2 px-3 transition-colors",
            editing ? "border-accent bg-surface" : "border-transparent hover:bg-surface-4",
          )}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              e.preventDefault();
              p.inputRef.current?.focus();
            }
          }}
        >
          <TabIcon kind={p.locationKind} className="h-3.5 w-3.5 shrink-0 text-ink-4" />
          <input
            ref={p.inputRef}
            value={editing ? draft : shown}
            placeholder="Search Lastshot or type a path  ( / )"
            spellCheck={false}
            aria-label="Address: type a path, a place or words to search"
            title={editing ? undefined : withKeys(shown || "Search Lastshot or type a path", "global", "address")}
            dir={!editing && shown && !shown.startsWith("lastshot:") ? "rtl" : undefined}
            className="h-full min-w-0 flex-1 bg-transparent text-left text-[12.5px] text-ink outline-none placeholder:text-ink-4"
            data-testid="address-input"
            data-kind="text-field"
            data-location={p.location}
            onFocus={(e) => {
              const from = e.relatedTarget as HTMLElement | null;
              blurTo.current = from && from !== e.currentTarget ? from : null;
              setDraft(shown);
              const el = e.currentTarget;
              requestAnimationFrame(() => el.select());
            }}
            onBlur={() => setDraft(null)}
            // A click into the bar selects it all (the mouse-up would otherwise drop a caret), like Chrome.
            onMouseDown={(e) => {
              selectOnUp.current = document.activeElement !== e.currentTarget;
            }}
            onMouseUp={(e) => {
              if (!selectOnUp.current) return;
              selectOnUp.current = false;
              const el = e.currentTarget;
              if (el.selectionStart === el.selectionEnd) {
                e.preventDefault();
                el.select();
              }
            }}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                // Esc: first the suggestions and the typed text go, then the focus.
                if (draft !== shown) setDraft(shown);
                else done();
              } else if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                void go(e.ctrlKey || e.altKey || e.metaKey);
              } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                if (!list.length) return;
                e.preventDefault();
                const n = list.length;
                let i = at;
                // Info lines are skipped.
                for (let k = 0; k < n; k++) {
                  i = (i + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
                  if (!list[i].info) break;
                }
                setPick(i);
              } else if (e.key === "Tab" && !e.shiftKey && typing && list[at]?.complete) {
                // Like a shell: complete the folder and go on inside it.
                e.preventDefault();
                setDraft(list[at].complete!);
              } else if (e.key === "Tab") {
                done();
              }
            }}
          />
        </div>
        {list.length > 0 && (
          // Its own solid popup over the page (never blending into the page or sitting under it).
          <FloatPop anchor={barRef} role="listbox" testid="address-suggestions" minWidth={320} maxWidth={720} label="Suggestions">
            {nothing && <div className="px-3 pb-1 pt-1.5 text-[12px] text-ink-3">Nothing matches “{(draft ?? "").trim()}”</div>}
            {list.map((s, i) => {
              const head = i === 0 || list[i - 1].section !== s.section;
              return (
                <div key={`${s.section}|${s.label}|${s.hint ?? ""}|${i}`} role="presentation">
                  {head && !nothing && <div role="presentation" className="px-3 pb-0.5 pt-1.5 text-[10px] font-semibold uppercase tracking-wider text-ink-4">{s.section}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={i === at}
                    aria-disabled={s.info || undefined}
                    data-section={s.section}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => !s.info && setPick(i)}
                    onAuxClick={(e) => {
                      if (e.button !== 1 || s.info) return;
                      e.preventDefault();
                      done();
                      (s.runNewTab ?? s.run)();
                    }}
                    onClick={(e) => {
                      if (s.info) return;
                      done();
                      if ((e.ctrlKey || e.metaKey || e.altKey) && s.runNewTab) s.runNewTab();
                      else s.run();
                    }}
                    className={cn(
                      "mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-[12.5px]",
                      i === at ? "bg-pop-hover text-ink" : "text-ink-2",
                      s.info && "cursor-default text-ink-3",
                    )}
                  >
                    <TabIcon kind={s.icon} className="h-3.5 w-3.5 shrink-0 text-ink-4" />
                    <span className="min-w-0 shrink-0 max-w-[55%] truncate">{s.label}</span>
                    {s.hint && <span className="min-w-0 flex-1 truncate text-right text-[11px] text-ink-4">{s.hint}</span>}
                  </button>
                </div>
              );
            })}
            <div className="mx-3 mt-1 border-t border-pop-line/50 pt-1 text-[10.5px] text-ink-4">↑↓ pick · Tab complete · Enter open · Ctrl+Enter new tab · &gt; commands</div>
          </FloatPop>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1 max-[640px]:hidden">{p.tools}</div>
      {p.onSettings && (
        <button type="button" className={btn} onClick={p.onSettings} title={p.settingsTitle ?? "Settings"} aria-label={p.settingsTitle ?? "Settings"} data-testid="toolbar-settings">
          <svg viewBox="0 0 16 16" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round">
            <path d="M6.6 1.8h2.8l.4 1.7 1.2.7 1.6-.6 1.4 2.4-1.2 1.2v1.6l1.2 1.2-1.4 2.4-1.6-.6-1.2.7-.4 1.7H6.6l-.4-1.7-1.2-.7-1.6.6-1.4-2.4 1.2-1.2V7.2L2 6l1.4-2.4 1.6.6 1.2-.7z" />
            <circle cx="8" cy="8" r="2" />
          </svg>
        </button>
      )}
      {p.onMenu && (
        <button
          type="button"
          className={btn}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            p.onMenu?.({ x: r.right - 240, y: r.bottom + 4 });
          }}
          title="More (windows, settings, about, quit)"
          aria-label="More"
          data-testid="toolbar-menu"
        >
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current">
            <circle cx="8" cy="3.5" r="1.3" />
            <circle cx="8" cy="8" r="1.3" />
            <circle cx="8" cy="12.5" r="1.3" />
          </svg>
        </button>
      )}
    </div>
  );
}
