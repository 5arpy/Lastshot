import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "../utils/cn";
import { categoryText, categoryTitle, matchesAll } from "../lib/settingsSearch";

/** Settings search: the words typed, and whether the section's own title or
 *  description matched (then all its rows show). */
export const SettingsSearch = createContext<{ words: string[]; sectionHit: boolean; context?: string; where?: string; sec?: string; cat?: string }>({ words: [], sectionHit: false });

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

/** One labelled settings row: label + hint on the left, control on the right. */
export function Row({
  label,
  hint,
  children,
  below,
  changed,
  onReset,
}: {
  /** The value differs from its default: a dot and a reset arrow show. */
  changed?: boolean;
  onReset?: () => void;
  label: string;
  hint?: ReactNode;
  children?: ReactNode;
  /** A full-width part under the row (a list), shown and hidden with it. */
  below?: ReactNode;
}) {
  // While searching, a row shows when all the words are in it (its label,
  // hint and control texts) or its section matched by name.
  const { words, sectionHit, context, where, sec, cat } = useContext(SettingsSearch);
  const ref = useRef<HTMLDivElement | null>(null);
  const [miss, setMiss] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    setMiss(!!el && words.length > 0 && !sectionHit && !matchesAll(`${label} ${rowText(el)}`, words, context));
  });
  const searching = words.length > 0;
  const top = (
    <>
      <div className="min-w-0 pr-2" data-row-text>
        {searching && where && (
          <div className="mb-0.5 text-[11px] text-ink-4" data-row-where>
            {where}
          </div>
        )}
        <div className="text-[13px] font-medium text-ink" data-row-label>
          {label}
          {changed && onReset && (
            <button
              type="button"
              onClick={onReset}
              title="Changed from the default. Click to put the default back."
              aria-label={`Reset ${label} to the default`}
              data-testid="row-reset"
              className="ml-1.5 inline-flex items-center gap-1 align-middle text-[11px] font-normal text-accent hover:text-accent-fg"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
              <span aria-hidden="true">↺</span>
            </button>
          )}
        </div>
        {hint && (
          <div className="mt-0.5 text-[12px] leading-normal text-ink-3" data-row-hint>
            {hint}
          </div>
        )}
      </div>
      <div className="shrink-0" data-row-control>
        {children}
      </div>
    </>
  );
  const ctxAttrs = { "data-sec": sec ?? "", "data-cat": cat ?? "" };
  if (below)
    return (
      <div ref={ref} data-setting-row data-kind="setting" data-changed={changed ? "" : undefined} data-row={rowSlug(label)} {...ctxAttrs} className={cn("border-b border-line py-3.5 last:border-0", miss && "hidden")}>
        <div className="flex items-start justify-between gap-4">{top}</div>
        <div className="mt-2" data-row-below>
          {below}
        </div>
      </div>
    );
  return (
    <div ref={ref} data-setting-row data-kind="setting" data-changed={changed ? "" : undefined} data-row={rowSlug(label)} {...ctxAttrs} className={cn("flex items-start justify-between gap-4 border-b border-line py-3.5 last:border-0", miss && "hidden")}>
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
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={onClick}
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
  );
}

/** A settings row's words: its text, option labels and control names. */
export function rowText(el: Element): string {
  // Text node by text node: textContent runs neighbours together ("Auto"
  // "NVIDIA" → "AutoNVIDIA"), and a word must start a word to match.
  const parts: string[] = [];
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) parts.push(n.nodeValue ?? "");
  const extra = [...el.querySelectorAll("[title],[aria-label],option")].map((n) => `${n.getAttribute("title") ?? ""} ${n.getAttribute("aria-label") ?? ""}`);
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
  // After a reset the old values wait for about 10 s, so Undo brings them back.
  // It is kept outside the component, so leaving the page (or the Settings tab) and coming back
  // within those seconds still offers it.
  const [undo, setUndoState] = useState<{ was: Record<string, unknown>; n: number } | null>(() => takeUndo(id));
  const setUndo = (u: { was: Record<string, unknown>; n: number } | null) => {
    keepUndo(id, u);
    setUndoState(u);
  };
  useEffect(() => {
    if (!undo) return;
    const left = Math.max(0, (sectionUndo.get(id)?.until ?? 0) - Date.now());
    const t = window.setTimeout(() => setUndoState(null), left);
    return () => window.clearTimeout(t);
  }, [undo]); // eslint-disable-line react-hooks/exhaustive-deps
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
    <SettingsSearch.Provider value={{ words, sectionHit, context, where: `${categoryTitle(category ?? id)}${categoryTitle(category ?? id) && categoryTitle(category ?? id) !== title ? " › " : ""}${categoryTitle(category ?? id) === title ? "" : title}`, sec: `${title} ${description ?? ""}`, cat: categoryText(category ?? id) }}>
    <section id={`settings-${id}`} className={cn("panel scroll-mt-20 rounded-xl px-5 pt-4 pb-2", ((searching && !hit.any) || elsewhere) && "hidden")} data-settings-section={id} data-settings-category={category ?? id} data-section-title={title}>
      <div className="flex items-start justify-between gap-3 border-b border-line pb-3">
        <div className="min-w-0">
          <h3 className="text-[14px] font-semibold text-ink">{title}</h3>
          {description && <p className="mt-0.5 text-[12px] text-ink-3">{description}</p>}
        </div>
        {(changedN > 0 || undo) && resetKeys && (
          <span className="flex shrink-0 items-center gap-1 text-[11px]" data-keep-flat>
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
                <button type="button" className="rounded px-1.5 py-0.5 text-ink-3 hover:text-ink" onClick={() => setSure(false)}>
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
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
  return (
    <button
      type="button"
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
  return (
    <div className="flex flex-wrap justify-end gap-1.5">
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          aria-pressed={value === o.value}
          title={o.title}
          onClick={() => onPick(o.value)}
          className={cn(
            "rounded border px-2.5 py-1 font-mono text-[11px] transition-colors",
            value === o.value
              ? "border-accent bg-accent font-semibold text-white"
              : "border-line bg-surface-2 text-ink-3 hover:text-ink",
            o.dim && value !== o.value && "border-dashed opacity-60",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
