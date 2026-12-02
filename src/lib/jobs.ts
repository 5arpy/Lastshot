/**
 * App-wide jobs: long work (shrink, export, copy, repair, OCR…) that lives
 * outside any view, so switching, unloading or closing a tab never cancels
 * it, and one indicator in every window's title bar shows them all.
 *
 * - A job runs in the window that started it (its promise is there); every
 *   window hears every window's jobs (one event per change, throttled) and
 *   can ask the owner to cancel one.
 * - Finished jobs stay listed for a while (Done / Failed / Cancelled) so a
 *   result that landed while you were elsewhere is still there to see.
 * - `busyTabs()` tells the tab strip which tabs hold running work: those
 *   never unload, and closing one asks first.
 */
import { useEffect, useState } from "react";
import { isTauri } from "./bridge";
import { etaSeconds, etaUpdate, type Eta } from "./eta";
import type { ShrinkProgress } from "./types";
import { errSentence } from "./errors";
import { workSentences } from "./quitWork";

export type JobState = "queued" | "run" | "done" | "fail" | "cancelled";

export interface Job {
  id: string;
  /** "Shrinking to 10 MB", "Exporting", "Copying"… */
  label: string;
  /** What it works on: a file name, a project. */
  detail?: string;
  /** The library clip it is made from: its card shows this job's progress bar. */
  source?: string;
  /** 0..1, or null while it can't tell. */
  progress: number | null;
  state: JobState;
  started: number;
  finished?: number;
  /** One line about the result or the error. */
  result?: string;
  /** The window that runs it. */
  window: string;
  /** The tab it belongs to (for "Show" and to keep that tab loaded). */
  tab?: string;
  cancellable: boolean;
  /** Time-left state (see lib/eta.ts); it rides along to every window. */
  eta?: Eta | null;
  /** Encode pass, when the work is done in several (2 = a retry to fit a size). */
  pass?: number;
}

export interface JobCtl {
  id: string;
  progress: (p: number | null) => void;
  /** Which pass of the work this is (1 = first); the bar and the estimate start over on a new one. */
  pass: (n: number) => void;
  detail: (d: string) => void;
  /** Set when the user asked to cancel (the work should stop soon). */
  readonly cancelled: boolean;
}

export class JobCancelled extends Error {
  constructor() {
    super("Cancelled");
  }
}

const EVT_JOBS = "lastshot://jobs";
const EVT_CANCEL = "lastshot://job-cancel";
const EVT_HELLO = "lastshot://jobs-hello";
/** How long a finished job stays in the list. */
const KEEP_MS = 5 * 60_000;
const MAX_DONE = 12;

const me = (): string => {
  try {
    return window.__TAURI__?.window?.getCurrentWindow().label ?? "main";
  } catch {
    return "main";
  }
};

const local = new Map<string, Job>();
const cancels = new Map<string, () => void>();
const cancelFlags = new Set<string>();
/** Jobs of the other windows, by window label. */
const remote = new Map<string, Job[]>();
const subs = new Set<() => void>();
let seq = 0;
let snapshot: Job[] = [];

function rebuild() {
  const now = Date.now();
  for (const [id, j] of local) if (j.state !== "run" && j.finished && now - j.finished > KEEP_MS) local.delete(id);
  const all = [...local.values(), ...[...remote.values()].flat()];
  const running = all.filter((j) => j.state === "run").sort((a, b) => a.started - b.started);
  const queued = all.filter((j) => j.state === "queued").sort((a, b) => a.started - b.started);
  const done = all
    .filter((j) => j.state !== "run" && j.state !== "queued" && (!j.finished || now - j.finished <= KEEP_MS))
    .sort((a, b) => (b.finished ?? 0) - (a.finished ?? 0))
    .slice(0, MAX_DONE);
  snapshot = [...running, ...queued, ...done];
  subs.forEach((f) => f());
}

let sendTimer: number | null = null;
let lastSend = 0;
/** What this window last told Rust it has running (a quit asks when any window has work). */
let reported: string | null = null;
/** Other unsaved work this window holds (the Editor's failed project-file write), by key. */
const unsaved = new Map<string, string>();
function reportWork() {
  if (!isTauri()) return;
  const sentences = [...workSentences([...local.values()]), ...unsaved.values()];
  const key = sentences.join("|");
  if (key === reported) return;
  reported = key;
  void window.__TAURI__?.core?.invoke("set_window_work", { reasons: sentences })?.catch?.(() => undefined);
}

/** Says that this window holds work a quit would lose (null: it does not any more). */
export function reportUnsaved(key: string, sentence: string | null) {
  if (sentence) unsaved.set(key, sentence);
  else unsaved.delete(key);
  reportWork();
}

function broadcast() {
  rebuild();
  if (!isTauri()) return;
  reportWork();
  const send = () => {
    sendTimer = null;
    lastSend = Date.now();
    const ev = window.__TAURI__?.event;
    void ev?.emit?.(EVT_JOBS, { window: me(), jobs: [...local.values()] })?.catch(() => undefined);
  };
  if (sendTimer !== null) return;
  const wait = Math.max(0, 250 - (Date.now() - lastSend));
  sendTimer = window.setTimeout(send, wait);
}

let wired = false;
function wire() {
  if (wired || !isTauri()) return;
  wired = true;
  reportWork(); // a page that reloaded tells Rust it holds nothing (the old entry would keep Quit asking)
  const ev = window.__TAURI__!.event;
  void ev.listen<{ window: string; jobs: Job[] }>(EVT_JOBS, ({ payload }) => {
    if (!payload || payload.window === me()) return;
    remote.set(payload.window, payload.jobs ?? []);
    rebuild();
  });
  void ev.listen<{ id: string }>(EVT_CANCEL, ({ payload }) => {
    if (payload?.id && local.has(payload.id)) cancelJob(payload.id);
  });
  void ev.listen<{ window: string }>(EVT_HELLO, ({ payload }) => {
    if (payload?.window !== me() && local.size) broadcast();
  });
  void ev.emit?.(EVT_HELLO, { window: me() })?.catch(() => undefined);
  // A window that closed takes its jobs with it.
  window.setInterval(rebuild, 30_000);
}

/** Forget the jobs of a window that is gone. */
export function dropWindowJobs(label: string) {
  if (remote.delete(label)) rebuild();
}

/**
 * Runs `work` as a job. `cancel` (optional) is how to stop it: the job then
 * ends as Cancelled, whatever `work` returns or throws afterwards.
 */
export async function runJob<T>(
  opts: { label: string; detail?: string; tab?: string; source?: string; cancel?: () => unknown },
  work: (ctl: JobCtl) => Promise<T>,
): Promise<T> {
  wire();
  const id = `${me()}:${Date.now().toString(36)}:${++seq}`;
  const job: Job = {
    id,
    label: opts.label,
    detail: opts.detail,
    source: opts.source,
    progress: null,
    state: "run",
    started: Date.now(),
    window: me(),
    tab: opts.tab,
    cancellable: !!opts.cancel,
  };
  local.set(id, job);
  if (opts.cancel) cancels.set(id, () => void opts.cancel!());
  broadcast();
  const set = (patch: Partial<Job>) => {
    const j = local.get(id);
    if (!j) return;
    local.set(id, { ...j, ...patch });
    broadcast();
  };
  let lastP = -1;
  const ctl: JobCtl = {
    id,
    progress: (p) => {
      // Small steps are not worth a message to every window.
      if (p !== null && Math.abs(p - lastP) < 0.01 && p < 1) return;
      lastP = p ?? -1;
      const q = p === null ? null : Math.max(0, Math.min(1, p));
      set({ progress: q, eta: q === null ? null : etaUpdate(local.get(id)?.eta ?? null, q, Date.now()) });
    },
    pass: (n) => {
      if ((local.get(id)?.pass ?? 1) === n) return;
      lastP = -1;
      set({ pass: n, eta: null });
    },
    detail: (d) => set({ detail: d }),
    get cancelled() {
      return cancelFlags.has(id);
    },
  };
  try {
    const out = await work(ctl);
    if (cancelFlags.has(id)) throw new JobCancelled();
    set({ state: "done", progress: 1, finished: Date.now() });
    return out;
  } catch (e) {
    const was = cancelFlags.has(id) || e instanceof JobCancelled;
    set({ state: was ? "cancelled" : "fail", finished: Date.now(), result: was ? undefined : errSentence(e) });
    throw was ? new JobCancelled() : e;
  } finally {
    cancels.delete(id);
    cancelFlags.delete(id);
  }
}

/**
 * An export that is waiting its turn (the editor's queue): listed as Queued with a Cancel, until
 * the work really starts (`remove()`, then `runJob` takes its place) or the user cancels it
 * (`cancel` takes it out of the queue and removes this entry).
 */
export function queuedJob(opts: { label: string; detail?: string; tab?: string; source?: string; cancel: () => void }): { id: string; remove: () => void } {
  wire();
  const id = `${me()}:${Date.now().toString(36)}:${++seq}`;
  local.set(id, { id, label: opts.label, detail: opts.detail, source: opts.source, progress: null, state: "queued", started: Date.now(), window: me(), tab: opts.tab, cancellable: true });
  cancels.set(id, opts.cancel);
  broadcast();
  return {
    id,
    remove: () => {
      local.delete(id);
      cancels.delete(id);
      broadcast();
    },
  };
}

/** Sets a finished job's one-line result ("Copied · 9.6 MB"). */
export function setJobResult(id: string, result: string) {
  const j = local.get(id);
  if (j) {
    local.set(id, { ...j, result });
    broadcast();
  }
}

/** Asks the job to stop (in whichever window runs it). */
export function cancelJob(id: string) {
  if (local.has(id)) {
    const st = local.get(id)!.state;
    if (st === "queued") return void cancels.get(id)?.();
    if (st !== "run") return;
    cancelFlags.add(id);
    cancels.get(id)?.();
    return;
  }
  void window.__TAURI__?.event.emit?.(EVT_CANCEL, { id })?.catch(() => undefined);
}

/** Removes finished jobs from the list (all windows' lists in this window). */
export function clearFinished() {
  for (const [id, j] of local) if (j.state !== "run" && j.state !== "queued") local.delete(id);
  for (const [w, list] of remote) remote.set(w, list.filter((j) => j.state === "run" || j.state === "queued"));
  broadcast();
}

export function jobsNow(): Job[] {
  return snapshot;
}

/** Tabs of this window with running work. */
export function busyTabs(): Set<string> {
  const s = new Set<string>();
  for (const j of local.values()) if ((j.state === "run" || j.state === "queued") && j.tab) s.add(j.tab);
  return s;
}

export function useJobs(): Job[] {
  const [, force] = useState(0);
  useEffect(() => {
    wire();
    const f = () => force((n) => n + 1);
    subs.add(f);
    return () => {
      subs.delete(f);
    };
  }, []);
  return snapshot;
}

/** Seconds left: after a warm-up, from a smoothed rate (null while it can't tell). */
export function secondsLeft(j: Job, now = Date.now()): number | null {
  if (j.state !== "run" || j.progress === null) return null;
  return etaSeconds(j.eta ?? null, now);
}

/** Hands a shrink or export progress event to its job (the pass first, so a restart is seen as one). */
export function shrinkEvent(j: JobCtl, e: ShrinkProgress) {
  j.pass(e.pass ?? 1);
  j.progress(e.progress);
}

/** For tests. */
export function _resetJobs() {
  local.clear();
  remote.clear();
  cancels.clear();
  cancelFlags.clear();
  snapshot = [];
}
