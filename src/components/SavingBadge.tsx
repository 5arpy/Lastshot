import type { ClipMetadata } from "../lib/types";
import { formatBytes } from "../lib/format";
import { cn } from "../utils/cn";

/**
 * A clip still being written (a recording, or another app has it open):
 * shown where its picture will be, with the size so far. The live library
 * sends the finished clip when it is done.
 */
export default function SavingBadge({ clip, small, className }: { clip: ClipMetadata; small?: boolean; className?: string }) {
  return (
    <div className={cn("absolute inset-0 grid place-items-center bg-surface-2", className)} data-testid="clip-saving" title="Still being saved">
      <span className={cn("flex items-center gap-1.5 font-mono text-ink-2", small ? "text-[9px]" : "text-[10px]")}>
        <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent" />
        {small ? "" : "Saving…"} {!small && clip.size_bytes > 0 ? formatBytes(clip.size_bytes) : ""}
      </span>
    </div>
  );
}
