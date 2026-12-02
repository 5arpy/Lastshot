/**
 * The library's filter chips (Medal-style): Starred, Game, Date, Length, Tag.
 * They narrow the clips Lastshot saved; everything is local data already in the
 * clip's record, so a chip costs nothing. Several chips AND together.
 * Folders always stay (so you can still go in); files that are not library clips
 * are hidden while a chip is on, because a star, a game or a tag means nothing for them.
 */
import type { ClipMetadata } from "./types";

export type DateChip = "any" | "today" | "week" | "month" | "year";
export type LengthChip = "any" | "short" | "mid" | "long";

export interface Chips {
  starred: boolean;
  /** A game's name as the library shows it; null: any. */
  game: string | null;
  date: DateChip;
  length: LengthChip;
  tag: string | null;
  /** Only clips never copied, shared, dragged out or exported (see shareLog.ts). */
  unshared: boolean;
}

export const NO_CHIPS: Chips = { starred: false, game: null, date: "any", length: "any", tag: null, unshared: false };

export const DATE_CHIPS: { v: DateChip; label: string }[] = [
  { v: "any", label: "Any time" },
  { v: "today", label: "Today" },
  { v: "week", label: "Last 7 days" },
  { v: "month", label: "Last 30 days" },
  { v: "year", label: "This year" },
];
export const LENGTH_CHIPS: { v: LengthChip; label: string }[] = [
  { v: "any", label: "Any length" },
  { v: "short", label: "Under 15 s" },
  { v: "mid", label: "15 s to 1 min" },
  { v: "long", label: "Over 1 min" },
];

export const chipsOn = (c: Chips): boolean => c.starred || c.game !== null || c.date !== "any" || c.length !== "any" || c.tag !== null || c.unshared;
export const chipCount = (c: Chips): number => [c.starred, c.game !== null, c.date !== "any", c.length !== "any", c.tag !== null, c.unshared].filter(Boolean).length;

/** Reads saved chips back safely (storage can hold anything). */
export function readChips(raw: unknown): Chips {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    starred: o.starred === true,
    game: typeof o.game === "string" && o.game ? o.game : null,
    date: DATE_CHIPS.some((d) => d.v === o.date) ? (o.date as DateChip) : "any",
    length: LENGTH_CHIPS.some((d) => d.v === o.length) ? (o.length as LengthChip) : "any",
    tag: typeof o.tag === "string" && o.tag ? o.tag : null,
    unshared: o.unshared === true,
  };
}

const DAY = 86_400_000;

/** The date chip's earliest time (ms), or null for any. "Today" starts at local midnight. */
export function dateFrom(d: DateChip, now = Date.now()): number | null {
  if (d === "any") return null;
  if (d === "today") {
    const t = new Date(now);
    t.setHours(0, 0, 0, 0);
    return t.getTime();
  }
  if (d === "week") return now - 7 * DAY;
  if (d === "month") return now - 30 * DAY;
  return new Date(new Date(now).getFullYear(), 0, 1).getTime();
}

export function lengthOk(seconds: number, l: LengthChip): boolean {
  if (l === "any") return true;
  if (l === "short") return seconds < 15;
  if (l === "mid") return seconds >= 15 && seconds <= 60;
  return seconds > 60;
}

/** The game a clip shows under: its folder tag, else none. */
export const gameOf = (c: Pick<ClipMetadata, "game">): string => (c.game ?? "").trim();

export function clipPasses(c: ClipMetadata, f: Chips, now = Date.now(), isShared: (path: string) => boolean = () => false): boolean {
  if (f.starred && !c.favorite) return false;
  if (f.unshared && isShared(c.path)) return false;
  if (f.game !== null && gameOf(c).toLowerCase() !== f.game.toLowerCase()) return false;
  const from = dateFrom(f.date, now);
  if (from !== null && c.created_unix_ms < from) return false;
  if (!lengthOk(c.duration_seconds, f.length)) return false;
  if (f.tag !== null && !c.tags.some((t) => t.toLowerCase() === f.tag!.toLowerCase())) return false;
  return true;
}

/** Games in the library with their clip counts, most clips first. */
export function gamesOf(clips: readonly ClipMetadata[]): { game: string; count: number }[] {
  const m = new Map<string, number>();
  for (const c of clips) {
    const g = gameOf(c);
    if (g) m.set(g, (m.get(g) ?? 0) + 1);
  }
  return [...m].map(([game, count]) => ({ game, count })).sort((a, b) => b.count - a.count || a.game.localeCompare(b.game));
}

export function tagsOf(clips: readonly ClipMetadata[]): { tag: string; count: number }[] {
  const m = new Map<string, number>();
  for (const c of clips) for (const t of c.tags) m.set(t, (m.get(t) ?? 0) + 1);
  return [...m].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/** The chips as one sentence, for the "nothing matches" state ("No starred clips from CS2 under 15 s"). */
export function chipsText(f: Chips): string {
  const parts: string[] = [];
  if (f.starred) parts.push("starred");
  if (f.unshared) parts.push("not shared yet");
  if (f.tag) parts.push(`tagged #${f.tag}`);
  if (f.game) parts.push(`from ${f.game}`);
  const d = DATE_CHIPS.find((x) => x.v === f.date);
  if (d && f.date !== "any") parts.push(d.label.toLowerCase());
  const l = LENGTH_CHIPS.find((x) => x.v === f.length);
  if (l && f.length !== "any") parts.push(l.label.toLowerCase());
  return parts.join(", ");
}
