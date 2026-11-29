import { useEffect, useState } from "react";
import { cn } from "../utils/cn";

/** After this long a load is called slow, with a way to try again. */
export const STILL_WAITING_MS = 10_000;

/** True once `active` has been true for `ms` (resets when it turns false). */
export function useStillWaiting(active: boolean, ms = STILL_WAITING_MS): boolean {
  const [late, setLate] = useState(false);
  useEffect(() => {
    setLate(false);
    if (!active) return;
    const t = window.setTimeout(() => setLate(true), ms);
    return () => window.clearTimeout(t);
  }, [active, ms]);
  return late;
}

/**
 * The app's one Loading state: a spinner and short words. It never waits
 * forever: after 10 s it says "Still waiting." with Try again, and when the
 * load failed (`failed` = the sentence) it says so at once, with Try again.
 */
export default function LoadState({
  what = "Loading…",
  failed,
  onRetry,
  className,
}: {
  what?: string;
  /** The load failed: say what could not load, in a sentence ("Could not read your devices."). */
  failed?: string;
  onRetry?: () => void;
  className?: string;
}) {
  const late = useStillWaiting(!failed);
  const bad = !!failed || late;
  return (
    <div role={bad ? "alert" : "status"} data-testid="load-state" data-state={failed ? "failed" : late ? "late" : "loading"} className={cn("flex flex-col items-center justify-center gap-2 py-6 text-center text-[12px] opacity-80", className)}>
      {bad ? (
        <>
          <span>{failed ?? "Still waiting."}</span>
          {onRetry && (
            <button type="button" onClick={onRetry} data-testid="load-retry" className="rounded-md border border-current/30 px-2.5 py-1 text-[12px] outline-none hover:opacity-80 focus-visible:ring-2 focus-visible:ring-accent">
              Try again
            </button>
          )}
        </>
      ) : (
        <span className="flex items-center gap-2">
          <span aria-hidden className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
          {what}
        </span>
      )}
    </div>
  );
}
