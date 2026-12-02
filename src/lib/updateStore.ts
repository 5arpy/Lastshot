/**
 * Updates, the live part: one store shared by the notice, What's new and
 * Settings (so all three always say the same thing), the quiet schedule,
 * and the calls into Rust. The rules live in updates.ts.
 *
 * Kept in localStorage (the WebView's own storage, portable mode included):
 * the last release list (so What's new works offline), when it was checked,
 * which versions were noticed or skipped.
 */
import { useSyncExternalStore } from "react";
import { lastshot, type UpdateInstallInfo } from "./bridge";
import { assetFor, compareVersions, followsBetas, parseReleases, whatToTell, type BetaPref, type Release } from "./updates";

export interface UpdateState {
  releases: Release[];
  checkedAt: number | null;
  checking: boolean;
  /** A manual check that failed, in words. Automatic checks never set it. */
  checkError: string | null;
  info: UpdateInstallInfo | null;
  progress: { version: string; received: number; total: number } | null;
  /** A verified download: waiting for Restart (or for Quit), or in Downloads (`manualPath`). */
  ready: { version: string; when: string; manualPath?: string } | null;
  /** A download or restart that went wrong, for that version. */
  error: { version: string; text: string } | null;
  /** version → when the notice was put away (Later), and how often it showed. */
  noticed: Record<string, { at: number; times: number }>;
  skipped: string[];
  /** What's new open on this target version ("" = the newest for you). */
  dialog: { target: string; current?: string; after?: boolean } | null;
}

const KEY = "lastshot.updates.v1";
const HOUR = 3600_000;
const DAY = 24 * HOUR;

function load(): Partial<UpdateState> {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const j = JSON.parse(raw) as Partial<UpdateState>;
    return { releases: Array.isArray(j.releases) ? j.releases : [], checkedAt: typeof j.checkedAt === "number" ? j.checkedAt : null, noticed: j.noticed ?? {}, skipped: Array.isArray(j.skipped) ? j.skipped : [] };
  } catch {
    return {};
  }
}

let state: UpdateState = {
  releases: [],
  checkedAt: null,
  checking: false,
  checkError: null,
  info: null,
  progress: null,
  ready: null,
  error: null,
  noticed: {},
  skipped: [],
  dialog: null,
  ...load(),
};
const listeners = new Set<() => void>();
// The browser preview (no app behind it) can be shown every state: screenshots and the design review.
if (typeof window !== "undefined" && !lastshot.isTauri()) (window as unknown as { __lastshotUpdates?: unknown }).__lastshotUpdates = { set: (p: Partial<UpdateState>) => setUpdates(p), get: () => state, parse: parseReleases, open: openWhatsNew };

function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify({ releases: state.releases, checkedAt: state.checkedAt, noticed: state.noticed, skipped: state.skipped }));
  } catch {
    /* storage full or off: it just checks again next time */
  }
}

export function setUpdates(patch: Partial<UpdateState>, persist = false) {
  state = { ...state, ...patch };
  if (persist) save();
  listeners.forEach((l) => l());
}
export const getUpdates = (): UpdateState => state;
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
export function useUpdates(): UpdateState {
  return useSyncExternalStore(subscribe, getUpdates, getUpdates);
}

// ----------------------------------------------------------------- start

let started = false;
/** Once per page: what Rust knows (kind, a waiting download, the last outcome), and the progress events. */
export async function initUpdates(): Promise<void> {
  if (started) return;
  started = true;
  await refreshInfo();
  void lastshot.onUpdateProgress((p) => setUpdates({ progress: p }));
}

export async function refreshInfo(): Promise<void> {
  const info = await lastshot.updateInstallInfo();
  if (!info) return;
  const ready = info.ready ? { version: info.ready.version, when: info.ready.when } : state.ready?.manualPath ? state.ready : null;
  setUpdates({ info, ready });
}

/** Asks GitHub (or the test feed). Manual checks say what went wrong; automatic ones stay silent. */
export async function checkNow(manual: boolean): Promise<void> {
  if (state.checking) return;
  setUpdates({ checking: true, checkError: manual ? null : state.checkError });
  try {
    const json = await lastshot.fetchReleases(state.info?.testFeed ?? undefined);
    const releases = parseReleases(json);
    setUpdates({ releases, checkedAt: Date.now(), checkError: null }, true);
  } catch (e) {
    if (manual) setUpdates({ checkError: e instanceof Error ? e.message : String(e) });
  } finally {
    setUpdates({ checking: false });
  }
}

/**
 * The quiet schedule: about 30 s after the window first exists, then every
 * 24 h while it runs (an hourly tick, so sleep and clock jumps are fine), at
 * most once an hour. Never while a game is in front or a recording runs: it
 * waits 10 minutes and looks again. Returns the stop function.
 */
export function scheduleChecks(enabled: () => boolean): () => void {
  let stopped = false;
  let timer: number | undefined;
  const run = async (first: boolean) => {
    if (stopped) return;
    const kind = state.info?.kind;
    const testOnly = !!state.info?.test && !state.info.testFeed;
    if (enabled() && kind !== "managed" && !testOnly) {
      const since = Date.now() - (state.checkedAt ?? 0);
      if (since >= (first ? HOUR : DAY)) {
        const why = await lastshot.updateQuietReason();
        if (why) {
          timer = window.setTimeout(() => void run(first), 10 * 60_000);
          return;
        }
        await checkNow(false);
      }
    }
    timer = window.setTimeout(() => void run(false), HOUR);
  };
  timer = window.setTimeout(() => void run(true), 30_000);
  return () => {
    stopped = true;
    window.clearTimeout(timer);
  };
}

// ------------------------------------------------------------- telling

/** What the notice and the dots say for this version and betas choice. */
export function newsFor(s: UpdateState, current: string, pref: BetaPref | undefined) {
  return whatToTell(s.releases, current, followsBetas(pref, current), s.skipped);
}

/** The card shows: a newer version not put away yet (a Recommended one comes back once after 3 days), or work in progress. */
export function noticeVisible(s: UpdateState, primary: Release | null, recommended: boolean, now = Date.now()): boolean {
  if (s.progress || s.ready || s.error) return true;
  if (!primary) return false;
  const n = s.noticed[primary.version];
  if (!n) return true;
  return recommended && n.times < 2 && now - n.at > 3 * DAY;
}

export function later(version: string) {
  const n = state.noticed[version];
  setUpdates({ noticed: { ...state.noticed, [version]: { at: Date.now(), times: (n?.times ?? 0) + 1 } }, error: null }, true);
}
export function skip(version: string) {
  if (!state.skipped.includes(version)) setUpdates({ skipped: [...state.skipped, version], error: null }, true);
}
export function unskip(version: string) {
  setUpdates({ skipped: state.skipped.filter((v) => v !== version) }, true);
}
/** What's new on `target` ("" = the newest for you), from `current` (default: the running version); `after` = just updated. */
export function openWhatsNew(target = "", current?: string, after = false) {
  setUpdates({ dialog: { target, current, after } });
}
export function closeWhatsNew() {
  setUpdates({ dialog: null });
}

// ------------------------------------------------------------- updating

/** Downloads and checks `r` for this copy. Without a fitting, checkable file: its GitHub page. */
export async function download(r: Release, current: string): Promise<void> {
  const info = state.info;
  const a = info ? assetFor(r, info.asset) : undefined;
  if (!info || !a) {
    void lastshot.openRelease(r.tag);
    return;
  }
  setUpdates({ progress: { version: r.version, received: 0, total: a.size }, error: null, ready: null });
  try {
    const res = await lastshot.updateDownload({ url: a.url, name: a.name, version: r.version, size: a.size, sha256: a.sha256, sumsUrl: r.sums?.url, older: compareVersions(r.version, current) < 0 });
    setUpdates({ ready: { version: r.version, when: "", manualPath: res.manual ? res.path : undefined } });
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e);
    if (text !== "cancelled") setUpdates({ error: { version: r.version, text } });
  } finally {
    setUpdates({ progress: null });
  }
}

export async function cancelDownload() {
  await lastshot.updateCancel();
}

/** Restart into the download now (the page asked about running work first). */
export async function restartNow(): Promise<void> {
  try {
    await lastshot.updateApply("now");
  } catch (e) {
    setUpdates({ error: { version: state.ready?.version ?? "", text: e instanceof Error ? e.message : String(e) } });
  }
}

/** Install when Lastshot quits (or take that back). */
export async function whenQuit(on: boolean): Promise<void> {
  await lastshot.updateApply(on ? "quit" : "");
  setUpdates({ ready: state.ready ? { ...state.ready, when: on ? "quit" : "" } : null });
}

export async function rollBack(): Promise<void> {
  try {
    await lastshot.updateRollback();
  } catch (e) {
    setUpdates({ error: { version: state.info?.kept?.version ?? "", text: e instanceof Error ? e.message : String(e) } });
  }
}

export function dismissError() {
  setUpdates({ error: null });
}

/** The newest release the user can switch to on the other track when it is older (a beta user going back to stable). */
export function olderStable(s: UpdateState, current: string): Release | null {
  const st = s.releases.find((r) => r.track === "stable");
  return st && compareVersions(st.version, current) < 0 ? st : null;
}

/** Restart asks first when a replay or a recording would be lost (App sets the question); `go` restarts. */
let restartAsker: (go: () => Promise<void>) => void = (go) => void go();
export function setRestartAsker(f: (go: () => Promise<void>) => void) {
  restartAsker = f;
}
export const askRestart = (go: () => Promise<void> = restartNow): void => restartAsker(go);
