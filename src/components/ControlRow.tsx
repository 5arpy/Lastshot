import type { ReactNode } from "react";
import { cn } from "../utils/cn";

/**
 * A live control (APP-MODEL 2.13) drawn as one row: the switch first, then the
 * name and state, then what it costs. The whole row is the click target, and
 * Space or Enter flips it (user, 2026-11-18: "put the on/off button to the
 * left… so its more visible"). The pattern for every service and control
 * card: Home, the control page, the hub's widgets.
 */
export function ControlRow({
  on,
  disabled,
  onToggle,
  hint,
  cost,
  className,
  testid,
  children,
}: {
  on: boolean;
  disabled?: boolean;
  onToggle: () => void;
  /** Hover hint: what it does and its key. */
  hint?: string;
  /** What it costs while on, per engine ("video encoder 32 %, separate chip · graphics 1 % · 140 MB"). */
  cost?: ReactNode;
  className?: string;
  testid?: string;
  children: ReactNode;
}) {
  const flip = () => {
    if (!disabled) onToggle();
  };
  return (
    <div
      role="switch"
      aria-checked={on}
      aria-disabled={disabled || undefined}
      tabIndex={0}
      title={hint}
      data-kind="control"
      data-testid={testid}
      onClick={flip}
      onKeyDown={(e) => {
        if (e.key === " " || e.key === "Enter") {
          e.preventDefault();
          flip();
        }
      }}
      className={cn(
        "flex min-w-0 cursor-pointer select-none items-center gap-3 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-accent",
        disabled && "cursor-default opacity-60",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn("relative h-5 w-9 shrink-0 rounded-full transition-colors", on ? "bg-accent" : "bg-surface-4 ring-1 ring-inset ring-line-3")}
      >
        <span className={cn("absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-[left]", on ? "left-[18px]" : "left-0.5")} />
      </span>
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1">{children}</span>
      {cost && <span className="hidden shrink-0 text-[11px] text-ink-3 sm:inline">{cost}</span>}
    </div>
  );
}
