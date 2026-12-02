/**
 * The bell in the title bar (SHL5), next to Jobs: the last 50 things Lastshot
 * told you, each with its time, text, Copy details and, where a file is
 * involved, Open and Show in folder. A toast that timed out, waited too long
 * or was dropped is still here. The badge counts errors you have not seen;
 * opening the list marks them seen. Hidden until there is something to show,
 * and never a window of its own (nothing to take focus from a game).
 */
import { VIEWABLE } from "../viewer/viewable";
import { useEffect, useRef, useState } from "react";
import { useFitInWindow } from "../lib/popupDismiss";
import { CloseX, usePopupLayer } from "./Popup";
import { detailsFor, useCopyDetails, withPath } from "./ErrorCard";
import { clearNotices, markNoticesRead, unreadErrors, useNotices, withCount, type Notice } from "../lib/notices";
import { lastshot } from "../lib/bridge";
import { cn } from "../utils/cn";

const DOT: Record<Notice["tone"], string> = { ok: "bg-emerald-400", warn: "bg-amber-400", err: "bg-red-400", info: "bg-accent" };
const linkBtn = "rounded px-1.5 py-0.5 text-[11px] text-ink-3 outline-none hover:bg-surface-4 hover:text-ink focus-visible:ring-2 focus-visible:ring-accent";

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function Row({ n, onOpen }: { n: Notice; onOpen: (path: string) => void }) {
  const [label, copy] = useCopyDetails();
  const text = n.details || n.tone === "err" || n.tone === "warn";
  return (
    <li className="border-b border-line/60 px-3 py-2 last:border-b-0" data-testid="notice" data-tone={n.tone}>
      <div className="flex items-start gap-2">
        <span className={cn("mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full", DOT[n.tone])} aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 text-[12px] font-medium text-ink [overflow-wrap:anywhere]">{withCount(n.title, n.count)}</span>
            <time className="shrink-0 font-mono text-[10.5px] text-ink-4" dateTime={new Date(n.at).toISOString()}>
              {clock(n.at)}
            </time>
          </div>
          {n.body && <div className="mt-0.5 line-clamp-3 whitespace-pre-line text-[11px] text-ink-3 [overflow-wrap:anywhere]" title={n.body}>{n.body}</div>}
          {(text || n.file) && (
            <div className="-ml-1.5 mt-1 flex flex-wrap gap-0.5">
              {n.file && (
                <>
                  <button type="button" className={linkBtn} data-open={VIEWABLE.test(n.file) ? n.file : undefined} onClick={() => onOpen(n.file!)}>
                    Open
                  </button>
                  <button type="button" className={linkBtn} onClick={() => void lastshot.revealClip(n.file!).catch(() => undefined)}>
                    Show in folder
                  </button>
                </>
              )}
              {text && (
                <button type="button" className={linkBtn} data-testid="notice-copy" onClick={() => copy(detailsFor(n.title, n.body ?? "", withPath(n.details, n.file)))}>
                  {label}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

export default function NotificationsButton({ onOpenFile }: { onOpenFile: (path: string) => void }) {
  const list = useNotices();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  const unread = unreadErrors(list);
  usePopupLayer(() => setOpen(false), ref, open);
  useFitInWindow(panel, open);
  useEffect(() => {
    if (open) {
      panel.current?.focus({ preventScroll: true });
      markNoticesRead();
    }
  }, [open, list.length]);
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener("lastshot:show-notices", show);
    return () => window.removeEventListener("lastshot:show-notices", show);
  }, []);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);
  if (!list.length && !open) return null;
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={cn("relative flex h-7 w-7 items-center justify-center rounded-md transition-colors hover:bg-surface-2", unread ? "text-danger" : "text-ink-4")}
        title={unread ? `Notifications: ${unread} error${unread > 1 ? "s" : ""} to read` : "Notifications: what Lastshot told you"}
        aria-label={unread ? `Notifications, ${unread} unread error${unread > 1 ? "s" : ""}` : "Notifications"}
        aria-expanded={open}
        data-testid="notices-button"
      >
        <svg viewBox="0 0 18 18" className="h-[16px] w-[16px]" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4.5 12.5V8a4.5 4.5 0 0 1 9 0v4.5l1 1.5h-11l1-1.5z" />
          <path d="M7.5 15.5a1.6 1.6 0 0 0 3 0" />
        </svg>
        {unread > 0 && (
          <span className="absolute -right-0.5 -top-0.5 min-w-[14px] rounded-full bg-red-500 px-1 text-center font-mono text-[9px] font-semibold leading-[14px] text-white" data-testid="notices-badge">
            {unread > 9 ? "9+" : unread}
          </span>
        )}
      </button>
      {open && (
        <div ref={panel} tabIndex={-1} className="absolute right-0 top-9 z-[75] w-[340px] overflow-hidden rounded-xl border border-line-3 bg-surface-2 shadow-2xl outline-none" role="dialog" aria-label="Notifications">
          <div className="flex items-center justify-between border-b border-line px-3 py-2">
            <span className="text-[12px] font-semibold text-ink">Notifications</span>
            <span className="flex items-center gap-1.5">
              {list.length > 0 && (
                <button type="button" className="text-[11px] text-ink-4 hover:text-ink" onClick={() => clearNotices()} data-testid="notices-clear">
                  Clear
                </button>
              )}
              <CloseX onClick={() => setOpen(false)} />
            </span>
          </div>
          <ul className="max-h-[360px] overflow-y-auto" aria-label="Last 50 notifications">
            {list.length === 0 && <li className="px-3 py-4 text-center text-[12px] text-ink-4">Nothing yet. What Lastshot tells you is kept here.</li>}
            {list.map((n) => (
              <Row key={n.id} n={n} onOpen={(p) => { onOpenFile(p); setOpen(false); }} />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
