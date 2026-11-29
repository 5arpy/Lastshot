/** The toast stack's rules, kept apart from the component so they can be tested. */
import { errText, explainError, looksRaw, type FixId } from "./errors";

/** At most this many are drawn at once; the rest wait their turn in the queue. */
export const MAX_TOASTS = 4;
/** Waiting plain toasts beyond this are dropped (they are still in the Notifications list). */
export const MAX_WAITING = 6;

interface Droppable {
  tone: string;
  action?: unknown;
  more?: unknown[];
}

const keeps = (t: Droppable) => !!t.action || !!t.more?.length;

/**
 * Four are drawn, the rest queue (oldest first) and appear as room frees up.
 * A toast with a button (Undo, Reopen, Try again...) is never dropped. Only
 * when more than `MAX_WAITING` toasts queue are plain ones dropped (info/ok
 * before errors, oldest first); every toast is in the Notifications list
 * anyway. The newest toast is never the one dropped.
 */
export function capToasts<T extends Droppable>(list: T[]): T[] {
  const out = [...list];
  while (out.length > MAX_TOASTS + MAX_WAITING) {
    const older = out.slice(0, -1);
    let i = older.findIndex((t) => !keeps(t) && t.tone !== "err");
    if (i < 0) i = older.findIndex((t) => !keeps(t));
    if (i < 0) break;
    out.splice(i, 1);
  }
  return out;
}

/** The toasts drawn now, and how many wait. */
export function visibleToasts<T>(list: T[]): { shown: T[]; waiting: number } {
  return { shown: list.slice(0, MAX_TOASTS), waiting: Math.max(0, list.length - MAX_TOASTS) };
}

/**
 * The same toast again (same tone, title, text and file, both without a
 * button) is one toast with a count and a fresh timer: "Copied x3", not
 * three cards. A toast with a button never merges (each Undo is its own).
 */
export function mergeToast<T extends { id: number; tone: string; title: string; body?: string; file?: string; count?: number; action?: unknown; more?: unknown[] }>(list: T[], t: T): T[] {
  const same = keeps(t) ? -1 : list.findIndex((x) => !keeps(x) && x.tone === t.tone && x.title === t.title && x.body === t.body && x.file === t.file);
  if (same < 0) return [...list, t];
  const out = [...list];
  out[same] = { ...out[same], count: (out[same].count ?? 1) + 1 };
  return out;
}

/**
 * A toast in the app's error words (EC1): a raw error in the body (a Rust
 * tag line, an `os error`, an HRESULT, Windows' own text) becomes the
 * sentence from `lib/errors.ts`, the raw text moves to `details` (Copy
 * details), and the kind's fixes come along. A user cancel is information,
 * not an error. Plain sentences pass through untouched ("Error: " dropped).
 */
export function toastWords<T extends { tone: string; title: string; body?: string; details?: string }>(t: T): T & { fixes: FixId[]; details?: string } {
  const title = errText(t.title);
  // A raw error used as the title (no body): the sentence is the title.
  if (!t.body && looksRaw(t.title)) {
    const ex = explainError(t.title);
    return { ...t, tone: ex.info ? "info" : t.tone, title: ex.text, details: join(t.details, ex.details), fixes: ex.fixes };
  }
  if (!looksRaw(t.body)) return { ...t, title, body: t.body === undefined ? undefined : errText(t.body), fixes: [] };
  const ex = explainError(t.body);
  return { ...t, tone: ex.info ? "info" : t.tone, title, body: ex.text, details: join(t.details, ex.details), fixes: ex.fixes };
}

const join = (a?: string, b?: string) => [a, b].filter(Boolean).join("\n") || undefined;

/**
 * How long a toast stays: an error with a button (Try again, Free up space)
 * until it is closed (null), so a user away from the screen still finds the
 * fix; other errors 10 s, ones with a button 7 s, the rest 4.2 s.
 */
export function toastMs(t: { tone?: string; action?: unknown }): number | null {
  return t.tone === "err" ? (t.action ? null : 10000) : t.action ? 7000 : 4200;
}
