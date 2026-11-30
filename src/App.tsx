import { lazy, Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import HomeDashboard from "./components/HomeDashboard";
const EditorView = lazy(() => import("./editor/EditorView"));
import { hasEditorRequests, onEditorRequest, postToEditor, takeEditorRequests } from "./editor/inbox";
const StudioPanel = lazy(() => import("./components/StudioPanel"));
import { matchesFolder } from "./components/FolderSidebar";
const ClipsExplorer = lazy(() => import("./components/ClipsExplorer"));
const SideBrowser = lazy(() => import("./components/SideBrowser"));
const FramesPanel = lazy(() => import("./popout/FramesPanel"));
import { PICTURE_FILE, frames as popFrames, isPictureType, popOutClip, popOutMany, popOutPicture, popOutPicturePath } from "./popout/frames";

/** Many dropped pictures would open that many windows: ask first. */
const askManyFrames = (n: number) => confirmAsk({ title: `Pin ${n} pictures to screen?`, body: "Each stays on top of other apps.", confirmLabel: `Pin ${n} pictures` });
import type { Loc as ExplorerLoc } from "./lib/explorer";
import { samePath as pathSame } from "./lib/explorer";
import PipelinePanel from "./components/PipelinePanel";
import ToastCard, { type Toast, type ToastTone } from "./components/ToastCard";
import { capToasts, mergeToast, toastWords, visibleToasts } from "./lib/toasts";
import { recordNotice } from "./lib/notices";
import { replayPill, replayStatus, replayWhy } from "./lib/replayState";
import NotificationsButton from "./components/NotificationsButton";
import { layerCount } from "./lib/focusTrap";
import { errSentence, errText, type ErrContext } from "./lib/errors";
import { errorToast, TOAST_EVENT } from "./lib/errorFixes";
import { UI_SCALE_STEPS } from "./lib/uiScale";
import { Banner, CloseX } from "./components/Popup";
import { escOwner } from "./lib/focusTrap";
import ChoiceDialog, { type ChoiceOption } from "./components/ChoiceDialog";
import { patchRestartsEngine, quitQuestion } from "./lib/replayAsk";
import ProfilesPanel from "./components/ProfilesPanel";
const SettingsPanel = lazy(() => import("./components/SettingsPanel"));
import TitleBar from "./components/TitleBar";
import TabToolbar, { type AddressSuggestion } from "./components/TabToolbar";
import { around as histAround, type TabHistory } from "./lib/tabHistory";
import { open } from "@tauri-apps/plugin-dialog";
import { lowSpace, lowSpaceText } from "./lib/diskWarn";
import { DEFAULT_SETTINGS, lastshot } from "./lib/bridge";
import { guard as audioGuard, type AutoChange } from "./lib/devices";
import { problemKey } from "./lib/clipSound";
import { formatBytes, formatDuration, formatRelativeTime } from "./lib/format";
import { overLimitNote, totalSizeNote } from "./lib/copyNote";
import EtaText from "./components/EtaText";
import { loadGalleryState, saveGalleryState, type SortKey } from "./lib/galleryState";
import { EMPTY_SELECTION, selectionCount, selectionReducer } from "./lib/selection";
import { playSaveSound } from "./lib/sound";
import { isIntegratedAdapter } from "./lib/gpu";
import { getCachedThumbnail } from "./lib/thumbCache";
import { thumbFor } from "./lib/thumbQueue";
import { keyOf, library, useLibrary } from "./lib/libraryStore";
import SavingBadge from "./components/SavingBadge";
import type { CaptureSource,
  AppSettings,
  BarState,
  CaptureProfile,
  ClipMetadata,
  ClipSavedPayload,
  CropRect,
  DiskInfo,
  EngineStats,
  ExportSegment,
  ForegroundGame,
  MonitorInfo,
  PowerState,
  ProfileMapEntry,
  UpdateProgress,
} from "./lib/types";
import { cn } from "./utils/cn";
const AudioPanel = lazy(() => import("./components/AudioPanel"));
import TabStrip from "./components/TabStrip";
import ShortcutsOverlay from "./components/ShortcutsOverlay";
import PopMenu from "./components/PopMenu";
import { cycleTab, MAIN, myLabel, onOpenFailed, setOpenFailHandler, myWindow, shell, tabAddress, tabIcon, tabKind, tabTitle, useShellLayout, type ModuleAskReq, type TabId, type Where } from "./lib/shell";
import { MODULE_SETTINGS, moduleSettingsTitle } from "./lib/moduleSettings";
import { explorerAddress, explorerPlace, HOME, PAGES, pageOf, pageTitle, readAddress, type PageKind } from "./lib/pages";
import HomeLauncher from "./components/HomeLauncher";
import ModulePicker from "./components/ModulePicker";
import { ACTIONS, withKey } from "./lib/actions";
import { addedModules, moduleInfo, type ModuleId } from "./lib/modules";
import ModuleAsk from "./components/ModuleAsk";
import { VIEWABLE } from "./viewer/viewable";
import { dropFailText, fs as files, readDrop } from "./lib/files";
import { draggedOut } from "./lib/dragOut";
import { offerQueue } from "./viewer/handoff";
import { dropSlot, MANY_TABS, planDrop, rejectedMessage, tabRects, type DropPlan } from "./lib/tabDrop";
const ClipViewer = lazy(() => import("./viewer/ClipViewer"));
import JobsButton from "./components/JobsButton";
import { busyTabs, JobCancelled, runJob, setJobResult, shrinkEvent, useJobs } from "./lib/jobs";
import { TabActiveContext } from "./lib/tabActive";
import { useShortcuts } from "./lib/useShortcuts";
import DeleteAskHost from "./components/DeleteAskHost";
import ConfirmHost from "./components/ConfirmHost";
import { confirmAsk } from "./lib/confirm";
import { modulePrefs } from "./fileview/prefs";
import { returnToFile } from "./fileview/returnTo";
import type { SideBrowserArgs } from "./viewer/ClipViewer";
import { ak, APP_SCOPE } from "./lib/appKeys";
import { keyHint, setShortcutOverrides, withKeys } from "./lib/shortcuts";

/** UI sizes Ctrl+Shift+= / Ctrl+Shift+- step through. */
const UI_SCALES = UI_SCALE_STEPS;
import { screenshotsDir, setStreamerMode, shownPath } from "./lib/pathDisplay";

const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "2.0.0-dev";
const APP_COMMIT = typeof __APP_COMMIT__ === "string" ? __APP_COMMIT__ : "";
/** About: the stamped version (2.0.0-dev.N+commit) already names the commit; a plain one gets it added. */
const APP_VERSION_LABEL = APP_VERSION.includes("+") || !APP_COMMIT ? APP_VERSION : `${APP_VERSION} · build ${APP_COMMIT}`;

/** Gallery pagination: how many clips each LOAD MORE page reveals. The grid is
 * virtualised on top of this, so even the full library stays DOM-light; the
 * page size just bounds the initial render and scroll extent for thousands of
 * clips. */
const GALLERY_PAGE_SIZE = 60;

const IDLE_STATS: EngineStats = {
  state: "idle",
  encoder: {
    vendor: "unavailable",
    friendly_name: "Not initialised",
    codec: "H.264",
    hardware: false,
    adapter_name: "—",
    dedicated_vram_mb: 0,
  },
  width: 0,
  height: 0,
  target_fps: 60,
  bitrate_kbps: 0,
  performance_mode: true,
  integrated_gpu: false,
  capture_fps: 0,
  buffer_seconds: 60,
  buffered_seconds: 0,
  ring_bytes: 0,
  ring_frames: 0,
  process_rss_bytes: 17 * 1024 * 1024,
  encode_ms_avg: 0,
  gpu_submit_ms_avg: 0,
  dropped_frames: 0,
  device_resets: 0,
  audio_system: true,
  audio_mic: false,
  audio_drift_ms: 0,
  audio_error: null,
  privacy_active: false,
  uptime_seconds: 0,
  last_error: null,
};

/** A start that the user cancelled during the countdown (not an error to show). */
const isCancelled = (e: unknown) => /cancel/i.test(errText(e));

export default function App() {
  const [stats, setStats] = useState<EngineStats>(IDLE_STATS);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  setStreamerMode(settings.streamerMode);
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  // The live library (one per window): our saves and file actions and the
  // folder watch arrive as deltas, so nothing here re-scans the folders.
  const lib = useLibrary();
  const clips = lib.clips;
  const loadingClips = lib.status === "idle" || lib.status === "loading";
  const [busy, setBusy] = useState(false);
  // ------------------------------------------------- windows and tabs
  // Every app window runs this component: "main" (the primary, which owns
  // the app-wide side effects: toasts for saves, the trimmer after a save,
  // foreground polling, ECO, update checks) and windows of tabs dragged out
  // of it ("shell-<n>"), which show only their own tabs.
  const primary = !lastshot.isTauri() || myLabel() === MAIN;
  const layout = useShellLayout();
  const me = myWindow(layout);
  const myTabs: TabId[] = me?.tabs ?? [];
  const myTabsRef = useRef(myTabs);
  myTabsRef.current = myTabs;
  const [tab, setTab] = useState<TabId>(() => me?.active ?? "t1");
  // The layout says which tab is showing (it changes from other windows too).
  useEffect(() => {
    if (me) setTab(me.active);
  }, [me?.active, me?.tabs.join()]); // eslint-disable-line react-hooks/exhaustive-deps
  // Tabs stay loaded once opened (switching never reloads them or stops
  // their work); unloading one (its menu, or after a while unused when the
  // setting is on) frees its memory, and it loads again when shown.
  const [loaded, setLoaded] = useState<Set<TabId>>(() => new Set());
  /** Tabs unloaded to free memory (shown dimmed until they load again). */
  const [dropped, setDropped] = useState<Set<TabId>>(() => new Set());
  const lastSeen = useRef(new Map<TabId, number>());
  useEffect(() => {
    lastSeen.current.set(tab, Date.now());
    setLoaded((l) => (l.has(tab) ? l : new Set(l).add(tab)));
    setDropped((d) => {
      if (!d.has(tab)) return d;
      const n = new Set(d);
      n.delete(tab);
      return n;
    });
  }, [tab]);
  // Tabs that left this window are not loaded here any more.
  useEffect(() => {
    setLoaded((l) => {
      const keep = [...l].filter((t) => myTabs.includes(t));
      return keep.length === l.size ? l : new Set(keep);
    });
  }, [myTabs.join()]); // eslint-disable-line react-hooks/exhaustive-deps
  const jobs = useJobs();
  const busyHere = useMemo(() => busyTabs(), [jobs]); // eslint-disable-line react-hooks/exhaustive-deps
  /** A viewer tab in full screen: the title bar steps aside. */
  const [fullTab, setFullTab] = useState<TabId | null>(null);
  /** Tabs opened behind the current one, in a row: the next goes after the last (Chrome). */
  const openerChain = useRef<{ opener: TabId; last: TabId } | null>(null);
  /** Shows tab `t`: here when this window holds it, else in the window that does. */
  const goTab = useCallback((t: TabId) => {
    if (myTabsRef.current.includes(t)) {
      setTab(t);
      void shell.setActive(t).catch(() => undefined);
      return;
    }
    void shell.show(t).catch((e) => console.warn("[shell] show tab", e));
  }, []);
  /**
   * Opens a page (APP-MODEL 2.3): in a new tab next to this one, or in the
   * tab that already has it (Settings, the Editor, a file). `here`: this tab
   * goes there (its back button comes back).
   */
  const goPage = useCallback((address: string, at: Where = "tab"): Promise<TabId | undefined> => {
    if (!lastshot.isTauri()) return Promise.resolve(undefined);
    return shell.open(address, { at, from: tabRef.current }).catch((e) => {
      console.warn("[shell] open", address, e);
      return undefined;
    });
  }, []);
  /** A page of this kind: the one in this window (the first), else one opens. */
  const goKind = useCallback(
    (kind: PageKind, address: string) => {
      const l = layoutRef.current;
      const mine = myTabsRef.current.find((t) => tabKind(t, l) === kind);
      if (mine) return goTab(mine);
      const any = kind === "home" || kind === "explorer" ? undefined : Object.keys(l.tabs).find((t) => tabKind(t, l) === kind);
      if (any) return goTab(any);
      void goPage(address);
    },
    [goTab, goPage],
  );
  const goHome = useCallback(() => goKind("home", HOME), [goKind]);
  /**
   * Where a page picked in this tab goes: Home, a folder or a viewer turn
   * into it, like a browser tab; the pages that exist once (Editor, Studio,
   * Audio, Settings) stay, and it opens next to them.
   */
  const hereOrTab = (): Where => (["home", "explorer", "viewer"].includes(tabKind(tabRef.current, layoutRef.current)) ? "here" : "tab");
  /**
   * Opens a clip or picture in a viewer tab of this window: the tab already
   * showing it, else the viewer tab that is open here (like a photo viewer
   * that follows your clicks), else a new one next to the current tab.
   * `newTab`: always a new tab (Ctrl+click, middle-click, "Open in new tab").
   */
  const openViewer = useCallback(
    async (path: string, opts?: { newTab?: boolean; newWindow?: boolean; background?: boolean; here?: boolean }) => {
      if (!lastshot.isTauri()) return;
      const l = layoutRef.current;
      const here = myWindow(l)?.tabs ?? [];
      const from = tabRef.current;
      try {
        if (opts?.newWindow) {
          await shell.open(path, { at: "window", from });
          return;
        }
        if (opts?.here) {
          await shell.open(path, { at: "here", from });
          return;
        }
        const reuse = !opts?.newTab ? here.find((t) => tabKind(t, l) === "viewer" && !(l.pinned ?? []).includes(t)) : undefined;
        if (reuse) {
          await shell.open(path, { at: "here", from: reuse });
          return;
        }
        // Chrome's opener rule: several tabs opened from one tab in a row go
        // after each other (not all at +1, in reverse).
        const chain = openerChain.current;
        const after = chain && chain.opener === from && here.includes(chain.last) ? chain.last : from;
        const back = !!opts?.background;
        const id = await shell.open(path, { at: back ? "background" : "tab", from, after });
        openerChain.current = back ? { opener: from, last: id } : null;
      } catch (e) {
        console.warn("[viewer] open", e);
      }
    },
    [],
  );
  const [overlay, setOverlay] = useState<"keys" | "commands" | null>(null);
  /** The address bar: the command list opened on this text (the tab's location). */
  const [overlayText, setOverlayText] = useState<string | null>(null);
  /** The title bar's "?" menu. */
  const [helpAt, setHelpAt] = useState<{ x: number; y: number } | null>(null);
  /** The toolbar's ⋯ menu, and the empty tab strip's right-click menu. */
  const [moreAt, setMoreAt] = useState<{ x: number; y: number } | null>(null);
  const [stripMenuAt, setStripMenuAt] = useState<{ x: number; y: number } | null>(null);
  /** The address bar's text field (Ctrl+L, Alt+D focus it). */
  const addressRef = useRef<HTMLInputElement | null>(null);
  /** Bumped to open the tab search (its key, the ⋯ menu). */
  const [tabSearchAsk, setTabSearchAsk] = useState(0);
  // Pinned pictures: the panel and how many frames are open.
  const [framesOpen, setFramesOpen] = useState(false);
  const framesSeen = useRef(false);
  const [frameCount, setFrameCount] = useState(0);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  useEffect(() => {
    if (openerChain.current && openerChain.current.opener !== tab) openerChain.current = null;
  }, [tab]);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  // Files handed to the Editor (drag & drop on its tab, "Open in Editor",
  // snips and frames): an app-wide queue that the editor on screen takes
  // once, in whichever window holds the Editor tab. Showing it focuses that
  // tab in its window (or opens it in the main window).
  const showEditor = useCallback(() => goKind("editor", "lastshot://editor"), [goKind]);
  const pushToastRef = useRef<((tone: ToastTone, title: string, body?: string, action?: Toast["action"], more?: Toast["more"], file?: string) => void) | null>(null);
  const shareClipRef = useRef<((clip: ClipMetadata) => Promise<void>) | null>(null);
  const sendToEditor = useCallback(
    (paths: string[], opts?: { mode?: "open" | "add" | "bin"; flushMs?: number }) => {
      postToEditor(paths, opts);
      // The media bin: the clip waits there; you stay where you are.
      if (opts?.mode === "bin") {
        // Off: the user is asked (turning it on opens it behind this page).
        void shell.moduleNeed("editor").catch(() => undefined);
        pushToastRef.current?.("ok", paths.length > 1 ? `${paths.length} clips sent to the editor` : "Sent to the editor", "It waits in the editor's media bin (In project), ready to drag onto the timeline.", { label: "Open the editor", run: showEditor });
        return;
      }
      showEditor();
    },
    [showEditor],
  );
  // Requests from other windows: the main window brings the Editor up (once,
  // not every window at the same time).
  useEffect(() => {
    if (!primary) return;
    const wants = (r: { mode?: string }) => r.mode !== "bin";
    if (hasEditorRequests(wants)) showEditor();
    return onEditorRequest(() => {
      if (hasEditorRequests(wants)) showEditor();
    });
  }, [showEditor, primary]);
  // "The Editor is off. Turn it on?": requests for a module that is not
  // loaded wait in the backend; the main window asks once per module.
  const [moduleAsk, setModuleAsk] = useState<ModuleAskReq[]>([]);
  useEffect(() => {
    if (!primary || !lastshot.isTauri()) return;
    const take = () =>
      void shell
        .moduleAsks()
        .then((a) => {
          if (!a.length) return;
          setModuleAsk((m) => [...m, ...a]);
          // Nobody sees the card while the window is hidden, behind a game or minimised: say it
          // natively too. The card is still there when the window comes up.
          if (document.visibilityState !== "visible" || !document.hasFocus()) {
            const name = moduleInfo(a[0].module)?.name ?? a[0].module;
            void lastshot.notify("Lastshot", `Open Lastshot to turn on ${name}.`).catch(() => undefined);
          }
        })
        .catch(() => undefined);
    take();
    let off = () => undefined as void;
    void shell.onModuleAsk(take).then((f) => (off = f));
    return () => off();
  }, [primary]);
  const answerModuleAsk = async (a: "once" | "always" | "cancel") => {
    const m = moduleAsk[0]?.module;
    if (!m) return;
    const mine = moduleAsk.filter((r) => r.module === m);
    setModuleAsk((x) => x.filter((r) => r.module !== m));
    const what = mine.length === 1 ? "The request" : `${mine.length} requests`;
    if (a === "cancel") {
      if (m === "editor") takeEditorRequests((r) => r.mode !== "bin");
      pushToastRef.current?.("info", `${what} for the ${moduleInfo(m)?.name ?? m} was not sent`, "Ask again whenever you like.");
      return;
    }
    try {
      await shell.moduleTurnOn(m, a === "always");
    } catch (e) {
      // A failed turn-on opens nothing and keeps the request, but the card does not come
      // straight back with the same question: Try again brings it.
      pushToastRef.current?.("err", "Could not turn it on", `${errSentence(e)} The request is kept.`, {
        label: "Try again",
        run: () => setModuleAsk((x) => (x.some((r) => r.module === m) ? x : [...mine, ...x])),
      });
      return;
    }
    if (a === "always") void patchSettings({ startModules: [...new Set([...(settingsRef.current.startModules ?? []), m])] });
    for (const r of mine) await shell.open(r.address, { at: r.at, from: r.from, after: r.after }).catch((e) => console.warn("[modules] open", e));
  };
  const [barState, setBarState] = useState<BarState | null>(null);
  // Recording clock: backend seconds at a moment, advanced locally.
  const recClock = useRef({ seconds: 0, at: Date.now() });
  const [, setRecTick] = useState(0);
  const [disks, setDisks] = useState<DiskInfo[]>([]);
  const [activeClip, setActiveClip] = useState<ClipMetadata | null>(null);
  const [, setActiveFlushMs] = useState<number | undefined>(undefined);
  const [toasts, setToasts] = useState<Toast[]>([]);
  // The "Saving the recording" card can be closed too (the save carries on); it comes back for the next one.
  const [finishHidden, setFinishHidden] = useState(false);
  const finishing = barState?.finishing != null;
  useEffect(() => {
    if (!finishing) setFinishHidden(false);
  }, [finishing]);
  const [sessionSaves, setSessionSaves] = useState(0);
  const [sessionBytes, setSessionBytes] = useState(0);
  // Restore the last gallery view (filter / sort / compact) from localStorage.
  const [initialGallery] = useState(loadGalleryState);
  const [query] = useState(initialGallery.query);
  const [gameFilter] = useState<string>(initialGallery.gameFilter);
  const [sortKey] = useState<SortKey>(initialGallery.sortKey);
  const [audioOnly] = useState(initialGallery.audioOnly);
  const [favOnly] = useState(initialGallery.favOnly);
  /** "all", "save" (the save folder) or an extra library folder path. */
  const [folderFilter] = useState("all");
  const [tagFilter] = useState<string | null>(initialGallery.tagFilter);
  const [compact] = useState(initialGallery.compact);
  // LOAD MORE pagination: only the first N filtered clips render; the button
  // reveals more. Resets to the first page whenever the filter set changes.
  const [, setVisibleCount] = useState(GALLERY_PAGE_SIZE);
  // Multi-select (batch management): pure reducer, paths keyed by clip path.
  const [selection, dispatchSelection] = useReducer(selectionReducer, EMPTY_SELECTION);
  const [, setSelectMode] = useState(false);
  const [, setConfirmDeleteSelection] = useState(false);
  const [, setTagAction] = useState<"add" | "remove" | null>(null);
  const [, setTagInput] = useState("");
  const [updateProgress, setUpdateProgress] = useState<UpdateProgress | null>(null);
  const [foreground, setForeground] = useState<ForegroundGame | null>(null);
  const [activeProfileId, setActiveProfileId] = useState<string | null>(null);
  const activeProfileRef = useRef<string | null>(null);
  activeProfileRef.current = activeProfileId;
  const [ecoState, setEcoState] = useState<{
    active: boolean;
    reason: "battery" | "ram" | "off";
  } | null>(null);
  // Live battery/RAM snapshot for the Settings telemetry row — polled even
  // when ECO is off so the panel always shows what the machine is doing.
  const [powerNow, setPowerNow] = useState<PowerState | null>(null);
  // Clips being shrunk for sharing right now: path -> progress 0..1.
  const [shareProgress, setShareProgress] = useState<Map<string, number>>(() => new Map());
  // When each shrink started, for the time-left estimate.
  const shareStart = useRef(new Map<string, number>());
  /** The first run's module picker (also "Choose…" on Home). */
  const [picking, setPicking] = useState(false);

  const native = lastshot.isTauri();
  const toastId = useRef(0);
  const mainRef = useRef<HTMLElement | null>(null);
  const choiceOpen = useRef(false);
  const statsRef = useRef(stats);
  statsRef.current = stats;
  // A small question with a few answers (see askChoice).
  const [choiceAsk, setChoiceAsk] = useState<{ title: string; body: string; choices: ChoiceOption[]; resolve: (v: string | null) => void } | null>(null);
  const askChoice = useCallback(
    (title: string, body: string, choices: ChoiceOption[]) =>
      new Promise<string | null>((resolve) => {
        // One question at a time: a second one (a double click) is a cancel, so
        // no promise is ever left hanging and nothing runs twice.
        if (choiceOpen.current) return resolve(null);
        choiceOpen.current = true;
        setChoiceAsk({
          title,
          body,
          choices,
          resolve: (v) => {
            choiceOpen.current = false;
            resolve(v);
          },
        });
      }),
    [],
  );
  const barStateRef = useRef(barState);
  barStateRef.current = barState;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  // Gallery scroll restore: capture where the user was when the trimmer opens
  // and put it back exactly when it closes — even after a trim/split refreshed
  // the list. Main is scroll-locked while the modal is up (inline style on
  // <main>, so React removes it automatically on unmount) and the gallery
  // can't drift behind the overlay and make the restore fight the user.
  const galleryScroll = useRef<number | null>(null);
  const trimmerWasOpen = useRef(false);

  // Pause the always-running recording pulse while the deck is hidden or
  // unfocused (i.e. while a game owns the screen). On an integrated GPU even
  // the compositor animation competes for the shared memory bandwidth.
  useEffect(() => {
    const sync = () => {
      const idle = document.visibilityState !== "visible" || !document.hasFocus();
      document.documentElement.dataset.deckIdle = idle ? "true" : "false";
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
    };
  }, []);

  useEffect(() => {
    if (!mainRef.current) return;
    if (activeClip && !trimmerWasOpen.current) {
      trimmerWasOpen.current = true;
      galleryScroll.current = mainRef.current?.scrollTop ?? null;
    } else if (!activeClip && trimmerWasOpen.current) {
      trimmerWasOpen.current = false;
      const top = galleryScroll.current;
      galleryScroll.current = null;
      if (top != null) {
        // Restore on the next frame so the modal unmount commits first.
        requestAnimationFrame(() => {
          if (mainRef.current) mainRef.current.scrollTop = top;
        });
      }
    }
  }, [activeClip]);

  // A clip opened anywhere (card click, after saving, Open with Lastshot)
  // opens in the clip viewer, in the main window. The editor is one click
  // from there ("Send to editor", "Open in editor").
  useEffect(() => {
    if (!activeClip) return;
    void openViewer(activeClip.path);
    setActiveClip(null);
  }, [activeClip, openViewer]);

  const pushToast = useCallback((tone: ToastTone, title: string, body?: string, action?: Toast["action"], more?: Toast["more"], file?: string) => {
    const id = ++toastId.current;
    // Every notice is kept in the bell's list (SHL5), in the app's own words, whether or not its toast is ever drawn.
    const w = toastWords({ tone, title, body });
    recordNotice({ tone: w.tone as ToastTone, title: w.title, body: w.body, details: w.details, file });
    setToasts((t) => capToasts(mergeToast(t, { id, tone, title, body, action, more, file })));
  }, []);
  const closeToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  // Esc closes the newest toast on screen when no dialog or popup is open and no field has the key (SH-152).
  const toastsRef = useRef<Toast[]>([]);
  toastsRef.current = toasts;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || layerCount() > 0) return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.isContentEditable || /^(input|textarea|select)$/i.test(el.tagName))) return;
      const shown = visibleToasts(toastsRef.current).shown;
      if (!shown.length) return;
      e.preventDefault();
      closeToast(shown[shown.length - 1].id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closeToast]);
  /**
   * An error toast whose fix depends on where it happened (EC1): a save offers
   * Free up space and Pick another drive; `retry` puts Try again on it.
   */
  const errToast = useCallback(
    (title: string, e: unknown, opts: { context?: ErrContext; retry?: () => void } = {}) => {
      const { action, more } = errorToast(e, opts);
      pushToast("err", title, errText(e), action, more);
    },
    [pushToast],
  );
  pushToastRef.current = pushToast;
  // A fix button that could not open its page (errorFixes.ts) says so here.
  useEffect(() => {
    const on = (ev: Event) => {
      const d = (ev as CustomEvent<{ tone: ToastTone; title: string; body?: string }>).detail;
      if (d?.title) pushToast(d.tone, d.title, d.body);
    };
    window.addEventListener(TOAST_EVENT, on);
    return () => window.removeEventListener(TOAST_EVENT, on);
  }, [pushToast]);

  // Tray Quit while a recording or a long replay would be lost: the same
  // question as Settings > Quit (the tray opened this window for it).
  const askQuitRef = useRef<() => void>(() => undefined);
  askQuitRef.current = async () => {
    const st = statsRef.current;
    const others = await lastshot.quitReasons();
    const q = quitQuestion(barStateRef.current?.recording ? barStateRef.current.recording.seconds : null, replayStatus(st).can_save ? replayStatus(st).held_seconds : 0, others);
    if (!q) return void lastshot.quit();
    void askChoice("Quit Lastshot?", q.body, [
      ...(q.canSave ? [{ label: "Save replay, then quit", value: "save", tone: "primary" as const }] : []),
      { label: "Quit", value: "quit", tone: q.canSave ? undefined : ("danger" as const) },
      { label: "Cancel", value: "cancel" },
    ]).then(async (v) => {
      if (v === "quit") return void lastshot.quit();
      if (v === "save") {
        try {
          await lastshot.saveInstantReplay(undefined, "ui");
          void lastshot.quit();
        } catch (e) {
          errToast("Could not save the replay, so Lastshot did not quit", e, { context: "save" });
        }
      }
    });
  };
  // A page that would not open (from a frame, the tray, an overlay) says why.
  useEffect(() => {
    const fail = (address: string, reason: string) => pushToastRef.current?.("err", `Could not open ${shownPath(pageTitle(address))}`, reason);
    setOpenFailHandler(fail);
    let off: (() => void) | undefined;
    let alive = true;
    void onOpenFailed(fail).then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
      setOpenFailHandler(null);
    };
  }, []);
  useEffect(() => {
    if (!primary) return; // only the main window asks "Quit Lastshot?"
    let off: (() => void) | undefined;
    let alive = true;
    void lastshot.onQuitAsk(() => {
      void lastshot.takeQuitAsk(); // heard: a page started later must not ask again
      askQuitRef.current();
    }).then((u) => (alive ? (off = u) : u()));
    void lastshot.takeQuitAsk().then((yes) => yes && askQuitRef.current(), () => undefined);
    return () => {
      alive = false;
      off?.();
    };
  }, [primary]);

  // Settings changed in any window reach every window.
  useEffect(() => {
    let off: (() => void) | undefined;
    let alive = true;
    void lastshot.onSettings((s) => setSettings(s)).then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, []);

  // The main window reopens the tab windows of the last session once it is
  // on screen (never in a tray-only start).
  useEffect(() => {
    if (!primary || !lastshot.isTauri()) return;
    let done = false;
    const go = () => {
      if (done || document.visibilityState !== "visible") return;
      done = true;
      void shell.restore().catch((e) => console.warn("[shell] restore", e));
    };
    go();
    document.addEventListener("visibilitychange", go);
    return () => document.removeEventListener("visibilitychange", go);
  }, [primary]);

  // Window title: what this window shows (taskbar, Alt+Tab).
  useEffect(() => {
    if (primary || !me) return;
    const title = `Lastshot – ${me.tabs.map((t) => tabTitle(t, layout)).join(", ")}`;
    document.title = title;
    const w = window.__TAURI__?.window?.getCurrentWindow() as unknown as { setTitle?: (t: string) => Promise<void> } | undefined;
    void w?.setTitle?.(title)?.catch(() => undefined);
  }, [primary, me?.tabs.map((t) => tabAddress(t, layout)).join("|")]); // eslint-disable-line react-hooks/exhaustive-deps

  // The whole list again, from the backend's memory (no folder scan); only
  // for a `reset` and the first open. `rescan` reads the folders.
  const refreshClips = useCallback((rescan = false) => library.reload(rescan), []);
  // A failed read is said once (not on every retry or focus).
  const libError = lib.error;
  useEffect(() => {
    if (libError) pushToast("err", "Could not read the save folder", libError);
  }, [libError, pushToast]);

  // ------------------------------------------------------------- bootstrap
  useEffect(() => {
    let cancelled = false;
    (async () => {
      // Read the freshly loaded settings for the cleanup check below — the
      // `settingsRef` still points at the render-time defaults here because
      // React has not re-rendered yet.
      let loaded: AppSettings | null = null;
      try {
        const [s, st, mons] = await Promise.all([
          lastshot.getSettings(),
          lastshot.getStats(),
          lastshot.getMonitors(),
        ]);
        if (cancelled) return;
        loaded = s;
        setSettings(s);
        // The first run: nothing picked yet.
        if (primary && s.modules == null) {
          setPicking(true);
          // The picker decides the start state: the hub's widgets, pins and
          // places from an older version start over too (the shell's tabs
          // already did). Preferences and work (projects, snip style) stay.
          try {
            for (const k of Object.keys(localStorage)) if (k.startsWith("lastshot.hub.")) localStorage.removeItem(k);
          } catch {
            /* storage blocked */
          }
        }
        // This start was a Start fresh or a restore: say how it went.
        if (primary)
          void lastshot.freshResult().then((r) => {
            if (!r) return;
            const text = r.slice(r.indexOf(":") + 1);
            const cut = text.indexOf(". ");
            pushToast(r.startsWith("ok:") ? "ok" : "err", cut > 0 ? text.slice(0, cut + 1) : text, cut > 0 ? text.slice(cut + 2) : undefined);
          }, () => undefined);
        setStats(st);
        setMonitors(mons);
      } catch {
        /* keep defaults */
      }

      // Auto-cleanup: delete clips older than the configured age (0 = off).
      try {
        const days = loaded?.autoCleanupDays ?? 0;
        if (days > 0 && primary) {
          const r = await lastshot.cleanupOldClips(days).catch((e) => {
            pushToast("err", "Could not clean up old clips", errText(e));
            return { moved: 0, noBin: 0, failed: 0 };
          });
          const plural = (n: number) => `${n} clip${n === 1 ? "" : "s"}`;
          const kept = r.noBin > 0 ? ` ${plural(r.noBin)} on a network or removable drive ${r.noBin === 1 ? "was" : "were"} kept: no Recycle Bin there.` : "";
          if (r.failed > 0) {
            pushToast("err", `${plural(r.failed)} could not be moved to the Recycle Bin`, `Older than ${days} days.${kept}`);
          } else if (r.moved > 0) {
            pushToast(
              "warn",
              `${plural(r.moved)} moved to the Recycle Bin`,
              `Older than ${days} days (Settings › Clips & storage). Starred clips always stay.${kept}`,
              { label: "Open the Recycle Bin", run: () => void lastshot.openRecycleBin().catch(() => undefined) },
            );
          } else if (r.noBin > 0) {
            pushToast("warn", `${plural(r.noBin)} older than ${days} days kept`, `They are on a network or removable drive: no Recycle Bin there, and Lastshot never deletes for good.`);
          }
          if (r.moved > 0 && r.failed > 0) pushToast("warn", `${plural(r.moved)} moved to the Recycle Bin`, undefined, { label: "Open the Recycle Bin", run: () => void lastshot.openRecycleBin().catch(() => undefined) });
        }
        // Storage limit: the oldest unstarred clips go to the Recycle Bin.
        const maxGb = loaded?.cleanupMaxGb ?? 0;
        if (maxGb > 0 && primary) {
          const moved = await lastshot.cleanupOverQuota(maxGb);
          if (moved > 0) {
            pushToast("warn", `${moved} old clip${moved === 1 ? "" : "s"} moved to the Recycle Bin`, `Your clips are kept under ${maxGb} GB (Settings › Clips & storage). Starred clips always stay.`, { label: "Open the Recycle Bin", run: () => void lastshot.openRecycleBin().catch(() => undefined) });
          }
        }
      } catch {
        /* cleanup is best-effort */
      }
      // A nearly full drive, said once at launch (before a recording fails on it).
      if (primary && loaded) {
        try {
          const dirs = [loaded.outputDir, loaded.recordingDir].filter(Boolean) as string[];
          const low = lowSpace(await lastshot.getDiskInfo(dirs), loaded.bitrateKbps, loaded.diskReserveMb ?? 0);
          if (low.length) pushToast("warn", "Little space left for clips", `${low.map(lowSpaceText).join(" ")} Free some space or pick another folder in Settings › Clips & storage.`);
        } catch {
          /* best-effort */
        }
      }
      await refreshClips();

      // Silent update probe — OPT-IN, off by default.
      //
      // Lastshot's proposition is "no telemetry, no background network", but
      // this used to call `check()` unconditionally on every launch, which made
      // that claim untrue: it opens an HTTPS connection to github.com before
      // the user has read anything. The manual button in Settings always
      // works; this only controls the silent startup probe.
      if (lastshot.isTauri() && primary && loaded?.checkUpdatesOnStartup) {
        try {
          const newer = await lastshot.checkLatestRelease(APP_VERSION);
          if (newer && !cancelled) {
            pushToast(
              "info",
              `Lastshot v${newer} is out`,
              "Nothing is installed by itself: the download page has the installer.",
              { label: "Open download page", run: () => void lastshot.openReleasesPage() },
            );
          }
        } catch {
          /* updater unreachable — ignore */
        }
      }

      // In the browser the Rust autostart does not exist — arm the simulated
      // engine so the deck is alive immediately.
      if (!lastshot.isTauri()) {
        try {
          const st = await lastshot.startBuffer(
            DEFAULT_SETTINGS.bufferSeconds,
            DEFAULT_SETTINGS.targetFps,
          );
          if (!cancelled) setStats(st);
        } catch {
          /* ignore */
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshClips]);

  // -------------------------------------------------------------- events
  useEffect(() => {
    const offs: Array<() => void> = [];
    let disposed = false;
    const attach = (p: Promise<() => void>) => {
      void p.then((off) => {
        if (disposed) off();
        else offs.push(off);
      });
    };

    attach(Promise.resolve(lastshot.onStats((s) => setStats(s))));
    attach(Promise.resolve(lastshot.onBufferState((s) => setStats(s))));
    attach(
      Promise.resolve(
        lastshot.onClipSaved((payload: ClipSavedPayload) => {
          // The list itself gets it from the live library's delta.
          setSessionSaves((n) => n + 1);
          setSessionBytes((b) => b + payload.clip.size_bytes);
          // Sound, toast and trimmer once, in the main window.
          if (!primary) return;
          if (settingsRef.current.playSaveSound) playSaveSound();
          // The clip's own sound check names what is missing ("No mic", "PC sound gap").
          const soundBadge = payload.clip.sound_badge;
          pushToast(
            payload.warning ? "warn" : "ok",
            payload.warning
              ? `${payload.triggeredBy === "recording" ? "Recording" : "Clip"} saved: ${soundBadge ? soundBadge.toLowerCase() : "check it"}`
              : payload.triggeredBy === "recording"
                ? "Recording saved"
                : payload.length
                  ? `Saved ${payload.length}`
                  : `Clip saved in ${payload.flushMs.toFixed(1)} ms`,
            // A black or silent clip says so first (the clip checks itself).
            `${payload.warning ? `${payload.warning} ` : ""}${payload.clip.file_name} · ${formatDuration(
              payload.clip.duration_seconds,
            )} · ${formatBytes(payload.clip.size_bytes)}`,
            // Copy first: pasting it somewhere is what people do next.
            { label: "Copy", run: () => void shareClipRef.current?.(payload.clip) },
            [
              { label: "Open", run: () => void openViewer(payload.clip.path) },
              { label: "Show in folder", run: () => void revealPath(payload.clip.path) },
            ],
            payload.clip.path,
          );
          // The Rust side decides: hotkey saves while a game has focus do NOT
          // raise the deck (that would steal focus and minimise the game), so
          // the trimmer must stay closed then. Browser sim falls back to the
          // setting.
          if (payload.openTrimmer ?? settingsRef.current.openTrimmerAfterSave) {
            setActiveClip(payload.clip);
            setActiveFlushMs(payload.flushMs);
          }
        }),
      ),
    );
    attach(
      Promise.resolve(lastshot.onError((msg) => primary && pushToast("err", "Lastshot hit a problem", String(msg)))),
    );
    // The Audio guard changed something by itself: say what, with Undo (never silent).
    attach(
      lastshot.onAudioAuto<AutoChange>((c) => {
        if (!primary || !c?.text) return;
        pushToast(
          "info",
          "Lastshot changed your sound",
          c.text,
          c.undo
            ? {
                label: "Undo",
                run: () =>
                  void audioGuard.undo(c.id).catch((e: unknown) => pushToast("err", "Could not undo it", errSentence(e))),
              }
            : undefined,
        );
      }),
    );
    // A recording stopped by itself, an encoder fell back, a cut-off recording was repaired…
    // The same message twice within 10 s shows once.
    let lastNotice = { message: "", at: 0 };
    attach(
      lastshot.onNotice((n) => {
        if (!primary || !n?.message) return;
        const now = Date.now();
        if (n.message === lastNotice.message && now - lastNotice.at < 10_000) return;
        lastNotice = { message: n.message, at: now };
        pushToast(n.level === "warning" ? "warn" : "info", n.message);
      }),
    );
    const applyBar = (b: BarState) => {
      setBarState(b);
      recClock.current = { seconds: b.recording?.seconds ?? 0, at: Date.now() };
    };
    void lastshot.getBarState().then(applyBar).catch(() => undefined);
    attach(Promise.resolve(lastshot.onRecording(applyBar)));
    // Videos dropped on the window, or opened with "Open with Lastshot".
    const openFile = async (path: string) => {
      // Saved editor projects open in the editor.
      if (/\.lsproj$/i.test(path)) return sendToEditor([path], { mode: "open" });
      // Videos, songs and pictures open straight in the viewer (no probe
      // first: it shows in a moment).
      if (VIEWABLE.test(path)) return void openViewer(path);
      try {
        const clip = await lastshot.openVideoFile(path);
        setActiveClip(clip);
        setActiveFlushMs(undefined);
      } catch (e) {
        pushToast("err", "Could not open the video", errText(e));
      }
    };
    // Files opened with Lastshot: the main window's trimmer.
    if (primary) attach(Promise.resolve(lastshot.onOpenFile((p) => void openFile(p))));
    attach(
      Promise.resolve(
        lastshot.onFilesDropped((paths) => {
          if (!primary) return;
          if (tabKind(tabRef.current, layoutRef.current) === "editor") {
            if (paths.length) sendToEditor(paths);
            return;
          }
          // Pictures dropped anywhere else pop out as frames.
          const pics = paths.filter((p) => PICTURE_FILE.test(p));
          if (pics.length) {
            void popOutMany(pics, popOutPicturePath, askManyFrames, (m) => pushToast("err", "Could not pin the picture", m));
            return;
          }
          const media = paths.filter((p) => VIEWABLE.test(p) || /\.lsproj$/i.test(p));
          if (media.length) media.slice(0, 8).forEach((p, i) => (i === 0 ? void openFile(p) : void openViewer(p, { newTab: true })));
          else if (paths.length) pushToast("info", "Not a video, song or picture", "Lastshot opens MP4, MOV, MKV and WebM videos, MP3, M4A, WAV, FLAC and OGG sound, and pops out PNG, JPG, GIF, WebP and BMP pictures.");
        }),
      ),
    );
    if (primary) void lastshot.takePendingOpen().then((p) => p && void openFile(p)).catch(() => undefined);
    attach(
      lastshot.onShrinkProgress((p) =>
        setShareProgress((m) => (m.has(p.path) ? new Map(m).set(p.path, p.progress) : m)),
      ),
    );
    attach(
      lastshot.onSnipDone((d) => {
        if (!primary) return;
        if (d.title) {
          pushToast("ok", d.title, d.body ?? (d.copied ? "Paste it with Ctrl+V." : ""), undefined, undefined, d.path || undefined);
        } else if (d.copied && d.path) {
          pushToast("ok", "Screenshot copied", `Paste it with Ctrl+V. Also saved as ${d.path.split("\\").pop()}.`, undefined, undefined, d.path);
        } else if (d.copied) {
          pushToast("ok", "Screenshot copied", "Paste it with Ctrl+V.");
        } else if (d.path) {
          pushToast("ok", "Screenshot saved", shownPath(d.path), undefined, undefined, d.path);
        }
      }),
    );
    attach(
      Promise.resolve(
        lastshot.onHotkey((accel) => primary && pushToast("info", `${accel} triggered`)),
      ),
    );

    return () => {
      disposed = true;
      offs.forEach((off) => off());
    };
  }, [pushToast, primary, sendToEditor]);

  // ------------------------------------------------------------- actions
  const handleSave = useCallback(
    async (maxSeconds?: number) => {
      setBusy(true);
      try {
        const clip = await lastshot.saveInstantReplay(maxSeconds, "ui");
        if (!native) return; // the sim already emitted clip-saved
        if (settingsRef.current.openTrimmerAfterSave) setActiveClip(clip);
      } catch (e) {
        // A second press while the first save ran: that save has the moment.
        if (errText(e).startsWith("Saved (same moment)")) pushToast("ok", "Saved", errText(e));
        else errToast("Could not save the replay", e, { context: "save", retry: () => void handleSaveRef.current(maxSeconds) });
      } finally {
        setBusy(false);
      }
    },
    [native, pushToast, errToast],
  );
  const handleSaveRef = useRef(handleSave);
  handleSaveRef.current = handleSave;

  const handleToggle = useCallback(async () => {
    setBusy(true);
    // The switch's own truth (replayStatus): a replay that recovers is on, and this turns it off.
    const armed = replayStatus(statsRef.current).switch_on;
    try {
      const next = armed
        ? await lastshot.stopBuffer()
        : await lastshot.startBuffer(settings.bufferSeconds, settings.targetFps);
      setStats(next);
      pushToast(armed ? "info" : "ok", armed ? "Instant replay off" : "Instant replay on", 
        armed ? "Nothing is being kept now." : `Press ${settings.hotkeySave} to save the last ${settings.bufferSeconds} s.`);
    } catch (e) {
      errToast(armed ? "Could not turn off Instant replay" : "Could not turn on Instant replay", e);
    } finally {
      setBusy(false);
    }
  }, [stats.state, settings.bufferSeconds, settings.targetFps, pushToast, errToast]);

  /**
   * Keeps what the user added (first run, Home): replay runs now and at every
   * start, or stops; an added tool with a page gets a pinned tab (a restart
   * opens the same way).
   */
  const applyModules = async (picked: ModuleId[]) => {
    setPicking(false);
    const before = addedModules(settingsRef.current);
    const replay = picked.includes("replay");
    await patchSettings({ modules: picked, autostartBuffer: replay });
    const armedNow = replayStatus(stats).switch_on;
    if (replay !== armedNow && (replay || before.includes("replay"))) await handleToggle();
    if (!lastshot.isTauri()) return;
    const l = layoutRef.current;
    for (const id of picked) {
      const addr = moduleInfo(id)?.address;
      // A page already in a tab (or added before) gets no second tab.
      if (!addr || Object.keys(l.tabs).some((t) => tabKind(t, l) === pageOf(addr).kind)) continue;
      const tid = await shell.open(addr, { at: "background", from: tabRef.current }).catch(() => null);
      // Not pinned: a pinned tab shows only its icon, and the first thing the user sees must be names (like a browser's tabs).
      void tid;
    }
  };
  /** One module added from Home: kept, and its page opens (replay starts). */
  const addModule = (id: ModuleId) => {
    const now = addedModules(settingsRef.current);
    if (now.includes(id)) return;
    void applyModules([...now, id]).then(() => {
      const addr = moduleInfo(id)?.address;
      if (addr) void goPage(addr);
    });
  };

  const cancelCountdown = useCallback(async () => {
    try {
      await lastshot.cancelRecordCountdown();
      setBarState(await lastshot.getBarState());
    } catch (e) {
      pushToast("err", "Could not cancel the countdown", errText(e));
    }
  }, [pushToast]);

  const stopRecording = useCallback(async () => {
    setBusy(true);
    try {
      await lastshot.stopRecording();
      setBarState(await lastshot.getBarState());
    } catch (e) {
      errToast("Could not stop the recording", e, { context: "save" });
    } finally {
      setBusy(false);
    }
  }, [pushToast]);

  const recordSource = useCallback(
    async (src: CaptureSource) => {
      try {
        await lastshot.startRecordingSource(src);
        setSettings(await lastshot.getSettings());
        const b = await lastshot.getBarState();
        setBarState(b);
        recClock.current = { seconds: b.recording?.seconds ?? 0, at: Date.now() };
      } catch (e) {
        if (!isCancelled(e)) errToast("Could not start recording", e, { context: "save" });
      }
    },
    [pushToast],
  );

  const recordArea = useCallback(async () => {
    try {
      await lastshot.startSnip("rec");
    } catch (e) {
      pushToast("err", "Could not open the capture hub", errText(e));
    }
  }, [pushToast]);

  const addMarker = useCallback(async () => {
    try {
      const n = await lastshot.addMarker();
      setBarState(await lastshot.getBarState());
      pushToast("ok", "Moment marked", `${n} so far. Marks show on the editor timeline.`);
    } catch (e) {
      pushToast("err", "Could not mark", errText(e));
    }
  }, [pushToast]);

  const discardRecording = useCallback(async () => {
    try {
      await lastshot.discardRecording();
      setBarState(await lastshot.getBarState());
      pushToast("ok", "Recording deleted");
    } catch (e) {
      pushToast("err", "Could not delete the recording", errText(e));
    }
  }, [pushToast]);

  const pauseRecording = useCallback(
    async (paused: boolean) => {
      try {
        await lastshot.pauseRecording(paused);
        const b = await lastshot.getBarState();
        setBarState(b);
        recClock.current = { seconds: b.recording?.seconds ?? 0, at: Date.now() };
      } catch (e) {
        pushToast("err", paused ? "Could not pause" : "Could not resume", errText(e));
      }
    },
    [pushToast],
  );

  /** Settings at a section (`lastshot://settings/<section>`): the tab that has Settings goes there. */
  const openSettingsAt = useCallback((section: string) => void goPage(`lastshot://settings/${section}`), [goPage]);

  // Tick the recording timer on Home.
  const recordingNow = !!barState?.recording && !barState.recording.paused;
  useEffect(() => {
    if (!recordingNow) return;
    const t = window.setInterval(() => setRecTick((n) => n + 1), 500);
    return () => window.clearInterval(t);
  }, [recordingNow]);
  const recordingSeconds = barState?.recording
    ? recClock.current.seconds + (recordingNow ? (Date.now() - recClock.current.at) / 1000 : 0)
    : 0;
  // The recording's size grows without a state change: ask again every 2 s
  // while recording and the window is visible (Home showed a stale "0 B").
  const recordingAny = !!barState?.recording;
  useEffect(() => {
    if (!recordingAny || !native) return;
    const t = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void lastshot
        .getBarState()
        .then((b) => {
          setBarState(b);
          recClock.current = { seconds: b.recording?.seconds ?? 0, at: Date.now() };
        })
        .catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(t);
  }, [recordingAny, native]);

  // Drive space for the save folder and extra folders.
  const diskKey = [settings.outputDir, ...(settings.libraryFolders ?? [])].join("|");
  const refreshDisks = useCallback(() => {
    void lastshot
      .getDiskInfo(diskKey.split("|").filter(Boolean))
      .then(setDisks)
      .catch(() => undefined);
  }, [diskKey]);
  useEffect(() => {
    refreshDisks();
    const t = window.setInterval(refreshDisks, 60_000);
    return () => window.clearInterval(t);
  }, [refreshDisks, clips.length]);

  // No poll and no refresh on focus: the live library sends every change
  // (the 20 s poll that ran only on the Clips tab is in archive/REMOVED.md).


  const saveDisk = useMemo(() => {
    const d = disks.find((x) => settings.outputDir.toLowerCase().startsWith(x.root.toLowerCase()));
    return d ?? disks[0] ?? null;
  }, [disks, settings.outputDir]);

  // Browser shim for the global hotkey (Tauri registers the real one in Rust).
  useEffect(() => {
    if (lastshot.isTauri()) return;
    const save = settings.hotkeySave.split("+").map((s) => s.trim().toLowerCase());
    const toggle = settings.hotkeyToggle.split("+").map((s) => s.trim().toLowerCase());
    const onKey = (e: KeyboardEvent) => {
      if (lastshot.isTauri()) return;
      const pressed = (k: string[]) =>
        k.length >= 2 &&
        k.includes("alt") === e.altKey &&
        k.includes("ctrl") === e.ctrlKey &&
        k.includes("shift") === e.shiftKey &&
        k.includes("win") === e.metaKey &&
        k.some((t) => e.key.toLowerCase() === t || e.code.toLowerCase() === t);
      if (pressed(save)) {
        e.preventDefault();
        lastshot.emitLocalHotkey(settings.hotkeySave);
        void handleSave();
      } else if (pressed(toggle)) {
        e.preventDefault();
        lastshot.emitLocalHotkey(settings.hotkeyToggle);
        void handleToggle();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleSave, handleToggle, settings.hotkeySave, settings.hotkeyToggle]);

  const patchSettings = useCallback(
    async (patch: Partial<AppSettings>): Promise<boolean> => {
      const restarts = patchRestartsEngine(patch as Record<string, unknown>, settingsRef.current as unknown as Record<string, unknown>);
      const wasRunning = statsRef.current.state === "buffering";
      // A restart keeps the replay's history (the part before it is saved as
      // its own clip), so nothing is asked first.
      try {
        // `update_settings` already applies the live buffer change to the
        // running engine, so a second `setBufferSeconds` round-trip here was
        // pure duplication (two IPC calls per slider move).
        const next = await lastshot.updateSettings(patch);
        setSettings(next);
        // A manual capture tweak means the deck is no longer driven by a
        // profile — drop the active-profile badge until the next apply.
        if (patch.bufferSeconds || patch.targetFps || patch.bitrateKbps || patch.codec) {
          setActiveProfileId(null);
        }
        if (restarts && wasRunning) pushToast("info", "Instant replay restarted", "It kept what it had.");
        return true;
      } catch (e) {
        pushToast("err", "Could not save the settings", errText(e));
        return false;
      }
    },
    [pushToast],
  );

  // ------------------------------------------------- capture profiles
  const applyProfile = useCallback(
    async (
      profileId: string,
      source: "manual" | "auto" = "manual",
      gameExe?: string | null,
    ) => {
      if (busy) return;
      try {
        const prev = settingsRef.current;
        const next = await lastshot.applyProfile(profileId);
        setSettings(next);
        setActiveProfileId(profileId);
        const profile = next.profiles.find((p) => p.id === profileId);
        const needsRestart =
          !!profile &&
          (profile.codec !== prev.codec ||
            profile.bitrateKbps !== prev.bitrateKbps ||
            profile.targetFps !== prev.targetFps);
        pushToast(
          "ok",
          profile ? `${profile.name} profile active` : "Profile applied",
          needsRestart
            ? `Length ${next.bufferSeconds} s is live. Now restart instant replay for quality changes.`
            : `Length ${next.bufferSeconds} s · ${next.targetFps} fps · ${(
                next.bitrateKbps / 1000
              ).toFixed(0)} Mb/s · live now`,
        );
        // Native toast only for auto-switches (manual applies already toast in
        // the deck and are usually deliberate, not background activity).
        const exe = gameExe ?? foreground?.exe;
        if (source === "auto" && profile && exe) {
          void lastshot.notify(
            `${profile.name} profile active`,
            `${exe} · replay length ${next.bufferSeconds} s`,
          );
        }
      } catch (e) {
        pushToast("err", "Could not apply profile", errText(e));
      }
    },
    [busy, foreground, pushToast],
  );

  const saveProfile = useCallback(
    async (profile: CaptureProfile): Promise<boolean> => {
      try {
        const next = await lastshot.saveProfile(profile);
        setSettings(next);
        pushToast("ok", "Profile saved", `${profile.name || profile.id} · ${profile.bufferSeconds} s replay`);
        return true;
      } catch (e) {
        pushToast("err", "Could not save profile", errText(e));
        return false;
      }
    },
    [pushToast],
  );

  const deleteProfile = useCallback(
    async (profileId: string) => {
      const name = settingsRef.current.profiles?.find((p) => p.id === profileId)?.name ?? "this profile";
      if (!(await confirmAsk({ title: `Delete the profile "${name}"?`, body: "Your clips and other settings stay.", confirmLabel: "Delete profile", danger: true }))) return;
      const gone = settingsRef.current.profiles?.find((p) => p.id === profileId);
      const mapBefore = settingsRef.current.profileMap;
      const wasActive = activeProfileRef.current === profileId;
      try {
        const next = await lastshot.deleteProfile(profileId);
        setSettings(next);
        setActiveProfileId((cur) => (cur === profileId ? null : cur));
        // Undo: the profile (and the games that pointed at it) come back.
        pushToast("warn", `Profile "${name}" deleted`, "Your clips and other settings stay.", gone ? {
          label: "Undo",
          run: () => void (async () => {
            try {
              let back = await lastshot.saveProfile(gone);
              if (mapBefore?.length) back = await lastshot.setProfileMap(mapBefore);
              setSettings(back);
              // It was the active one: it is again (the bar shows it).
              if (wasActive) setActiveProfileId((cur) => cur ?? profileId);
            } catch (e) {
              pushToast("err", "Could not bring the profile back", errText(e));
            }
          })(),
        } : undefined);
      } catch (e) {
        pushToast("err", "Could not delete profile", errText(e));
      }
    },
    [pushToast],
  );

  const setProfileMap = useCallback(
    async (map: ProfileMapEntry[]) => {
      try {
        const next = await lastshot.setProfileMap(map);
        setSettings(next);
      } catch (e) {
        pushToast("err", "Could not save which profile this game uses", errText(e));
      }
    },
    [pushToast],
  );

  const refreshForeground = useCallback(async () => {
    try {
      const game = await lastshot.getForegroundGame();
      setForeground(game);
    } catch {
      /* ignore */
    }
  }, []);

  // Auto profiles, auto-save on game exit, privacy pause and ECO run in the
  // engine (background.rs), with or without a window. The window only shows
  // what they decided, and polls the app in front while Settings is open
  // (the game profiles live there).
  useEffect(() => {
    if (!native) return;
    let off: (() => void) | undefined;
    let alive = true;
    const apply = (b: { activeProfileId: string | null; eco: { active: boolean; reason: "battery" | "ram" | "off" } | null }) => {
      if (b.activeProfileId) setActiveProfileId(b.activeProfileId);
      setEcoState((prev) => (prev && b.eco && prev.active === b.eco.active && prev.reason === b.eco.reason ? prev : b.eco));
    };
    void lastshot.backgroundStatus().then((b) => alive && apply(b)).catch(() => undefined);
    void lastshot.onBackground(apply).then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, [native]);
  const settingsOpen = tabKind(tab, layout) === "settings";
  useEffect(() => {
    if (!settingsOpen) {
      setForeground(null);
      setPowerNow(null);
      return;
    }
    let cancelled = false;
    const tick = async () => {
      try {
        const game = await lastshot.getForegroundGame();
        if (!cancelled) setForeground((prev) => (game && prev && game.exe === prev.exe && game.title === prev.title ? prev : game));
      } catch {
        /* ignore */
      }
      try {
        const power = await lastshot.getPowerState();
        if (!cancelled)
          setPowerNow((prev) =>
            prev &&
            prev.onBattery === power.onBattery &&
            prev.batteryPercent === power.batteryPercent &&
            prev.availableRamBytes === power.availableRamBytes &&
            prev.totalRamBytes === power.totalRamBytes
              ? prev
              : power,
          );
      } catch {
        /* telemetry unavailable */
      }
    };
    void tick();
    const iv = window.setInterval(tick, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(iv);
    };
  }, [settingsOpen]);


  const checkForUpdates = useCallback(async () => {
    if (!native) {
      // Browser preview has no updater — fall back to the Releases page.
      await lastshot.openReleasesPage();
      return;
    }
    // Lastshot does not update itself (no download runs in the background):
    // it asks GitHub for the newest version and opens the download page.
    setBusy(true);
    setUpdateProgress({ phase: "PENDING", downloaded: 0, total: 0 });
    try {
      const newer = await lastshot.checkLatestRelease(APP_VERSION);
      if (!newer) {
        pushToast("ok", "Up to date", `Lastshot v${APP_VERSION} is the newest version.`);
        return;
      }
      pushToast(
        "info",
        `Lastshot v${newer} is out`,
        "Opening the download page. Run the new installer; your settings and clips stay.",
      );
      await lastshot.openReleasesPage();
    } catch (e) {
      console.warn("[lastshot] update check failed", e);
      pushToast("warn", "Could not check for updates", "Opening the releases page instead.");
      try {
        await lastshot.openReleasesPage();
      } catch {
        /* opener unavailable — the toast already told them what to do */
      }
    } finally {
      setUpdateProgress(null);
      setBusy(false);
    }
  }, [native, pushToast]);

  const chooseOutputFolder = useCallback(async () => {
    if (!native) {
      pushToast("info", "Browser preview", "Use the native app to change the save folder.");
      return;
    }
    try {
      const dir = await open({ directory: true, multiple: false, title: "Choose where Lastshot saves clips" });
      if (typeof dir === "string" && dir.length > 0) {
        await patchSettings({ outputDir: dir });
        pushToast("ok", "Save folder changed", shownPath(dir));
      }
    } catch (e) {
      pushToast("err", "Could not change folder", errText(e));
    }
  }, [native, patchSettings, pushToast]);

  const pickFolder = useCallback(
    async (title: string): Promise<string | null> => {
      if (!native) {
        pushToast("info", "Browser preview", "Use the installed app to pick folders.");
        return null;
      }
      try {
        const dir = await open({ directory: true, multiple: false, title });
        return typeof dir === "string" && dir ? dir : null;
      } catch (e) {
        pushToast("err", "Could not pick a folder", errText(e));
        return null;
      }
    },
    [native, pushToast],
  );

  const addLibraryFolder = useCallback(async () => {
    if (!native) {
      pushToast("info", "Browser preview", "Use the installed app to add folders.");
      return;
    }
    try {
      const dir = await open({
        directory: true,
        multiple: false,
        title: "Show the clips in this folder in Lastshot",
      });
      if (typeof dir !== "string" || !dir) return;
      const current = settingsRef.current.libraryFolders ?? [];
      if (dir.toLowerCase() === settingsRef.current.outputDir.toLowerCase()) {
        pushToast("info", "Already shown", "That is where Lastshot saves clips.");
        return;
      }
      if (current.some((f) => f.toLowerCase() === dir.toLowerCase())) {
        pushToast("info", "Already added", shownPath(dir));
        return;
      }
      await patchSettings({ libraryFolders: [...current, dir] });
      pushToast("ok", "Folder added", `${shownPath(dir)}\nIts clips now show up in Clips.`);
    } catch (e) {
      pushToast("err", "Could not add the folder", errText(e));
    }
  }, [native, patchSettings, pushToast]);

  // Clips explorer: folders dropped or typed in are LINKED (their paths go
  // into libraryFolders); nothing is copied and unlinking deletes nothing.
  const linkLibraryFolders = useCallback(
    async (dirs: string[]) => {
      const cur = settingsRef.current.libraryFolders ?? [];
      const fresh = dirs.filter(
        (d, i) => !pathSame(d, settingsRef.current.outputDir) && !cur.some((f) => pathSame(f, d)) && dirs.findIndex((x) => pathSame(x, d)) === i,
      );
      if (!fresh.length) return;
      await patchSettings({ libraryFolders: [...cur, ...fresh] });
      pushToast("ok", fresh.length === 1 ? "Folder linked" : `${fresh.length} folders linked`, [...fresh, "Nothing was copied; its files show up in Clips."].join("\n"));
    },
    [patchSettings, pushToast],
  );
  const unlinkLibraryFolder = useCallback(
    async (dir: string) => {
      const cur = settingsRef.current.libraryFolders ?? [];
      await patchSettings({ libraryFolders: cur.filter((f) => !pathSame(f, dir)) });
    },
    [patchSettings],
  );

  // Folders changed: rescan so their clips appear (or disappear) right away.
  const folderKey = (settings.libraryFolders ?? []).join("|");
  const firstFolderKey = useRef(folderKey);
  useEffect(() => {
    if (folderKey === firstFolderKey.current) return;
    firstFolderKey.current = folderKey;
    void refreshClips();
  }, [folderKey, refreshClips]);

  const restarting = useRef(false);
  const restartEngine = useCallback(async () => {
    // A second click while this runs (or while its question is open) does nothing.
    if (restarting.current) return;
    restarting.current = true;
    try {
      setBusy(true);
      try {
        // The replay keeps what it holds: a save right after also saves the
        // part from before the restart as its own clip.
        const next = await lastshot.restartBuffer(settings.bufferSeconds, settings.targetFps);
        setStats(next);
        pushToast("ok", "Instant replay restarted", `${next.encoder.friendly_name}. The replay kept what it had.`);
      } catch (e) {
        // A screen recording runs: the restart waits for it (never cut off).
        if (errText(e).startsWith("Applies when the recording stops")) {
          pushToast("info", "Applies after the recording", errText(e));
          return;
        }
        pushToast("err", "Could not restart instant replay", errText(e));
      } finally {
        setBusy(false);
      }
    } finally {
      restarting.current = false;
    }
  }, [settings.bufferSeconds, settings.targetFps, pushToast]);

  const openClip = useCallback((clip: ClipMetadata) => {
    setActiveClip(clip);
    setActiveFlushMs(undefined);
    // Opening a clip ends any in-flight batch selection.
    dispatchSelection({ type: "clear" });
    setConfirmDeleteSelection(false);
    setTagAction(null);
  }, []);

  // The newest list for callbacks that must keep their identity.
  const clipsRef = useRef(clips);
  clipsRef.current = clips;
  const copyClip = useCallback(
    async (clip: ClipMetadata) => {
      try {
        await lastshot.copyClip(clip.path);
        // Over the share limit (Discord free: 10 MB) the paste would be refused
        // there: one quiet line, and the smaller copy one click away.
        const over = native ? overLimitNote(clip.size_bytes, settingsRef.current.shareSizeMb) : null;
        pushToast(
          "ok",
          native ? "Video copied to clipboard" : "Path copied",
          native ? (over ? `${over} · paste it into Explorer, or make it fit.` : "Paste it straight into Discord or Explorer.") : clip.path,
          over ? { label: "Make it fit", run: () => void shareClipRef.current?.(clip) } : undefined,
          undefined,
          native ? clip.path : undefined,
        );
      } catch (e) {
        pushToast("err", "Could not copy the video", errText(e));
      }
    },
    [native, pushToast],
  );

  /**
   * Shares a clip (or the start..end part of it): if it already fits under the
   * size limit it is copied as is, otherwise a smaller copy is made and put on
   * the clipboard, ready to paste into Discord.
   */
  const shareClip = useCallback(
    async (clip: ClipMetadata, range?: { start: number; end: number }) => {
      const limitMb = settingsRef.current.shareSizeMb;
      const whole =
        !range || (range.start <= 0.05 && range.end >= clip.duration_seconds - 0.05);
      if (whole && clip.size_bytes <= limitMb * 1_000_000) {
        await copyClip(clip);
        return;
      }
      shareStart.current.set(clip.path, Date.now());
      setShareProgress((m) => new Map(m).set(clip.path, 0));
      pushToast(
        "info",
        `Shrinking to ${limitMb} MB…`,
        "Keep playing or browsing; it lands on the clipboard when done.",
      );
      try {
        await runJob({ label: `Shrinking to ${limitMb} MB`, detail: clip.file_name, tab: tabRef.current, cancel: () => lastshot.cancelShrink(clip.path) }, async (j) => {
          const off = await lastshot.onShrinkProgress((e) => (e.path === clip.path ? shrinkEvent(j, e) : undefined));
          try {
            const r = await lastshot.shrinkClip(clip.path, {
              start: whole ? undefined : range?.start,
              end: whole ? undefined : range?.end,
              copy: true,
              keep: false,
            });
            if (r.copy_warning) {
              // The file is made; only the clipboard failed. Show where it is.
              setJobResult(j.id, `Made · ${formatBytes(r.size_bytes)} · not copied`);
              pushToast("err", "Made the file, but it is not on the clipboard", r.copy_warning, { label: "Show", run: () => void lastshot.revealClip(r.path).catch(() => undefined) }, undefined, r.path);
            } else {
              setJobResult(j.id, `Copied · ${formatBytes(r.size_bytes)}`);
              pushToast(
                "ok",
                "Ready to paste",
                `${formatBytes(r.size_bytes)} · ${r.engine ? `${r.height}p${r.fps}` : "not re-encoded"} · press Ctrl+V in Discord.${r.note ? ` ${r.note}` : ""}`,
                undefined,
                undefined,
                r.path,
              );
            }
          } finally {
            if (typeof off === "function") off();
          }
        });
      } catch (e) {
        if (e instanceof JobCancelled) pushToast("info", "Shrink cancelled");
        else pushToast("err", "Could not shrink the clip", errText(e));
      } finally {
        setShareProgress((m) => {
          const n = new Map(m);
          n.delete(clip.path);
          return n;
        });
      }
    },
    [copyClip, pushToast],
  );
  shareClipRef.current = (c) => shareClip(c);

  /**
   * Re-encodes an edit (kept parts of one clip, or several clips joined, with
   * an optional crop). `save` makes a new full-quality clip; `share` fits the
   * size limit and lands on the clipboard. Progress shows under `key`.
   */
  const exportEdit = useCallback(
    async (
      segments: ExportSegment[],
      crop: CropRect | null,
      mode: "save" | "share",
      key: string,
    ) => {
      const limitMb = settingsRef.current.shareSizeMb;
      shareStart.current.set(key, Date.now());
      setShareProgress((m) => new Map(m).set(key, 0));
      pushToast(
        "info",
        mode === "share" ? `Shrinking to ${limitMb} MB…` : "Saving the edit…",
        mode === "share"
          ? "Keep playing or browsing; it lands on the clipboard when done."
          : "Keep playing or browsing; the new clip shows up in Clips when done.",
      );
      try {
        const r = await runJob(
          { label: mode === "share" ? `Shrinking to ${limitMb} MB` : "Saving the edit", detail: segments[0]?.path.split(/[\\/]/).pop(), tab: tabRef.current, cancel: () => lastshot.cancelShrink(key) },
          async (j) => {
            const off = await lastshot.onShrinkProgress((e) => (e.path === key ? shrinkEvent(j, e) : undefined));
            try {
              return await lastshot.exportClip({
                segments,
                crop,
                mode,
                copy: mode === "share",
                progressKey: key,
              });
            } finally {
              if (typeof off === "function") off();
            }
          },
        );
        if (mode === "share" && r.copy_warning) {
          pushToast("err", "Made the file, but it is not on the clipboard", r.copy_warning, { label: "Show", run: () => void lastshot.revealClip(r.path).catch(() => undefined) }, undefined, r.path);
        } else if (mode === "share") {
          pushToast(
            "ok",
            "Ready to paste",
            `${formatBytes(r.size_bytes)} · ${r.height}p${r.fps} · press Ctrl+V in Discord.${r.note ? ` ${r.note}` : ""}`,
            undefined,
            undefined,
            r.path,
          );
        } else {
          pushToast(
            "ok",
            "Saved as a new clip",
            `${r.file_name} · ${formatDuration(r.duration_seconds)} · ${r.width}×${r.height}`,
            undefined,
            undefined,
            r.path,
          );
          await refreshClips();
        }
      } catch (e) {
        if (e instanceof JobCancelled) pushToast("info", "Cancelled");
        else pushToast("err", mode === "share" ? "Could not shrink the clip" : "Could not save the edit", errText(e));
      } finally {
        setShareProgress((m) => {
          const n = new Map(m);
          n.delete(key);
          return n;
        });
      }
    },
    [pushToast, refreshClips],
  );

  const takeScreenshot = useCallback(() => {
    void lastshot.startSnip().catch((e) => pushToast("err", "Could not take the screenshot", errText(e)));
  }, [pushToast]);


  // Read through a ref so `deleteClip` stays referentially stable (the gallery
  // is memoised) — the closure only needs the *current* activeClip at call time.
  const activeClipRef = useRef(activeClip);
  activeClipRef.current = activeClip;

  const toggleFavorite = useCallback(
    async (clip: ClipMetadata) => {
      const next = !clip.favorite;
      // Optimistic update: the gallery feels instant, the sidecar persists.
      library.patch([clip.path], (c) => ({ ...c, favorite: next }));
      setActiveClip((c) => (c && c.path === clip.path ? { ...c, favorite: next } : c));
      try {
        await lastshot.setClipFavorite(clip.path, next);
        pushToast(
          "ok",
          next ? "Added to Starred" : "Removed from Starred",
          clip.title,
        );
      } catch (e) {
        pushToast("err", "Could not star the clip", errText(e));
      }
    },
    [pushToast],
  );




  const openExternalClip = useCallback(
    async (clip: ClipMetadata) => {
      try {
        await lastshot.openClip(clip.path);
        if (!native) pushToast("info", "No external player in browser preview", shownPath(clip.path));
      } catch (e) {
        pushToast("err", "Could not open clip", errText(e));
      }
    },
    [native, pushToast],
  );



  // ---------------------------------------------------------------- derived
  const replay = replayStatus(stats);
  const pill = replayPill(replay);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    // A persisted game/tag filter may point at a game or tag that no longer
    // exists (renamed exe, clips deleted) — fall back so the library never
    // looks mysteriously empty after a restart.
    const activeGameFilter =
      gameFilter === "all" || clips.some((c) => c.game === gameFilter) ? gameFilter : "all";
    const activeTagFilter =
      tagFilter && clips.some((c) => c.tags.includes(tagFilter)) ? tagFilter : null;
    const activeFolderFilter =
      folderFilter === "all" || folderFilter === "save" || clips.some((c) => matchesFolder(c, folderFilter))
        ? folderFilter
        : "all";
    const list = clips.filter((c) => {
      const matchesQuery =
        !q || c.title.toLowerCase().includes(q) || c.file_name.toLowerCase().includes(q);
      const matchesAudio = !audioOnly || c.has_audio;
      const matchesGame = activeGameFilter === "all" || c.game === activeGameFilter;
      const matchesFav = !favOnly || c.favorite;
      const matchesTag = !activeTagFilter || c.tags.includes(activeTagFilter);
      const inFolder = matchesFolder(c, activeFolderFilter);
      return matchesQuery && matchesAudio && matchesGame && matchesFav && matchesTag && inFolder;
    });
    const sorted = [...list];
    switch (sortKey) {
      case "oldest":
        sorted.sort((a, b) => a.created_unix_ms - b.created_unix_ms);
        break;
      case "largest":
        sorted.sort((a, b) => b.size_bytes - a.size_bytes);
        break;
      case "smallest":
        sorted.sort((a, b) => a.size_bytes - b.size_bytes);
        break;
      case "longest":
        sorted.sort((a, b) => b.duration_seconds - a.duration_seconds);
        break;
      case "shortest":
        sorted.sort((a, b) => a.duration_seconds - b.duration_seconds);
        break;
      default:
        sorted.sort((a, b) => b.created_unix_ms - a.created_unix_ms);
    }
    return sorted;
  }, [clips, query, audioOnly, gameFilter, favOnly, tagFilter, sortKey, folderFilter]);


  // The visible order for shift-click ranges. Kept in a ref so the selection
  // click handler stays referentially stable (the gallery is memoised) while
  // still reading the freshest filter/sort at click time.
  // Set by the file-manager view (its visible order).
  const filteredPathsRef = useRef<string[]>([]);

  // ------------------------------------------------- file-manager library
  // The explorer does folders, search and sorting itself; the star / tag /
  // game / sound filters still apply.
  // Each Clips tab goes where its address says (back, forward, the address
  // bar, a link) and reports where it went (a step in the tab's history).
  const explorerReqs = useRef(new Map<TabId, { loc: ExplorerLoc; n: number; address: string; at: number; acked?: boolean }>());
  const explorerSaid = useRef(new Map<TabId, string>());
  // Addresses the explorer reported that the layout hasn't shown yet. The
  // layout arrives a moment later, so an older one must not read as "go
  // back there" (that made two places ping-pong and filled the history).
  const explorerEcho = useRef(new Map<TabId, { a: string; t: number }[]>());
  const explorerNavFor = (id: TabId) => {
    const address = tabAddress(id, layout);
    const r = explorerReqs.current.get(id);
    // Its own steps still on their way (2 s at most, so Back is never lost).
    const echo = (explorerEcho.current.get(id) ?? []).filter((e) => Date.now() - e.t < 2000);
    const seen = echo.findIndex((e) => e.a.toLowerCase() === address.toLowerCase());
    explorerEcho.current.set(id, seen >= 0 ? echo.slice(seen + 1) : echo);
    if (seen >= 0 || echo.length) return r;
    if (r?.address === address) return r;
    if (explorerSaid.current.get(id)?.toLowerCase() === address.toLowerCase()) return r;
    const place = explorerPlace(address);
    if (!place) return r;
    const next = { loc: place as ExplorerLoc, n: (r?.n ?? 0) + 1, address, at: Date.now() };
    explorerReqs.current.set(id, next);
    return next;
  };
  const explorerMoved = useRef((id: TabId, loc: ExplorerLoc, fresh: boolean) => void [id, loc, fresh]);
  explorerMoved.current = (id, loc, fresh) => {
    const address = explorerAddress(loc);
    // While the explorer is still on its way to where its address sent it
    // (a new tab reports its start place first), its reports don't count.
    const r = explorerReqs.current.get(id);
    if (r && !r.acked) {
      if (address.toLowerCase() === r.address.toLowerCase()) r.acked = true;
      else if (Date.now() - r.at < 3000) return;
    }
    explorerSaid.current.set(id, address);
    const cur = tabAddress(id, layoutRef.current);
    if (cur.toLowerCase() === address.toLowerCase()) return;
    // Its start place (from a bare lastshot://clips, or when it starts over
    // in the save folder) is no step of its own.
    const replace = !explorerPlace(cur) || (fresh && !r);
    explorerEcho.current.set(id, [...(explorerEcho.current.get(id) ?? []), { a: address, t: Date.now() }].slice(-20));
    void shell.navigate(id, address, replace).catch(() => explorerEcho.current.delete(id));
  };
  const explorerCbs = useRef(new Map<TabId, (loc: ExplorerLoc, fresh: boolean) => void>());
  const explorerOnLocation = (id: TabId) => {
    let f = explorerCbs.current.get(id);
    if (!f) {
      f = (loc: ExplorerLoc, fresh: boolean) => explorerMoved.current(id, loc, fresh);
      explorerCbs.current.set(id, f);
    }
    return f;
  };
  const setExplorerSelection = useCallback((paths: string[], anchor: string | null) => {
    dispatchSelection({ type: "set", paths, anchor });
  }, []);
  const setExplorerOrder = useCallback((paths: string[]) => {
    filteredPathsRef.current = paths;
  }, []);
  const revealPath = useCallback(
    async (path: string) => {
      try {
        await lastshot.revealClip(path);
      } catch (e) {
        pushToast("err", "Could not show the file in its folder", errText(e));
      }
    },
    [pushToast],
  );
  const copyForDiscord = useCallback(
    async (paths: string[]) => {
      if (!paths.length) return;
      try {
        await lastshot.copyClips(paths);
        const total = paths.reduce((n, p) => n + (clipsRef.current.find((c) => c.path === p)?.size_bytes ?? 0), 0);
        pushToast("ok", paths.length === 1 ? "Video copied" : `${paths.length} videos copied`, paths.length > 1 && total > 0 ? `${totalSizeNote(paths.length, total)}. Paste straight into Discord or Explorer.` : "Paste straight into Discord or Explorer.", undefined, undefined, paths[0]);
      } catch (e) {
        pushToast("err", paths.length === 1 ? "Could not copy the video" : `Could not copy ${paths.length} videos`, errText(e));
      }
    },
    [pushToast],
  );

  // ------------------------------------------------------ batch selection
  // Set form for O(1) membership tests in the virtualised grid.
  const selectedSet = useMemo(() => new Set(selection.selected), [selection.selected]);

  const setSelectedFavorite = useCallback(
    async (favorite: boolean, only?: string[]) => {
      const paths = only ?? [...selection.selected];
      if (paths.length === 0) return;
      // Optimistic: the gallery updates instantly, the sidecar persists.
      library.patch(paths, (c) => ({ ...c, favorite }));
      setActiveClip((c) => (c && paths.includes(c.path) ? { ...c, favorite } : c));
      try {
        const n = await lastshot.setClipsFavorite(paths, favorite);
        pushToast(
          "ok",
          favorite ? `Added ${n} to Starred` : `Removed ${n} from Starred`,
        );
      } catch (e) {
        pushToast("err", "Could not star the clips", errText(e));
      }
    },
    [selection.selected, pushToast],
  );

  const applyTagToSelection = useCallback(
    async (tag: string, add: boolean, only?: string[]) => {
      const clean = tag.trim().slice(0, 24);
      setTagAction(null);
      setTagInput("");
      if (!clean) return;
      const paths = only ?? [...selection.selected];
      if (paths.length === 0) return;
      if (add) {
        library.patch(paths, (c) => (c.tags.includes(clean) ? c : { ...c, tags: [...c.tags, clean].slice(0, 12) })); // backend caps at MAX_TAGS
      } else {
        library.patch(paths, (c) => ({ ...c, tags: c.tags.filter((t) => t !== clean) }));
      }
      try {
        const n = add
          ? await lastshot.addClipsTag(paths, clean)
          : await lastshot.removeClipsTag(paths, clean);
        pushToast(
          "ok",
          add ? `Tagged ${n} clip${n === 1 ? "" : "s"}` : `Removed #${clean} from ${n} clips`,
        );
      } catch (e) {
        pushToast("err", "Could not update tags", errText(e));
      }
    },
    [selection.selected, pushToast],
  );

  /** Joins the selected clips, oldest first, into one new clip. */
  const joinSelected = useCallback(async (only?: string[]) => {
    const pick = only ?? selection.selected;
    const chosen = clips
      .filter((c) => pick.includes(c.path))
      .sort((a, b) => a.created_unix_ms - b.created_unix_ms);
    if (chosen.length < 2) return;
    await exportEdit(
      chosen.map((c) => ({ path: c.path, start: 0, end: null })),
      null,
      "save",
      "join",
    );
  }, [clips, selection.selected, exportEdit]);

  // ESC clears the selection / exits select mode, file-manager style.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // A dialog or popup that took this Esc must not also clear the selection behind it.
      if (e.defaultPrevented || escOwner()) return;
      if (selectionCount(selection) > 0) dispatchSelection({ type: "clear" });
      setSelectMode(false);
      setConfirmDeleteSelection(false);
      setTagAction(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selection]);

  const totalBytes = useMemo(
    () => clips.reduce((acc, c) => acc + c.size_bytes, 0),
    [clips],
  );

  // Sound the clips lose, per source: which one, why, and when it is back.
  // A source that drops and returns within 4 s (a device flap, a Bluetooth
  // profile switch) gets no toast at all; a lasting one gets one, with the fix
  // button for its kind (a blocked mic offers Windows' privacy page).
  const shownAudio = useRef<string | null>(null);
  const audioKey = stats.audio_sources ? problemKey(stats.audio_sources) : (stats.audio_error ?? "");
  const wantsSound = settings.captureSystemAudio || settings.captureMicrophone;
  useEffect(() => {
    const cur = audioKey || null;
    const t = window.setTimeout(() => {
      const prev = shownAudio.current;
      if (cur === prev) return;
      shownAudio.current = cur;
      const st = statsRef.current;
      if (cur) {
        const src = st.audio_sources;
        const lost = src
          ? [
              src.pc.wanted && src.pc.state === "failed" ? `PC sound: ${src.pc.note ?? "not recorded"}` : null,
              src.mic.wanted && src.mic.state === "failed" ? `Microphone: ${src.mic.note ?? "not recorded"}` : null,
            ].filter((x): x is string => !!x)
          : [];
        const raw = st.audio_error ?? cur;
        const { ex, action } = errorToast(raw, { context: /microphone/i.test(raw) ? "microphone" : undefined });
        const title =
          lost.length === 2 ? "Clips have no sound right now" : lost[0]?.startsWith("PC") ? "Clips have no PC sound right now" : lost.length ? "Clips have no mic right now" : "Sound is not being recorded";
        pushToast("warn", title, `${lost.length ? lost.join(" ") : ex.text} Until then, clips are saved without that sound and say what they missed.`, action);
      } else if (prev && wantsSound) {
        const back = prev.includes("pc:") && prev.includes("mic:") ? "PC sound and mic are" : prev.startsWith("mic:") ? "Your mic is" : "PC sound is";
        pushToast("ok", "Sound is back", `${st.audio_sources ? back : "Sound is"} recorded again.`);
      }
    }, 4000);
    return () => window.clearTimeout(t);
  }, [audioKey, wantsSound, pushToast]);

  // Persist the gallery view whenever any filter / sort / compact option
  // changes, so reopening the app lands exactly where the user left it.
  useEffect(() => {
    saveGalleryState({ query, gameFilter, sortKey, audioOnly, favOnly, tagFilter, compact });
  }, [query, gameFilter, sortKey, audioOnly, favOnly, tagFilter, compact]);

  // A different filter/sort produces a different result set — jump back to the
  // first page so the new list is explored from the top.
  useEffect(() => {
    setVisibleCount(GALLERY_PAGE_SIZE);
  }, [query, gameFilter, sortKey, audioOnly, favOnly, tagFilter, folderFilter]);

  // Infinite scroll: a sentinel below the grid auto-loads the next page as it
  // nears the viewport bottom (480 px pre-load keeps scrolling smooth). The
  // observer is recreated whenever the filtered total changes so it always
  // compares against the current count; once everything is loaded the sentinel
  // unmounts and the observer disconnects. The LOAD MORE button below stays as
  // the explicit fallback, and the virtualised grid keeps revealed pages
  // DOM-light either way.
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        setVisibleCount((c) => (c >= filtered.length ? c : c + GALLERY_PAGE_SIZE));
      },
      { rootMargin: "0px 0px 480px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [filtered.length]);

  // The engine reports this while running; before a start we infer it from the
  // capture monitor's adapter so Settings can explain the iGPU cap right away.
  const integratedGpu = useMemo(() => {
    const active =
      monitors.find((m) => m.index === settings.monitorIndex) ??
      monitors.find((m) => m.primary) ??
      monitors[0];
    return isIntegratedAdapter(active?.adapter);
  }, [monitors, settings.monitorIndex]);

  // Pinned pictures: count, "show the panel" (tray, a frame's bar), and
  // pictures pasted with Ctrl+V.
  useEffect(() => {
    if (!native) return;
    let alive = true;
    const offs: Array<() => void> = [];
    const keep = (p: Promise<() => void>) => void p.then((u) => (alive ? offs.push(u) : u()));
    void popFrames.list().then((l) => alive && setFrameCount(l.length));
    keep(popFrames.onChange((l) => setFrameCount(l.length)));
    // "Show Pinned pictures" (tray, a frame's bar) opens it in the main window.
    if (primary) keep(popFrames.onPanel(() => setFramesOpen(true)));
    const paste = (e: ClipboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const file = Array.from(e.clipboardData?.items ?? [])
        .find((i) => i.kind === "file" && isPictureType(i.type))
        ?.getAsFile();
      if (!file) return;
      e.preventDefault();
      void popOutPicture(file, "Pasted picture").catch((err) => pushToast("err", "Could not pin the picture", errText(err)));
    };
    window.addEventListener("paste", paste);
    // Pictures dragged in from Explorer or a browser (the window takes
    // HTML drops, so files arrive as File objects).
    const over = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      }
    };
    /** Opens what a drop planned: tabs for media and folders (at `slot` on the tab bar), the Editor for projects. */
    const openPlan = async (plan: DropPlan, onBar: { slot: number; ids: string[] } | null, sure = false, separate = false) => {
      // Several files dropped together are ONE viewer tab with them as its playlist (Shift: a tab each).
      const together = !separate && plan.media.length > 1;
      const tabs = [...(together ? plan.media.slice(0, 1) : plan.media), ...plan.folders];
      // Ask first above a handful (the shell's native question box is not used): a toast with the button.
      if (tabs.length > MANY_TABS && !sure) {
        pushToast("info", `Open ${tabs.length} tabs?`, "That many files were dropped. Each opens in its own tab.", { label: `Open all ${tabs.length}`, run: () => void openPlan(plan, onBar, true, separate) });
        return;
      }
      if (plan.projects.length) sendToEditor(plan.projects, { mode: "open" });
      let after: TabId | null = onBar && onBar.slot > 0 ? (onBar.ids[onBar.slot - 1] ?? null) : null;
      let first = true;
      for (const address of tabs) {
        try {
          let id: TabId | null = null;
          if (onBar || together) {
            id = await shell.open(address, { at: first ? "tab" : "background", from: tabRef.current, after });
            if (onBar && first && !after) await shell.moveTab(id, myLabel(), 0);
            after = id;
          } else if (!first || plan.folders.includes(address)) {
            await shell.open(address, { at: first ? "tab" : "background", from: tabRef.current, after });
          } else {
            await openViewer(address);
          }
          if (together && first && id) offerQueue(id, plan.media);
        } catch (err) {
          pushToast("err", `Could not open ${address.split("\\").pop()}`, errText(err), { label: "Try again", run: () => void openPlan({ ...plan, media: [address], folders: [], projects: [] }, onBar, true, true) });
        }
        first = false;
      }
    };
    const drop = (e: DragEvent) => {
      if (e.defaultPrevented) return; // handled by the part under the mouse
      const dt = e.dataTransfer;
      const fileList = Array.from(dt?.files ?? []);
      const out = draggedOut();
      if (!fileList.length && !out.length) return;
      e.preventDefault(); // never let the window open the file itself
      const target = e.target as HTMLElement | null;
      const onBarEl = !!target?.closest?.('[data-testid="titlebar"]');
      const tabEl = target?.closest?.('[role="tab"]') as HTMLElement | null;
      const rects = tabRects();
      const slot = dropSlot(e.clientX, rects.rects, rects.pinned);
      const shiftKey = e.shiftKey;
      const resolved = readDrop(dt); // reads the files now, while the drop is live
      void (async () => {
        const read = await resolved;
        let items = read.items;
        if (!items.length && out.length) {
          // The drag came from our own Files or a clip card: the paths it carried.
          items = await Promise.all(out.map(async (path) => ({ path, dir: await files.listDir(path).then(() => true, () => false) })));
        }
        if (!items.length) {
          // The window could not read the paths (a browser preview, an old WebView2).
          const pics = fileList.filter((f) => isPictureType(f.type));
          if (pics.length && !onBarEl) {
            void popOutMany(pics, (f) => popOutPicture(f), askManyFrames, (m) => pushToast("err", "Could not pin the picture", m));
          } else {
            pushToast("warn", `Could not read ${fileList.length === 1 ? fileList[0].name : "the dropped files"}`, dropFailText(read.why));
          }
          return;
        }
        if (document.querySelector('[role="dialog"][aria-modal="true"]')) {
          pushToast("info", "Close the open window first", "Then drop the files again.");
          return;
        }
        const plan = planDrop(items);
        const bad = rejectedMessage(plan.rejected, items.length);
        // On the Editor's tab they go into the Editor; on a gap or another tab they open as tabs.
        if (onBarEl && tabEl && tabKind(tabEl.dataset.tab ?? "", layoutRef.current) === "editor") {
          const paths = [...plan.media, ...plan.projects];
          if (paths.length) sendToEditor(paths);
          if (plan.folders.length) pushToast("info", "Folders can't go into the Editor", "Drop them on a gap between tabs to open them in Files.");
        } else if (onBarEl) {
          await openPlan(plan, { slot, ids: rects.ids }, false, shiftKey);
        } else {
          // Pictures dropped on a page pop out as frames (as before); the rest open as tabs.
          const pics = plan.media.filter((p) => PICTURE_FILE.test(p));
          if (pics.length) void popOutMany(pics, popOutPicturePath, askManyFrames, (m) => pushToast("err", "Could not pin the picture", m));
          await openPlan({ ...plan, media: plan.media.filter((p) => !PICTURE_FILE.test(p)) }, null, false, shiftKey);
        }
        if (bad) pushToast("warn", bad.title, bad.body);
      })();
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      alive = false;
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
      window.removeEventListener("paste", paste);
      offs.forEach((u) => u());
    };
  }, [native, pushToast, primary, sendToEditor, openViewer]);

  // ------------------------------------------------ app-wide shortcuts
  const scaleBy = (step: number) => {
    const cur = settingsRef.current.uiScale ?? 1;
    let i = UI_SCALES.findIndex((v) => v >= cur - 0.001);
    if (i < 0) i = UI_SCALES.length - 1;
    const exact = Math.abs(UI_SCALES[i] - cur) < 0.001;
    const next = step === 0 ? 1 : UI_SCALES[Math.max(0, Math.min(UI_SCALES.length - 1, step > 0 ? (exact ? i + 1 : i) : i - 1))];
    if (Math.abs(next - cur) < 0.001) return;
    void patchSettings({ uiScale: next });
    const back = keyHint(APP_SCOPE, "ui-reset");
    pushToast("info", `Interface size ${Math.round(next * 100)}%`, step === 0 ? undefined : back ? `${back} goes back to 100% (also in the ? menu).` : "The ? menu goes back to 100%.");
  };
  const tabKeys = Array.from({ length: 9 }, (_, i) => ({
    ...ak(`tab-${i + 1}`),
    inText: true,
    when: () => i === 8 || i < myTabsRef.current.length,
    run: () => {
      const list = myTabsRef.current;
      const t = i === 8 ? list[list.length - 1] : list[i];
      if (t) goTab(t);
    },
  }));
  const moveErr = (e: unknown) => pushToast("err", "Could not move the tab", errText(e));
  const closeTab = (t: TabId) => {
    if ((layoutRef.current.pinned ?? []).includes(t)) return; // pinned: unpin first (the menu, Delete and middle-click agree)
    if (fullTab === t) leaveFullscreen();
    // The window's last tab: the window goes (or hides), so a toast here would not be seen.
    const working = busyTabs().has(t) && myTabsRef.current.length > 1;
    void shell
      .closeTab(t)
      .then(() => {
        setLoaded((l) => {
          if (!l.has(t)) return l;
          const n = new Set(l);
          n.delete(t);
          return n;
        });
        if (working) pushToast("info", "The job keeps running", "Its tab is closed; see the jobs button in the toolbar.", { label: "Show jobs", run: () => window.dispatchEvent(new Event("lastshot:show-jobs")) });
      })
      .catch((e) => {
        // The main window's last tab is not refused: the shell closes the window (like a browser).
        pushToast("err", "Could not close the tab", errText(e));
      });
  };
  const closeOthers = (keep: TabId) => {
    const pinnedNow = new Set(layoutRef.current.pinned ?? []);
    for (const t of myTabsRef.current) if (t !== keep && !pinnedNow.has(t)) closeTab(t);
  };
  const reopenTab = () =>
    void shell
      .reopenClosed()
      .then((id) => {
        if (!id) pushToast("info", "No closed tabs to bring back");
      })
      .catch((e) => pushToast("err", "Could not reopen the tab", errText(e)));
  const unloadTabs = (t: TabId, others: boolean) => {
    const busy = busyTabs();
    setLoaded((l) => {
      const n = new Set(l);
      const gone: TabId[] = [];
      for (const x of others ? myTabsRef.current.filter((y) => y !== t) : [t])
        if (x !== tabRef.current && !busy.has(x) && n.delete(x)) gone.push(x);
      if (gone.length) setDropped((d) => new Set([...d, ...gone]));
      return n;
    });
  };
  /** Ctrl+Shift+PgUp / PgDn: the current tab one place left or right (pinned tabs stay among the pinned). */
  const moveTabBy = (d: -1 | 1) => {
    const tabs = [...myTabsRef.current];
    const i = tabs.indexOf(tabRef.current);
    const pinned = layoutRef.current.pinned ?? [];
    const j = i + d;
    if (i < 0 || j < 0 || j >= tabs.length || pinned.includes(tabs[i]) !== pinned.includes(tabs[j])) return;
    [tabs[i], tabs[j]] = [tabs[j], tabs[i]];
    void shell.reorder(tabs).catch(moveErr);
  };
  const duplicateTab = (t: TabId) => {
    void shell.duplicate(t).catch((e) => pushToast("info", "Can't duplicate this tab", errText(e)));
  };
  const openFileInViewer = async () => {
    try {
      const picked = await open({
        multiple: true,
        filters: [
          { name: "Videos, sound and pictures", extensions: ["mp4", "mov", "mkv", "webm", "m4v", "mp3", "m4a", "aac", "wav", "flac", "ogg", "oga", "opus", "png", "jpg", "jpeg", "gif", "webp", "bmp", "avif"] },
          { name: "All files", extensions: ["*"] },
        ],
      });
      const list = Array.isArray(picked) ? picked : picked ? [picked] : [];
      for (const [i, f] of list.entries()) await openViewer(String(f), { newTab: i > 0 });
    } catch (e) {
      pushToast("err", "Could not open the file", errText(e));
    }
  };
  function leaveFullscreen() {
    setFullTab(null);
    void window.__TAURI__?.core.invoke("shell_window_fullscreen", { on: false }).catch(() => undefined);
  }
  const setViewerFullscreen = (t: TabId, on: boolean) => {
    if (!on) return leaveFullscreen();
    setFullTab(t);
    void window.__TAURI__?.core.invoke("shell_window_fullscreen", { on: true }).catch(() => undefined);
  };
  // Leaving the viewer tab leaves full screen.
  useEffect(() => {
    if (fullTab && fullTab !== tab) leaveFullscreen();
  }, [tab, fullTab]); // eslint-disable-line react-hooks/exhaustive-deps
  // Auto-unload: tabs not looked at for N minutes (Settings > App).
  useEffect(() => {
    const mins = settings.tabUnloadMinutes ?? 0;
    if (!mins) return;
    const t = window.setInterval(() => {
      const busy = busyTabs();
      const cutoff = Date.now() - mins * 60_000;
      setLoaded((l) => {
        const drop = [...l].filter((x) => x !== tabRef.current && !busy.has(x) && (lastSeen.current.get(x) ?? 0) < cutoff);
        if (!drop.length) return l;
        const n = new Set(l);
        drop.forEach((x) => n.delete(x));
        setDropped((d) => new Set([...d, ...drop]));
        return n;
      });
    }, 30_000);
    return () => window.clearInterval(t);
  }, [settings.tabUnloadMinutes]);
  // ------------------------------------------------ new tab & address bar
  /**
   * Opens a new-tab page. Like Chrome: the + button and a middle-click on the
   * empty strip put it at the end; Ctrl+T and "New tab to the right" put it
   * next to the current tab.
   */
  const newTab = (where: "end" | "next" = "next", after?: TabId) => {
    if (!lastshot.isTauri()) return;
    const mine = myTabsRef.current;
    focusAddress.current = true;
    void shell
      .open(HOME, { at: "tab", from: tabRef.current, after: where === "end" ? mine[mine.length - 1] : (after ?? tabRef.current) })
      .catch(moveErr);
  };
  /** A new window with a new tab (Ctrl+N). */
  const newWindow = () => {
    if (!lastshot.isTauri()) return;
    void shell.open(HOME, { at: "window", from: tabRef.current }).catch(moveErr);
  };
  // A new tab (Home) comes with the address bar ready to type in, like a browser's.
  const focusAddress = useRef(false);
  // A folder page draws its own address bar (path pieces, search) in the toolbar.
  const [addressHost, setAddressHost] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!focusAddress.current || tabKind(tab, layout) !== "home") return;
    focusAddress.current = false;
    window.setTimeout(() => addressRef.current?.focus(), 30);
  }, [tab, layout]);
  /** Opens a file in the viewer; from Home, in its place. */
  /** A viewer opened from Files in the same tab goes back there (Esc, its Back button), where you were. */
  const backToFiles = (id: TabId): { onBack?: () => void; backLabel?: string } => {
    const l = layoutRef.current;
    const h = l.tabs?.[id];
    const prev = h && h.at > 0 ? h.history[h.at - 1] : null;
    if (!prev || pageOf(prev).kind !== "explorer" || tabKind(id, l) !== "viewer") return {};
    return {
      onBack: () => {
        returnToFile(pageOf(tabAddress(id, layoutRef.current)).path ?? null);
        void shell.go(id, -1).catch(() => undefined);
      },
      backLabel: "Clips",
    };
  };
  // The viewer's Folder tab (Files in its side panel). One stable function per
  // data change, so the big list does not redraw on every App render (stats
  // ticks); the actions are read through a ref, always the latest.
  const sideActs = useRef({ openViewer, sendToEditor, openExternalClip, revealPath, copyForDiscord, shareClip, popOutClip, toggleFavorite, refreshClips, pushToast, linkLibraryFolders, unlinkLibraryFolder, setSelectedFavorite, applyTagToSelection, joinSelected });
  sideActs.current = { openViewer, sendToEditor, openExternalClip, revealPath, copyForDiscord, shareClip, popOutClip, toggleFavorite, refreshClips, pushToast, linkLibraryFolders, unlinkLibraryFolder, setSelectedFavorite, applyTagToSelection, joinSelected };
  const libraryFolders = settings.libraryFolders;
  const sideBase = useMemo(
    () => ({
      clips,
      saveDir: settings.outputDir,
      externals: libraryFolders ?? [],
      loading: loadingClips,
      onOpen: (c: ClipMetadata) => void sideActs.current.openViewer(c.path, { newTab: true, background: true }),
      onEdit: (c: ClipMetadata) => sideActs.current.sendToEditor([c.path], { mode: "open" }),
      onPlay: (c: ClipMetadata) => sideActs.current.openExternalClip(c),
      onReveal: (p: string) => sideActs.current.revealPath(p),
      onCopyForDiscord: (paths: string[]) => sideActs.current.copyForDiscord(paths),
      onShare: (c: ClipMetadata) => void sideActs.current.shareClip(c),
      onPopOut: native ? (c: ClipMetadata) => void sideActs.current.popOutClip(c).catch((e: unknown) => sideActs.current.pushToast("err", "Could not pin the clip", errText(e))) : undefined,
      onAddToEditor: (paths: string[]) => sideActs.current.sendToEditor(paths, { mode: "add" }),
      onToggleFavorite: (c: ClipMetadata) => sideActs.current.toggleFavorite(c),
      // The side list's own selection: star, tag and join act on what is selected there.
      onStarSelected: (on: boolean, paths: string[]) => void sideActs.current.setSelectedFavorite(on, paths),
      onTagSelected: (tag: string, add: boolean, paths: string[]) => void sideActs.current.applyTagToSelection(tag, add, paths),
      onJoinSelected: (paths: string[]) => void sideActs.current.joinSelected(paths),
      onChanged: () => sideActs.current.refreshClips(),
      onToast: (tone: "ok" | "err" | "warn" | "info", title: string, body?: string) => sideActs.current.pushToast(tone, title, body),
      shareProgress,
      onLinkFolders: native ? (dirs: string[]) => sideActs.current.linkLibraryFolders(dirs) : undefined,
      onUnlinkFolder: (dir: string) => sideActs.current.unlinkLibraryFolder(dir),
      disk: saveDisk,
      onOpenPath: (path: string) => void sideActs.current.openViewer(path, { newTab: true, background: true }),
    }),
    [clips, settings.outputDir, libraryFolders, loadingClips, shareProgress, saveDisk, native],
  );
  const sideBrowser = useCallback(
    (o: SideBrowserArgs) => (
      <Suspense fallback={null}>
        <SideBrowser args={o} base={sideBase} />
      </Suspense>
    ),
    [sideBase],
  );
  const openInViewer = (path: string) => void openViewer(path, { here: tabKind(tabRef.current, layoutRef.current) === "home" });
  const openProject = (path: string) => {
    postToEditor([path], { mode: "open" });
    void goPage(path, hereOrTab());
  };
  /** Where the current tab is (the address bar shows it). */
  const location = tabAddress(tab, layout);
  /** Goes where the address says: a page, a folder, a file; words search the commands. */
  const goAddress = async (raw: string): Promise<boolean> => {
    const a = readAddress(raw);
    if ("text" in a) return false;
    const address = a.open;
    const page = pageOf(address);
    if (page.path && page.kind === "explorer") {
      // A folder opens in Clips, like File Explorer's address bar.
      const isDir = await files.listDir(address).then(
        () => true,
        () => false,
      );
      if (!isDir) {
        pushToast("warn", "Nothing to open there", `${address}\nType a folder, a video, song or picture, or a project (.lsproj).`);
        return true;
      }
    }
    if (page.kind === "editor" && page.path) postToEditor([page.path], { mode: "open" });
    await goPage(address, hereOrTab());
    return true;
  };
  const openAddress = (text?: string) => {
    setOverlayText(text ?? location);
    setOverlay("commands");
  };
  // ------------------------------------------------ back & forward (per tab)
  // Every place a tab shows (a folder, a clip, a settings section) is a step
  // in that tab's history, like a browser tab (kept in shell.rs: it moves
  // with the tab and survives a restart).
  const tabHist = layout.tabs?.[tab];
  const histNow: TabHistory | undefined = tabHist ? { list: tabHist.history, at: tabHist.at } : undefined;
  const travel = (dir: number) => {
    // Back from a viewer opened in place from Files: the same as its Esc / Back button (the last file is selected there).
    if (dir < 0) {
      const b = backToFiles(tabRef.current);
      if (b.onBack) return b.onBack();
    }
    void shell.go(tabRef.current, dir).catch(() => undefined);
  };
  const canBack = !!tabHist && tabHist.at > 0;
  const canForward = !!tabHist && tabHist.at < tabHist.history.length - 1;
  const [histMenu, setHistMenu] = useState<{ x: number; y: number; dir: -1 | 1 } | null>(null);
  // The mouse's back and forward buttons.
  const travelRef = useRef(travel);
  travelRef.current = travel;
  useEffect(() => {
    const up = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      travelRef.current(e.button === 3 ? -1 : 1);
    };
    window.addEventListener("mouseup", up);
    return () => window.removeEventListener("mouseup", up);
  }, []);
  /** The address bar's suggestions for what is typed. */
  const suggest = (text: string): AddressSuggestion[] => {
    const q = text.trim().toLowerCase();
    if (!q) return [];
    const out: AddressSuggestion[] = [];
    const a = readAddress(text);
    if ("open" in a && !/^lastshot:/i.test(a.open)) out.push({ label: a.open, hint: "Open", icon: pageOf(a.open).kind === "explorer" ? "clips" : pageOf(a.open).kind, run: () => void goAddress(text) });
    const l = layoutRef.current;
    const all = l.windows.flatMap((w) => w.tabs);
    for (const pg of [{ kind: "home" as const, address: HOME, name: "Home", icon: "home" }, ...PAGES]) {
      if (!pg.name.toLowerCase().includes(q) && !pg.address.includes(q)) continue;
      const open = pg.kind !== "home" && pg.kind !== "explorer" && all.some((t) => tabKind(t, l) === pg.kind);
      out.push({ label: pg.name, hint: open ? "Switch to tab" : "Open", icon: pg.icon, run: () => void goAddress(pg.address) });
    }
    for (const t of all) {
      const k = tabKind(t, l);
      if (k !== "viewer" && k !== "explorer") continue;
      const title = tabTitle(t, l);
      if (title.toLowerCase().includes(q) || tabAddress(t, l).toLowerCase().includes(q)) out.push({ label: title, hint: "Switch to tab", icon: tabIcon(t, l), run: () => goTab(t) });
    }
    for (const c of clips) {
      if (out.length >= 7) break;
      if (c.file_name.toLowerCase().includes(q)) out.push({ label: c.file_name, hint: c.path, icon: "viewer", run: () => openInViewer(c.path) });
    }
    if ("text" in a) out.push({ label: `Find a command: ${text.trim()}`, icon: "commands", run: () => openAddress(text.trim()) });
    return out;
  };

  const goToAddress = () => {
    if (overlay) return setOverlay(null);
    if (tabKind(tabRef.current, layoutRef.current) === "explorer") window.dispatchEvent(new Event("lastshot:edit-address"));
    else if (addressRef.current && fullTab !== tabRef.current) addressRef.current.focus();
    else openAddress();
  };
  useShortcuts(APP_SCOPE, [
    ...tabKeys,
    { ...ak("address"), inText: true, run: goToAddress },
    // "/" like GitHub and YouTube: only when no box has the cursor (the keys
    // layer skips text fields unless a key says inText).
    { ...ak("address-slash"), run: goToAddress },
    { ...ak("tab-search"), inText: true, run: () => setTabSearchAsk((n) => n + 1) },
    { ...ak("back"), run: () => travel(-1) },
    { ...ak("forward"), run: () => travel(1) },
    ...(native
      ? [
          { ...ak("new-tab"), inText: true, run: () => newTab("next") },
          { ...ak("open-file"), inText: true, run: () => void openFileInViewer() },
          { ...ak("new-window"), inText: true, run: () => newWindow() },
          { ...ak("move-tab-left"), run: () => moveTabBy(-1) },
          { ...ak("move-tab-right"), run: () => moveTabBy(1) },
        ]
      : []),
    {
      ...ak("close-tab"),
      inText: true,
      // Browser muscle memory: closes from a one-line field too, but not from
      // a multi-line editor, where its text would be lost.
      when: () => {
        const el = document.activeElement as HTMLElement | null;
        return !(el && (el.tagName === "TEXTAREA" || el.isContentEditable));
      },
      run: () => {
        if ((layoutRef.current.pinned ?? []).includes(tabRef.current)) return pushToast("info", "This tab is pinned", "Unpin it to close it.");
        closeTab(tabRef.current);
      },
    },
    { ...ak("reopen-tab"), inText: true, run: () => reopenTab() },
    { ...ak("next-tab"), inText: true, run: () => goTab(cycleTab(myTabsRef.current, tabRef.current, 1)) },
    { ...ak("prev-tab"), inText: true, run: () => goTab(cycleTab(myTabsRef.current, tabRef.current, -1)) },
    ...(native
      ? [
          {
            ...ak("tab-new-window"),
            when: () => !primary || myTabsRef.current.length > 1,
            run: () => void shell.moveTab(tabRef.current, primary ? "new" : MAIN).catch(moveErr),
          },
          { ...ak("close-window"), when: () => !primary, run: () => void shell.closeWindow() },
          { ...ak("frames-panel"), run: () => setFramesOpen((o) => !o) },
        ]
      : []),
    { ...ak("go-home"), run: () => goHome() },
    ...PAGES.map((p) => ({ ...ak(`go-${p.icon}`), run: () => goKind(p.kind, p.address) })),
    { ...ak("cheat-sheet"), run: () => setOverlay((o) => (o ? null : "keys")) },
    {
      ...ak("commands"),
      inText: true,
      run: () => {
        setOverlayText(null);
        setOverlay((o) => (o ? null : "commands"));
      },
    },
    { ...ak("ui-bigger"), run: () => scaleBy(1) },
    { ...ak("ui-smaller"), run: () => scaleBy(-1) },
    { ...ak("ui-reset"), run: () => scaleBy(0) },
    { ...ak("screenshot"), run: () => takeScreenshot() },
  ]);
  // The user's keys (main.tsx keeps them current from the app too).
  useEffect(() => setShortcutOverrides(settings.shortcuts), [settings.shortcuts]);

  /** One tab's content. Each open tab keeps its pane (hidden when not
   * showing), so switching never reloads it or stops its work. */
  const renderPane = (id: TabId): React.ReactNode => {
    const kind = tabKind(id, layout);
    if (kind !== "explorer") {
      // The explorer is gone from this tab: a later one starts fresh and is sent
      // where the address says (Back to a folder from Settings went to Recent).
      explorerReqs.current.delete(id);
      explorerSaid.current.delete(id);
      explorerEcho.current.delete(id);
    }
    return kind === "home" ? (
          /* ================================================== HOME VIEW */
          <div className="mx-auto max-w-[1440px] p-5 space-y-5">
            <HomeLauncher
              layout={layout}
              settings={settings}
              onAdd={addModule}
              onChoose={() => setPicking(true)}
              active={id === tab}
              onPage={(address) => void goPage(address, "here")}
              onOpenFile={() => void openFileInViewer()}
              onProject={openProject}
              onReopen={reopenTab}
            />
            <HomeDashboard
              stats={stats}
              settings={settings}
              bar={barState}
              busy={busy}
              eco={ecoState}
              disk={saveDisk}
              recordingSeconds={recordingSeconds}
              onToggleReplay={() => void handleToggle()}
              onSaveReplay={() => void handleSave()}
              onSelectDuration={(sec) => void patchSettings({ bufferSeconds: sec })}
              onPatch={(p) => void patchSettings(p)}
              onStopRecording={() => void stopRecording()}
              onPauseRecording={(p) => void pauseRecording(p)}
              onCancelCountdown={() => void cancelCountdown()}
              onRecordArea={() => void recordArea()}
              onRecordSource={(src) => void recordSource(src)}
              onMarker={() => void addMarker()}
              onDiscardRecording={() => void discardRecording()}
              onShowBar={() => void lastshot.showBar()}
              onScreenshot={takeScreenshot}
              onOpenSettings={openSettingsAt}
              onControlBar={(m) => void patchSettings({ controlBar: m })}
              onOpenClips={() => void goPage("lastshot://clips/all")}
              onOpenAudio={() => void goPage("lastshot://audio")}
            />

            {/* Split Section: Recent Replays (Left) & Live Pipeline Summary (Right) */}
            <div className="grid gap-5 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
              {/* Recent Replays preview */}
              <div className="panel rounded-xl p-5 space-y-4">
                <div className="flex items-center justify-between border-b border-line pb-3">
                  <div className="flex items-center gap-2">
                    <h3 className="text-[13px] font-semibold text-ink">Recent clips</h3>
                    <span className="rounded-full border border-line bg-surface-2 px-2 py-0.5 font-mono text-[10px] text-ink-3">
                      {clips.length} total{sessionSaves > 0 ? ` · ${sessionSaves} this session (${formatBytes(sessionBytes)})` : ""}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void goPage("lastshot://clips/all")}
                    className="text-[12px] font-semibold text-accent-fg hover:text-accent-fg transition-colors"
                  >
                    All clips →
                  </button>
                </div>

                {clips.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-2.5 py-12 text-center">
                    <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-line bg-surface-2 text-ink-3">
                      <svg viewBox="0 0 24 24" className="h-5 w-5 fill-none stroke-current" strokeWidth="1.5">
                        <path d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
                      </svg>
                    </div>
                    <div className="text-[13px] font-semibold text-ink">
                      Ready for your first clip
                    </div>
                    <p className="max-w-xs text-[12px] text-ink-3 leading-relaxed">
                      Turn on instant replay above, play, and press{" "}
                      <kbd className="rounded border border-line-3 bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-ink">
                        {settings.hotkeySave}
                      </kbd>{" "}
                      to save recent gameplay.
                    </p>
                  </div>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2">
                    {clips.slice(0, 4).map((clip) => (
                      <div
                        key={clip.id}
                        onClick={() => setActiveClip(clip)}
                        draggable
                        onDragStart={(e) => {
                          e.preventDefault();
                          // A clip still being written would reach Discord half made.
                          if (clip.writing) return;
                          // Dragging one of several picked clips takes them all.
                          const picked = selectedSet.has(clip.path) ? [...selection.selected] : clip.path;
                          void lastshot.startClipDrag(picked).catch((err) => pushToast("err", "Could not drag", errText(err)));
                        }}
                        title={clip.writing ? "Still being saved" : "Click to open. Drag into Discord or a folder to share the file."}
                        data-fresh={lib.fresh.has(keyOf(clip.path)) || undefined}
                        className={cn(
                          "group relative cursor-pointer rounded-lg border border-line bg-surface-3 overflow-hidden hover:border-accent/60 transition-all",
                          lib.fresh.has(keyOf(clip.path)) && "lib-fresh",
                        )}
                      >
                        <div className="aspect-video w-full bg-surface-4 relative">
                          <LazyThumbnail clip={clip} />
                          {shareProgress.has(clip.path) && (
                            <div className="absolute inset-x-0 bottom-0 z-10 h-0.5 bg-black/40">
                              <div
                                className="h-full bg-accent transition-[width] duration-300"
                                style={{ width: `${(shareProgress.get(clip.path) ?? 0) * 100}%` }}
                              />
                            </div>
                          )}
                          <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-transparent to-transparent pointer-events-none" />
                          <div className="absolute right-2 top-1.5 z-10 flex gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                            <button
                              type="button"
                              title="Opens the folder with the clip selected"
                              onClick={(e) => {
                                e.stopPropagation();
                                void revealPath(clip.path);
                              }}
                              className="rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-semibold text-white hover:bg-accent"
                            >
                              Show in folder
                            </button>
                            <button
                              type="button"
                              title="Open in editor: trim, cut, crop, draw, export"
                              onClick={(e) => {
                                e.stopPropagation();
                                sendToEditor([clip.path], { mode: "open" });
                              }}
                              className="rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-semibold text-white hover:bg-accent"
                            >
                              Edit
                            </button>
                          </div>
                          {!clip.writing && (
                            <span className="absolute bottom-1.5 left-2 font-mono text-[10px] text-white bg-black/75 px-1.5 py-0.5 rounded border border-white/10">
                              {formatDuration(clip.duration_seconds)}
                            </span>
                          )}
                          {/* The clip's own sound check wins over the plain "Audio" tag: a clip that
                              lost its mic says so on the card (and in Clips and the viewer, SoundBadge). */}
                          {!clip.writing && clip.sound_badge ? (
                            <span
                              className="absolute bottom-1.5 right-2 font-mono text-[9px] text-black bg-amber-300/95 px-1 py-0.5 rounded"
                              title={clip.sound_note ?? clip.sound_badge}
                              data-testid="clip-sound-badge"
                            >
                              {clip.sound_badge}
                            </span>
                          ) : (
                            clip.has_audio &&
                            !clip.writing && (
                              <span className="absolute bottom-1.5 right-2 font-mono text-[9px] text-white/90 bg-black/75 px-1 py-0.5 rounded border border-white/10">
                                Audio
                              </span>
                            )
                          )}
                          {clip.game && (
                            <span className="absolute top-1.5 left-2 font-mono text-[9px] text-white bg-black/80 px-1.5 py-0.5 rounded border border-white/10">
                              {clip.game.toUpperCase()}
                            </span>
                          )}
                        </div>
                        <div className="p-2.5">
                          <div className="truncate text-[12px] font-medium text-ink">{clip.title}</div>
                          <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[10px] text-ink-3">
                            <span className="truncate">
                              {formatRelativeTime(clip.created_unix_ms)} · {formatBytes(clip.size_bytes)}
                            </span>
                            <ShareButton
                              clip={clip}
                              limitMb={settings.shareSizeMb}
                              progress={shareProgress.get(clip.path)}
                              onShare={(c) => void shareClip(c)}
                            />
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Quick actions */}
              <div className="panel rounded-xl p-5">
                <div className="border-b border-line pb-3">
                  <h3 className="text-[13px] font-semibold text-ink">Quick actions</h3>
                </div>
                <div className="mt-3 space-y-2">
                  <QuickAction
                    title={`Share the newest clip · ${settings.shareSizeMb} MB`}
                    hint={
                      clips[0]
                        ? shareProgress.has(clips[0].path)
                          ? <>Shrinking… {Math.round((shareProgress.get(clips[0].path) ?? 0) * 100)}%<EtaText p={shareProgress.get(clips[0].path)} id={shareStart.current.get(clips[0].path)} /></>
                          : "Makes it small enough for Discord and copies it. Then press Ctrl+V."
                        : "Use Save replay first."
                    }
                    disabled={!clips[0] || shareProgress.has(clips[0].path)}
                    onClick={() => clips[0] && void shareClip(clips[0])}
                  />
                  <QuickAction
                    title="Open save folder"
                    hint={shownPath(settings.outputDir)}
                    onClick={() => void lastshot.openOutputFolder()}
                  />
                  <QuickAction
                    title="Open screenshots folder"
                    hint={shownPath(screenshotsDir(settings))}
                    onClick={() => void lastshot.openScreenshotsFolder()}
                  />
                </div>
                {saveDisk && (
                  <button
                    type="button"
                    onClick={() => goKind("explorer", "lastshot://clips")}
                    title="See which folders take the space"
                    className="mt-3 block w-full rounded-lg border border-line bg-surface-3 px-3.5 py-2.5 text-left hover:border-accent/50"
                  >
                    <span className="flex items-baseline justify-between text-[12px]">
                      <span className="font-medium text-ink">Space on {saveDisk.root.replace(/\\$/, "")}</span>
                      <span className="font-mono text-[11px] text-ink-3">
                        {formatBytes(saveDisk.freeBytes)} free of {formatBytes(saveDisk.totalBytes)}
                      </span>
                    </span>
                    <span className="mt-1.5 flex h-1.5 overflow-hidden rounded-full bg-surface-4">
                      <span
                        className="h-full bg-accent"
                        style={{ width: `${(totalBytes / Math.max(1, saveDisk.totalBytes)) * 100}%` }}
                      />
                      <span
                        className="h-full bg-ink-4/60"
                        style={{
                          width: `${(Math.max(0, saveDisk.totalBytes - saveDisk.freeBytes - totalBytes) / Math.max(1, saveDisk.totalBytes)) * 100}%`,
                        }}
                      />
                    </span>
                    <span className="mt-1 block text-[11px] text-ink-3">Your clips take {formatBytes(totalBytes)}</span>
                  </button>
                )}
                {(stats.last_error || stats.audio_error) && (
                  <Banner className="mt-3" resetOn={stats.last_error ?? stats.audio_error}>
                    <button
                      type="button"
                      onClick={() => openSettingsAt(stats.last_error ? "recording" : "audio")}
                      className="w-full rounded-lg border border-amber-500/40 bg-amber-500/10 py-2 pl-3 pr-9 text-left text-[11px] text-warn"
                    >
                      {errSentence(stats.last_error ?? stats.audio_error)} · open Settings ›
                    </button>
                  </Banner>
                )}
              </div>
            </div>
          </div>
        ) : kind === "explorer" ? (
          /* ================================================== CLIPS: a file explorer that fills the tab */
          <div className="flex h-full min-h-[460px] flex-col p-3">
            <ClipsExplorer
              clips={clips}
              saveDir={settings.outputDir}
              externals={settings.libraryFolders ?? []}
              loading={loadingClips}
              selected={selectedSet}
              onSelection={setExplorerSelection}
              onOpen={(c, o) => (o?.newTab ? void openViewer(c.path, { newTab: true, background: true }) : modulePrefs.get().openInPlace ? void openViewer(c.path, { here: true }) : openClip(c))}
              onEdit={(c) => sendToEditor([c.path], { mode: "open" })}
              onPlay={openExternalClip}
              onReveal={revealPath}
              onCopyForDiscord={copyForDiscord}
              onShare={(c) => void shareClip(c)}
              onPopOut={native ? (c) => void popOutClip(c).catch((e) => pushToast("err", "Could not pin the clip", errText(e))) : undefined}
              onAddToEditor={(paths) => sendToEditor(paths, { mode: "add" })}
              onToggleFavorite={toggleFavorite}
              onChanged={refreshClips}
              onToast={pushToast}
              onOrder={setExplorerOrder}
              navRequest={explorerNavFor(id)}
              onLocation={explorerOnLocation(id)}
              shareProgress={shareProgress}
              onLinkFolders={native ? linkLibraryFolders : undefined}
              onUnlinkFolder={unlinkLibraryFolder}
              disk={saveDisk}
              onStarSelected={(on) => void setSelectedFavorite(on)}
              onTagSelected={(t, add) => void applyTagToSelection(t, add)}
              onJoinSelected={() => void joinSelected()}
              onOpenPath={(path) => void openViewer(path, { here: modulePrefs.get().openInPlace })}
              addressHost={id === tab ? addressHost : null}
              onOtherAddress={(t) => {
                // Like the toolbar's bar: the best suggestion (a page, an open tab), else the address, else search.
                const best = suggest(t)[0];
                if (best) best.run();
                else void goAddress(t).then((ok) => ok || openAddress(t));
              }}
            />
          </div>
        ) : kind === "editor" ? (
          /* ================================================== EDITOR */
          <div className="h-full min-h-[640px]">
            <EditorView
              clips={clips}
              onToast={pushToast}
              onRendered={() => void refreshClips()}
              onClipsChanged={() => void refreshClips()}
              shareLimitMb={settings.shareSizeMb}
              active={tab === id}
              tabId={id}
            />
          </div>
        ) : kind === "audio" ? (
          /* ================================================== AUDIO */
          <div className="mx-auto max-w-[1440px] p-5">
            <AudioPanel active={tab === id} onToast={pushToast} />
          </div>
        ) : kind === "studio" ? (
          /* ================================================== STUDIO */
          <div className="mx-auto max-w-[1440px] p-5">
            <StudioPanel settings={settings} monitors={monitors} bar={barState} onToast={pushToast} onPatch={(p) => void patchSettings(p)} />
          </div>
        ) : kind === "viewer" ? (
          <ClipViewer
            tabId={id}
            path={pageOf(tabAddress(id, layout)).path ?? ""}
            active={id === tab}
            clips={clips}
            order={() => filteredPathsRef.current}
            fullscreen={fullTab === id}
            onFullscreen={(on) => setViewerFullscreen(id, on)}
            onPath={(np) => void shell.navigate(id, np, true).catch(() => undefined)}
            onToast={pushToast}
            onShare={(c, range) => void shareClip(c, range)}
            onCopy={(c) => void copyClip(c)}
            onToggleFavorite={(c) => void toggleFavorite(c)}
            onReveal={(path) => void revealPath(path)}
            onPopOut={native ? (c) => void popOutClip(c) : undefined}
            onEditor={(paths, mode) => sendToEditor(paths, { mode: mode === "add" ? "bin" : mode })}
            onChanged={() => void refreshClips()}
            onNewWindow={native ? () => void shell.moveTab(id, "new").catch(moveErr) : undefined}
            onClose={() => closeTab(id)}
            {...backToFiles(id)}
            browser={sideBrowser}
          />
        ) : kind === "settings" ? (
          /* ================================================== SETTINGS VIEW */
          <div className="mx-auto max-w-[1180px] p-5">
            <SettingsPanel
              page={pageOf(tabAddress(id, layout)).sub ?? null}
              row={pageOf(tabAddress(id, layout)).hash ?? null}
              onPage={(c) => void shell.navigate(id, `lastshot://settings/${c}`).catch(() => undefined)}
              settings={settings}
              stats={stats}
              monitors={monitors}
              version={APP_VERSION_LABEL}
              native={native}
              power={powerNow}
              onChange={(p) => void patchSettings(p)}
              onApply={patchSettings}
              onRestartEngine={() => void restartEngine()}
              onOpenFolder={() => void lastshot.openOutputFolder()}
              onChooseFolder={() => void chooseOutputFolder()}
              onAddLibraryFolder={() => void addLibraryFolder()}
              onPickFolder={pickFolder}
              onOpenPath={(p) => void lastshot.openFolder(p)}
              updateProgress={updateProgress}
              onCheckForUpdates={() => void checkForUpdates()}
              onOpenScreenshots={() => void lastshot.openScreenshotsFolder()}
              diagnostics={
                <PipelinePanel
                  stats={stats}
                  performanceMode={settings.performanceMode}
                  integratedGpu={stats.integrated_gpu || integratedGpu}
                  onTogglePerformanceMode={() =>
                    void patchSettings({ performanceMode: !settings.performanceMode })
                  }
                  onRestartEngine={() => void restartEngine()}
                />
              }
              profiles={
                <ProfilesPanel
                  settings={settings}
                  foreground={foreground}
                  activeProfileId={activeProfileId}
                  onChange={(p) => void patchSettings(p)}
                  onApplyProfile={(id) => void applyProfile(id)}
                  onSaveProfile={saveProfile}
                  onDeleteProfile={(id) => void deleteProfile(id)}
                  onSetProfileMap={(map) => void setProfileMap(map)}
                  onRefreshForeground={() => void refreshForeground()}
                />
              }
            />
          </div>
        ) : null;
  };

  return (
    <div className="relative flex h-screen w-screen flex-col overflow-hidden bg-app text-ink">
      {fullTab !== tab && (
        <>
          <TitleBar
            onCloseWindow={primary ? undefined : () => void shell.closeWindow()}
            onHelp={setHelpAt}
            onEmptyMenu={setStripMenuAt}
            onEmptyMiddle={native ? () => newTab("end") : undefined}
            tabs={
            <TabStrip
              tabs={myTabs}
              active={tab}
              label={myLabel()}
              layout={layout}
              windows={layout.windows}
              counts={{ clips: clips.length }}
              busy={busyHere}
              unloaded={dropped}
              onSelect={(t) => void goTab(t)}
              onNote={(title, body) => pushToast("info", title, body)}
              onClose={closeTab}
              onCloseOthers={closeOthers}
              onReopen={reopenTab}
              onDuplicate={duplicateTab}
              onUnload={unloadTabs}
              onOpenFile={() => void openFileInViewer()}
              onNewTab={native ? () => newTab("end") : undefined}
              onNewTabAfter={native ? (t) => newTab("next", t) : undefined}
              onMoveBy={moveTabBy}
              searchAsk={tabSearchAsk}
              recording={barState?.recording ? (myTabs.find((t) => tabKind(t, layout) === "home") ?? null) : null}
              native={native}
            />
            }
          />
          <TabToolbar
            canBack={canBack}
            canForward={canForward}
            onBack={() => travel(-1)}
            onForward={() => travel(1)}
            onHistory={(dir, at) => setHistMenu({ ...at, dir })}
            location={location}
            locationKind={tabIcon(tab, layout)}
            onGo={goAddress}
            onSearch={(text) => openAddress(text)}
            suggest={suggest}
            inputRef={addressRef}
            pageAddress={tabKind(tab, layout) === "explorer"}
            addressHost={setAddressHost}
            onMenu={setMoreAt}
            onSettings={MODULE_SETTINGS[tabKind(tab, layout)] ? () => openSettingsAt(MODULE_SETTINGS[tabKind(tab, layout)]!) : undefined}
            settingsTitle={moduleSettingsTitle(tabKind(tab, layout))}
            tools={
          <>
                <button
                  type="button"
                  onClick={() => goHome()}
                  title={
                    (replay.phase === "on"
                      ? `Instant replay is on: ${withKey("save", settings.hotkeySave)}`
                      : replay.phase === "off"
                        ? "Instant replay is off: nothing is kept. Turn it on in Home"
                        : `${pill.text}. ${replayWhy(replay) ?? ""}${replay.can_save ? ` ${withKey("save", settings.hotkeySave)} still saves what it holds.` : ""}`.trim()) +
                    (foreground ? ` · in front: ${foreground.title || foreground.exe}` : "")
                  }
                  className={cn(
                    "flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[11px] font-medium transition-colors",
                    pill.tone === "on"
                      ? "border border-emerald-500/30 bg-emerald-500/10 text-ok hover:bg-emerald-500/15"
                      : pill.tone === "warn"
                        ? "border border-amber-500/30 bg-amber-500/10 text-warn hover:bg-amber-500/15"
                        : "border border-line text-ink-4 hover:text-ink-2",
                  )}
                  data-testid="titlebar-replay"
                  data-phase={replay.phase}
                >
                  <span className={cn("h-1.5 w-1.5 rounded-full", pill.tone === "on" ? "animate-rec bg-emerald-400" : pill.tone === "warn" ? "animate-rec bg-amber-400" : "bg-ink-5")} />
                  <span className="max-[1100px]:hidden">{pill.text}</span>
                  <span className="min-[1101px]:hidden">{pill.short}</span>
                </button>
                {!native && <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[9.5px] text-warn max-[1000px]:hidden">PREVIEW</span>}
            <JobsButton onShow={(j) => j.tab && goTab(j.tab)} />
            <NotificationsButton onOpenFile={(p) => (VIEWABLE.test(p) ? void openViewer(p) : void revealPath(p))} />
            {native && (
              <button
                type="button"
                onClick={() => setFramesOpen((o) => !o)}
                title={withKeys("Pinned pictures: see-through pictures and clips on top of other apps (paste a picture or drop one here)", APP_SCOPE, "frames-panel")}
                aria-label="Pinned pictures"
                className={cn(
                  "relative flex h-7 w-8 items-center justify-center rounded-md transition-colors",
                  framesOpen ? "bg-accent/15 text-accent-fg" : "text-ink-3 hover:bg-surface-2 hover:text-ink",
                )}
              >
                <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.5">
                  <path d="M2 4h8v7H2zM6 2h8v7" />
                </svg>
                {frameCount > 0 && <span className="absolute -right-0.5 -top-0.5 rounded-full bg-accent px-1 font-mono text-[9px] leading-[14px] text-white">{frameCount}</span>}
              </button>
            )}
            <button
              type="button"
              onClick={takeScreenshot}
              title={`${withKey("area", settings.snipKeys?.area)} · ${withKey("hub", settings.hotkeySnip)}`}
              aria-label={ACTIONS.area.label}
              className="flex h-7 items-center gap-1.5 rounded-md bg-accent/12 px-2 text-[12px] font-semibold text-accent-fg transition-colors hover:bg-accent/20"
            >
              <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5">
                <path d="M2 5V3.5A1.5 1.5 0 0 1 3.5 2H5M11 2h1.5A1.5 1.5 0 0 1 14 3.5V5M14 11v1.5a1.5 1.5 0 0 1-1.5 1.5H11M5 14H3.5A1.5 1.5 0 0 1 2 12.5V11" />
              </svg>
              <span className="max-[980px]:hidden">{ACTIONS.area.name}</span>
            </button>
            <button
              type="button"
              onClick={() => void lastshot.openOutputFolder()}
              title={`Open save folder (${shownPath(settings.outputDir)})`}
              aria-label="Open save folder"
              className="flex h-7 w-8 items-center justify-center rounded-md text-ink-3 transition-colors hover:bg-surface-2 hover:text-ink"
            >
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.5">
                <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5H12.5A1.5 1.5 0 0 1 14 6v6.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12.5v-8z" />
              </svg>
            </button>
          </>
            }
          />
        </>
      )}
      {histMenu && (
        <PopMenu
          at={histMenu}
          label={histMenu.dir < 0 ? "Back" : "Forward"}
          onClose={() => setHistMenu(null)}
          items={histAround(histNow, histMenu.dir)
            .slice(0, 12)
            .map((st) => ({
              label: pageTitle(st.loc),
              run: () => void (histNow && shell.go(tabRef.current, st.at - histNow.at).catch(() => undefined)),
            }))}
        />
      )}
      {stripMenuAt && (
        <PopMenu
          at={stripMenuAt}
          label="Tabs"
          onClose={() => setStripMenuAt(null)}
          items={[
            ...(native ? [{ label: "New tab", key: keyHint(APP_SCOPE, "new-tab"), run: () => newTab("end") }] : []),
            { label: "Reopen closed tab", key: keyHint(APP_SCOPE, "reopen-tab"), run: reopenTab },
            { label: "Search tabs", key: keyHint(APP_SCOPE, "tab-search"), run: () => setTabSearchAsk((n) => n + 1) },
          ]}
        />
      )}
      {moreAt && (
        <PopMenu
          at={moreAt}
          label="More"
          onClose={() => setMoreAt(null)}
          items={[
            // Tab commands (New tab, Reopen, Search tabs) live in the Tabs menu and the + button; here only what they do not have.
            ...(native ? [{ label: "New window", key: keyHint(APP_SCOPE, "new-window"), run: newWindow }] : []),
            ...(native && layout.windows.length > 1 ? [{ label: "Bring all windows here", run: () => void shell.gather().catch(moveErr) }] : []),
            "-" as const,
            { label: "Find a command", key: keyHint(APP_SCOPE, "commands"), run: () => setOverlay("commands") },
            "-" as const,
            // Opens at the category of the page it was opened from (APP-MODEL 2.15).
            { label: "Settings", run: () => { const c = MODULE_SETTINGS[tabKind(tabRef.current, layoutRef.current)]; if (c) openSettingsAt(c); else goKind("settings", "lastshot://settings"); } },
            ...(native
              ? [
                  "-" as const,
                  { label: `About: Lastshot ${APP_VERSION_LABEL}`, off: true, run: () => undefined },
                  { label: "Check for updates", run: () => void checkForUpdates() },
                  { label: "Open log folder", run: () => void lastshot.openLogFolder().catch(() => undefined) },
                ]
              : []),
            "-" as const,
            ...(primary
              ? [
                  { label: "Hide to tray (Lastshot keeps running)", run: () => void lastshot.hideToTray() },
                  { label: "Quit Lastshot", danger: true, run: () => askQuitRef.current() },
                ]
              : [{ label: "Close window", run: () => void shell.closeWindow() }]),
          ]}
        />
      )}
      {helpAt && (
        <PopMenu
          at={helpAt}
          label="Help"
          onClose={() => setHelpAt(null)}
          items={[
            { label: "Keyboard shortcuts", key: keyHint(APP_SCOPE, "cheat-sheet"), run: () => setOverlay("keys") },
            { label: "Change shortcuts…", run: () => { const sc = ({ explorer: "clips", viewer: "viewer", editor: "editor" } as Record<string, string>)[tabKind(tabRef.current, layoutRef.current)]; openSettingsAt(sc ? `shortcuts#${sc}` : "shortcuts"); } },
            "-",
            { label: `Increase interface size (now ${Math.round((settings.uiScale ?? 1) * 100)}%)`, key: keyHint(APP_SCOPE, "ui-bigger"), run: () => scaleBy(1) },
            { label: "Decrease interface size", key: keyHint(APP_SCOPE, "ui-smaller"), run: () => scaleBy(-1) },
            { label: "Reset interface size (100%)", key: keyHint(APP_SCOPE, "ui-reset"), off: Math.abs((settings.uiScale ?? 1) - 1) < 0.001, run: () => scaleBy(0) },
            ...(primary ? (["-", { label: "Quit Lastshot", danger: true, run: () => askQuitRef.current() }] as const) : []),
          ]}
        />
      )}



      {/* Main View Area */}
      <main className="relative z-10 flex-1 overflow-hidden">
        {!me && !primary ? (
          /* A new window, before its tabs arrive. */
          <div className="h-full" />
        ) : (
          myTabs
            .filter((id) => id === tab || loaded.has(id))
            .map((id) => (
              <TabActiveContext.Provider key={id} value={id === tab}>
                <div
                  ref={tabKind(id, layout) === "explorer" ? (el) => void (mainRef.current = el) : undefined}
                  className="absolute inset-0 overflow-y-auto"
                  hidden={id !== tab}
                  data-pane={id}
                >
                  <Suspense fallback={null}>{renderPane(id)}</Suspense>
                </div>
              </TabActiveContext.Provider>
            ))
        )}
      </main>

      {/* Toast Notifications: the one live region (the cards inside carry no role of their own). It rides up over the Viewer's bar and the editor's timeline. */}
      <div
        role="log"
        aria-live="polite"
        aria-atomic="false"
        data-testid="toast-stack"
        className={cn(
          "pointer-events-none fixed right-4 z-[60] flex w-80 flex-col gap-2 transition-[bottom] duration-200 motion-reduce:transition-none",
          tabKind(tab, layout) === "editor" ? "bottom-64" : tabKind(tab, layout) === "viewer" ? "bottom-24" : "bottom-4",
        )}
      >
        {barState?.finishing != null && !finishHidden && (
          <div className="animate-toast pointer-events-auto relative flex items-center gap-3 rounded-xl border border-line-3 bg-surface-2 py-2.5 pl-3.5 pr-9">
            <CloseX corner onClick={() => setFinishHidden(true)} testid="toast-x" />
            <span className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-accent border-t-transparent" />
            <div className="min-w-0 flex-1">
              <div className="text-[12px] font-semibold tracking-wide text-ink">
                {barState.finishingLabel ?? "Saving the recording"}…
              </div>
              <div className="mt-1 h-1 overflow-hidden rounded-full bg-surface-3">
                <div
                  className="h-full rounded-full bg-accent transition-[width] duration-300"
                  style={{ width: `${Math.max(4, Math.round((barState.finishing ?? 0) * 100))}%` }}
                />
              </div>
            </div>
          </div>
        )}
        {visibleToasts(toasts).shown.map((t) => (
          <ToastCard key={t.id} toast={t} onClose={closeToast} />
        ))}
        {visibleToasts(toasts).waiting > 0 && (
          <div className="pointer-events-auto self-end rounded-full border border-line-3 bg-surface-2 px-2.5 py-0.5 text-[11px] text-ink-3 shadow-lg" data-testid="toast-waiting">
            +{visibleToasts(toasts).waiting} more waiting
          </div>
        )}
      </div>

      {(framesOpen || framesSeen.current) && (framesSeen.current = true) && (
        <Suspense fallback={null}>
          <FramesPanel open={framesOpen} onClose={() => setFramesOpen(false)} onToast={pushToast} />
        </Suspense>
      )}

      {choiceAsk && (
        <ChoiceDialog
          title={choiceAsk.title}
          body={choiceAsk.body}
          choices={choiceAsk.choices}
          onPick={(v) => {
            choiceAsk.resolve(v);
            setChoiceAsk(null);
          }}
        />
      )}

      <DeleteAskHost />
      <ConfirmHost />
      {overlay && (
        <ShortcutsOverlay
          mode={overlay}
          initial={overlay === "commands" ? (overlayText ?? undefined) : undefined}
          onGo={overlay === "commands" ? goAddress : undefined}
          onClose={() => {
            setOverlay(null);
            setOverlayText(null);
          }}
          onEdit={(scope) => openSettingsAt(scope ? `shortcuts#${scope}` : "shortcuts")}
          context={({ explorer: "clips", viewer: "viewer", editor: "editor" } as Record<string, string>)[tabKind(tab, layout)]}
        />
      )}

      {/* First run: what do you want Lastshot for? */}
      {primary && moduleAsk[0] && <ModuleAsk module={moduleAsk[0].module} waiting={moduleAsk.filter((r) => r.module === moduleAsk[0].module).length} onAnswer={(a) => void answerModuleAsk(a)} />}
      {picking && primary && <ModulePicker settings={settings} onDone={(m) => void applyModules(m)} />}
    </div>
  );
}

/** Decodes a recent-replay thumbnail only while the deck is visible. */
function LazyThumbnail({ clip }: { clip: ClipMetadata }) {
  const [src, setSrc] = useState<string | null>(
    clip.thumbnail ?? getCachedThumbnail(clip.path) ?? null,
  );
  useEffect(() => {
    setSrc(clip.thumbnail ?? getCachedThumbnail(clip.path) ?? null);
    // A clip still being written has no picture yet; it comes when it is done.
    if (clip.thumbnail || clip.writing) return;
    let cancelled = false;
    const ctl = new AbortController();
    const load = () => {
      // Saving happens mid-match with the deck hidden; do not spin up the
      // video decoder until the user actually opens Lastshot.
      if (document.visibilityState !== "visible") return;
      const cached = getCachedThumbnail(clip.path);
      if (cached) {
        setSrc(cached);
        return;
      }
      void thumbFor(clip.path, { signal: ctl.signal }).then((thumb) => {
        if (!cancelled && thumb) setSrc(thumb);
      });
    };
    load();
    document.addEventListener("visibilitychange", load);
    return () => {
      cancelled = true;
      ctl.abort();
      document.removeEventListener("visibilitychange", load);
    };
  }, [clip.path, clip.thumbnail, clip.writing]);

  if (clip.writing) return <SavingBadge clip={clip} />;
  if (src) {
    return <img src={src} alt={clip.title} className="h-full w-full object-cover" />;
  }
  return (
    <div className="absolute inset-0 grid place-items-center bg-surface-2">
      <span className="font-mono text-[9px] text-ink-3">CLIP</span>
    </div>
  );
}


/** Small "Shrink & copy" button used on clip cards. */
function ShareButton({
  clip,
  limitMb,
  progress,
  onShare,
}: {
  clip: ClipMetadata;
  limitMb: number;
  progress: number | undefined;
  onShare: (clip: ClipMetadata) => void;
}) {
  const fits = clip.size_bytes <= limitMb * 1_000_000;
  return (
    <button
      type="button"
      disabled={progress !== undefined}
      onClick={(e) => {
        e.stopPropagation();
        onShare(clip);
      }}
      title={
        fits
          ? `Already under ${limitMb} MB: copies it so you can paste it into Discord.`
          : `Makes a copy under ${limitMb} MB and puts it on the clipboard.`
      }
      className="shrink-0 rounded-md border border-accent/40 bg-accent/10 px-2 py-0.5 font-sans text-[11px] font-semibold text-accent-fg transition-colors hover:bg-accent/20 disabled:cursor-wait"
    >
      {progress !== undefined ? `${Math.round(progress * 100)}%` : fits ? "Copy" : "Shrink & copy"}
    </button>
  );
}

/** One row in the Home quick-actions card. */
function QuickAction({
  title,
  hint,
  kbd,
  disabled,
  onClick,
}: {
  title: string;
  hint?: React.ReactNode;
  kbd?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex w-full items-center justify-between gap-3 rounded-lg border border-line bg-surface-3 px-3.5 py-2.5 text-left transition-colors hover:border-accent/50 hover:bg-surface-2 disabled:cursor-default disabled:opacity-50 disabled:hover:border-line disabled:hover:bg-surface-3"
    >
      <span className="min-w-0">
        <span className="block text-[13px] font-medium text-ink">{title}</span>
        {hint && <span className="mt-0.5 block truncate text-[11px] text-ink-3">{hint}</span>}
      </span>
      {kbd && (
        <kbd className="shrink-0 rounded border border-line-3 bg-surface px-2 py-0.5 font-mono text-[10px] font-semibold text-ink">
          {kbd}
        </kbd>
      )}
    </button>
  );
}
