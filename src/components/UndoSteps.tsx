import { useState } from "react";
import type { Scope } from "../lib/history/scope";
import { recentSteps, undoTo, useScopeVersion } from "../lib/history/panel";
import PopMenu from "./PopMenu";

/**
 * The step list beside an Undo button (card T15, I3; Office and Photoshop habit): the last 10 steps of this path, newest
 * first; a pick undoes that step and every step after it, with one note and a Redo that comes back.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function UndoSteps({ scope, className, testid }: { scope: Scope<any>; className?: string; testid?: string }) {
  useScopeVersion(scope);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const steps = recentSteps(scope, 10);
  return (
    <>
      <button
        type="button"
        disabled={!steps.length}
        aria-label="Undo several steps"
        aria-haspopup="menu"
        aria-expanded={!!at}
        title={steps.length ? `Undo several steps: pick how far back (the last ${steps.length} ${steps.length === 1 ? "step" : "steps"})` : "Nothing to undo"}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setAt(at ? null : { x: r.left, y: r.bottom + 2 });
        }}
        data-testid={testid}
        className={className ?? "rounded border border-line-3 bg-surface-3 px-1 py-0.5 text-[11px] text-ink-2 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40"}
      >
        ▾
      </button>
      {at && (
        <PopMenu
          at={at}
          label="Undo to"
          items={steps.map((s) => ({
            label: s.count > 1 ? `${s.label}  (${s.count} steps)` : s.label,
            title: s.why ? `${s.label}: ${s.why}` : s.count > 1 ? `Undo this step and the ${s.count - 1} after it` : "Undo this step",
            off: !!s.why,
            run: () => void undoTo(scope, s.id),
          }))}
          onClose={() => setAt(null)}
        />
      )}
    </>
  );
}
