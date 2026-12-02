/**
 * "Open this clip at 1:42": a note (or any page) asks, the viewer showing that
 * file seeks. The request waits for the viewer when it is still opening, and
 * is dropped after a few seconds so an old one never jumps a later visit.
 */
type Listener = (t: number) => void;

const norm = (p: string) => p.replace(/\//g, "\\").toLowerCase();
const waiting = new Map<string, { t: number; at: number }>();
const listeners = new Map<string, Set<Listener>>();
const TTL_MS = 8000;

export function requestSeek(path: string, seconds: number): void {
  const k = norm(path);
  const ls = listeners.get(k);
  if (ls && ls.size) {
    ls.forEach((f) => f(seconds));
    return;
  }
  waiting.set(k, { t: seconds, at: Date.now() });
}

/** A viewer of `path` is open: it takes a waiting request and hears later ones. Returns the remover. */
export function listenSeek(path: string, f: Listener): () => void {
  const k = norm(path);
  const w = waiting.get(k);
  if (w) {
    waiting.delete(k);
    if (Date.now() - w.at < TTL_MS) queueMicrotask(() => f(w.t));
  }
  let s = listeners.get(k);
  if (!s) listeners.set(k, (s = new Set()));
  s.add(f);
  return () => {
    s!.delete(f);
    if (!s!.size) listeners.delete(k);
  };
}
