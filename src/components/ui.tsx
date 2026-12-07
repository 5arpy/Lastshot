import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { appScope } from "../lib/history/ops";
import { cn } from "../utils/cn";
import { rememberSettingName } from "../lib/settingNames";
import { categoryText, categoryTitle, matchesAll } from "../lib/settingsSearch";
import { useStepUndo } from "./stepUndo";
import { usePopupLayer } from "./Popup";

/** An inline fold (Advanced, More) is a layer on the Esc stack while it is open: one Esc closes it, the focus goes back to its button (card T38). `root` holds the fold and its button. */
export function useFoldEsc(open: boolean, close: () => void, root: React.RefObject<HTMLElement | null>) {
  usePopupLayer(close, root, open);
}

/** Settings search: the words typed, and whether the section's own title or
 *  description matched (then all its rows show). */
export const SettingsSearch = createContext<{ words: string[]; sectionHit: boolean; context?: string; where?: string; sec?: string; cat?: string; catId?: string }>({ words: [], sectionHit: false });

/** The Settings category on screen (one at a time); null shows every section. */
export const SettingsPage = createContext<string | null>(null);
/** The row an address points at (`#<row>`): a section opens its Advanced part when the row is in there. */
export const SettingsReveal = createContext<string | null>(null);

/** A row's name in addresses (`lastshot://settings/sound#which-microphone`). */
export const rowSlug = (label: string): string =>
  label
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);

export { alikeWords, matchesAll, searchWords, wordAt } from "../lib/settingsSearch";

/** Defaults for the "changed" dot, the row reset and "Reset this section": the panel provides it. */
const UNDO_MS = 10000;
const sectionUndo = new Map<string, { was: Record<string, unknown>; n: number; until: number }>();
function keepUndo(id: string, u: { was: Record<string, unknown>; n: number } | null) {
  if (u) sectionUndo.set(id, { ...u, until: Date.now() + UNDO_MS });
  else sectionUndo.delete(id);
}
function takeUndo(id: string) {
  const u = sectionUndo.get(id);
  if (!u || u.until <= Date.now()) {
    sectionUndo.delete(id);
    return null;
  }
  return { was: u.was, n: u.n };
}

/** Defaults for the "changed" dot, the row reset and "Reset this section": the panel provides it. */
export const SettingsDefaults = createContext<{ changed: (keys: string[]) => number; reset: (keys: string[]) => Record<string, unknown>; restore: (was: Record<string, unknown>) => void } | null>(null);

/** The row's default, said in words: a Choice inside the row marks the option that is the default. */
const RowDefault = createContext<string | undefined>(undefined);
/** The row's label: a switch in a row with no name of its own is named by it (card T3: every Settings switch has its row's name). */
const RowLabel = createContext<string | undefined>(undefined);

/** A row's hint: a long plain-text one shows two lines and "More" (the whole text stays in the page, so search still finds it). */
function Hint({ children }: { children: ReactNode }) {
  const [more, setMore] = useState(false);
  // The text cut at a word (never mid-word or mid-number), with an ellipsis; null = it fits in two lines.
  const [cutText, setCutText] = useState<string | null>(null);
  const text = useRef<HTMLSpanElement | null>(null);
  const meas = useRef<HTMLSpanElement | null>(null);
  const long = typeof children === "string" && children.length > 100;
  useLayoutEffect(() => {
    const el = text.current;
    const m = meas.current;
    if (!long || more || !el || !m || typeof children !== "string") return;
    const fit = () => {
      if (el.clientWidth === 0) return;
      m.style.width = `${el.clientWidth}px`;
      const lh = parseFloat(getComputedStyle(el).lineHeight) || 17;
      const max = lh * 2 + 1;
      m.textContent = children;
      if (m.scrollHeight <= max) return setCutText((c) => (c === null ? c : null));
      const words = children.split(" ");
      const head = (n: number) => `${words.slice(0, n).join(" ").replace(/[,;:\s]+$/, "")}…`;
      let lo = 1;
      let hi = words.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        m.textContent = head(mid);
        if (m.scrollHeight <= max) lo = mid;
        else hi = mid - 1;
      }
      const t = head(lo);
      setCutText((c) => (c === t ? c : t));
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [long, more, children]);
  const shown = !more && cutText !== null ? cutText : children;
  return (
    <div className="relative mt-0.5 text-[12px] leading-normal text-ink-3" data-row-hint>
      <span ref={text} className="block">{shown}</span>
      {long && <span ref={meas} aria-hidden="true" data-search-skip className="pointer-events-none invisible absolute left-0 top-0 block" />}
      {long && (cutText !== null || more) && (
        <button type="button" onClick={() => setMore((m) => !m)} aria-expanded={more} data-keep-flat data-search-skip data-hint-more className="mt-0.5 block text-[11px] text-accent hover:text-accent-fg">
          {more ? "Less" : "More"}
        </button>
      )}
    </div>
  );
}

/** The address of a setting: it opens Settings at the row (`lastshot://settings/<category>#<row>`). */
export const settingAddress = (category: string, label: string): string => `lastshot://settings/${category}#${rowSlug(label)}`;

/** The small link button of a row: copies its address. */
function CopyLink({ category, label }: { category: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      data-testid="row-link"
      data-keep-flat
      data-search-skip
      aria-label={`Copy the link to ${label}`}
      title={done ? "Link copied" : "Copy a link to this setting"}
      onClick={() => {
        void navigator.clipboard
          ?.writeText(settingAddress(category, label))
          .then(() => {
            setDone(true);
            window.setTimeout(() => setDone(false), 1500);
          })
          .catch(() => undefined);
      }}
      className={cn("ml-1.5 inline-flex h-4 w-4 items-center justify-center align-middle text-ink-4 transition-opacity hover:text-ink focus-visible:opacity-100 group-hover/row:opacity-100", done ? "opacity-100 text-accent" : "opacity-0")}
    >
      {done ? (
        <svg viewBox="0 0 12 12" className="h-3 w-3 fill-none stroke-current" strokeWidth="1.6"><path d="M2.5 6.5l2.5 2.5 4.5-5.5" /></svg>
      ) : (
        <svg viewBox="0 0 12 12" className="h-3 w-3 fill-none stroke-current" strokeWidth="1.4" strokeLinecap="round"><path d="M5 7a2 2 0 0 0 2.8 0l1.7-1.7a2 2 0 0 0-2.8-2.8L6.3 2.9M7 5a2 2 0 0 0-2.8 0L2.5 6.7a2 2 0 0 0 2.8 2.8l.4-.4" /></svg>
      )}
    </button>
  );
}

/** One labelled settings row: label + hint on the left, control on the right. */
export function Row({
  label,
  hint,
  children,
  below,
  changed,
  onReset,
  defaultText,
  settingKey,
}: {
  /** The value differs from its default: a dot and a reset arrow show. */
  changed?: boolean;
  onReset?: () => void;
  /** The default, said in words ("On", "12 Mbit/s"): shown on the reset arrow. */
  defaultText?: string;
  /** The settings field this row edits: its label names it in undo toasts and the history. */
  settingKey?: string;
  label: string;
  hint?: ReactNode;
  children?: ReactNode;
  /** A full-width part under the row (a list), shown and hidden with it. */
  below?: ReactNode;
}) {
  // While searching, a row shows when all the words are in it (its label,
  // hint and control texts) or its section matched by name.
  const { words, sectionHit, context, where, sec, cat, catId } = useContext(SettingsSearch);
  if (settingKey) rememberSettingName(settingKey, label);
  const ref = useRef<HTMLDivElement | null>(null);
  const [miss, setMiss] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    setMiss(!!el && words.length > 0 && !sectionHit && !matchesAll(`${label} ${rowText(el)}`, words, context));
  });
  // A control that has no name of its own is named by the row's label (screen readers read "Start with Windows, switch").
  const labelId = useId();
  useLayoutEffect(() => {
    const box = ref.current?.querySelector<HTMLElement>("[data-row-control]");
    if (!box) return;
    const named = (el: Element) => el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby");
    const first = box.querySelector<HTMLElement>('[role="switch"], [role="slider"], select, input:not([type="hidden"])');
    if (first && !named(first)) first.setAttribute("aria-labelledby", labelId);
  });
  const searching = words.length > 0;
  const top = (
    <>
      <div className="min-w-[11rem] flex-1 pr-2" data-row-text>
        {searching && where && (
          <div className="mb-0.5 text-[11px] text-ink-4" data-row-where>
            {where}
          </div>
        )}
        <div className="text-[13px] font-medium text-ink" data-row-label id={labelId}>
          {/* The page already says "Viewer & files": its rows drop the "Viewer:" / "Files:" / "Lists:" prefix. */}
          {catId === "viewer" ? label.replace(/^(Viewer|Files|Lists): (.)/, (_m, _p, c: string) => c.toUpperCase()) : label}
          {changed && onReset && (
            <button
              type="button"
              onClick={onReset}
              title={defaultText ? `Changed. Click to put the default back (${defaultText}).` : "Changed from the default. Click to put the default back."}
              aria-label={`Reset ${label} to the default`}
              data-testid="row-reset"
              className="ml-1.5 inline-flex items-center gap-1 align-middle text-[11px] font-normal text-accent hover:text-accent-fg"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
              <span aria-hidden="true">↺</span>
            </button>
          )}
          {cat !== undefined && <CopyLink category={catId ?? ""} label={label} />}
        </div>
        {hint && <Hint>{hint}</Hint>}
      </div>
      <div className="ml-auto max-w-full shrink-0" data-row-control>
        <RowLabel.Provider value={label}>
          <RowDefault.Provider value={defaultText}>{children}</RowDefault.Provider>
        </RowLabel.Provider>
      </div>
    </>
  );
  const ctxAttrs = { "data-sec": sec ?? "", "data-cat": cat ?? "" };
  if (below)
    return (
      <div ref={ref} data-setting-row data-kind="setting" data-changed={changed ? "" : undefined} data-row={rowSlug(label)} {...ctxAttrs} className={cn("group/row border-b border-line py-3.5 last:border-0", miss && "hidden")}>
        <div className="flex items-start justify-between gap-4">{top}</div>
        <div className="mt-2" data-row-below>
          {below}
        </div>
      </div>
    );
  return (
    <div ref={ref} data-setting-row data-kind="setting" data-changed={changed ? "" : undefined} data-row={rowSlug(label)} {...ctxAttrs} className={cn("group/row flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b border-line py-3.5 last:border-0", miss && "hidden")}>
      {top}
    </div>
  );
}

/** A settings part that isn't a labelled Row (a panel, a divider): while
 *  searching it shows only when its text has all the words, like a Row;
 *  `always` keeps it while its section shows (an Apply button for the rows). */
export function SearchBlock({ children, className, always }: { children: ReactNode; className?: string; always?: boolean }) {
  const { words, sectionHit, context } = useContext(SettingsSearch);
  const ref = useRef<HTMLDivElement | null>(null);
  const [miss, setMiss] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    setMiss(!always && !!el && words.length > 0 && !sectionHit && !matchesAll(rowText(el), words, context));
  });
  // An `always` block isn't a match of its own: it doesn't make its section show.
  return (
    <div ref={ref} data-setting-row={always ? undefined : ""} data-setting-keep={always ? "" : undefined} className={cn(className, miss && "hidden")}>
      {children}
    </div>
  );
}

export function Toggle({ on, onClick, label }: { on: boolean; onClick: () => void; label?: string }) {
  const rowLabel = useContext(RowLabel);
  const btn = useRef<HTMLButtonElement | null>(null);
  const live = useRef({ on, onClick });
  live.current = { on, onClick };
  // In a Settings row a switch is one named step, with "Undo change" on its right-click (card T13, T17).
  const step = useStepUndo<boolean>({ kind: "switch", name: label ?? rowLabel ?? "", root: btn, apply: (v) => live.current.on !== v && live.current.onClick(), show: (v) => (v ? "On" : "Off") });
  return (
    <>
    <button
      ref={btn}
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label ?? rowLabel}
      onContextMenu={step.onContextMenu}
      onClick={() => step.around(on, !on, onClick)}
      className={cn(
        "group relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out",
        on ? "bg-accent hover:bg-accent-hover" : "bg-ink-5 hover:bg-ink-4",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-sm ring-1 ring-black/10 transition-transform duration-200 ease-in-out",
          on ? "translate-x-5" : "translate-x-0",
        )}
      />
    </button>
    {step.menu}
    </>
  );
}

/** A settings row's words: its text, option labels and control names. */
export function rowText(el: Element): string {
  // Text node by text node: textContent runs neighbours together ("Auto"
  // "NVIDIA" → "AutoNVIDIA"), and a word must start a word to match.
  const parts: string[] = [];
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) if (!n.parentElement?.closest("[data-search-skip]")) parts.push(n.nodeValue ?? "");
  const extra = [...el.querySelectorAll("[title]:not([data-search-skip]),[aria-label]:not([data-search-skip]),option")].map((n) => `${n.getAttribute("title") ?? ""} ${n.getAttribute("aria-label") ?? ""}`);
  return `${parts.join(" ")} ${extra.join(" ")}`;
}

function readOpen(key: string): boolean {
  try {
    return localStorage.getItem(`lastshot.adv.${key}`) === "1";
  } catch {
    return false;
  }
}

function writeOpen(key: string, open: boolean) {
  try {
    localStorage.setItem(`lastshot.adv.${key}`, open ? "1" : "0");
  } catch {
    /* storage unavailable: the toggle still works for this session */
  }
}

/**
 * A settings card. The everyday options are always visible; anything passed as
 * `advanced` sits behind this section's own "Advanced" button, so each feature
 * keeps its expert knobs out of the way without one global switch.
 */
export function Section({
  id,
  title,
  description,
  children,
  advanced,
  advancedLabel = "Advanced",
  category,
  resetKeys,
}: {
  id: string;
  /** The setting keys "Reset this section" puts back. */
  resetKeys?: string[];
  /** The Settings category it belongs to (its id when not given). */
  category?: string;
  title: string;
  description?: string;
  children?: ReactNode;
  advanced?: ReactNode;
  advancedLabel?: string;
}) {
  const [open, setOpen] = useState(() => readOpen(id));
  const defs = useContext(SettingsDefaults);
  const changedN = resetKeys && defs ? defs.changed(resetKeys) : 0;
  const [sure, setSure] = useState(false);
  // Esc or Cancel on the question puts the focus back on "Reset this section" (the question replaced it).
  const resetOpener = useRef<HTMLButtonElement | null>(null);
  const focusOpener = useRef(false);
  useEffect(() => {
    if (!sure && focusOpener.current) {
      focusOpener.current = false;
      resetOpener.current?.focus();
    }
  }, [sure]);
  // After a reset the old values wait for about 10 s, so Undo brings them back.
  // It is kept outside the component, so leaving the page (or the Settings tab) and coming back
  // within those seconds still offers it.
  const [undo, setUndoState] = useState<{ was: Record<string, unknown>; n: number } | null>(() => takeUndo(id));
  const setUndo = (u: { was: Record<string, unknown>; n: number } | null) => {
    keepUndo(id, u);
    setUndoState(u);
  };
  // Ctrl+Z, the toolbar or the history already undid this reset (the step waits as the next Redo): the note's own Undo would do it twice, so it goes (card T16, slice C's filed row).
  const redoNow = useSyncExternalStore(appScope().subscribe, () => appScope().tree.redoLabel ?? "");
  const resetUndone = !!undo && /^Reset /.test(redoNow) && redoNow.toLowerCase().includes(title.toLowerCase());
  useEffect(() => {
    if (resetUndone) setUndo(null);
  }, [resetUndone]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!undo) return;
    const left = Math.max(0, (sectionUndo.get(id)?.until ?? 0) - Date.now());
    const t = window.setTimeout(() => setUndoState(null), left);
    return () => window.clearTimeout(t);
  }, [undo]); // eslint-disable-line react-hooks/exhaustive-deps
  // Esc closes the "Reset N settings here?" question (and only that: it is handled first, in the capture phase).
  useEffect(() => {
    if (!sure) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      focusOpener.current = true;
      setSure(false);
    };
    window.addEventListener("keydown", esc, true);
    return () => window.removeEventListener("keydown", esc, true);
  }, [sure]);
  const { words } = useContext(SettingsSearch);
  const page = useContext(SettingsPage);
  const reveal = useContext(SettingsReveal);
  const searching = words.length > 0;
  const elsewhere = !searching && page !== null && page !== (category ?? id);
  const sectionHit = searching && matchesAll(`${title} ${description ?? ""}`, words);
  const context = `${title} ${description ?? ""} ${categoryText(category ?? id)}`;
  // While searching: hidden when nothing in it matches; its advanced part
  // shows when a match is in there.
  const body = useRef<HTMLDivElement | null>(null);
  const adv = useRef<HTMLDivElement | null>(null);
  const [hit, setHit] = useState({ any: true, adv: false });
  useLayoutEffect(() => {
    const has = (el: HTMLElement | null) => !!el && [...el.querySelectorAll("[data-setting-row]")].concat(el.querySelector("[data-setting-row]") ? [] : [el]).some((r) => matchesAll(rowText(r), words, context));
    const next = searching ? { any: sectionHit || has(body.current) || has(adv.current), adv: !sectionHit && has(adv.current) } : { any: true, adv: false };
    setHit((h) => (h.any === next.any && h.adv === next.adv ? h : next));
  });
  useLayoutEffect(() => {
    if (reveal && !open && adv.current?.querySelector(`[data-row="${CSS.escape(reveal)}"]`)) setOpen(true);
  }, [reveal]); // eslint-disable-line react-hooks/exhaustive-deps
  const showAdv = open || (searching && (hit.adv || sectionHit));
  return (
    <SettingsSearch.Provider value={{ words, sectionHit, context, where: `${categoryTitle(category ?? id)}${categoryTitle(category ?? id) && categoryTitle(category ?? id) !== title ? " › " : ""}${categoryTitle(category ?? id) === title ? "" : title}`, sec: `${title} ${description ?? ""}`, cat: categoryText(category ?? id), catId: category ?? id }}>
    <section id={`settings-${id}`} className={cn("panel scroll-mt-20 rounded-xl px-5 pt-4 pb-2", ((searching && !hit.any) || elsewhere) && "hidden")} data-settings-section={id} data-settings-category={category ?? id} data-section-title={title}>
      <div className="flex items-start justify-between gap-3 border-b border-line pb-3">
        <div className="min-w-0">
          <h3 className="text-[14px] font-semibold text-ink">{title}</h3>
          {description && <p className="mt-0.5 text-[12px] text-ink-3">{description}</p>}
        </div>
        {(changedN > 0 || undo) && resetKeys && (
          <span className="flex w-[15.5rem] shrink-0 items-center justify-end gap-1 text-[11px]" data-keep-flat>
            {undo ? (
              <>
                <span className="text-ink-3" aria-live="polite">
                  Reset {undo.n} {undo.n === 1 ? "setting" : "settings"}.
                </span>
                <button
                  type="button"
                  className="rounded border border-accent/50 bg-accent/15 px-2 py-0.5 text-accent-fg hover:bg-accent/25"
                  data-testid="section-reset-undo"
                  onClick={() => {
                    defs?.restore(undo.was);
                    setUndo(null);
                  }}
                >
                  Undo
                </button>
              </>
            ) : sure ? (
              <>
                <span className="text-ink-3">
                  Reset {changedN} {changedN === 1 ? "setting" : "settings"} here?
                </span>
                <button
                  type="button"
                  className="rounded border border-accent/50 bg-accent/15 px-2 py-0.5 text-accent-fg hover:bg-accent/25"
                  onClick={() => {
                    setSure(false);
                    if (defs) {
                      const was = defs.reset(resetKeys);
                      setUndo({ was, n: Object.keys(was).length });
                    }
                  }}
                >
                  Reset
                </button>
                <button type="button" className="rounded px-1.5 py-0.5 text-ink-3 hover:text-ink" onClick={() => {
                    focusOpener.current = true;
                    setSure(false);
                  }}>
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                ref={resetOpener}
                className="rounded px-1.5 py-0.5 text-ink-3 hover:text-ink"
                onClick={() => setSure(true)}
                title="Put every setting in this section back to its default (keys, folders and devices stay)"
                data-testid="section-reset"
              >
                Reset this section
              </button>
            )}
          </span>
        )}
        {/* The same room whether the reset bar shows or not, so a switch that makes it appear (or the question that opens in it) never re-wraps the title: nothing under it moves. */}
        {!(changedN > 0 || undo) && resetKeys && <span className="w-[15.5rem] shrink-0" aria-hidden="true" />}
        {advanced && (
          <AdvancedButton
            open={open}
            label={advancedLabel}
            onClick={() => {
              setOpen(!open);
              writeOpen(id, !open);
            }}
          />
        )}
      </div>
      <div ref={body}>{children}</div>
      {advanced && (open || searching || !!reveal) && (
        <div ref={adv} className={cn("animate-fade -mx-5 mt-1 border-t border-line bg-surface-3/60 px-5 pb-1", !showAdv && "hidden")}>
          {advanced}
        </div>
      )}
    </section>
    </SettingsSearch.Provider>
  );
}

/** Small chevron button that shows or hides a feature's advanced options. */
export function AdvancedButton({
  open,
  onClick,
  label = "Advanced",
}: {
  open: boolean;
  onClick: () => void;
  label?: string;
}) {
  // Standalone use (RecordingSettings): the fold's root is the card around the button.
  const root = useRef<HTMLElement | null>(null);
  useFoldEsc(open, onClick, root);
  return (
    <button
      type="button"
      ref={(el) => {
        root.current = el ? ((el.closest("[data-settings-section],section,[data-setting-row]") as HTMLElement | null) ?? el.parentElement) : null;
      }}
      onClick={onClick}
      aria-expanded={open}
      className={cn(
        "flex shrink-0 items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors",
        open
          ? "border-accent/40 bg-accent/10 text-accent-fg"
          : "border-line bg-surface-2 text-ink-3 hover:text-ink",
      )}
    >
      {label}
      <svg
        viewBox="0 0 12 12"
        className={cn("h-3 w-3 fill-none stroke-current transition-transform", open && "rotate-180")}
        strokeWidth="1.6"
      >
        <path d="M3 4.5l3 3 3-3" />
      </svg>
    </button>
  );
}

/** Persisted open/closed state for an Advanced toggle outside a Section. */
export function useAdvanced(id: string): [boolean, () => void] {
  const [open, setOpen] = useState(() => readOpen(id));
  return [
    open,
    () => {
      setOpen((v) => {
        writeOpen(id, !v);
        return !v;
      });
    },
  ];
}

/** Row of small choice buttons (presets). */
export function Choice<T extends string | number>({
  options,
  value,
  onPick,
}: {
  /** `title` explains an option on hover; `dim` marks one that will not work as picked (still selectable). */
  options: { value: T; label: string; title?: string; dim?: boolean }[];
  value: T;
  onPick: (v: T) => void;
}) {
  const def = useContext(RowDefault);
  return (
    <div
      role="group"
      className="flex flex-wrap justify-end gap-1.5"
      onKeyDown={(e) => {
        // Arrows walk the options (focus only: picking is Enter or Space), Home and End jump.
        const keys = ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"];
        if (!keys.includes(e.key)) return;
        const all = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
        const i = all.indexOf(document.activeElement as HTMLButtonElement);
        if (i < 0) return;
        e.preventDefault();
        const to = e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : (i + (e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length;
        all[to].focus();
      }}
    >
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          aria-pressed={value === o.value}
          title={def !== undefined && String(o.value) === def ? `${o.title ? `${o.title} ` : ""}(default)` : o.title}
          data-default={def !== undefined && String(o.value) === def ? "" : undefined}
          onClick={() => onPick(o.value)}
          className={cn(
            "relative rounded border px-2.5 py-1 font-mono text-[11px] transition-colors",
            value === o.value
              ? "border-accent bg-accent font-semibold text-white"
              : "border-line bg-surface-2 text-ink-3 hover:text-ink",
            o.dim && value !== o.value && "border-dashed opacity-60",
          )}
        >
          {o.label}
          {def !== undefined && String(o.value) === def && <span aria-hidden="true" className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-ink-4" />}
        </button>
      ))}
    </div>
  );
}
