/**
 * Lengths and sizes of plain files (not library clips, which carry their own)
 * for the Files+View columns: read from each file's header in Rust
 * (`media_facts`), only for rows that are on screen, in batches, once per
 * file version (path + size + modified time), and only while the window is
 * visible. Until a value is known its cell stays empty, never "0:00".
 */
import { useEffect, useReducer } from "react";
import { lastshot } from "../lib/bridge";
import { whenVisible } from "../lib/whenVisible";

export interface Facts {
  length: number | null;
  width: number | null;
  height: number | null;
  createdMs: number | null;
}

export interface FactKey {
  path: string;
  size?: number;
  modifiedMs?: number;
}

const MEDIA =
  /\.(mp4|m4v|mov|m4a|3gp|mkv|webm|mka|wav|flac|mp3|png|gif|bmp|webp|jpe?g|jfif)$/i;
const keyOf = (k: FactKey) =>
  `${k.path.toLowerCase()}|${k.size ?? ""}|${k.modifiedMs ?? ""}`;
const cache = new Map<string, Facts>();
const byPath = new Map<string, string>();
const wanted = new Map<string, FactKey>();
const subs = new Set<() => void>();
let timer = 0;
let busy = false;
const MAX_CACHE = 20000;

/** What is known about this file version (undefined: not read yet; nulls: nothing to read). */
export function factsOf(k: FactKey): Facts | undefined {
  return cache.get(keyOf(k));
}
/** The newest facts read for a path, whatever its version (for a list that has no size). */
export function factsOfPath(path: string): Facts | undefined {
  const k = byPath.get(path.toLowerCase());
  return k ? cache.get(k) : undefined;
}

function pump() {
  timer = 0;
  if (busy || !wanted.size) return;
  busy = true;
  whenVisible(() => {
    const batch = [...wanted.values()].slice(0, 120);
    for (const b of batch) wanted.delete(keyOf(b));
    lastshot
      .mediaFacts(batch.map((b) => b.path))
      .then((out) => {
        const got = new Map(out.map((f) => [f.path.toLowerCase(), f]));
        for (const b of batch) {
          const f = got.get(b.path.toLowerCase());
          // Not read in time (a slow share): left unknown, asked again when the rows change.
          if (!f) continue;
          const k = keyOf(b);
          cache.set(k, {
            length: f?.length ?? null,
            width: f?.width ?? null,
            height: f?.height ?? null,
            createdMs: f?.createdMs ?? null,
          });
          byPath.set(b.path.toLowerCase(), k);
        }
        if (cache.size > MAX_CACHE) {
          // Drop the oldest quarter (Map keeps insertion order).
          let n = MAX_CACHE / 4;
          for (const k of cache.keys()) {
            if (n-- <= 0) break;
            cache.delete(k);
          }
        }
        subs.forEach((f) => f());
      })
      .catch(() => undefined)
      .finally(() => {
        busy = false;
        if (wanted.size) timer = window.setTimeout(pump, 30);
      });
  });
}

/** Asks for facts of these files (media only; already known or asked ones are skipped). */
export function requestFacts(keys: FactKey[]): void {
  let added = false;
  for (const k of keys) {
    if (!MEDIA.test(k.path)) continue;
    const id = keyOf(k);
    if (cache.has(id) || wanted.has(id)) continue;
    wanted.set(id, k);
    added = true;
  }
  if (added && !timer) timer = window.setTimeout(pump, 40);
}

/** Re-renders when new facts arrive, after asking for the given rows (the ones on screen). */
export function useFacts(keys: FactKey[]): void {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    subs.add(bump);
    return () => void subs.delete(bump);
  }, []);
  const sig = keys.map(keyOf).join("\n");
  useEffect(() => {
    requestFacts(keys);
    // The rows are named by `sig`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);
}

/** Forget a file's facts (renamed, rewritten). */
export function forgetFacts(path: string): void {
  const k = byPath.get(path.toLowerCase());
  if (k) cache.delete(k);
  byPath.delete(path.toLowerCase());
}
