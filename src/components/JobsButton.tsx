/**
 * The jobs indicator in the title bar: a ring with the running work's
 * progress (shrink, export, copy…) from every window. Click for the list:
 * each job with its progress and time left, Cancel, and Show (its tab).
 * Finished jobs stay listed for a few minutes. Hidden when there is nothing
 * to show.
 */
import { useEffect, useRef, useState } from "react";
import { useFitInWindow } from "../lib/popupDismiss";
import { CloseX, usePopupLayer } from "./Popup";
import { cancelJob, clearFinished, secondsLeft, useJobs, type Job } from "../lib/jobs";
import { etaLabel } from "../lib/eta";
import { cn } from "../utils/cn";

function left(j: Job, now: number): string {
  return etaLabel(secondsLeft(j, now));
}

export default function JobsButton({ onShow }: { onShow: (job: Job) => void }) {
  const jobs = useJobs();
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const ref = useRef<HTMLDivElement | null>(null);
  const running = jobs.filter((j) => j.state === "run");
  const queued = jobs.filter((j) => j.state === "queued");
  const fresh = jobs.filter((j) => j.state !== "run" && j.state !== "queued" && j.finished && now - j.finished < 8000);

  useEffect(() => {
    if (!running.length && !open && !fresh.length) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [running.length, open, fresh.length]);

  // The popup owns Esc (from the trigger too, since the layer covers the whole wrapper), takes focus on open and gives it back.
  const panel = useRef<HTMLDivElement | null>(null);
  usePopupLayer(() => setOpen(false), ref, open);
  useFitInWindow(panel, open);
  useEffect(() => {
    if (open) panel.current?.focus({ preventScroll: true });
  }, [open]);
  // "Show jobs" on a toast opens the list.
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener("lastshot:show-jobs", show);
    return () => window.removeEventListener("lastshot:show-jobs", show);
  }, []);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);

  if (!jobs.length && !open) return null;
  const known = running.filter((j) => j.progress !== null);
  const p = known.length ? known.reduce((a, j) => a + (j.progress ?? 0), 0) / known.length : null;
  const failed = fresh.some((j) => j.state === "fail");
  const R = 7;
  const C = 2 * Math.PI * R;

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={cn(
          "flex h-7 items-center gap-1.5 rounded-md px-1.5 text-[11px] font-medium transition-colors hover:bg-surface-2",
          running.length ? "text-ink-2" : failed ? "text-danger" : "text-ink-4",
        )}
        title={running.length ? `${running.length} job${running.length > 1 ? "s" : ""} running: ${running.map((j) => j.label).join(", ")}${queued.length ? ` · ${queued.length} waiting` : ""}` : queued.length ? `${queued.length} waiting` : "Jobs: recent work"}
        aria-label="Jobs"
        aria-expanded={open}
        data-testid="jobs-button"
      >
        <svg viewBox="0 0 18 18" className="h-[18px] w-[18px]" aria-hidden="true">
          <circle cx="9" cy="9" r={R} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
          {running.length ? (
            p === null ? (
              <circle cx="9" cy="9" r={R} fill="none" stroke="var(--color-accent)" strokeWidth="2" strokeDasharray={`${C * 0.28} ${C}`} className="origin-center animate-spin" />
            ) : (
              <circle cx="9" cy="9" r={R} fill="none" stroke="var(--color-accent)" strokeWidth="2" strokeLinecap="round" strokeDasharray={`${C * p} ${C}`} transform="rotate(-90 9 9)" />
            )
          ) : failed ? (
            <path d="M9 5v5M9 12.5v.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          ) : (
            <path d="M5.8 9.2l2.2 2.2 4.2-4.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          )}
        </svg>
        {running.length > 0 && <span className="font-mono tabular-nums">{p === null ? running.length : `${Math.round(p * 100)}%`}{queued.length > 0 && <span className="text-ink-4"> +{queued.length}</span>}</span>}
      </button>
      {open && (
        <div ref={panel} tabIndex={-1} className="absolute right-0 top-9 z-[75] w-[340px] overflow-hidden rounded-xl border border-line-3 bg-surface-2 shadow-2xl outline-none" role="dialog" aria-label="Jobs">
          <div className="flex items-center justify-between border-b border-line px-3 py-2">
            <span className="text-[12px] font-semibold text-ink">Jobs</span>
            <span className="flex items-center gap-1.5">
              {jobs.some((j) => j.state !== "run" && j.state !== "queued") && (
                <button type="button" className="text-[11px] text-ink-4 hover:text-ink" onClick={() => clearFinished()}>
                  Clear finished
                </button>
              )}
              <CloseX onClick={() => setOpen(false)} />
            </span>
          </div>
          <div className="max-h-[360px] overflow-y-auto">
            {jobs.length === 0 && <div className="px-3 py-4 text-center text-[12px] text-ink-4">Nothing running. Shrinks, exports and copies show here.</div>}
            {jobs.map((j) => (
              <div key={j.id} className="border-b border-line/60 px-3 py-2 last:border-b-0" data-job={j.state}>
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      "h-1.5 w-1.5 shrink-0 rounded-full",
                      j.state === "run" ? "bg-accent" : j.state === "queued" ? "bg-amber-400" : j.state === "done" ? "bg-emerald-400" : j.state === "fail" ? "bg-red-400" : "bg-ink-5",
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">{j.label}</span>
                  {(j.state === "run" || j.state === "queued") && j.cancellable && (
                    <button type="button" className="rounded px-1.5 py-0.5 text-[11px] text-ink-3 hover:bg-surface-4 hover:text-ink" onClick={() => cancelJob(j.id)}>
                      Cancel
                    </button>
                  )}
                  {j.tab && (
                    <button
                      type="button"
                      className="rounded px-1.5 py-0.5 text-[11px] text-ink-3 hover:bg-surface-4 hover:text-ink"
                      onClick={() => {
                        onShow(j);
                        setOpen(false);
                      }}
                    >
                      Show
                    </button>
                  )}
                </div>
                {(j.detail || (j.pass ?? 1) > 1) && (
                  <div className="mt-0.5 truncate pl-3.5 font-mono text-[10.5px] text-ink-4">
                    {j.detail}
                    {(j.pass ?? 1) > 1 && `${j.detail ? " · " : ""}try ${j.pass}`}
                  </div>
                )}
                {j.state === "run" ? (
                  <div className="mt-1.5 flex items-center gap-2 pl-3.5">
                    <div className="h-1 flex-1 overflow-hidden rounded-full bg-surface-4">
                      <div
                        className={cn("h-full rounded-full bg-accent transition-[width] duration-300", j.progress === null && "w-1/3 animate-pulse")}
                        style={j.progress === null ? undefined : { width: `${Math.max(3, j.progress * 100)}%` }}
                      />
                    </div>
                    <span className="w-24 text-right font-mono text-[10.5px] text-ink-4">
                      {j.progress === null ? "working" : `${Math.round(j.progress * 100)}%`}
                      {left(j, now) ? ` · ${left(j, now)}` : ""}
                    </span>
                  </div>
                ) : j.state === "queued" ? (
                  <div className="mt-0.5 pl-3.5 text-[11px] text-ink-4" data-testid="job-queued">Queued: starts when the one before it is done</div>
                ) : (
                  <div className={cn("mt-0.5 pl-3.5 text-[11px]", j.state === "fail" ? "text-red-400" : "text-ink-4")}>
                    {j.state === "done" ? (j.result ?? "Done") : j.state === "cancelled" ? "Cancelled" : (j.result ?? "Failed")}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
