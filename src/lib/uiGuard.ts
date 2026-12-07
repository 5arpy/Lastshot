/**
 * The page's half of the UI watchdog (src-tauri/src/ui_guard.rs).
 *
 * - A beat each second tells the app which tab shows and how big the page's
 *   memory is. When the page hangs the beats stop, and the app (which is not
 *   hung) ends the page and reloads it with that tab held.
 * - Held tabs never load on their own: they show a card (TabHeldCard) until
 *   the user asks. A hold is kept in ui-run.json, so it survives a crash,
 *   a kill and a restart.
 * - What the page can still see itself: a task that ran for seconds, the JS
 *   heap near its limit, the app asking it to unload (memory). Each holds the
 *   showing tab, which unloads it at once.
 */
import { useSyncExternalStore } from "react";
import { currentWindowLabel } from "./bridge";

export interface Held {
  tab: string;
  address: string;
  /** "hang" | "memory" | "crash" | "unclean" | "error" | "slow" */
  why: string;
  detail: string;
  /** Unix seconds. */
  at: number;
}
export interface GuardInfo {
  unclean: boolean;
  failedStarts: number;
  safeMode: boolean;
  held: Held[];
  incidents: string[];
  hangSecs: number;
  memCapMb: number;
}

/** A single task this long holds the showing tab. */
export const SLOW_TASK_MS = 4000;
/** Or this many tasks over SLOW_SOME_MS within SLOW_WINDOW_MS. */
export const SLOW_SOME = 3;
export const SLOW_SOME_MS = 1500;
export const SLOW_WINDOW_MS = 20_000;
/** The page's own heap past this share of its limit holds the showing tab. */
export const HEAP_SHARE = 0.75;

type TauriG = { core: { invoke: <T>(c: string, a?: Record<string, unknown>) => Promise<T> }; event: { listen: (e: string, h: (ev: { payload: unknown }) => void, o?: { target?: string }) => Promise<() => void> } };
const g = (): TauriG | undefined => (typeof window === "undefined" ? undefined : (window as unknown as { __TAURI__?: TauriG }).__TAURI__);
function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const t = g();
  return t ? t.core.invoke<T>(cmd, args) : Promise.reject(new Error("not in the app"));
}

let info: GuardInfo | null = null;
let held: Held[] = [];
let showing = { tab: "", address: "" };
const longTasks: { at: number; ms: number }[] = [];
let longest = 0;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

/** The tab this window shows now (App sets it on every change). */
export function setShowing(tab: string, address: string): void {
  showing = { tab, address };
}

/** The start's answer: was the last run clean, safe mode, the held tabs. Bounded: a broken command never blocks the start. */
export async function loadGuard(timeoutMs = 1500): Promise<GuardInfo | null> {
  if (!g()) return null;
  const got = await Promise.race([call<GuardInfo>("ui_guard_info").catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), timeoutMs))]);
  if (got) {
    info = got;
    held = got.held ?? [];
    emit();
  }
  return got;
}
export const guardInfo = (): GuardInfo | null => info;

export function useHeld(): Held[] {
  return useSyncExternalStore(
    (f) => (subs.add(f), () => subs.delete(f)),
    () => held,
  );
}

/** The hold on this tab, if it still shows the page it was held on. */
export function heldFor(list: Held[], tab: string, address: string): Held | undefined {
  return list.find((h) => h.tab === tab && (!h.address || h.address === address));
}

/** Holds a tab (it unloads at once and shows the card). */
export function hold(tab: string, address: string, why: string, detail: string): void {
  if (!tab) return;
  const h: Held = { tab, address, why, detail, at: Math.floor(Date.now() / 1000) };
  held = [...held.filter((x) => x.tab !== tab), h];
  emit();
  void call("ui_guard_hold", { tab, address, why, detail }).catch(() => undefined);
}

/** The user asked for the tab (Reload, Load) or closed it. */
export function release(tab: string): void {
  if (!held.some((x) => x.tab === tab)) return;
  held = held.filter((x) => x.tab !== tab);
  emit();
  void call("ui_guard_release", { tab }).catch(() => undefined);
}

/** Around something that blocks the page on purpose (a print dialog): no hang verdict meanwhile. */
export async function whileBlocking<T>(run: () => T): Promise<T> {
  await call("ui_guard_pause", { secs: 1800 }).catch(() => undefined);
  try {
    return run();
  } finally {
    void call("ui_guard_pause", { secs: 0 }).catch(() => undefined);
  }
}

type Mem = { usedJSHeapSize: number; jsHeapSizeLimit: number; totalJSHeapSize: number };
const mem = (): Mem | undefined => (performance as unknown as { memory?: Mem }).memory;

/** What the page saw, for Copy diagnostics. */
export function diagnostics(h: Held | undefined): string {
  const m = mem();
  return [
    "Lastshot tab diagnostics",
    `tab: ${h?.tab ?? showing.tab}`,
    `page: ${h?.address ?? showing.address}`,
    `why: ${h?.why ?? "-"}${h?.detail ? ` (${h.detail})` : ""}`,
    `held at: ${h ? new Date(h.at * 1000).toISOString() : "-"}`,
    `window: ${currentWindowLabel() ?? "main"}`,
    `memory now: ${m ? `${Math.round(m.usedJSHeapSize / 1048576)} MB of ${Math.round(m.jsHeapSizeLimit / 1048576)} MB` : "-"}`,
    `longest task this run: ${Math.round(longest)} ms`,
    `last run: ${info ? (info.unclean ? `ended unexpectedly (${info.failedStarts} failed start(s) in a row)` : "ended normally") : "-"}`,
    ...(info?.incidents?.length ? ["incidents:", ...info.incidents.map((l) => `  ${l}`)] : []),
    `time: ${new Date().toISOString()}`,
    `ua: ${navigator.userAgent}`,
  ].join("\n");
}

/** A long task: holds the showing tab when it is one of the slow ones. Exported for tests. */
export function noteLongTask(ms: number, now: number, sinceStart: number): boolean {
  longest = Math.max(longest, ms);
  longTasks.push({ at: now, ms });
  while (longTasks.length && now - longTasks[0].at > SLOW_WINDOW_MS) longTasks.shift();
  // The page's own start (the bundle, the first render) is not a tab's fault.
  if (sinceStart < 5000 || !showing.tab) return false;
  const some = longTasks.filter((t) => t.ms >= SLOW_SOME_MS).length;
  if (ms >= SLOW_TASK_MS || some >= SLOW_SOME) {
    longTasks.length = 0;
    hold(showing.tab, showing.address, "slow", ms >= SLOW_TASK_MS ? `one task held the window for ${(ms / 1000).toFixed(1)} s` : `${some} tasks over ${SLOW_SOME_MS / 1000} s in ${SLOW_WINDOW_MS / 1000} s`);
    return true;
  }
  return false;
}

let started = false;
/** Once per page, first thing (main.tsx): the beat, the long-task watch, the app's unload ask. */
export function startGuard(): void {
  if (started) return;
  started = true;
  const t0 = performance.now();
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) noteLongTask(e.duration, Date.now(), performance.now() - t0);
    }).observe({ type: "longtask", buffered: false });
  } catch {
    /* no long-task timing here */
  }
  const beat = () => {
    const m = mem();
    if (m && showing.tab && m.usedJSHeapSize > m.jsHeapSizeLimit * HEAP_SHARE) {
      hold(showing.tab, showing.address, "memory", `the window's memory reached ${Math.round(m.usedJSHeapSize / 1048576)} MB`);
    }
    if (g()) void call("ui_beat", { tab: showing.tab, address: showing.address, heap: m?.usedJSHeapSize ?? 0 }).catch(() => undefined);
  };
  beat();
  window.setInterval(beat, 1000);
  const t = g();
  if (t) {
    void t.event
      .listen(
        "ui-guard://unload",
        (ev) => {
          if (showing.tab) hold(showing.tab, showing.address, "memory", String(ev.payload ?? "memory"));
        },
        { target: currentWindowLabel() ?? "main" },
      )
      .catch(() => undefined);
  }
}

/** Tests only. */
export function _resetGuard(): void {
  held = [];
  info = null;
  longTasks.length = 0;
  longest = 0;
  showing = { tab: "", address: "" };
}
export const _held = (): Held[] => held;
