/**
 * The app's windows and tabs (see src-tauri/src/shell.rs): which tabs this
 * window holds, moving tabs between windows, and opening a tab wherever it
 * lives.
 */
import { useEffect, useState } from "react";
import { currentWindowLabel, isTauri } from "./bridge";

import { HOME, pageIcon, pageOf, pageTitle, type PageKind } from "./pages";

/** A tab's id (opaque: `t3`, or an old one like `clips`). A tab shows any page. */
export type TabId = string;

export interface ShellWin {
  label: string;
  tabs: TabId[];
  active: TabId;
}
/** A tab, like a browser tab: its address and where it was (back / forward). */
export interface Tab {
  address: string;
  history: string[];
  at: number;
}
export interface ShellLayout {
  windows: ShellWin[];
  pinned?: TabId[];
  tabs: Record<TabId, Tab>;
}

/** Where `open` puts a page. */
export type Where = "here" | "tab" | "background" | "window";

export const tabAddress = (id: TabId, layout?: ShellLayout): string => layout?.tabs?.[id]?.address ?? HOME;
/** The page a tab shows now. */
export const tabKind = (id: TabId, layout?: ShellLayout): PageKind => pageOf(tabAddress(id, layout)).kind;
/** The name shown on a tab. */
export const tabTitle = (id: TabId, layout?: ShellLayout): string => pageTitle(tabAddress(id, layout));
export const tabIcon = (id: TabId, layout?: ShellLayout): string => pageIcon(tabAddress(id, layout));
/** The tab of this window (else any window) that shows a page of `kind`. */
export function tabOfKind(layout: ShellLayout, kind: PageKind, label = myLabel()): TabId | null {
  const mine = layout.windows.find((w) => w.label === label)?.tabs ?? [];
  const all = [...mine, ...layout.windows.flatMap((w) => w.tabs)];
  return all.find((t) => tabKind(t, layout) === kind) ?? null;
}

export const EVT_SHELL = "lastshot://shell";
export const EVT_HINT = "lastshot://shell-hint";
export const MAIN = "main";

/** This window's label ("main" in a browser). */
export const myLabel = (): string => currentWindowLabel() ?? MAIN;
export const isMainWindow = (): boolean => myLabel() === MAIN;

type Listen = <T>(e: string, h: (ev: { payload: T }) => void, o?: { target?: string }) => Promise<() => void>;
const t = () => window.__TAURI__;
function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const g = t();
  if (!g) return Promise.reject(new Error("not in the app"));
  return g.core.invoke<T>(cmd, args);
}
/**
 * `mine`: only events sent to this window. (A plain listen also hears
 * events sent to other windows.)
 */
function listen<T>(e: string, h: (p: T) => void, mine = false): Promise<() => void> {
  const g = t();
  if (!g) return Promise.resolve(() => undefined);
  return (g.event.listen as Listen)<T>(e, (ev) => h(ev.payload), mine ? { target: myLabel() } : undefined);
}

/** The default layout (outside the app): Home. */
export const DEFAULT_LAYOUT: ShellLayout = { windows: [{ label: MAIN, tabs: ["t1"], active: "t1" }], pinned: [], tabs: { t1: { address: HOME, history: [HOME], at: 0 } } };

/**
 * The browser preview (no app behind it) starts on Home, or on the page in
 * `?page=lastshot://...` (screenshots of pages the preview cannot navigate to).
 */
function previewLayout(): ShellLayout {
  const page = typeof location !== "undefined" ? new URLSearchParams(location.search).get("page") : null;
  if (!page || !page.startsWith("lastshot://")) return DEFAULT_LAYOUT;
  return { ...DEFAULT_LAYOUT, tabs: { t1: { address: page, history: [page], at: 0 } } };
}

/** A request that waited for the user's answer (see `shell.moduleAsks`). */
export interface ModuleAskReq {
  module: string;
  address: string;
  at: Where;
  from?: TabId | null;
  after?: TabId | null;
}

export const shell = {
  layout: (): Promise<ShellLayout> => (isTauri() ? invoke<ShellLayout>("shell_layout") : Promise.resolve(previewLayout())),
  restore: (): Promise<ShellLayout> => invoke("shell_restore"),
  setActive: (tab: TabId): Promise<void> => (isTauri() ? invoke("shell_set_active", { tab }) : Promise.resolve()),
  reorder: (tabs: TabId[]): Promise<void> => invoke("shell_reorder", { tabs }),
  reportStrip: (rect: [number, number, number, number], tabs: [number, number][]): Promise<void> =>
    isTauri() ? invoke("shell_report_strip", { rect, tabs }) : Promise.resolve(),
  /** Returns the label of the window being dragged (this one, when it held only `tab`). */
  tearOut: (tab: TabId, grab: [number, number]): Promise<string> => invoke("shell_tear_out", { tab, grab, size: null }),
  dragTo: (label: string, grab: [number, number]): Promise<[string, number] | null> => invoke("shell_drag_to", { label, grab }),
  drop: (label: string, tab: TabId): Promise<string> => invoke("shell_drop", { label, tab }),
  /** `to`: a window label, or "new" for a window of its own. */
  moveTab: (tab: TabId, to: string, index?: number): Promise<string> => invoke("shell_move_tab", { tab, to, index: index ?? null }),
  /**
   * The one way to show a page (APP-MODEL 2.3): `here` in tab `from`, a new
   * tab after it (`after`: the opener chain), behind it, or a window. A page
   * that exists once (Settings, the Editor, a file) goes to the tab that has
   * it. Returns the tab that shows it.
   */
  /** `dup`: a file, folder or place already open gets another tab (the setting "open it again"). */
  open: (address: string, opts?: { at?: Where; from?: TabId | null; after?: TabId | null; dup?: boolean }): Promise<TabId> =>
    invoke("shell_open", { address, at: opts?.at ?? "tab", from: opts?.from ?? null, after: opts?.after ?? null, dup: opts?.dup ?? false }),
  /** Requests that waited for "Turn it on?" (the backend asks instead of going elsewhere). */
  moduleAsks: (): Promise<ModuleAskReq[]> => (isTauri() ? invoke<ModuleAskReq[]>("module_asks") : Promise.resolve([])),
  /** Loads a heavy module until Lastshot quits (`always`: also at every start). */
  moduleTurnOn: (module: string, always: boolean): Promise<void> => invoke("module_turn_on", { module, always }),
  /** Whether a heavy module is on; off asks the user (for sends that show nothing themselves). */
  moduleNeed: (module: string): Promise<boolean> => (isTauri() ? invoke<boolean>("module_need", { module }) : Promise.resolve(true)),
  onModuleAsk: (h: () => void) => listen<null>("module-ask", () => h()),
  /** The page in `tab` went somewhere (a folder, a section): a step in its history (`replace`: no step). */
  navigate: (tab: TabId, address: string, replace = false): Promise<void> => (isTauri() ? invoke("shell_navigate", { tab, address, replace }) : Promise.resolve()),
  /** Back (-1) / forward (1), or several steps. */
  go: (tab: TabId, delta: number): Promise<boolean> => invoke("shell_go", { tab, delta }),
  duplicate: (tab: TabId): Promise<TabId> => invoke("shell_duplicate", { tab }),
  /** Shows a tab wherever it is: the active tab of its window, which comes up. */
  show: (tab: TabId): Promise<void> => invoke("shell_show_tab", { tab }),
  /** Closes a tab (the last tab of a window closes the window: the main window follows its close setting, to the tray or quit, and shows Home when opened again). */
  closeTab: (tab: TabId): Promise<ShellLayout> => invoke("shell_close_tab", { tab }),
  /** Reopens the last closed tab (or the one at `index` of closedList); its id, or null when none is left. */
  reopenClosed: (index?: number): Promise<string | null> => invoke("shell_reopen_closed", { index: index ?? null }),
  /** The addresses of the recently closed tabs, newest first. */
  closedList: (): Promise<string[]> => invoke("shell_closed_list"),
  pin: (tab: TabId, on: boolean): Promise<void> => invoke("shell_pin_tab", { tab, on }),
  /** Every Lastshot window onto the screen under the mouse ("Bring all windows here"). */
  gather: (): Promise<void> => invoke("shell_gather"),
  onLayout: (h: (l: ShellLayout) => void) => listen<ShellLayout>(EVT_SHELL, h),
  onHint: (h: (index: number | null) => void) => listen<number | null>(EVT_HINT, h, true),
  closeWindow: async (): Promise<void> => {
    const w = (t()?.window?.getCurrentWindow() as unknown as { close?: () => Promise<void> }) ?? null;
    await w?.close?.();
  },
};

/** Opens a page from any window or overlay (the hub, frames, the snip). */
export function openPage(address: string, at: Where = "tab"): Promise<TabId | void> {
  return shell.open(address, { at }).catch((e) => {
    console.warn("[shell] open", address, e);
    reportOpenFail(address, e);
  });
}

/** "Go to Home" from a button (the hub, a menu): the Home tab that is already open comes up; a new one only when none is. (A new-tab gesture still makes a new Home: Home is one per ask in the shell.) */
export async function openHome(): Promise<TabId | void> {
  try {
    const l = await shell.layout();
    const id = Object.keys(l.tabs).find((k) => /^lastshot:\/\/home\/?$/i.test(l.tabs[k].address.trim()));
    if (id) {
      await shell.show(id);
      return id;
    }
  } catch {
    /* no layout: open one */
  }
  return openPage(HOME_ADDRESS);
}
const HOME_ADDRESS = "lastshot://home";

export const EVT_OPEN_FAILED = "lastshot://open-failed";
let openFailHandler: ((address: string, reason: string) => void) | null = null;
/** The window that shows toasts (App) registers here; overlays without a toast stack send the failure to the main window. */
export function setOpenFailHandler(h: typeof openFailHandler): void {
  openFailHandler = h;
}
export function onOpenFailed(h: (address: string, reason: string) => void): Promise<() => void> {
  return listen<{ address: string; reason: string }>(EVT_OPEN_FAILED, (p) => h(p.address, p.reason), true);
}
function reportOpenFail(address: string, e: unknown): void {
  const reason = String(e instanceof Error ? e.message : e).replace(/^Error: /, "");
  if (openFailHandler) return openFailHandler(address, reason);
  void t()?.event.emitTo(MAIN, EVT_OPEN_FAILED, { address, reason })?.catch(() => undefined);
}

/** Index of the tab `step` away from `active`, wrapping. */
export function cycleTab(tabs: TabId[], active: TabId, step: number): TabId {
  if (!tabs.length) return active;
  const i = Math.max(0, tabs.indexOf(active));
  return tabs[(((i + step) % tabs.length) + tabs.length) % tabs.length];
}

/** Insert index for a point over tabs given as [left, right]. */
export function insertIndex(tabs: [number, number][], x: number): number {
  return tabs.filter(([l, r]) => (l + r) / 2 < x).length;
}

/** The layout, kept current. */
export function useShellLayout(): ShellLayout {
  const [layout, setLayout] = useState<ShellLayout>(DEFAULT_LAYOUT);
  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    void shell.layout().then((l) => alive && setLayout(l)).catch(() => undefined);
    void shell.onLayout((l) => setLayout(l)).then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, []);
  return layout;
}

/** This window's entry in a layout (a fresh window may not be in it yet). */
export function myWindow(layout: ShellLayout, label = myLabel()): ShellWin | null {
  return layout.windows.find((w) => w.label === label) ?? null;
}
