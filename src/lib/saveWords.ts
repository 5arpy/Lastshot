/**
 * The save notice's words in Lastshot's own toast: the same as the save card
 * (src-tauri/src/save_card.rs `saved_words`), so a save reads the same in the
 * window, on the card and in the Windows notification. Never a timing: how
 * many milliseconds a save took is no use to anyone (user, 2026-12-02).
 */

/** A length in the card's words: "45 s", "1:00", "1:02:03". */
export function lengthWords(seconds: number): string {
  const s = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  if (s < 60) return `${s} s`;
  const two = (n: number) => String(n).padStart(2, "0");
  if (s < 3600) return `${Math.floor(s / 60)}:${two(s % 60)}`;
  return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

export interface SavedWordsInput {
  triggeredBy: string;
  /** The extra save key's words ("the last 30 s"). */
  length?: string | null;
  seconds: number;
  /** The clip checked itself and found a problem. */
  warning?: string | null;
  /** The clip's own sound check ("No mic"). */
  soundBadge?: string | null;
}

/** The toast's title for a saved clip, recording, autosave or export. */
export function savedTitle(p: SavedWordsInput): string {
  const len = lengthWords(p.seconds);
  const what = p.triggeredBy === "recording" ? "Recording" : "Clip";
  if (p.warning) return `${what} saved: ${p.soundBadge ? p.soundBadge.toLowerCase() : "check it"}`;
  if (p.triggeredBy === "autosave") return `Saved as the game closed · ${len}`;
  if (p.triggeredBy === "editor") return `Exported · ${len}`;
  if (p.length) return `Saved ${p.length} · ${len}`;
  return `${what} saved · ${len}`;
}

/** The toast's line under the title: the game (when it is one), the file and its size. */
export function savedDetail(p: { game?: string | null; fileName: string; size: string; warning?: string | null }): string {
  const game = p.game && p.game.trim() && p.game !== "Desktop" ? `${p.game} · ` : "";
  return `${p.warning ? `${p.warning} ` : ""}${game}${p.fileName} · ${p.size}`;
}
