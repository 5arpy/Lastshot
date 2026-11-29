import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { shownPath } from "../lib/pathDisplay";
import { withKeys } from "../lib/shortcuts";
import { cn } from "../utils/cn";
import TabIcon from "./TabIcon";

/** One row of the address bar's suggestions. */
export interface AddressSuggestion {
  /** What Enter does with it. */
  run: () => void;
  label: string;
  /** Grey text after the label (a path, "Switch to tab"). */
  hint?: string;
  icon: string;
}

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
  /** Suggestions for what is typed (modules, open tabs, recent files). */
  suggest: (text: string) => AddressSuggestion[];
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
  const [pick, setPick] = useState(0);
  const blurTo = useRef<HTMLElement | null>(null);
  const shown = p.location ? shownPath(p.location) : "";
  const editing = draft !== null;
  const list = useMemo(() => (editing && draft.trim() && draft !== shown ? p.suggest(draft).slice(0, 8) : []), [editing, draft, shown, p]);
  useEffect(() => setPick(0), [draft]);

  const done = () => {
    setDraft(null);
    const back = blurTo.current;
    p.inputRef.current?.blur();
    if (back && document.contains(back)) back.focus();
  };
  const go = async () => {
    const text = (draft ?? "").trim();
    const s = list[pick];
    if (s && draft !== shown) {
      done();
      s.run();
      return;
    }
    if (!text || text === shown) return done();
    done();
    if (!(await p.onGo(text))) p.onSearch(text);
  };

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
      <div className={cn("relative mx-1 flex h-[30px] min-w-[120px] flex-1 items-center", p.pageAddress && "hidden")}>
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
                void go();
              } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                if (!list.length) return;
                e.preventDefault();
                setPick((i) => (i + (e.key === "ArrowDown" ? 1 : list.length - 1)) % list.length);
              } else if (e.key === "Tab") {
                done();
              }
            }}
          />
        </div>
        {list.length > 0 && (
          <div className="absolute left-0 right-0 top-[34px] z-50 overflow-hidden rounded-xl border border-line bg-surface py-1 shadow-2xl" role="listbox" data-testid="address-suggestions">
            {list.map((s, i) => (
              <button
                key={`${s.label}|${s.hint ?? ""}|${i}`}
                type="button"
                role="option"
                aria-selected={i === pick}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setPick(i)}
                onClick={() => {
                  done();
                  s.run();
                }}
                className={cn("flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-[12.5px]", i === pick ? "bg-accent/12 text-ink" : "text-ink-2")}
              >
                <TabIcon kind={s.icon} className="h-3.5 w-3.5 shrink-0 text-ink-4" />
                <span className="min-w-0 truncate">{s.label}</span>
                {s.hint && <span className="min-w-0 flex-1 truncate text-right text-[11px] text-ink-4">{s.hint}</span>}
              </button>
            ))}
          </div>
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
