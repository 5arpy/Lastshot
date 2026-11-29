/**
 * Everything Lastshot told you (SHL5): the last 50 notices, kept for the
 * session. Every toast is recorded here when it is pushed, so one that timed
 * out, was queued too long or was dropped is still in the list. A notice that
 * repeats right after itself collapses ("Copied x3"). The bell in the title
 * bar reads this store; its badge counts the errors you have not seen yet.
 */
import { useSyncExternalStore } from "react";

export type NoticeTone = "ok" | "warn" | "err" | "info";

export interface Notice {
  id: number;
  /** When it last happened (ms). */
  at: number;
  tone: NoticeTone;
  title: string;
  body?: string;
  /** Windows' or the engine's own text, for Copy details. */
  details?: string;
  /** The file it is about: gives "Show in folder" and "Open". */
  file?: string;
  count: number;
  read: boolean;
}

export const MAX_NOTICES = 50;
/** The same notice again within this time is one entry with a count. */
export const REPEAT_MS = 60_000;

export type NoticeInput = Pick<Notice, "tone" | "title" | "body" | "details" | "file"> & { at?: number };

/** Pure: the list after `n` happened (newest first, collapsed, capped). */
export function addNotice(list: Notice[], n: NoticeInput, id: number): Notice[] {
  const at = n.at ?? Date.now();
  const top = list[0];
  if (top && top.tone === n.tone && top.title === n.title && top.body === n.body && top.file === n.file && at - top.at < REPEAT_MS) {
    return [{ ...top, at, count: top.count + 1, read: false }, ...list.slice(1)];
  }
  return [{ id, at, tone: n.tone, title: n.title, body: n.body, details: n.details, file: n.file, count: 1, read: false }, ...list].slice(0, MAX_NOTICES);
}

/** Errors the user has not looked at yet (the bell's badge). */
export const unreadErrors = (list: Notice[]): number => list.reduce((a, n) => a + (n.tone === "err" && !n.read ? n.count : 0), 0);

/** "Copied x3" for a repeated title. */
export const withCount = (title: string, count?: number): string => (count && count > 1 ? `${title} ×${count}` : title);

/** The text Copy details gives for a notice in the list. */
export function noticeText(n: Notice): string {
  return [withCount(n.title, n.count), n.body, n.file && n.details?.includes(n.file) ? undefined : n.file && `Path: ${n.file}`, n.details].filter(Boolean).join("\n");
}

let log: Notice[] = [];
let next = 0;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

export function recordNotice(n: NoticeInput): void {
  log = addNotice(log, n, ++next);
  emit();
}
export function markNoticesRead(): void {
  if (!log.some((n) => !n.read)) return;
  log = log.map((n) => (n.read ? n : { ...n, read: true }));
  emit();
}
export function clearNotices(): void {
  if (!log.length) return;
  log = [];
  emit();
}
export function getNotices(): Notice[] {
  return log;
}
export function useNotices(): Notice[] {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => log,
  );
}
