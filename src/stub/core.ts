/**
 * Dev-only backend stub (progress/cards/tools-driver-surfaces.md): the registry every piece adds its commands to.
 * LS_STUB_MARKER: this string must never appear in a production build (the guard greps `dist` for it).
 * A command nobody answers is rejected and listed in `window.__stubMisses`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Args = any;
export type Handler = (args: Args) => unknown | Promise<unknown>;

export const handlers = new Map<string, Handler>();
export const misses = new Set<string>();
const listeners = new Map<string, Set<(e: { payload: unknown }) => void>>();

export function on(table: Record<string, Handler>): void {
  for (const [k, v] of Object.entries(table)) handlers.set(k, v);
}

export function emit(event: string, payload: unknown = null): void {
  listeners.get(event)?.forEach((h) => {
    try {
      h({ payload });
    } catch (e) {
      console.warn("[stub] listener", event, e);
    }
  });
}

export function listen(event: string, h: (e: { payload: unknown }) => void): Promise<() => void> {
  const set = listeners.get(event) ?? new Set();
  set.add(h);
  listeners.set(event, set);
  return Promise.resolve(() => void set.delete(h));
}

export async function invoke(cmd: string, args?: Args): Promise<unknown> {
  const h = handlers.get(cmd);
  if (!h) {
    misses.add(cmd);
    return Promise.reject(new Error(`stub: no answer for "${cmd}"`));
  }
  return h(args ?? {});
}

/** Every kept store re-reads its sessionStorage key (see restoreKept). */
const rereads: (() => void)[] = [];
/**
 * A guard that put the session's storage back (guards.mjs: G-keys' live clicks change settings, then their storage is restored)
 * calls window.__stubRestore(): every kept store reads its key again and the settings event tells the app, so the page shows
 * what it showed before the check (2026-12-03: a live click left Interface size at 125 % for every later page of a journey).
 */
export function restoreKept(): void {
  rereads.forEach((r) => r());
  const s = handlers.get("get_settings");
  if (s) emit("lastshot://settings", s({}));
}
(window as unknown as { __stubRestore?: () => void }).__stubRestore = restoreKept;

/** Session-long state: survives `reload` (sessionStorage of the driver's own profile), never the user's. */
export function keep<T>(key: string, make: () => T): { get: () => T; set: (v: T) => void } {
  const k = "ls-stub:" + key;
  let v: T;
  const read = () => {
    try {
      const raw = sessionStorage.getItem(k);
      v = raw ? (JSON.parse(raw) as T) : make();
    } catch {
      v = make();
    }
  };
  read();
  rereads.push(read);
  return {
    get: () => v,
    set: (n) => {
      v = n;
      try {
        sessionStorage.setItem(k, JSON.stringify(n));
      } catch {
        /* full: the value stays in memory */
      }
    },
  };
}
