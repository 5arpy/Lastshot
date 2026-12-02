/**
 * The viewer's play queue: pure logic, no UI. The queue starts as the folder
 * (or the Clips order) the file was opened from; the user can then reorder,
 * add, remove, shuffle and repeat it, and save / load it as M3U.
 */
import { LISTED, PICTURE, SOUND } from "./viewable";

export type Repeat = "off" | "one" | "all";
export type Kind = "video" | "audio" | "picture";

export const SUBTITLE_FILE = /\.(srt|vtt|ass|ssa)$/i;
export const PLAYLIST_FILE = /\.(m3u8?)$/i;

export const kindOf = (p: string): Kind => (PICTURE.test(p) ? "picture" : SOUND.test(p) ? "audio" : "video");
/** Anything the viewer lists: what it plays plus older formats it names but may not decode. */
export const isViewable = (p: string) => LISTED.test(p);
export const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;
/** The folder of a path. A file at a drive's root keeps the backslash ("C:\"): "C:" alone means the current folder of that drive. */
export const dirOf = (p: string) => {
  const d = p.replace(/[\\/][^\\/]*$/, "");
  return /^[a-zA-Z]:$/.test(d) ? d + "\\" : d;
};
export const stemOf = (p: string) => baseName(p).replace(/\.[^.]+$/, "");

/** A shuffled copy; `first` (if in the list) stays on top so the playing item is the start of the order. */
export function shuffled<T>(items: T[], first?: T, rand: () => number = Math.random): T[] {
  const rest = items.filter((x) => x !== first);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return first !== undefined && items.includes(first) ? [first, ...rest] : rest;
}

/**
 * Keeps a shuffle order valid when the list changes: removed items drop out,
 * new ones go right after `current` (so "play next" is next even when shuffled).
 */
export function reconcileOrder(order: string[], items: string[], current: string): string[] {
  const set = new Set(items);
  const kept = order.filter((p) => set.has(p));
  const have = new Set(kept);
  const added = items.filter((p) => !have.has(p));
  if (!added.length) return kept;
  const at = kept.indexOf(current);
  return at < 0 ? [...kept, ...added] : [...kept.slice(0, at + 1), ...added, ...kept.slice(at + 1)];
}

/**
 * The item after (dir 1) or before (dir -1) `current` in play order.
 * `auto`: the item ended by itself (repeat one stays on it). Walking off the
 * end wraps only for repeat all. Null: nothing there.
 */
export function neighbour(order: string[], current: string, dir: 1 | -1, repeat: Repeat, auto: boolean): string | null {
  if (!order.length) return null;
  if (auto && repeat === "one") return current;
  const i = order.indexOf(current);
  if (i < 0) return dir > 0 ? order[0] : order[order.length - 1];
  const j = i + dir;
  if (j >= 0 && j < order.length) return order[j];
  return repeat === "all" ? order[(j + order.length) % order.length] : null;
}

export function moveItem<T>(items: T[], from: number, to: number): T[] {
  if (from < 0 || from >= items.length) return items;
  const out = items.slice();
  const [x] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(out.length, to)), 0, x);
  return out;
}

export const removeAt = <T,>(items: T[], i: number): T[] => items.filter((_, k) => k !== i);

/** Adds paths at `at` (default the end); ones already in the list are left where they are. */
export function addPaths(items: string[], paths: string[], at = items.length): string[] {
  const have = new Set(items);
  const fresh: string[] = [];
  for (const p of paths) if (!have.has(p) && !fresh.includes(p)) fresh.push(p);
  const i = Math.max(0, Math.min(items.length, at));
  return [...items.slice(0, i), ...fresh, ...items.slice(i)];
}

/** "Play next": puts `path` right after `current` (moving it if already listed). */
export function playNext(items: string[], current: string, path: string): string[] {
  if (path === current) return items;
  const rest = items.filter((p) => p !== path);
  const i = rest.indexOf(current);
  return i < 0 ? [...rest, path] : [...rest.slice(0, i + 1), path, ...rest.slice(i + 1)];
}

/** The same Windows file however it is spelled: letter case and slash direction do not tell files apart. */
const sameKey = (p: string) => p.toLowerCase().replace(/\//g, "\\");
/** The list without repeats (first copy stays), so "next" is never ambiguous. Windows paths compare without case. */
export function uniq(items: string[]): string[] {
  const seen = new Set<string>();
  return items.filter((p) => {
    const k = sameKey(p);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export type SortBy = "name" | "folder" | "type" | "reverse" | "date" | "size";
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;
/** A sorted copy: by file name, by folder then name, by kind then name, or reversed. */
export function sortItems(items: string[], by: SortBy, facts?: Map<string, { size: number; modifiedMs: number }>): string[] {
  const out = items.slice();
  if ((by === "date" || by === "size") && facts) {
    // Newest and biggest first; files without facts go last.
    const v = (p: string) => (by === "date" ? facts.get(p)?.modifiedMs : facts.get(p)?.size) ?? -1;
    return out.sort((a, b) => v(b) - v(a) || byName(baseName(a), baseName(b)));
  }
  if (by === "reverse") return out.reverse();
  const kindRank = { video: 0, audio: 1, picture: 2 } as const;
  return out.sort((a, b) => {
    if (by === "folder") return byName(dirOf(a), dirOf(b)) || byName(baseName(a), baseName(b));
    if (by === "type") return kindRank[kindOf(a)] - kindRank[kindOf(b)] || byName(baseName(a), baseName(b));
    return byName(baseName(a), baseName(b));
  });
}

/** Type-to-find: the first item at or after `from` whose name starts with `text` (then any that contains it); -1 if none. */
export function findByTyping(items: string[], text: string, from = 0): number {
  const t = text.toLowerCase();
  if (!t) return -1;
  const n = items.length;
  for (let k = 0; k < n; k++) {
    const i = (from + k) % n;
    if (baseName(items[i]).toLowerCase().startsWith(t)) return i;
  }
  for (let k = 0; k < n; k++) {
    const i = (from + k) % n;
    if (baseName(items[i]).toLowerCase().includes(t)) return i;
  }
  return -1;
}

// ------------------------------------------------------------------ M3U

export interface M3uEntry {
  path: string;
  title?: string;
}

const isAbsolute = (p: string) => /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\/.test(p);

/** Joins a relative playlist entry onto the playlist's folder and tidies "." and "..". */
export function resolveEntry(entry: string, baseDir: string): string {
  let p = entry.trim().replace(/\//g, "\\");
  if (!p) return "";
  if (!isAbsolute(p)) {
    if (p.startsWith("\\")) {
      const drive = /^[a-zA-Z]:/.exec(baseDir)?.[0] ?? "";
      p = drive + p;
    } else {
      p = `${baseDir.replace(/[\\/]+$/, "")}\\${p}`;
    }
  }
  const unc = p.startsWith("\\\\");
  const parts = p.slice(unc ? 2 : 0).split("\\");
  const out: string[] = [];
  for (const seg of parts) {
    if (seg === "." || seg === "") continue;
    if (seg === "..") {
      if (out.length > 1) out.pop();
      continue;
    }
    out.push(seg);
  }
  return (unc ? "\\\\" : "") + out.join("\\");
}

/** Reads M3U / M3U8: comments, #EXTINF titles, relative paths, file:// links. Web links are skipped. */
export function parseM3u(text: string, baseDir: string): M3uEntry[] {
  const out: M3uEntry[] = [];
  let title: string | undefined;
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      const m = /^#EXTINF:[^,]*,(.*)$/i.exec(line);
      if (m) title = m[1].trim() || undefined;
      continue;
    }
    let entry = line;
    if (/^[a-z][a-z0-9+.-]+:\/\//i.test(entry) && !/^file:\/\//i.test(entry)) {
      title = undefined;
      continue;
    }
    if (/^file:\/\//i.test(entry)) {
      const raw2 = entry.replace(/^file:\/\/\/?/i, "");
      try {
        entry = decodeURIComponent(raw2);
      } catch {
        entry = raw2;
      }
    }
    const path = resolveEntry(entry, baseDir);
    if (path) out.push({ path, ...(title ? { title } : {}) });
    title = undefined;
  }
  return out;
}

/** M3U text for `paths`; entries under `baseDir` are written relative, so the list moves with its folder. */
export function writeM3u(paths: string[], opts: { baseDir?: string; titles?: Record<string, string> } = {}): string {
  const base = opts.baseDir ? opts.baseDir.replace(/[\\/]+$/, "") + "\\" : "";
  const lines = ["#EXTM3U"];
  for (const p of paths) {
    const t = opts.titles?.[p];
    lines.push(`#EXTINF:-1,${(t ?? stemOf(p)).replace(/[\r\n]+/g, " ")}`);
    lines.push(base && p.toLowerCase().startsWith(base.toLowerCase()) ? p.slice(base.length) : p);
  }
  return lines.join("\r\n") + "\r\n";
}

// ------------------------------------------------------------------ slideshow

/** A typed slideshow interval ("5", "2.5", "3s") in seconds, clamped to 0.5 to 600; null when not a number. */
export function parseInterval(text: string): number | null {
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*s?\s*$/i.exec(text);
  if (!m) return null;
  const n = Number(m[1].replace(",", "."));
  return Number.isFinite(n) ? Math.max(0.5, Math.min(600, n)) : null;
}
