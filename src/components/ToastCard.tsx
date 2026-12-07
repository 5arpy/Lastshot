/**
 * One toast: the x is always there, the timer pauses while the pointer or
 * keyboard focus is on it, and Esc (when focus is inside) closes it. The
 * toast stack in App renders these; nothing draws a toast any other way.
 *
 * An error toast speaks the app's error words (EC1, `lib/errors.ts`): a raw
 * error in its body becomes the same sentence the in-place `ErrorCard`
 * shows, Windows' own text goes under Copy details, and when the call site
 * gave no button, the fix that needs nothing from it is offered (Free up
 * space, Open settings).
 */
import { VIEWABLE } from "../viewer/viewable";
import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../utils/cn";
import { CloseX } from "./Popup";
import { toastMs, toastWords } from "../lib/toasts";
import { genericFix } from "../lib/errorFixes";
import { FIX_LABEL } from "../lib/errors";
import { detailsFor, useCopyDetails } from "./ErrorCard";
import { withCount } from "../lib/notices";
import { lastshot } from "../lib/bridge";

export type ToastTone = "ok" | "warn" | "err" | "info";
export interface Toast {
  id: number;
  tone: ToastTone;
  title: string;
  body?: string;
  /** Windows' or the engine's own text, for Copy details (a raw error body moves here by itself). */
  details?: string;
  action?: { label: string; run: () => void };
  /** The file it is about: success toasts with one carry Show in folder (the list has Open too). */
  file?: string;
  /** How many times the same toast came (shown as x3; the timer restarts). */
  count?: number;
  /** More buttons after the main one (quieter). */
  more?: { label: string; run: () => void }[];
  /** A list-edit toast that batches (toasts.ts batchEdits): its group, how many it counts and the steps its Undo takes back. */
  group?: string;
  n?: number;
  steps?: (() => void)[];
}

export const TONE_STYLES: Record<ToastTone, string> = {
  ok: "border-emerald-500/40 bg-surface text-ink shadow-xl",
  warn: "border-amber-500/40 bg-surface text-ink shadow-xl",
  err: "border-red-500/40 bg-surface text-ink shadow-xl",
  info: "border-accent/40 bg-surface text-ink shadow-xl",
};

export default function ToastCard({ toast, onClose }: { toast: Toast; onClose: (id: number) => void }) {
  const w = useMemo(() => toastWords(toast), [toast]);
  const t = { ...toast, ...w, tone: w.tone as ToastTone };
  const fix = t.action ? undefined : w.fixes.map((id) => ({ id, run: genericFix(id) })).find((f) => f.run);
  const action = t.action ?? (fix?.run ? { label: FIX_LABEL[fix.id], run: fix.run } : undefined);
  // A success that made a file always offers its folder (SH-168).
  const more = t.more ?? [];
  const extra =
    t.file && t.tone === "ok" && ![action, ...more].some((a) => a && /^(open|show in folder)/i.test(a.label))
      ? [...more, { label: "Show in folder", run: () => void lastshot.revealClip(t.file!).catch(() => undefined) }]
      : more;
  const [held, setHeld] = useState(false);
  const [copyLabel, copy] = useCopyDetails();
  const left = useRef(toastMs({ tone: t.tone, action }));
  const seen = useRef(t.count ?? t.n);
  // The same toast again: the full time again.
  if (seen.current !== (t.count ?? t.n)) {
    seen.current = t.count ?? t.n;
    left.current = toastMs({ tone: t.tone, action });
  }
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (held || left.current === null) return;
    const start = Date.now();
    const h = window.setTimeout(() => closeRef.current(t.id), left.current);
    return () => {
      window.clearTimeout(h);
      if (left.current !== null) left.current = Math.max(1500, left.current - (Date.now() - start));
    };
  }, [held, t.id, t.count, t.n]);
  return (
    <div
      data-testid="toast"
      data-popup-layer=""
      data-tone={t.tone}
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose(t.id);
        }
      }}
      className={cn("animate-toast pointer-events-auto relative rounded-xl border py-2.5 pl-3.5 pr-9", TONE_STYLES[t.tone])}
    >
      <CloseX corner onClick={() => onClose(t.id)} testid="toast-x" />
      <div className="[overflow-wrap:anywhere] text-[12px] font-semibold tracking-wide">{withCount(t.title, t.count)}</div>
      {t.body && <div className="mt-1 max-h-24 overflow-y-auto whitespace-pre-line [overflow-wrap:anywhere] text-[11px] text-ink-3">{t.body}</div>}
      {(action || extra.length > 0 || t.tone === "err" || !!t.details) && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {[...(action ? [{ ...action, main: true }] : []), ...extra.map((x) => ({ ...x, main: false }))].map((a) => (
            <button
              key={a.label}
              type="button"
              data-open={t.file && /^open$/i.test(a.label) && VIEWABLE.test(t.file) ? t.file : undefined}
              onClick={() => {
                a.run();
                onClose(t.id);
              }}
              className={cn(
                "rounded-md px-2 py-0.5 text-[11px] font-semibold",
                a.main ? "bg-accent text-white hover:bg-accent-hover" : "border border-line-3 bg-surface-3 text-ink hover:border-accent",
              )}
            >
              {a.label}
            </button>
          ))}
          {(t.tone === "err" || !!t.details) && (
            <button
              type="button"
              data-testid="toast-copy"
              onClick={() => copy(detailsFor(t.title, t.body ?? "", t.details))}
              className="rounded-md border border-line-3 bg-surface-3 px-2 py-0.5 text-[11px] font-semibold text-ink hover:border-accent"
            >
              {copyLabel}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
