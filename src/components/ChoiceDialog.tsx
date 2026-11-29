import { Dialog } from "./Popup";

export interface ChoiceOption {
  label: string;
  value: string;
  /** "danger" = red, "primary" = accent; none = plain. */
  tone?: "danger" | "primary";
}

/**
 * A small question with a few answers (Esc, the x or a click outside = no
 * answer, which callers treat as Cancel). The last-listed primary or first
 * button takes the focus, so Enter does the safe thing.
 */
export default function ChoiceDialog({
  title,
  body,
  choices,
  onPick,
}: {
  title: string;
  body: string;
  choices: ChoiceOption[];
  /** The picked value, or null when it was closed. */
  onPick: (value: string | null) => void;
}) {
  const focusIdx = Math.max(0, choices.findIndex((c) => c.tone === "primary"));
  return (
    <Dialog title={title} onClose={() => onPick(null)} testid="choice-dialog" className="max-w-[440px]">
      <p className="mt-3 text-[13px] text-ink-2">{body}</p>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        {choices.map((c, i) => (
          <button
            key={c.value}
            data-autofocus={i === focusIdx ? "" : undefined}
            type="button"
            data-testid={`choice-${c.value}`}
            onClick={() => onPick(c.value)}
            className={
              c.tone === "danger"
                ? "rounded-md bg-red-600 px-3 py-1.5 text-[12px] font-medium text-white outline-none hover:bg-red-500 focus-visible:ring-2 focus-visible:ring-red-300"
                : c.tone === "primary"
                  ? "rounded-md bg-accent px-3 py-1.5 text-[12px] font-medium text-white outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent-fg"
                  : "rounded-md border border-line bg-surface-2 px-3 py-1.5 text-[12px] text-ink-2 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent"
            }
          >
            {c.label}
          </button>
        ))}
      </div>
    </Dialog>
  );
}
