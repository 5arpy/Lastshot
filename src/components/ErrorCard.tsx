/**
 * The one card for a failure shown in place (EC1): a folder that will not
 * open, a clip that will not play, a picture that will not load, a capture
 * that failed. It reads the same everywhere:
 *
 *   what failed (the title) · why, in plain words, with the next step ·
 *   the file or folder · the action that fixes it first, the place's own
 *   actions after it · Copy details (Windows' own text, for a bug report)
 *
 * The words come from `lib/errors.ts`, so a toast and a card about the same
 * failure say the same thing. Buttons wrap, so a tiny window keeps them all.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../utils/cn";
import { CloseX } from "./Popup";
import { copyDetailsText, explainError, type ErrContext, type ErrKind, type FixId } from "../lib/errors";
import { pickFixes } from "../lib/errorFixes";

const VERSION = typeof __APP_VERSION__ === "string" ? `${__APP_VERSION__}${typeof __APP_COMMIT__ === "string" && __APP_COMMIT__ ? ` (${__APP_COMMIT__})` : ""}` : "";

/** "Copy details" → "Copied" for 2 s, or "Could not copy" (never a silent failure). */
export function useCopyDetails(): [label: string, copy: (text: string) => void] {
  const [state, setState] = useState<"idle" | "ok" | "fail">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = window.setTimeout(() => setState("idle"), 2000);
    return () => window.clearTimeout(t);
  }, [state]);
  const copy = (text: string) => {
    const c = navigator.clipboard;
    if (!c) return setState("fail");
    c.writeText(text).then(
      () => setState("ok"),
      () => setState("fail"),
    );
  };
  return [state === "ok" ? "Copied" : state === "fail" ? "Could not copy" : "Copy details", copy];
}

/** The details a bug report needs, the user's own profile path hidden. */
export function detailsFor(title: string, text: string, details?: string): string {
  return copyDetailsText(title, text, details, VERSION);
}

/** The raw details with the file or folder the card is about (redacted later with the rest). */
export function withPath(details: string | undefined, path: string | undefined): string | undefined {
  const lines = [path && details !== path ? `Path: ${path}` : "", details ?? ""].filter(Boolean);
  return lines.length ? lines.join("\n") : undefined;
}

export interface ErrorCardAction {
  label: string;
  run: () => void;
  testid?: string;
  /** Shown but dead (dimmed, aria-disabled): an end of a list. Its title says why. */
  off?: boolean;
  /** The tooltip. */
  title?: string;
}

export default function ErrorCard({
  title,
  error,
  text,
  kind,
  details,
  path,
  context,
  onRetry,
  onReveal,
  actions = [],
  onClose,
  tone = "app",
  compact = false,
  autoFocus = false,
  className,
  testid = "error-card",
}: {
  /** What failed: "Could not open this folder", "Could not play Ace.mp4". */
  title: string;
  /** Anything thrown or rejected; read with `explainError`. */
  error?: unknown;
  /** The sentence, when the place knows it better (a codec it cannot decode). */
  text?: string;
  /** What kind of failure `text` is, when the place knows it (sets the fix buttons). */
  kind?: ErrKind;
  details?: string;
  /** The file or folder: named in the sentence and shown under it. */
  path?: string;
  context?: ErrContext;
  onRetry?: () => void;
  onReveal?: () => void;
  /** The place's own way out (Go up, Next in the list, Close the tab), after the fix. */
  actions?: ErrorCardAction[];
  onClose?: () => void;
  /** "dark" over a picture or the screen (the snip, a frame). */
  tone?: "app" | "dark";
  /** Less padding, for small windows and panels. */
  compact?: boolean;
  /** Focus the main action (the card is the only thing in its window). */
  autoFocus?: boolean;
  className?: string;
  testid?: string;
}) {
  const ex = useMemo(
    () => explainError(error ?? (kind ? `${text ?? ""}\n[${kind}]` : (text ?? "")), { path, context }),
    [error, text, kind, path, context],
  );
  const sentence = text ?? ex.text;
  const raw = details ?? ex.details;
  const own: Partial<Record<FixId, () => void>> = {};
  if (onRetry) own.retry = onRetry;
  if (onReveal) own.reveal = onReveal;
  // The place's own Try again and Show in Explorer are always offered, whatever the kind.
  const fixes = pickFixes(ex, own);
  const [copyLabel, copy] = useCopyDetails();
  const first = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (autoFocus) first.current?.focus();
  }, [autoFocus]);
  const dark = tone === "dark";
  const btn = cn(
    "inline-flex min-h-7 items-center rounded-md px-2.5 py-1 text-[12px] font-medium outline-none transition-colors focus-visible:ring-2",
    dark ? "focus-visible:ring-white/70" : "focus-visible:ring-accent",
  );
  const main = cn(btn, dark ? "bg-[#5d72db] text-white hover:bg-[#6b7fe3]" : "bg-accent text-white hover:bg-accent-hover");
  const second = cn(btn, dark ? "border border-white/25 text-white/90 hover:bg-white/10" : "border border-line-3 bg-surface text-ink-2 hover:border-accent hover:text-ink");
  const quiet = cn(btn, "px-1.5", dark ? "text-white/60 hover:text-white" : "text-ink-4 hover:text-ink");
  const all: (ErrorCardAction & { main?: boolean })[] = [...fixes.map((f, i) => ({ label: f.label, run: f.run, testid: `error-fix-${f.id}`, main: i === 0 })), ...actions];
  return (
    <div
      role={ex.info ? "status" : "alert"}
      data-testid={testid}
      data-kind={ex.kind}
      className={cn(
        "relative w-full max-w-[26rem] rounded-xl border text-left",
        compact ? "p-3 pr-8" : "p-4 pr-9",
        dark ? "border-white/10 bg-[#1c1e25] text-white shadow-2xl" : "border-line bg-surface text-ink shadow-sm",
        className,
      )}
    >
      {onClose && <CloseX corner onClick={onClose} testid="error-card-x" className={dark ? "text-white/70" : undefined} />}
      <div className="flex gap-3">
        <span
          aria-hidden
          className={cn(
            "mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full text-[13px] font-bold",
            ex.info ? (dark ? "bg-white/10 text-white/80" : "bg-surface-3 text-ink-3") : dark ? "bg-red-500/20 text-red-300" : "bg-error-bg text-danger",
          )}
        >
          {ex.info ? "i" : "!"}
        </span>
        <div className="min-w-0 flex-1">
          <div className="break-words text-[13px] font-semibold leading-snug">{title}</div>
          <p className={cn("mt-1 break-words text-[12px] leading-snug", dark ? "text-white/75" : "text-ink-2")} data-testid="error-card-text">
            {sentence}
          </p>
          {path && (
            <p className={cn("mt-1 break-all font-mono text-[10.5px] leading-snug", dark ? "text-white/45" : "text-ink-4")} title={path}>
              {path}
            </p>
          )}
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            {all.map((a, i) => (
              <button key={a.label} ref={i === 0 ? first : undefined} type="button" data-testid={a.testid} className={cn(a.main ? main : second, a.off && "opacity-40")} title={a.title} aria-disabled={a.off || undefined} onClick={a.run}>
                {a.label}
              </button>
            ))}
            <button type="button" ref={all.length ? undefined : first} data-testid="error-copy" className={quiet} onClick={() => copy(detailsFor(title, sentence, withPath(raw, path)))}>
              {copyLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
