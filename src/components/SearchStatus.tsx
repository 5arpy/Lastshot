import { deniedText, runningText, stoppedText, filesChecked, type SearchProgress } from "../lib/searchProgress";

/**
 * The one line every Find surface shows while it works or after it was stopped:
 * "Searching <place>... N files checked · M found [Stop]" / "Stopped after N files [Search again]".
 * A done search shows `done` (the caller's sentence) plus how many files were checked.
 */
export default function SearchStatus({ place, p, found, running, stopped, onStop, onAgain, done, className }: {
  place: string;
  p: SearchProgress;
  found: number;
  running: boolean;
  stopped?: boolean;
  onStop?: () => void;
  onAgain?: () => void;
  /** The finished sentence ("7 results for x in Documents and below"); shown when neither running nor stopped. */
  done?: React.ReactNode;
  className?: string;
}) {
  const denied = deniedText(p);
  const deniedEl = denied ? (
    <span className="text-warn" data-testid="search-denied" title={p.at}>
      {" · "}
      {denied}
    </span>
  ) : null;
  if (running) {
    return (
      <span className={className ?? "inline-flex min-w-0 items-center gap-1.5 text-accent-fg"} data-testid="search-progress" title={p.at ? `Looking in ${p.at}` : undefined}>
        <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" aria-hidden />
        <span className="min-w-0 truncate">{runningText(place, p, found)}</span>
        {deniedEl}
        {onStop && (
          <button type="button" className="shrink-0 rounded border border-line px-1.5 text-ink-2 hover:bg-hover" data-testid="search-stop" title="Stop looking; what is found stays" onClick={onStop}>
            Stop
          </button>
        )}
      </span>
    );
  }
  if (stopped) {
    return (
      <span className={className ?? "inline-flex min-w-0 items-center gap-1.5 text-ink-2"} data-testid="search-stopped">
        <span className="min-w-0 truncate">{stoppedText(p, found)}</span>
        {deniedEl}
        {onAgain && (
          <button type="button" className="shrink-0 rounded border border-line px-1.5 text-accent-fg hover:bg-hover" data-testid="search-again" onClick={onAgain}>
            Search again
          </button>
        )}
      </span>
    );
  }
  return (
    <span className={className ?? "min-w-0 truncate"} data-testid="search-done" title={p.scanned > 0 ? filesChecked(p) : undefined}>
      {done}
      {p.scanned > 0 && <span className="text-ink-4">{` · ${filesChecked(p)}`}</span>}
      {deniedEl}
    </span>
  );
}
