import type { ClipMetadata } from "../lib/types";
import { cn } from "../utils/cn";

/**
 * The clip's own sound check ("No mic", "PC sound gap"), the same on every
 * clip card and in the viewer: a clip that lost its mic says so wherever it
 * is seen. Nothing when the clip's sound was fine.
 */
export default function SoundBadge({ clip, className }: { clip: Pick<ClipMetadata, "sound_badge" | "sound_note" | "writing">; className?: string }) {
  if (!clip.sound_badge || clip.writing) return null;
  return (
    <span
      className={cn("rounded bg-amber-300/95 px-1 py-0.5 font-mono text-[9px] text-black", className)}
      title={clip.sound_note ?? clip.sound_badge}
      data-testid="clip-sound-badge"
    >
      {clip.sound_badge}
    </span>
  );
}
