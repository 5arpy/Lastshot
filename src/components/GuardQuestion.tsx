import { useState } from "react";
import { guard, timeLabel, type PendingQuestion } from "../lib/devices";
import { errText } from "../lib/errors";
import { cn } from "../utils/cn";

/**
 * One open question of the Audio guard, answered in place: the same card on
 * Home and in Audio, so an answer on either answers the question everywhere
 * (the guard's list is the one source). "Not now" only hides the card here
 * until the page is opened again; the question stays open and nothing changes.
 */
export default function GuardQuestion({
  q,
  onAnswered,
  onError,
  compact,
  extra,
}: {
  q: PendingQuestion;
  onAnswered: () => void;
  onError: (title: string, body: string) => void;
  /** Home: one short line (full text in the tooltip and in Audio), so the main actions never move. */
  compact?: boolean;
  /** Other open questions, shown as a link on this card's row instead of more cards. */
  extra?: { n: number; onOpen: () => void };
}) {
  const [remember, setRemember] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  if (hidden) return null;
  const conflict = q.kind === "conflict";
  const answer = (choice: "restore" | "keep" | "alwaysRestore" | "alwaysKeep") => {
    if (busy) return;
    setBusy(true);
    guard
      .answer(q.id, choice)
      .then(onAnswered)
      .catch((e) => onError("Could not do that", errText(e)))
      .finally(() => setBusy(false));
  };
  const buttons: { label: string; choice: "restore" | "keep" | "alwaysRestore" | "alwaysKeep"; primary?: boolean }[] = [
    { label: q.restore ?? "Use mine", choice: remember && !conflict ? "alwaysRestore" : "restore", primary: true },
    { label: q.keep ?? "Keep new", choice: remember && !conflict ? "alwaysKeep" : "keep" },
  ];
  if (conflict) buttons.push({ label: q.alwaysRestore ?? "", choice: "alwaysRestore" });
  return (
    <div
      data-testid={`guard-question-${q.kind ?? "default"}`}
      className={cn("flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 text-[12px]", compact ? "border-0 py-0.5" : "py-1.5")}
    >
      <span className={cn("min-w-0 flex-1 basis-[260px] text-ink-2", compact ? "line-clamp-1" : "line-clamp-3")} title={(conflict && q.title ? q.title + ". " : "") + q.text}>
        {conflict && q.title && <b className="mr-1.5 text-ink">{q.title}.</b>}
        {q.text}
        {q.kind === "default" && q.asked ? <span className="ml-2 text-[11px] text-ink-4">Asked {timeLabel(q.asked)}</span> : null}
      </span>
      <span className="ml-auto flex shrink-0 flex-nowrap items-center gap-1.5 whitespace-nowrap">
        {!conflict && (
          <label className="mr-1 flex cursor-pointer items-center gap-1 text-[11px] text-ink-3" title="Applies to the button you press: next time Lastshot does it without asking">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            Remember
          </label>
        )}
        {extra && extra.n > 0 && (
          <button type="button" onClick={extra.onOpen} className="mr-1 text-[11px] text-warn underline">
            +{extra.n} more ›
          </button>
        )}
        {buttons
          .filter((b) => b.label !== "")
          .map((b) => (
            <button
              key={b.label}
              type="button"
              disabled={busy}
              onClick={() => answer(b.choice)}
              className={cn(compact ? "rounded px-2 py-0 font-semibold leading-[18px]" : "rounded px-2 py-0.5 font-semibold", b.primary ? "bg-accent text-white" : "border border-line bg-surface-2 text-ink-3 hover:text-ink")}
            >
              {b.label}
            </button>
          ))}
        <button
          type="button"
          data-testid="guard-question-later"
          onClick={() => setHidden(true)}
          title="Hide this for now. Nothing changes and the question stays open; it shows again next time you open this page."
          className={cn("rounded border border-line px-2 text-ink-3 hover:text-ink", compact ? "py-0 leading-[18px]" : "py-0.5")}
        >
          Not now
        </button>
      </span>
    </div>
  );
}
