/**
 * The one empty state (EC4): it names what goes here and offers the button
 * that fills it ("Add files", "Show all files", "Clear search"), never a bare
 * grey line. The area around it stays a drop target: the component takes
 * pointer events only on its buttons.
 */
import { cn } from "../utils/cn";

export interface EmptyAction {
  label: string;
  run: () => void;
  testid?: string;
}

export default function EmptyState({
  title,
  why,
  actions = [],
  tone = "app",
  compact = false,
  className,
  testid = "empty-state",
}: {
  /** What is not here: "This folder is empty", "No frames yet". */
  title: string;
  /** How it gets filled, in a sentence. */
  why?: React.ReactNode;
  /** The buttons that fill it, the main one first. */
  actions?: EmptyAction[];
  /** "dark" on the overlay windows (the hub). */
  tone?: "app" | "dark";
  compact?: boolean;
  className?: string;
  testid?: string;
}) {
  const dark = tone === "dark";
  return (
    <div data-testid={testid} className={cn("pointer-events-none flex flex-col items-center justify-center text-center", compact ? "gap-1.5 px-3 py-3" : "gap-2 px-6 py-6", className)}>
      <div className={cn("text-[12.5px] font-semibold", dark ? "text-white/75" : "text-ink-2")}>{title}</div>
      {why && <div className={cn("max-w-[34rem] text-[11.5px] leading-relaxed", dark ? "text-white/45" : "text-ink-4")}>{why}</div>}
      {actions.length > 0 && (
        <div className="pointer-events-auto mt-1 flex flex-wrap justify-center gap-1.5">
          {actions.map((a, i) => (
            <button
              key={a.label}
              type="button"
              data-testid={a.testid}
              onClick={a.run}
              className={cn(
                "inline-flex min-h-7 items-center rounded-md px-2.5 py-1 text-[12px] font-medium outline-none transition-colors focus-visible:ring-2",
                dark ? "focus-visible:ring-white/70" : "focus-visible:ring-accent",
                i === 0
                  ? dark
                    ? "bg-[#5d72db] text-white hover:bg-[#6b7fe3]"
                    : "bg-accent text-white hover:bg-accent-hover"
                  : dark
                    ? "border border-white/25 text-white/85 hover:bg-white/10"
                    : "border border-line-3 bg-surface text-ink-2 hover:border-accent hover:text-ink",
              )}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
