/**
 * The export queue: asking for an export while one runs puts it in line instead
 * of refusing. The line is plain data (a snapshot of the edit and its settings,
 * taken when you asked, so editing on never changes what was ordered); the
 * editor starts the next one when the running one ends. Pausing holds the next
 * one back (the running export is not interrupted: a render cannot be frozen
 * safely), and clearing drops the waiting ones. Each export that finishes is
 * its own file in Clips, so cancelling or clearing never loses finished ones.
 */
export interface QueueItem<T> {
  id: number;
  /** "Making it 10 MB or less", "Exporting"... */
  label: string;
  /** What it is of (the edit's name). */
  detail: string;
  /** The ordered work: the edit snapshot, settings and the chosen file. */
  work: T;
}

export interface Queue<T> {
  items: readonly QueueItem<T>[];
  paused: boolean;
  seq: number;
}

export const emptyQueue = <T,>(): Queue<T> => ({ items: [], paused: false, seq: 0 });

export function enqueue<T>(q: Queue<T>, label: string, detail: string, work: T): { q: Queue<T>; item: QueueItem<T> } {
  const item: QueueItem<T> = { id: q.seq + 1, label, detail, work };
  return { q: { ...q, items: [...q.items, item], seq: item.id }, item };
}

/** The next to start (null while paused or empty) and what is left. Starting one never skips the order. */
export function takeNext<T>(q: Queue<T>): { next: QueueItem<T> | null; q: Queue<T> } {
  if (q.paused || !q.items.length) return { next: null, q };
  return { next: q.items[0], q: { ...q, items: q.items.slice(1) } };
}

export const removeItem = <T,>(q: Queue<T>, id: number): Queue<T> => ({ ...q, items: q.items.filter((i) => i.id !== id) });
export const clearQueue = <T,>(q: Queue<T>): Queue<T> => ({ ...q, items: [] });
export const setPaused = <T,>(q: Queue<T>, paused: boolean): Queue<T> => ({ ...q, paused });

/** "2 waiting", "2 waiting (paused)", "" when none. */
export function queueText(q: Queue<unknown>): string {
  if (!q.items.length) return q.paused ? "Queue paused" : "";
  return `${q.items.length} waiting${q.paused ? " (paused)" : ""}`;
}

const KEY = "lastshot.editor.exportQueue";
/** Too big to keep (a huge edit snapshot): the queue then lives only in this run. */
const MAX_SAVED_CHARS = 3_000_000;

/** The line is kept between runs: what was waiting when Lastshot closed comes back, held (paused), with a question to resume. */
export function saveQueue<T>(q: Queue<T>, storage: Pick<Storage, "setItem" | "removeItem"> = localStorage): void {
  try {
    if (!q.items.length) return storage.removeItem(KEY);
    const text = JSON.stringify({ items: q.items, seq: q.seq });
    // Too big: drop the older snapshot too, or a restart would bring back exports that already ran.
    if (text.length <= MAX_SAVED_CHARS) storage.setItem(KEY, text);
    else storage.removeItem(KEY);
  } catch {
    // Full or blocked storage: the old snapshot is stale now, so take it away if we still can.
    try { storage.removeItem(KEY); } catch { /* no storage: the queue lives in this run only */ }
  }
}

export function loadQueue<T>(storage: Pick<Storage, "getItem"> = localStorage): Queue<T> {
  try {
    const o = JSON.parse(storage.getItem(KEY) ?? "null") as { items?: QueueItem<T>[]; seq?: number } | null;
    const items = Array.isArray(o?.items) ? o!.items.filter((i) => i && typeof i.id === "number" && i.work) : [];
    return { items, paused: items.length > 0, seq: Math.max(Number(o?.seq) || 0, ...items.map((i) => i.id), 0) };
  } catch {
    return emptyQueue<T>();
  }
}
