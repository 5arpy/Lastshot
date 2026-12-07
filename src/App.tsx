import { isTextField } from "./lib/keyFocus";
import { lazy, Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { mirrorWheel, reconcileWheel, setVolumeStyle, type VolumeStyle } from "./lib/valueControl";
import pro from "lastshot-pro";
import HomeDashboard from "./components/HomeDashboard";
const EditorView = lazy(() => import("./editor/EditorView"));
import { hasEditorRequests, onEditorRequest, postToEditor, takeEditorRequests } from "./editor/inbox";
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
import { batchEdits, capToasts, EDIT_GROUP, editGroup, LIST_STEPPED, mergeToast, toastRoom, toastWords, visibleToasts } from "./lib/toasts";
import { recordNotice } from "./lib/notices";
import { replayPill, replayStatus, replayWhy } from "./lib/replayState";
import { fpsNow, keepQuality, limitsWord, pillFps, qualityContext, replayLimits } from "./lib/replayTruth";
import { lengthText } from "./lib/quality";
import NotificationsButton from "./components/NotificationsButton";
import { layerCount } from "./lib/focusTrap";
import { errSentence, errText, type ErrContext } from "./lib/errors";
import { errorToast, TOAST_EVENT } from "./lib/errorFixes";
import { isReplaying } from "./lib/history/scope";
import { setTheme, type ThemeChoice } from "./lib/theme";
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
import { MB, formatBytes, formatDuration, formatRelativeTime } from "./lib/format";
import { savedDetail, savedTitle } from "./lib/saveWords";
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
} from "./lib/types";
import { cn } from "./utils/cn";
import { warmSteps } from "./lib/warm";
const AudioPanel = lazy(() => import("./components/AudioPanel"));
const NotesPage = lazy(() => import("./notes/NotesPage"));
const TextView = lazy(() => import("./textview/TextView"));
const PdfView = lazy(() => import("./textview/PdfView"));
import "./notes/notesKeys";
import "./textview/textKeys";
import { requestSeek } from "./notes/seekBus";
import { noteIdOf } from "./notes/api";
import TabStrip from "./components/TabStrip";
import ShortcutsOverlay from "./components/ShortcutsOverlay";
import PopMenu from "./components/PopMenu";
import { EVT_OPEN_TAB, installOpenGestures, type OpenAsk, type OpenHow } from "./lib/openGesture";
import { instanceKey, isClips, ONCE_ONLY, tabShowing, tabShowingExact } from "./lib/instanceKey";
import { noteAsked, noteRestored } from "./viewer/startGate";
import { cycleTab, DEFAULT_LAYOUT, MAIN, openPage, myLabel, onOpenFailed, setOpenFailHandler, myWindow, shell, tabAddress, tabIcon, tabKind, tabTitle, useShellLayout, type ModuleAskReq, type TabId, type Where } from "./lib/shell";
import { MODULE_SETTINGS, moduleSettingsTitle } from "./lib/moduleSettings";
import { explorerAddress, setClipsRoot, explorerPlace, HOME, PAGES, pageIcon, pageOf, pageTitle, readAddress, type PageKind } from "./lib/pages";
import { SETTINGS_CATEGORIES } from "./lib/settingsCategories";
import HomeLauncher from "./components/HomeLauncher";
import ModulePicker from "./components/ModulePicker";
import { tabLabelsById } from "./lib/tabLabels";
import { welcomePatch, type WelcomeChoices, crashNotice } from "./lib/firstRun";
import { markSeen, seenVersion } from "./lib/whatsNew";
import { initUpdates, openWhatsNew, scheduleChecks, setRestartAsker, checkNow, whenQuit, getUpdates, newsFor } from "./lib/updateStore";
import { compareVersions, followsBetas, versionLabel } from "./lib/updates";
import UpdateNotice from "./components/UpdateNotice";
import WhatsNewDialog from "./components/WhatsNewDialog";
import { t as tr } from "./lib/i18n";
import { ACTIONS, withKey } from "./lib/actions";
import { addedModules, moduleInfo, type ModuleId } from "./lib/modules";
import ModuleAsk from "./components/ModuleAsk";
import { VIEWABLE } from "./viewer/viewable";
import { dropFailText, fs as files, readDrop, type DriveInfo, type KnownFolders } from "./lib/files";
import { folderWord, looksLikePath, resolvePath, withTimeout, type DirItem, type ResolveCtx } from "./lib/pathResolve";
import { arrange, commandMatches, parseCommandText, pathRows, type OmniRow } from "./lib/omnibox";
import { loadStore as loadPins } from "./lib/pins";
import { setPendingSearch, matchClip, parseQuery } from "./lib/explorer";
import { matchDiskEntry, parseQuery as parseSearch, rustQuery } from "./lib/searchQuery";
import { scopeName } from "./components/ShortcutsOverlay";
import { draggedOut } from "./lib/dragOut";
import { offerQueue } from "./viewer/handoff";
import { dropSlot, MANY_TABS, planDrop, rejectedMessage, tabRects, type DropPlan } from "./lib/tabDrop";
const ClipViewer = lazy(() => import("./viewer/ClipViewer"));
import JobsButton from "./components/JobsButton";
import { busyTabs, JobCancelled, runJob, setJobResult, shrinkEvent, useJobs } from "./lib/jobs";
import { TabActiveContext } from "./lib/tabActive";
import { guardInfo, heldFor, release as releaseHeld, setShowing, useHeld } from "./lib/uiGuard";
import { TabBoundary, TabHeldCard } from "./components/TabHeldCard";
import { useShortcuts } from "./lib/useShortcuts";
import TextAskHost from "./components/TextAskHost";
import { setShareImpl } from "./lib/shareHub";
import { partRanges } from "./lib/parts";
import { ShareButton as ShareMenuButton } from "./components/ShareMenu";
import { useClipShare } from "./lib/shareHub";
import { useClipMenu } from "./components/ClipMenu";
import { subjectOf, toastButtons } from "./lib/clipActions";
const ShareHost = lazy(() => import("./components/ShareHost"));
import DeleteAskHost from "./components/DeleteAskHost";
import ConfirmHost from "./components/ConfirmHost";
import HistoryPanel from "./components/HistoryPanel";
import { branchFocus, isHistoryNote, nameFocus, onHistoryNotice, panel as historyPanel } from "./lib/history/panel";
import { type ProfileDelete, type StarData, type TagData, appScope, filesScope, hasTagNow, bindPref, nameNextSettings, recordFiles, recordSettings, settingsApply, starsNow } from "./lib/history/ops";

/** The Undo button on a toast for a change recorded in the Files history. */
const undoAction = { label: "Undo", run: () => void filesScope().undo() };
import { confirmAsk } from "./lib/confirm";
import { modulePrefs } from "./fileview/prefs";
import { openPath, type OpenHost } from "./lib/openRouter";
import { fileRoute, isDocRoute } from "./lib/fileKinds";
import { isProgram, mayOpenInOtherApp } from "./viewer/openOther";
import { returnToFile } from "./fileview/returnTo";
import type { SideBrowserArgs } from "./viewer/ClipViewer";
import { ak, APP_KEYS, APP_SCOPE } from "./lib/appKeys";
import { activeShortcuts, keyHint, keyLabel, setShortcutOverrides, splitKeys, withKeys } from "./lib/shortcuts";

/** UI sizes Ctrl+Shift+= / Ctrl+Shift+- step through. */
const UI_SCALES = UI_SCALE_STEPS;
import { screenshotsDir, setStreamerMode, shownPath } from "./lib/pathDisplay";
import { Portal } from "./lib/layers";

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
  mirrorWheel(settings.wheelPolicy);
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  // Warm loading: the pages a click opens next are loaded while the PC is idle (warm.rs gates each one).
  useEffect(() => {
    const t = window.setTimeout(() => void warmSteps("chunks", [() => import("./components/SettingsPanel"), () => import("./viewer/ClipViewer"), () => import("./components/ClipsExplorer"), () => import("./editor/EditorView")]), 2500);
    return () => window.clearTimeout(t);
  }, []);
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
  /** The open router of this window (set below, after the pieces it uses): the effects and handlers above call it through here. */
  const openAnythingRef = useRef<((path: string, o?: { newTab?: boolean; dir?: boolean; safe?: boolean }) => void) | undefined>(undefined);
  /** A page of this kind: the one in this window (the first), else one opens. */
  const goKind = useCallback(
    (kind: PageKind, address: string) => {
      const l = layoutRef.current;
      // A Markdown file open in a Notes tab is a document, not "the Notes page".
      const isIt = (t: TabId) => tabKind(t, l) === kind && !(kind === "notes" && pageOf(tabAddress(t, l)).path);
      const mine = myTabsRef.current.find(isIt);
      if (mine) return goTab(mine);
      const any = kind === "home" || kind === "explorer" ? undefined : Object.keys(l.tabs).find(isIt);
      if (any) return goTab(any);
      void goPage(address);
    },
    [goTab, goPage],
  );
  const goHome = useCallback(() => goKind("home", HOME), [goKind]);
  // ---- the UI watchdog (ui_guard.rs): held tabs show a card, never load on their own
  const heldList = useHeld();
  const showingAddress = tabAddress(tab, layout);
  useEffect(() => setShowing(tab, showingAddress), [tab, showingAddress]);
  /** Two failed starts in a row: Home only, and a line that says why (main window). */
  const [safeNote, setSafeNote] = useState(() => primary && !!guardInfo()?.safeMode);
  const safeDone = useRef(false);
  // The tabs the shell restored at start: their viewers wait for the user (viewer/startGate.ts).
  useEffect(() => {
    if (me && layout !== DEFAULT_LAYOUT) noteRestored(me.tabs.map((t) => [t, pageOf(tabAddress(t, layout)).path ?? ""] as const));
  }, [me, layout]);
  useEffect(() => {
    // Only on the real layout (the first render has a stand-in whose t1 is Home).
    if (!safeNote || safeDone.current || !me || layout === DEFAULT_LAYOUT) return;
    safeDone.current = true;
    const home = me.tabs.find((t) => tabKind(t, layout) === "home");
    if (home) goTab(home);
    else goHome();
  }, [safeNote, me, layout, goHome, goTab]);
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
  /**
   * Opens `address` in a tab the way a browser's link does (lib/openGesture.ts):
   * `background` behind this tab and right after it (several in a row keep
   * their order), `front` in a new tab you land on, `window` in a new window.
   * Something a tab already shows goes to that tab (a background one says so
   * and offers to go there), unless the setting is "open another tab".
   */
  const openTabAt = useCallback(
    async (address: string, how: OpenHow, name?: string) => {
      if (!lastshot.isTauri() || !address) return;
      const l = layoutRef.current;
      const from = tabRef.current;
      const key = instanceKey(address) ?? "";
      // Settings is one page with sections (its state is saved, not held by a tab) and a library place is its own place:
      // both open as often as asked. A file or folder follows the setting. Editor, Studio and Audio exist once.
      const another =
        !ONCE_ONLY.has(key) && (modulePrefs.get().openAgain !== "goto" || key === "settings" || (isClips(key) && !tabShowingExact(l, address)));
      try {
        if (how === "window") {
          await shell.open(address, { at: "window", from, dup: another });
          return;
        }
        const existing = another ? null : tabShowing(l, address);
        if (existing && how === "background") {
          const shown = name ?? pageTitle(address);
          const once = ONCE_ONLY.has(key);
          pushToastRef.current?.(
            "info",
            `${shown} is already open`,
            once ? `${shown} holds your work in one place, so it opens in one tab only.` : "No second tab opened. Change it in Settings › Viewer & files › Tabs: opening what a tab already shows.",
            { label: "Switch to it", run: () => goTab(existing) },
            once
              ? undefined
              : [
                  {
                    label: "Open another anyway",
                    run: () => void shell.open(address, { at: "background", from, after: from, dup: true }).catch(() => undefined),
                  },
                ],
          );
          alreadyToast.current = toastId.current;
          return;
        }
        const here = myWindow(l)?.tabs ?? [];
        const chain = openerChain.current;
        const after = chain && chain.opener === from && here.includes(chain.last) ? chain.last : from;
        const back = how === "background";
        const id = await shell.open(address, { at: back ? "background" : "tab", from, after, dup: another });
        openerChain.current = back ? { opener: from, last: id } : null;
      } catch (e) {
        console.warn("[tabs] open", address, e);
      }
    },
    [goTab],
  );
  const [openMenu, setOpenMenu] = useState<{ x: number; y: number; address: string; name?: string } | null>(null);
  useEffect(() => {
    const onAsk = (e: Event) => {
      const d = (e as CustomEvent<OpenAsk>).detail;
      if (d?.address) void openTabAt(d.address, d.how, d.name);
    };
    window.addEventListener(EVT_OPEN_TAB, onAsk);
    const off = installOpenGestures((at, ask) => setOpenMenu({ ...at, ...ask }));
    return () => {
      window.removeEventListener(EVT_OPEN_TAB, onAsk);
      off();
    };
  }, [openTabAt]);
  const [overlay, setOverlay] = useState<"keys" | "commands" | null>(null);
  /** The address bar: the command list opened on this text (the tab's location). */
  const [overlayText, setOverlayText] = useState<string | null>(null);
  /** The overlay opened with words the user typed (filter by them), not with the tab's own address (selected, nothing filtered). */
  const [overlayTyped, setOverlayTyped] = useState(false);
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
  /** The "already open" notice goes away when you move to another tab (it was about the tab you were on). */
  const alreadyToast = useRef(0);
  const pushToastRef = useRef<((tone: ToastTone, title: string, body?: string, action?: Toast["action"], more?: Toast["more"], file?: string) => void) | null>(null);
  const shareClipRef = useRef<((clip: ClipMetadata) => Promise<void>) | null>(null);
  const sendToEditor = useCallback(
    (paths: string[], opts?: { mode?: "open" | "add" | "bin"; flushMs?: number; range?: { start: number; end: number }; parts?: [number, number][]; intent?: "vertical" | "export" }) => {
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
  const [shareProgressOwn, setShareProgress] = useState<Map<string, number>>(() => new Map());
  // A clip's card shows the progress of any job made from it (a shrink, an export from the editor), one bar for all.
  const shareProgress = useMemo(() => {
    const m = new Map(shareProgressOwn);
    for (const j of jobs) if (j.state === "run" && j.source && j.progress !== null && !m.has(j.source)) m.set(j.source, j.progress);
    return m;
  }, [shareProgressOwn, jobs]);
  // The tray icon's tooltip says what runs ("Exporting 42%, 2 waiting"), so a game can stay in front.
  const trayJob = useMemo(() => {
    const run = jobs.filter((j) => j.state === "run");
    const wait = jobs.filter((j) => j.state === "queued").length;
    if (!run.length && !wait) return "";
    const known = run.filter((j) => j.progress !== null);
    const pct = known.length ? ` ${Math.round((known.reduce((a, j) => a + (j.progress ?? 0), 0) / known.length) * 100)}%` : "";
    return `${run[0]?.label.split(" ")[0] ?? "Waiting"}${pct}${run.length > 1 ? ` (+${run.length - 1})` : ""}${wait ? `, ${wait} waiting` : ""}`;
  }, [jobs]);
  useEffect(() => {
    if (!lastshot.isTauri()) return;
    void window.__TAURI__?.core?.invoke("set_tray_job", { text: trayJob || null })?.catch?.(() => undefined);
  }, [trayJob]);
  // When each shrink started, for the time-left estimate.
  const shareStart = useRef(new Map<string, number>());
  /** The first run's module picker (also "Choose…" on Home). */
  // "first": the first run sets everything it shows. "edit": Home's Choose… changes only the modules, and Esc changes nothing.
  const [picking, setPicking] = useState<false | "first" | "edit">(false);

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
  setClipsRoot(settings.outputDir);
  const settingsRef = useRef(settings);
  const patchSettingsRef = useRef<((p: Partial<AppSettings>) => Promise<boolean>) | null>(null);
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
    const nt: Toast = { id, tone, title, body, action, more, file };
    setToasts((t) => capToasts(editGroup(nt) ? batchEdits(t, nt) : mergeToast(t, nt)));
    return id;
  }, []);
  // The history puts a settings step back through the same path as a change from the Settings page.
  useEffect(() => {
    settingsApply.patch = (p) => patchSettingsRef.current?.(p as Partial<AppSettings>);
    settingsApply.get = () => settingsRef.current as unknown as Record<string, unknown>;
    settingsApply.set = (s) => setSettings(s as AppSettings);
    // Kept steps of the prefs outside the settings file replay before their row is on screen (card T18).
    const offs = [bindPref<ThemeChoice>("theme", (v) => setTheme(v)), bindPref<VolumeStyle>("volumeStyle", (v) => setVolumeStyle(v))];
    return () => offs.forEach((o) => o());
  }, []);
  const closeToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  useEffect(() => {
    if (alreadyToast.current) closeToast(alreadyToast.current);
    alreadyToast.current = 0;
  }, [tab, closeToast]);
  // The viewer's side panel is on the right where the toasts stand: the stack moves left of it, so a toast never covers the list's last row or Add files / Add folder.
  const [toastRight, setToastRight] = useState(16);
  const [toastRoomN, setToastRoomN] = useState(4);
  useEffect(() => {
    if (!toasts.length) return;
    const place = () => {
      const side = [...document.querySelectorAll<HTMLElement>("[data-testid=viewer-side]")].find((e) => e.offsetParent !== null);
      const r = side?.getBoundingClientRect();
      // The History dock (HistoryPanel sets --history-dock) also stands at the right edge: the stack goes left of it too.
      const dock = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--history-dock")) || 0;
      const edge = window.innerWidth - dock;
      const next = r && r.width > 0 && r.right > edge - 40 ? Math.round(window.innerWidth - r.left + 12) : Math.round(dock + 16);
      setToastRight((v) => (v === next ? v : next));
      // The viewer's error card stands up out of the way of the stack when they would meet (the card reads --toast-lift).
      const stack = document.querySelector<HTMLElement>("[data-testid=toast-stack]");
      const card = document.querySelector<HTMLElement>("[data-testid=viewer-missing] > *");
      const s = stack?.getBoundingClientRect();
      const c = card?.getBoundingClientRect();
      const meet = !!s && !!c && c.width > 0 && c.right > s.left && c.left < s.right;
      // Room for toasts under the card: the window above the bar, less the card at the top of its box.
      const shownN = Math.max(1, stack?.querySelectorAll("[data-testid=toast]").length ?? 1);
      const room = card && c && s && c.width > 0 ? toastRoom(s.bottom - ((card?.parentElement?.getBoundingClientRect().top ?? 0) + 16 + c.height + 8), s.height / shownN) : 4;
      setToastRoomN((v) => (v === room ? v : room));
      document.documentElement.style.setProperty("--toast-lift", meet && s ? `${Math.ceil(s.height) + 8}px` : "0px");
    };
    place();
    const h = window.setInterval(place, 300);
    window.addEventListener("resize", place);
    return () => {
      window.clearInterval(h);
      window.removeEventListener("resize", place);
      document.documentElement.style.removeProperty("--toast-lift");
      setToastRoomN(4);
    };
  }, [toasts.length, tab]);
  // A list step back or forward: the "Removed ..." / "Cleared ..." toasts are about rows that are back now.
  useEffect(() => {
    const on = () => setToasts((t) => t.filter((x) => x.group !== EDIT_GROUP && !(x.action?.label === "Undo" && /^Cleared /.test(x.title))));
    window.addEventListener(LIST_STEPPED, on);
    return () => window.removeEventListener(LIST_STEPPED, on);
  }, []);
  // Esc closes the newest toast on screen when no dialog or popup is open and no field has the key (SH-152).
  const toastsRef = useRef<Toast[]>([]);
  toastsRef.current = toasts;
  const roomRef = useRef(4);
  roomRef.current = toastRoomN;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || layerCount() > 0) return;
      const el = document.activeElement as HTMLElement | null;
      if (isTextField(el)) return;
      const shown = visibleToasts(toastsRef.current, roomRef.current).shown;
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
      const d = (ev as CustomEvent<{ tone: ToastTone; title: string; body?: string; action?: Toast["action"] }>).detail;
      if (!d?.title) return;
      // One history note at a time (card T15): a new undo/redo note replaces the earlier one, so a stale
      // "Ctrl+Z again goes there" or an old Redo button never stays beside the step that followed it.
      if (isHistoryNote(d.title)) setToasts((t) => t.filter((x) => !isHistoryNote(x.title)));
      pushToast(d.tone, d.title, d.body, d.action);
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
  // Updates: the quiet checks (main window only), and the restart question:
  // a recording is never cut; a replay in memory can be saved first.
  useEffect(() => {
    if (!primary || !lastshot.isTauri()) return;
    return scheduleChecks(() => settingsRef.current.checkUpdatesOnStartup);
  }, [primary]);
  useEffect(() => {
    if (!primary) return;
    setRestartAsker(async (go) => {
      const rec = barStateRef.current?.recording;
      if (rec) {
        void askChoice("A recording is running", "Updating restarts Lastshot, and a recording is never cut. Stop the recording first, or let the update go in when you quit Lastshot.", [
          { label: "When I quit Lastshot", value: "quit", tone: "primary" },
          { label: "Cancel", value: "cancel" },
        ]).then((v) => v === "quit" && void whenQuit(true));
        return;
      }
      const st = statsRef.current;
      const r = replayStatus(st);
      const others = await lastshot.quitReasons();
      const q = quitQuestion(null, r.can_save ? r.held_seconds : 0, others);
      if (!q) return void go();
      const v = await askChoice("Restart to update?", `Lastshot restarts in a few seconds. ${q.body}`, [
        ...(q.canSave ? [{ label: "Save replay, then restart", value: "save", tone: "primary" as const }] : []),
        { label: "Restart now", value: "now", tone: q.canSave ? undefined : ("primary" as const) },
        { label: "When I quit", value: "quit" },
        { label: "Cancel", value: "cancel" },
      ]);
      if (v === "now") return void go();
      if (v === "quit") return void whenQuit(true);
      if (v === "save") {
        try {
          await lastshot.saveInstantReplay(undefined, "ui");
          void go();
        } catch (e) {
          errToast("Could not save the replay, so Lastshot did not restart", e, { context: "save" });
        }
      }
    });
  }, [primary, askChoice, errToast]);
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

  // A window with no keyboard (the hub over a game) asks the main window to open a page (a setting to type in).
  useEffect(() => {
    if (!primary) return;
    let off: (() => void) | undefined;
    let alive = true;
    void lastshot.onGoto((a) => void goPage(a)).then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, [primary, goPage]);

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
  // Right-click on a recent clip on Home: the registry's menu (the same verbs, order and words as Files and the viewer).
  const homeMenu = useClipMenu({
    surface: "home",
    say: (tone, title, body) => pushToastRef.current?.(tone, title, body),
    changed: () => void refreshClips(),
    share: true,
    own: (clip) => ({
      open: () => void openViewer(clip.path),
      "open-new-tab": () => void openViewer(clip.path, { newTab: true }),
      "open-editor": () => sendToEditor([clip.path], { mode: "open" }),
      "add-to-edit": () => sendToEditor([clip.path], { mode: "add" }),
      "copy-discord": () => void shareClipRef.current?.(clip),
    }),
  });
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
        // The settings never wait on (or fall with) the engine's stats or the monitor list:
        // one of those failing used to keep every setting at its default on screen.
        const [sr, str, monr] = await Promise.allSettled([
          lastshot.getSettings(),
          lastshot.getStats(),
          lastshot.getMonitors(),
        ]);
        if (cancelled) return;
        if (str.status === "fulfilled") setStats(str.value);
        if (monr.status === "fulfilled") setMonitors(monr.value);
        if (sr.status === "rejected") throw sr.reason;
        const s = sr.value;
        loaded = s;
        setSettings(s);
        // The wheel choice used to live in the page's storage: it moves into the settings file once.
        const mig = reconcileWheel(s.wheelPolicy);
        if (mig) void lastshot.updateSettings({ wheelPolicy: mig }).then((n) => setSettings(n)).catch(() => undefined);
        // The first run: nothing picked yet.
        if (primary && s.modules == null) {
          setPicking("first");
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

      // Updates: what Rust knows (how this copy updates, a waiting download, the
      // last outcome). The quiet checks are scheduled in their own effect.
      if (lastshot.isTauri() && primary) void initUpdates();

      // After an update: what is new, once. A fresh install says nothing
      // (it has seen no older version), and the version is remembered
      // either way.
      if (lastshot.isTauri() && primary && !cancelled) {
        const seen = seenVersion();
        markSeen(APP_VERSION);
        // Updated (by Lastshot, an installer or a new exe): one line, and What's new from the version before.
        if (seen !== null && compareVersions(APP_VERSION, seen) !== 0) {
          const up = compareVersions(APP_VERSION, seen) > 0;
          pushToast("info", up ? `Updated to Lastshot ${versionLabel(APP_VERSION)}` : `Lastshot ${versionLabel(APP_VERSION)}`, up ? `From ${versionLabel(seen)}.` : `You went back from ${versionLabel(seen)}. Your settings and clips stayed.`, { label: tr("news.open"), run: () => openWhatsNew(APP_VERSION, seen, true) });
          // Someone who updated from before the welcome was never asked about the quiet check: once.
          try {
            if (!loaded?.checkUpdatesOnStartup && !localStorage.getItem("lastshot.updates.asked")) {
              localStorage.setItem("lastshot.updates.asked", "1");
              pushToast("info", "Tell you when a new version is out?", "One request to GitHub when Lastshot starts and once a day, never during a game. Nothing about you is sent, and nothing installs without your click.", {
                label: "Turn on",
                run: () => void patchSettingsRef.current?.({ checkUpdatesOnStartup: true }),
              });
            }
          } catch {
            /* storage off: not asked */
          }
        }
        // A crash or a power cut since the last start: said once.
        try {
          const st = await lastshot.startupStatus();
          if (!st) throw new Error("no status");
          const key = "lastshot.crashSeen";
          const note = crashNotice(st.starts as { unix: number; kind: string; previousEndedUnexpectedly?: boolean }[], Number(localStorage.getItem(key) ?? 0));
          if (note && !cancelled) {
            localStorage.setItem(key, String(note.unix));
            pushToast("warn", tr(note.key), tr(`${note.key}.body`), { label: tr("crash.log"), run: () => void goPage("lastshot://settings/app#about") });
          }
        } catch {
          /* no status: no notice */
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
          // The engine plays it (a hidden window's sound can be locked); the browser sim has no engine.
          if (!payload.chimed && settingsRef.current.playSaveSound) playSaveSound();
          // The clip's own sound check names what is missing ("No mic", "PC sound gap").
          const soundBadge = payload.clip.sound_badge;
          const savedButtons = toastButtons(subjectOf([payload.clip.path], { library: () => true, native: true }), {
            copy: () => void shareClipRef.current?.(payload.clip),
            open: () => void openViewer(payload.clip.path),
            "open-editor": () => sendToEditor([payload.clip.path], { mode: "open" }),
            "show-folder": () => void revealPath(payload.clip.path),
          });
          pushToast(
            payload.warning ? "warn" : "ok",
            // The save card's words (what, how long, the game): never how long the save took.
            savedTitle({
              triggeredBy: payload.triggeredBy,
              length: payload.length,
              seconds: payload.clip.duration_seconds,
              warning: payload.warning,
              soundBadge,
            }),
            // A black or silent clip says so first (the clip checks itself).
            savedDetail({ warning: payload.warning, game: payload.clip.game, fileName: payload.clip.file_name, size: formatBytes(payload.clip.size_bytes) }),
            // The registry's "saved" verbs, same words and order as every menu (Copy first: pasting it somewhere is what people do next).
            savedButtons.action,
            savedButtons.more,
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
        const act = n.action;
        pushToast(n.level === "warning" ? "warn" : "info", n.message, undefined, act ? { label: act.label, run: () => void patchSettingsRef.current?.(act.patch) } : undefined);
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
      // Opened by the user (command line, a second start, Explorer, a drop): it plays even before a first click.
      noteAsked(path);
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
          const docs = paths.filter((p) => isDocRoute(p));
          media.forEach(noteAsked);
          if (media.length) media.slice(0, 8).forEach((p, i) => (i === 0 ? void openFile(p) : void openViewer(p, { newTab: true })));
          docs.slice(0, 8).forEach((p) => openAnythingRef.current?.(p, { newTab: true }));
          if (!media.length && !docs.length && paths.length) pushToast("info", "Lastshot can't show that file", "It opens videos, songs, pictures, PDF, Markdown, text and code. Right-click a file in Files for Open with Windows app.");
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
        armed ? "Nothing is being kept now." : `Press ${settings.hotkeySave} to save the last ${lengthText(settings.bufferSeconds)}.`);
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
  const applyModules = async (picked: ModuleId[], choices?: WelcomeChoices) => {
    setPicking(false);
    const before = addedModules(settingsRef.current);
    const replay = picked.includes("replay");
    // The first run (choices) sets everything it shows. Later, only what the user changed acts: adding Audio from
    // Home must never turn replay on, set "start with Lastshot" or open Notes and Clips (user's own settings
    // had no saved list, so the suggested ones counted as "added": 2026-12-07).
    const first = !!choices;
    const replayChanged = first || replay !== before.includes("replay");
    await patchSettings({ modules: picked, ...(replayChanged ? { autostartBuffer: replay } : {}), ...(choices ? welcomePatch(choices) : {}) });
    const armedNow = replayStatus(stats).switch_on;
    if (replayChanged && replay !== armedNow && (replay || before.includes("replay"))) await handleToggle();
    if (!lastshot.isTauri()) return;
    const l = layoutRef.current;
    for (const id of first ? picked : picked.filter((x) => !before.includes(x))) {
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
      pushToast("ok", "Moment marked", `${n} so far. Marks show in the viewer and the editor.`);
    } catch (e) {
      pushToast("err", "Could not mark", errText(e));
    }
  }, [pushToast]);

  const undoMarker = useCallback(async () => {
    try {
      const said = await lastshot.undoMark();
      pushToast(said ? "ok" : "info", said ?? "No mark to take back");
      setBarState(await lastshot.getBarState());
    } catch (e) {
      pushToast("err", "Could not remove the mark", errText(e));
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
      // A step put back by undo or redo (a value control applies it, card T14) is not a new step: its redo stays.
      const replay = isReplaying();
      // A restart keeps the replay's history (the part before it is saved as
      // its own clip), so nothing is asked first.
      try {
        // `update_settings` already applies the live buffer change to the
        // running engine, so a second `setBufferSeconds` round-trip here was
        // pure duplication (two IPC calls per slider move).
        const prevSettings = settingsRef.current as unknown as Record<string, unknown>;
        const next = await lastshot.updateSettings(patch);
        setSettings(next);
        if (!replay) recordSettings(prevSettings, next as unknown as Record<string, unknown>, Object.keys(patch), { engine: restarts });
        // A manual capture tweak means the deck is no longer driven by a
        // profile — drop the active-profile badge until the next apply.
        if (patch.bufferSeconds || patch.targetFps || patch.bitrateKbps || patch.codec) {
          setActiveProfileId(null);
        }
        // A frame rate above Light recording's cap turned the cap off (fpsPatch): said, with the way back.
        const prev = prevSettings as unknown as AppSettings;
        const lightOff = patch.performanceMode === false && patch.targetFps !== undefined && prev.performanceMode;
        if ((restarts && wasRunning) || lightOff) {
          // Said in plain words: what runs now, and what the restart means for the next save (the part before it is kept
          // as its own clip). During a screen recording the engine waits until it stops (restart_engine_soon).
          const what = lightOff
            ? `Light recording for games is off, so replays and recordings run at ${next.targetFps} fps. Ctrl+Z puts it back.`
            : next.targetFps !== prev.targetFps || next.performanceMode !== prev.performanceMode
              ? `Now ${fpsNow(next, !!statsRef.current.integrated_gpu).fps} fps.`
              : "The new settings run now.";
          const title = lightOff ? `Replays at ${next.targetFps} fps now` : "Instant replay uses it now";
          if (!(restarts && wasRunning)) pushToast("info", title, what);
          else if (barStateRef.current?.recording) pushToast("info", "Applies when the recording stops", `${what} The recording keeps the settings it started with.`);
          else pushToast("info", title, `${what} What the replay held stays: a save in the next ${lengthText(next.bufferSeconds)} also gives that part as a second clip.`);
        }
        return true;
      } catch (e) {
        pushToast("err", "Could not save the settings", errText(e));
        return false;
      }
    },
    [pushToast],
  );

  patchSettingsRef.current = patchSettings;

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
        if (source === "manual") recordSettings(prev as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>, Object.keys(next), { label: `Apply the profile "${next.profiles.find((p) => p.id === profileId)?.name ?? "profile"}"`, engine: true });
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
        if (gone) appScope().recordCmd(`Delete the profile "${name}"`, { kind: "profile.delete", data: { profile: gone, map: mapBefore, id: profileId } satisfies ProfileDelete }, { noGroup: true });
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


  // "Check for updates" (the More menu): the same check as Settings, then What's new or the answer.
  const checkForUpdates = useCallback(async () => {
    if (!native) {
      await lastshot.openReleasesPage();
      return;
    }
    await checkNow(true);
    const u = getUpdates();
    if (u.checkError) return void pushToast("warn", "Couldn't check for updates", u.checkError);
    const { primary: next } = newsFor(u, APP_VERSION, settingsRef.current.updateTrack);
    if (next) openWhatsNew(next.version);
    else pushToast("ok", "Lastshot is up to date", `${versionLabel(APP_VERSION)} is the newest version${followsBetas(settingsRef.current.updateTrack, APP_VERSION) ? "" : " (stable)"}.`);
  }, [native, pushToast]);

  const chooseOutputFolder = useCallback(async () => {
    if (!native) {
      pushToast("info", "Browser preview", "Use the native app to change the save folder.");
      return;
    }
    try {
      const dir = await open({ directory: true, multiple: false, title: "Choose where Lastshot saves clips", defaultPath: settingsRef.current.outputDir || undefined });
      if (typeof dir === "string" && dir.length > 0) {
        await patchSettings({ outputDir: dir });
        pushToast("ok", "Save folder changed", shownPath(dir));
      }
    } catch (e) {
      pushToast("err", "Could not change folder", errText(e));
    }
  }, [native, patchSettings, pushToast]);

  const pickFolder = useCallback(
    async (title: string, start?: string): Promise<string | null> => {
      if (!native) {
        pushToast("info", "Browser preview", "Use the installed app to pick folders.");
        return null;
      }
      try {
        const dir = await open({ directory: true, multiple: false, title, defaultPath: start || undefined });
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
        defaultPath: settingsRef.current.outputDir || undefined,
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
      // One named Settings step: Ctrl+Z on the Settings tab stops showing it again (C5).
      nameNextSettings(`Show ${shownPath(dir)}`, ["libraryFolders"]);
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
        // Over the share limit (Discord free: 20 MB) the paste would be refused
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
    async (clip: ClipMetadata, range?: { start: number; end: number }, limit?: number) => {
      const limitMb = limit ?? settingsRef.current.shareSizeMb;
      const whole =
        !range || (range.start <= 0.05 && range.end >= clip.duration_seconds - 0.05);
      if (whole && clip.size_bytes <= limitMb * MB) {
        await copyClip(clip);
        return;
      }
      shareStart.current.set(clip.path, Date.now());
      setShareProgress((m) => new Map(m).set(clip.path, 0));
      // The progress toast goes when the result comes (2026-12-07: "Could not shrink" stood beside "Shrinking to 20 MB…").
      const busy = pushToast(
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
              limitMb: limit,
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
        closeToast(busy);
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

  /** Sends being made, `path|channel`: the same clip never goes to the same channel twice at once. */
  const sending = useRef(new Set<string>());
  /** Posts a file to the Discord channel at `channel` in Settings (-1 or a channel no longer there opens Settings). */
  const sendToChannel = useCallback(
    async (path: string, channel: number, title: string) => {
      const ch = (settingsRef.current.discordChannels ?? [])[channel];
      if (!ch) return void openPage("lastshot://settings/storage#discord-channels");
      const id = `${path}|${channel}`;
      if (sending.current.has(id)) return pushToast("info", "Already sending", `${title} is on its way to ${ch.name}.`);
      sending.current.add(id);
      const key = `discord-${Date.now()}-${channel}`;
      const name = path.split(/[\\/]/).pop() ?? title;
      try {
        const r = await runJob({ label: `Sending to ${ch.name}`, detail: name, tab: tabRef.current, cancel: () => void lastshot.cancelDiscordSend(key) }, async (j) => {
          const off = await lastshot.onDiscordSendProgress((p) => (p.key === key && p.total > 0 ? j.progress(p.sent / p.total) : undefined));
          try {
            return await lastshot.sendToDiscord(ch.url, path, key);
          } finally {
            if (typeof off === "function") off();
          }
        });
        const url = r.messageUrl;
        pushToast("ok", `Sent to ${ch.name}`, name, url ? { label: "Open in Discord", run: () => void window.__TAURI__?.core.invoke("plugin:opener|open_url", { url }).catch(() => undefined) } : undefined, undefined, path);
      } catch (e) {
        if (!(e instanceof JobCancelled) && errText(e) !== "Cancelled") pushToast("err", `Could not send to ${ch.name}`, errText(e));
      } finally {
        sending.current.delete(id);
      }
    },
    [pushToast],
  );
  /** Send: the clip as it is when it fits, else a smaller copy (not put on the clipboard) is sent. */
  const sendClip = useCallback(
    async (clip: ClipMetadata, range: { start: number; end: number } | undefined, limitMb: number, channel: number) => {
      if (!(settingsRef.current.discordChannels ?? [])[channel]) return void openPage("lastshot://settings/storage#discord-channels");
      const whole = !range || (range.start <= 0.05 && range.end >= clip.duration_seconds - 0.05);
      if (whole && clip.size_bytes > 0 && clip.size_bytes <= limitMb * MB) return sendToChannel(clip.path, channel, clip.title || clip.file_name);
      try {
        const r = await runJob({ label: `Shrinking to ${limitMb} MB`, detail: clip.file_name, tab: tabRef.current, cancel: () => lastshot.cancelShrink(clip.path) }, async (j) => {
          const off = await lastshot.onShrinkProgress((e) => (e.path === clip.path ? shrinkEvent(j, e) : undefined));
          try {
            return await lastshot.shrinkClip(clip.path, { start: whole ? undefined : range?.start, end: whole ? undefined : range?.end, copy: false, keep: false, limitMb });
          } finally {
            if (typeof off === "function") off();
          }
        });
        await sendToChannel(r.path, channel, clip.title || clip.file_name);
      } catch (e) {
        if (e instanceof JobCancelled) pushToast("info", "Shrink cancelled");
        else pushToast("err", "Could not shrink the clip", errText(e));
      }
    },
    [pushToast, sendToChannel],
  );
  // The Share menu's verbs, for every surface of this window (clip cards, list rows, Home): one place that knows how.
  setShareImpl({
    copy: (c) => void copyClip(c),
    shrink: (c, range, mb) => void shareClip(c, range, mb),
    edit: (path, intent, range) => sendToEditor([path], { mode: "open", intent, range }),
    toast: (tone, title, body) => pushToast(tone, title, body),
    settingsMb: () => settingsRef.current.shareSizeMb,
    discord: (c, range, mb, ch) => void sendClip(c, range, mb, ch),
    sendFile: (path, ch, title) => void sendToChannel(path, ch, title),
    channels: () => (settingsRef.current.discordChannels ?? []).map((c) => c.name),
    // One new clip per part between the markers, one after the other.
    parts: (clip, cuts) => {
      const segs = partRanges(cuts, clip.duration_seconds);
      void (async () => {
        const stamp = Date.now();
        for (let i = 0; i < segs.length; i++) {
          // A failed or cancelled part stops the rest (a cancel must really stop), and the count says what was made.
          if (!(await exportEdit([{ path: clip.path, start: segs[i].start, end: segs[i].end }], null, "save", `parts-${stamp}-${i}`))) {
            if (i > 0) pushToast("warn", `${i} of ${segs.length} parts saved`, `${clip.file_name} is untouched; the rest were not made.`);
            return;
          }
        }
        pushToast("ok", `${segs.length} parts saved`, `${clip.file_name} was cut at its markers. The original is untouched.`);
      })();
    },
  });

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
    ): Promise<boolean> => {
      const limitMb = settingsRef.current.shareSizeMb;
      shareStart.current.set(key, Date.now());
      setShareProgress((m) => new Map(m).set(key, 0));
      const busy = pushToast(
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
        return true;
      } catch (e) {
        if (e instanceof JobCancelled) pushToast("info", "Cancelled");
        else pushToast("err", mode === "share" ? "Could not shrink the clip" : "Could not save the edit", errText(e));
        return false;
      } finally {
        closeToast(busy);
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
      const was = starsNow([clip.path]);
      // Optimistic update: the gallery feels instant, the sidecar persists.
      library.patch([clip.path], (c) => ({ ...c, favorite: next }));
      setActiveClip((c) => (c && c.path === clip.path ? { ...c, favorite: next } : c));
      try {
        await lastshot.setClipFavorite(clip.path, next);
        recordFiles(next ? "Add to Starred" : "Remove from Starred", { kind: "clip.star", data: { paths: [clip.path], was, now: next } satisfies StarData });
        pushToast(
          "ok",
          next ? "Added to Starred" : "Removed from Starred",
          clip.title,
          undoAction,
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
  // A replay that runs lower or shorter than set says so on the pill too (the resource guard, low memory, battery):
  // never "on" in green while it records 30 fps of a 60 fps pick (2026-12-07).
  const limits = replayLimits(stats, settings, ecoState);
  const lowered = replay.phase === "on" ? limitsWord(limits) : null;
  const basePill = replayPill(replay);
  const pill = lowered ? { text: `Instant replay ${lowered}`, short: lowered === "shorter" ? "Shorter" : "Lowered", tone: "warn" as const } : basePill;
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const pq = parseQuery(query);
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
        !q || matchClip(pq, c);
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
  // "Open the search results in a new tab" (Ctrl+Enter in the Files search box): the tab opens at the same place and takes the search.
  useEffect(() => {
    const open = () => {
      void goPage(`lastshot://clips/find/${Date.now()}`, "tab");
    };
    window.addEventListener("lastshot:search-tab", open);
    // A place from the Files address bar in a new tab (Ctrl+Enter, middle-click a piece).
    const openAt = (e: Event) => {
      const address = (e as CustomEvent<{ address?: string }>).detail?.address;
      if (address) void goPage(address, "tab");
    };
    window.addEventListener("lastshot:open-address-tab", openAt);
    return () => {
      window.removeEventListener("lastshot:search-tab", open);
      window.removeEventListener("lastshot:open-address-tab", openAt);
    };
  }, [goPage]);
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
      const was = starsNow(paths);
      // Optimistic: the gallery updates instantly, the sidecar persists.
      library.patch(paths, (c) => ({ ...c, favorite }));
      setActiveClip((c) => (c && paths.includes(c.path) ? { ...c, favorite } : c));
      try {
        const n = await lastshot.setClipsFavorite(paths, favorite);
        recordFiles(favorite ? "Add to Starred" : "Remove from Starred", { kind: "clip.star", data: { paths, was, now: favorite } satisfies StarData });
        pushToast(
          "ok",
          favorite ? `Added ${n} to Starred` : `Removed ${n} from Starred`,
          undefined,
          undoAction,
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
      const had = hasTagNow(paths, clean);
      if (add) {
        library.patch(paths, (c) => (c.tags.includes(clean) ? c : { ...c, tags: [...c.tags, clean].slice(0, 12) })); // backend caps at MAX_TAGS
      } else {
        library.patch(paths, (c) => ({ ...c, tags: c.tags.filter((t) => t !== clean) }));
      }
      try {
        const n = add
          ? await lastshot.addClipsTag(paths, clean)
          : await lastshot.removeClipsTag(paths, clean);
        recordFiles(add ? `Tag #${clean}` : `Untag #${clean}`, { kind: "clip.tag", data: { paths, tag: clean, add, had } satisfies TagData });
        pushToast(
          "ok",
          add ? `Tagged ${n} clip${n === 1 ? "" : "s"}` : `Removed #${clean} from ${n} clips`,
          undefined,
          undoAction,
        );
      } catch (e) {
        pushToast("err", "Could not update tags", errText(e));
      }
    },
    [selection.selected, pushToast],
  );

  /** Joins the selected clips, oldest first, into one new clip. */
  const joinSelected = useCallback(async (only?: string[], share = false) => {
    const pick = only ?? selection.selected;
    const chosen = clips
      .filter((c) => pick.includes(c.path))
      .sort((a, b) => a.created_unix_ms - b.created_unix_ms);
    if (chosen.length < 2) return;
    await exportEdit(
      chosen.map((c) => ({ path: c.path, start: 0, end: null })),
      null,
      share ? "share" : "save",
      share ? `join-share-${Date.now()}` : "join",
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
      if (isTextField(t)) return;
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
      const tabs = [...(together ? plan.media.slice(0, 1) : plan.media), ...plan.folders, ...plan.docs];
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
          } else if (!first || plan.folders.includes(address) || plan.docs.includes(address)) {
            await shell.open(address, { at: first ? "tab" : "background", from: tabRef.current, after });
          } else {
            await openViewer(address);
          }
          if (together && first && id) offerQueue(id, plan.media);
          // Three or more files are one playlist: say so, and offer a tab each (the same choice for any number).
          if (together && first && id && plan.media.length >= 3) {
            const tabId = id;
            pushToast("info", `${plan.media.length} files in one playlist`, undefined, {
              label: "Open each in its own tab",
              run: () => void shell.closeTab(tabId).then(() => openPlan({ ...plan, folders: [], docs: [], projects: [] }, onBar, true, true), (err) => pushToast("err", "Could not open them in tabs", errText(err))),
            });
          }
        } catch (err) {
          pushToast("err", `Could not open ${address.split("\\").pop()}`, errText(err), { label: "Try again", run: () => void openPlan({ ...plan, media: [address], folders: [], docs: [], projects: [] }, onBar, true, true) });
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
          if (plan.folders.length) pushToast("info", "Folders can't go into the Editor", "Drop them on a gap between tabs to open them in tabs of their own.");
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
    // Files: several selected + Enter plays them as one playlist, in one viewer tab (the same as dropping them together).
    const together = (ev: Event) => {
      const paths = (ev as CustomEvent<{ paths: string[] }>).detail?.paths ?? [];
      if (paths.length) void openPlan({ media: paths, folders: [], docs: [], projects: [], rejected: [] }, null, false, false);
    };
    window.addEventListener("lastshot:play-together", together);
    return () => {
      alive = false;
      window.removeEventListener("lastshot:play-together", together);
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
          { name: "Notes, text and PDF", extensions: ["md", "markdown", "txt", "log", "json", "csv", "ini", "cfg", "xml", "yaml", "yml", "toml", "srt", "ass", "vtt", "pdf"] },
          { name: "All files", extensions: ["*"] },
        ],
      });
      const list = Array.isArray(picked) ? picked : picked ? [picked] : [];
      for (const [i, f] of list.entries()) {
        // The open router: a video, song or picture goes to the viewer, a document to its own tab.
        if (fileRoute(String(f)) === "viewer") await openViewer(String(f), { newTab: i > 0 });
        else openAnythingRef.current?.(String(f), { newTab: true });
      }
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
      onCopyAsOne: (paths: string[]) => void sideActs.current.joinSelected(paths, true),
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
  const goAddress = async (raw: string, newTab = false): Promise<boolean> => {
    const a = readAddress(raw);
    if ("text" in a) {
      // A path as people type it ("documents/lastshot", "~/videos", "docs"): the shared resolver finds the real folder.
      if (!native || !(looksLikePath(raw) || folderWord(raw) !== null)) return false;
      const r = await resolvePath(raw, await omniCtx(() => false));
      const best = r.exact ?? (r.missing ? undefined : r.folders[0]?.path);
      if (best) {
        openFolderFrom(best, newTab);
        return true;
      }
      if (r.missing) {
        pushToast("warn", `No folder named “${r.missing.name}” in ${r.missing.parentName}`, `${r.missing.parent}
The folders there are listed under the address bar.`);
        return true;
      }
      if (r.unreachable) {
        pushToast("err", "Can't open that place", `${r.unreachable} did not answer. Is the computer on, and is the name right?`);
        return true;
      }
      return false;
    }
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
    setOverlayTyped(text !== undefined && text !== "");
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
  // ---------------------------------------------------------- the address bar's suggestions
  const [known, setKnown] = useState<KnownFolders>({ folders: {}, env: {} });
  useEffect(() => {
    if (native) void files.knownFolders().then(setKnown).catch(() => undefined);
  }, [native]);
  const drivesCache = useRef<{ at: number; list: DriveInfo[] }>({ at: 0, list: [] });
  /** A folder of the library (the save folder, a linked folder, or inside one): the only places Lastshot makes folders in. */
  const inLibrary = (path: string) =>
    [settings.outputDir, ...(settings.libraryFolders ?? [])].some((r) => {
      const root = (r ?? "").replace(/[\\/]+$/, "").toLowerCase();
      const p = path.replace(/[\\/]+$/, "").toLowerCase();
      return !!root && (p === root || p.startsWith(`${root}\\`));
    });
  const isNetPath = (p: string) => p.startsWith("\\\\");
  /** What the shared path resolver needs: Windows' folders, pinned/linked/recent places, the folder this tab is in. */
  const omniCtx = async (stale: () => boolean): Promise<ResolveCtx> => {
    if (Date.now() - drivesCache.current.at > 30000) {
      const list = await withTimeout(files.drives(), 2500, "drives").catch(() => drivesCache.current.list);
      drivesCache.current = { at: Date.now(), list };
    }
    const roots: { name: string; path: string; why: string }[] = [];
    const seen = new Set<string>();
    const add = (path: string, why: string, name?: string) => {
      if (!path || /^lastshot:/i.test(path) || seen.has(path.toLowerCase())) return;
      seen.add(path.toLowerCase());
      roots.push({ name: name || path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path, path, why });
    };
    for (const sec of loadPins().sections) for (const pin of sec.pins) if (/^([a-z]:|\\\\)/i.test(pin.path)) add(pin.path, "pinned", pin.name);
    for (const d of settings.libraryFolders ?? []) add(d, "linked");
    for (const t of Object.values(layoutRef.current.tabs ?? {}).reverse()) {
      for (const a of [...(t.history ?? [])].reverse()) {
        const pg = pageOf(a);
        if (pg.kind === "explorer" && pg.path) add(pg.path, "recent");
      }
    }
    const here = pageOf(tabAddress(tabRef.current, layoutRef.current));
    return {
      known: known.folders,
      env: known.env,
      clips: settings.outputDir,
      drives: drivesCache.current.list,
      roots: roots.slice(0, 60),
      cwd: here.kind === "explorer" && here.path ? here.path : null,
      isStale: stale,
      // A read that never answers (an offline drive, a network name) gives up: nothing hangs per keystroke.
      listDir: (path: string): Promise<DirItem[]> => withTimeout(files.listDir(path), isNetPath(path) ? 3500 : 2500, path),
    };
  };
  const parentPath = (p: string) => p.replace(/[\\/][^\\/]*$/, "");
  const openFolderFrom = (path: string, newTab: boolean) => void goPage(path, newTab ? "tab" : hereOrTab());
  const openFileFrom = (path: string, newTab: boolean) => {
    const pg = pageOf(path);
    if (pg.kind === "viewer") return void openViewer(path, newTab ? { newTab: true } : { here: tabKind(tabRef.current, layoutRef.current) === "home" });
    if (pg.kind === "editor") return openProject(path);
    // Anything else: its folder, in Files.
    void goPage(parentPath(path), newTab ? "tab" : hereOrTab());
  };
  const createFolders = async (parent: string, names: string[]) => {
    try {
      let at = parent;
      for (const n of names) at = await lastshot.createClipFolder(at, n);
      void goPage(at, hereOrTab());
    } catch (e) {
      pushToast("err", "Could not make the folder", errText(e));
    }
  };
  const pathDeps = {
    openFolder: openFolderFrom,
    openFile: openFileFrom,
    canCreate: (parent: string) => native && inLibrary(parent),
    createFolder: (parent: string, names: string[]) => void createFolders(parent, names),
    fileIcon: (path: string) => (pageOf(path).kind === "explorer" ? "file" : pageIcon(path)),
  };
  /** Rows that read the disk: the folders and files a typed path (or a folder name) points at, and a live name search. */
  const suggestAsync = async (text: string, stale: () => boolean, push: (channel: string, rows: AddressSuggestion[]) => void) => {
    const t = text.trim();
    const { command } = parseCommandText(text);
    if (!native || !t || command || /^lastshot:/i.test(t)) return push("paths", []);
    const wordsOnly = !looksLikePath(t);
    if (wordsOnly && t.length < 2) return push("paths", []);
    const ctx = await omniCtx(stale);
    const r = await resolvePath(t, ctx);
    if (stale()) return;
    push("paths", pathRows(r, pathDeps));
    // Plain words: also a live name search of your usual folders (a few hits, quickly, never a wait).
    // It runs on after this returns: Enter waits for the folder rows only, never for this.
    if (wordsOnly) {
      const roots = [settings.outputDir, ...(settings.libraryFolders ?? []), ...["documents", "downloads", "desktop", "pictures", "videos", "music"].map((k) => known.folders[k])].filter((x): x is string => !!x);
      void new Promise<void>((done) => {
        const hits: OmniRow[] = [];
        const have = new Set(r.folders.map((f) => f.path.toLowerCase()));
        let cancel: (() => void) | undefined;
        let over = false;
        let scanned = 0;
        const checked = () => `${scanned.toLocaleString("en-US")} ${scanned === 1 ? "file" : "files"} checked`;
        // One quiet line says what the search is doing: never an empty list that looks like "nothing" while it still reads.
        const note = (label: string, hint?: string): OmniRow => ({ section: "Files", label, hint, icon: "search", soft: true, info: true, run: () => undefined });
        const finish = (ended = false) => {
          if (over) return;
          over = true;
          window.clearTimeout(cap);
          cancel?.();
          if (!stale()) {
            if (hits.length === 0) {
              push("files", [
                note(ended ? `No file name matches “${t}” in your usual folders` : `No match yet for “${t}” in your usual folders`, checked()),
                ...(have.size === 0 ? [{ section: "Files", label: `Search the PC for “${t}”`, hint: "Files › This PC", icon: "search", run: () => searchPc(t) } as OmniRow] : []),
              ]);
            } else push("files", hits.slice());
          }
          done();
        };
        push("files", [note("Searching your usual folders…", "0 files checked")]);
        const cap = window.setTimeout(() => finish(false), 900);
        const tq = parseSearch(t);
        cancel = files.searchStream(
          roots,
          rustQuery(t),
          (b) => {
            if (over) return;
            if (stale()) return finish();
            scanned = Math.max(scanned, b.scanned ?? 0);
            for (const it of b.items) {
              if (hits.length >= 6 || have.has(it.path.toLowerCase()) || !matchDiskEntry(tq, { name: it.name, path: it.path, dir: it.dir, size: it.size, modified: it.modifiedMs > 0 ? it.modifiedMs : undefined, created: it.createdMs && it.createdMs > 0 ? it.createdMs : undefined })) continue;
              hits.push(
                it.dir
                  ? { section: "Files", label: it.name, hint: it.path, icon: "folder", complete: `${it.path}\\`, run: () => openFolderFrom(it.path, false), runNewTab: () => openFolderFrom(it.path, true) }
                  : { section: "Files", label: it.name, hint: parentPath(it.path), icon: pathDeps.fileIcon(it.path), run: () => openFileFrom(it.path, false), runNewTab: () => openFileFrom(it.path, true) },
              );
            }
            if (b.done || hits.length >= 6) return finish(b.done);
            push("files", hits.length ? hits.slice() : [note("Searching your usual folders…", checked())]);
          },
          { limit: 30 },
        );
        if (over) cancel();
      });
    }
  };
  /** The command list's disk rows (folders and files for a typed path or name), all at once. */
  const lookupRows = (text: string, stale: () => boolean): Promise<AddressSuggestion[]> =>
    new Promise((done) => {
      const got: Record<string, AddressSuggestion[]> = {};
      void suggestAsync(text, stale, (ch, rows) => void (got[ch] = rows)).then(
        () => done(arrange(Object.values(got).flat())),
        () => done([]),
      );
    });
  /** Files › This PC with this search typed in (a new tab, like "open the results in a new tab"). */
  const searchPc = (text: string) => {
    setPendingSearch(text, "pc", { kind: "pc" });
    void goPage(`lastshot://clips/find/${Date.now()}`, "tab");
  };
  /** The address bar's suggestions that need no disk: pages, tabs, recent clips, commands, and the way out. */
  const suggest = (text: string): AddressSuggestion[] => {
    const { command, words } = parseCommandText(text);
    const out: AddressSuggestion[] = [];
    const l = layoutRef.current;
    const cmdRows = (limit: number): AddressSuggestion[] => {
      const every = activeShortcuts().filter((c) => !c.mouse && c.id !== "address" && c.id !== "address-slash");
      const hits = commandMatches(every, words, scopeName);
      const rows: AddressSuggestion[] = hits.slice(0, limit).map((c) => ({ section: "Commands", label: c.label, hint: c.keys ? keyLabel(splitKeys(c.keys)[0] ?? "") : scopeName(c.scope), icon: "commands", run: () => void window.setTimeout(() => c.run(), 0) }));
      if (command || hits.length > limit) rows.push({ section: "Commands", label: hits.length > limit ? `All ${hits.length} commands…` : "All commands…", hint: "Ctrl+Shift+P", icon: "commands", run: () => openAddress(command ? words : text.trim()) });
      return rows;
    };
    if (command) return cmdRows(8);
    const q = words.toLowerCase();
    if (!q) {
      // The bar was cleared: your pinned places and the pages.
      for (const sec of loadPins().sections) {
        for (const pin of sec.pins.slice(0, 3)) {
          if (/^([a-z]:|\\\\)/i.test(pin.path)) out.push({ section: "Recent & pinned", label: pin.name, hint: pin.path, icon: "folder", complete: `${pin.path.replace(/[\\/]+$/, "")}\\`, run: () => openFolderFrom(pin.path, false), runNewTab: () => openFolderFrom(pin.path, true) });
        }
      }
    }
    const a = readAddress(text);
    if (q && "open" in a) {
      const pg = pageOf(a.open);
      // A path in the bar: the disk rows (the shared resolver) cover it when the app can read the disk.
      const isPage = /^lastshot:/i.test(a.open);
      if (isPage) out.push({ section: "Pages", label: a.open, hint: "Open", icon: pg.kind, run: () => void goAddress(text), runNewTab: () => void goPage(a.open, "tab") });
      else if (!native) out.push({ section: "Folders", label: shownPath(a.open), hint: "Open", icon: pg.kind === "explorer" ? "folder" : pg.kind, complete: pg.kind === "explorer" ? `${a.open.replace(/[\\/]+$/, "")}\\` : undefined, run: () => void goAddress(text), runNewTab: () => void goPage(a.open, "tab") });
    }
    const all = l.windows.flatMap((w) => w.tabs);
    for (const pg of [{ kind: "home" as const, address: HOME, name: "Home", icon: "home" }, ...PAGES]) {
      if (q && !pg.name.toLowerCase().includes(q) && !pg.address.includes(q)) continue; // search-guard-ok: page/tab names, not files
      if (!q && pg.kind === "home") continue;
      const open = pg.kind !== "home" && pg.kind !== "explorer" && all.some((t) => tabKind(t, l) === pg.kind);
      out.push({ section: "Pages", label: pg.name, hint: open ? "Switch to tab" : "Open", icon: pg.icon, run: () => void goAddress(pg.address), runNewTab: () => void goPage(pg.address, "tab") });
    }
    if (!q) return out;
    // A Settings section by name ("sound" -> Settings: Sound).
    if (q.length >= 2) {
      for (const c of SETTINGS_CATEGORIES) {
        if (!c.title.toLowerCase().includes(q) && !c.id.includes(q)) continue; // search-guard-ok: page/tab names, not files
        const address = `lastshot://settings/${c.id}`;
        out.push({ section: "Pages", label: `Settings: ${c.title}`, hint: "Open", icon: "settings", run: () => void goAddress(address), runNewTab: () => void goPage(address, "tab") });
      }
    }
    for (const t of all) {
      const k = tabKind(t, l);
      if (k !== "viewer" && k !== "explorer") continue;
      const title = tabTitle(t, l);
      if (title.toLowerCase().includes(q) || tabAddress(t, l).toLowerCase().includes(q)) out.push({ section: "Open tabs", label: title, hint: "Switch to tab", icon: tabIcon(t, l), run: () => goTab(t) }); // search-guard-ok: page/tab names, not files
    }
    let n = 0;
    for (const c of clips) {
      if (n >= 5) break;
      if (!matchClip(text, c)) continue;
      n++;
      out.push({ section: "Files", label: c.file_name, hint: c.path, icon: "viewer", run: () => openInViewer(c.path), runNewTab: () => void openViewer(c.path, { newTab: true }) });
    }
    // Commands: only those that match, and not when the text is plainly a path.
    if (!looksLikePath(text)) out.push(...cmdRows(4));
    // Nothing matched here: say so and offer the PC search (the disk rows may still add to it).
    if (!out.length) {
      out.push({ section: "Search", label: `Search the PC for “${text.trim()}”`, hint: "Files › This PC", icon: "search", run: () => searchPc(text.trim()) });
      if (!looksLikePath(text)) out.push({ section: "Search", label: "Browse all commands", hint: "Ctrl+Shift+P", icon: "commands", run: () => openAddress("") });
    }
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
    // The mouse gestures (Ctrl+click ...): listed in the cheat sheet next to the keys, never matched.
    ...APP_KEYS.filter((k) => k.mouse).map((k) => ({ ...k, run: () => undefined })),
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
        return !isTextField(el);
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
        setOverlayTyped(false);
        setOverlay((o) => (o ? null : "commands"));
      },
    },
    { ...ak("ui-bigger"), run: () => scaleBy(1) },
    { ...ak("ui-smaller"), run: () => scaleBy(-1) },
    { ...ak("ui-reset"), run: () => scaleBy(0) },
    { ...ak("screenshot"), run: () => takeScreenshot() },
    { ...ak("history-panel"), run: () => historyPanel.toggle() },
    { ...ak("history-branch-next"), run: () => void branchFocus(1) },
    { ...ak("history-branch-prev"), run: () => void branchFocus(-1) },
    { ...ak("history-name"), run: () => void nameFocus() },
  ]);
  // What the history says after a step from anywhere (the panel, a key, a menu).
  useEffect(
    () =>
      onHistoryNotice((msg, tone) => {
        if (isHistoryNote(msg)) setToasts((t) => t.filter((x) => !isHistoryNote(x.title)));
        pushToastRef.current?.(tone === "warn" ? "warn" : "info", msg);
      }),
    [],
  );
  // The user's keys (main.tsx keeps them current from the app too).
  useEffect(() => setShortcutOverrides(settings.shortcuts), [settings.shortcuts]);

  /** Windows' default app for a file (a program or script asks first, the viewer's rule). */
  const openWindowsApp = useCallback(
    async (path: string) => {
      const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path;
      try {
        if (isProgram(name) && !(await mayOpenInOtherApp(name))) return;
        await lastshot.openClip(path);
      } catch (e) {
        pushToast("err", "Could not open it", errText(e));
      }
    },
    [pushToast],
  );
  /**
   * THE open router for this window (lib/openRouter.ts has the route table):
   * every place that opens a file or folder calls this, so what Lastshot can
   * show opens inside Lastshot. `safe`: a program is shown in its folder, never started
   * (a note or a notification may come from anywhere).
   */
  const openAnything = useCallback(
    (path: string, o?: { newTab?: boolean; dir?: boolean; safe?: boolean }) => {
      const host: OpenHost = {
        viewer: (p, x) => void openViewer(p, { newTab: x.newTab }),
        page: (a, x) => void goPage(a, x.newTab ? "tab" : hereOrTab()),
        editor: (p) => sendToEditor([p], { mode: "open" }),
        windows: (p) => (o?.safe && isProgram(p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p) ? void revealPath(p) : void openWindowsApp(p)),
      };
      openPath(path, host, { dir: o?.dir, newTab: o?.newTab, openIn: modulePrefs.get().openOthers });
    },
    [openViewer, goPage, sendToEditor, revealPath, openWindowsApp],
  );
  openAnythingRef.current = openAnything;

  /** What the Notes tab needs from the app: the viewer (at a time), Files, the toast stack. */
  const notesHost = useMemo(
    () => ({
      openViewer: (path: string, o?: { at?: number; newTab?: boolean }) => {
        if (o?.at) requestSeek(path, o.at);
        void openViewer(path, { newTab: o?.newTab });
      },
      openAddress: (address: string, newTab?: boolean) => void goPage(address, newTab ? "tab" : "here"),
      reveal: (path: string) => void revealPath(path),
      // A document opened from a note leaves the note where it is: a new tab.
      openFile: (path: string, o?: { newTab?: boolean }) => openAnything(path, { newTab: o?.newTab || isDocRoute(path), safe: true }),
      openDefault: (path: string) => void openWindowsApp(path),
      toast: (tone: "ok" | "warn" | "err" | "info", title: string, body?: string) => pushToast(tone, title, body),
    }),
    [openViewer, goPage, revealPath, pushToast, openAnything, openWindowsApp],
  );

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
              onChoose={() => setPicking("edit")}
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
              onUndoMarker={() => void undoMarker()}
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
                    data-open="lastshot://clips/all"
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
                        data-open={clip.path}
                        data-open-menu="own"
                        data-open-name={clip.title || clip.file_name}
                        onClick={() => setActiveClip(clip)}
                        onContextMenu={(e) => homeMenu.open(e, clip)}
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
                        ? shareProgressOwn.has(clips[0].path)
                          ? <>Shrinking… {Math.round((shareProgressOwn.get(clips[0].path) ?? 0) * 100)}%<EtaText p={shareProgressOwn.get(clips[0].path)} id={shareStart.current.get(clips[0].path)} /></>
                          : "Makes it small enough for Discord and copies it. Then press Ctrl+V."
                        : "Use Save replay first."
                    }
                    disabled={!clips[0] || shareProgressOwn.has(clips[0].path)}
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
              onOpenFile={(path, o) => openAnything(path, { newTab: o.newTab || !modulePrefs.get().openInPlace })}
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
              searchRoots={[settings.outputDir, ...(settings.libraryFolders ?? [])].filter(Boolean)}
              active={tab === id}
              tabId={id}
            />
          </div>
        ) : kind === "notes" ? (
          /* ================================================== NOTES */
          <NotesPage
            sub={pageOf(tabAddress(id, layout)).sub}
            hash={pageOf(tabAddress(id, layout)).hash}
            noteId={noteIdOf(pageOf(tabAddress(id, layout)).sub)}
            active={tab === id}
            host={notesHost}
            go={(address, newTab) => (newTab ? void goPage(address, "tab") : void shell.navigate(id, address).catch(() => undefined))}
          />
        ) : kind === "audio" ? (
          /* ================================================== AUDIO */
          <div className="mx-auto max-w-[1440px] p-5">
            <AudioPanel active={tab === id} onToast={pushToast} />
          </div>
        ) : pro.StudioPage && kind === "studio" ? (
          /* ================================================== STUDIO */
          <div className="mx-auto max-w-[1440px] p-5">
            <Suspense fallback={null}>
              <pro.StudioPage settings={settings} monitors={monitors} bar={barState} onToast={pushToast} onPatch={(p) => void patchSettings(p)} />
            </Suspense>
          </div>
        ) : kind === "text" ? (
          /* ================================================== A TEXT OR CODE FILE */
          <TextView path={pageOf(tabAddress(id, layout)).path ?? ""} active={id === tab} onReveal={(p) => void revealPath(p)} onOpenDefault={(p) => void openWindowsApp(p)} />
        ) : kind === "pdf" ? (
          /* ================================================== A PDF */
          <PdfView path={pageOf(tabAddress(id, layout)).path ?? ""} active={id === tab} onReveal={(p) => void revealPath(p)} onOpenDefault={(p) => void openWindowsApp(p)} />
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
            onShare={(c, range, mb) => void shareClip(c, range, mb)}
            onCopy={(c) => void copyClip(c)}
            onToggleFavorite={(c) => void toggleFavorite(c)}
            onReveal={(path) => void revealPath(path)}
            onPopOut={native ? (c) => void popOutClip(c) : undefined}
            onEditor={(paths, mode, o) => sendToEditor(paths, { mode: mode === "add" ? "bin" : mode, ...o })}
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
              updatesHere={primary}
              onOpenScreenshots={() => void lastshot.openScreenshotsFolder()}
              diagnostics={
                <PipelinePanel
                  stats={stats}
                  performanceMode={settings.performanceMode}
                  integratedGpu={stats.integrated_gpu || integratedGpu}
                  // Through keepQuality, as the row above it: a picked quality stays that quality when the cap comes or goes.
                  onTogglePerformanceMode={() =>
                    void patchSettings(
                      keepQuality({ performanceMode: !settings.performanceMode }, settings, (s) => qualityContext(s, { monitors, stats })),
                    )
                  }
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

  // A viewer window of its own (a file opened from outside): no tab strip or toolbar, just the file name
  // and a way to dock it. A second tab in it brings the normal chrome back.
  const lightViewer = lastshot.isTauri() && !primary && myTabs.length === 1 && tabKind(myTabs[0], layout) === "viewer";
  const lightTitle = lightViewer ? (tabLabelsById([{ id: myTabs[0], address: tabAddress(myTabs[0], layout) }]).get(myTabs[0]) ?? "Lastshot") : "";
  return (
    <div className="relative flex h-screen w-screen flex-col overflow-hidden bg-app text-ink">
      {fullTab !== tab && (
        <>
          <TitleBar
            onCloseWindow={primary ? undefined : lightViewer ? () => void shell.closeTab(myTabs[0]) : () => void shell.closeWindow()}
            onHelp={setHelpAt}
            onEmptyMenu={setStripMenuAt}
            onEmptyMiddle={native ? () => newTab("end") : undefined}
            tabs={
            lightViewer ? (
              <div className="no-drag flex min-w-0 flex-1 items-center gap-3 pl-3 pr-2">
                <span className="min-w-0 select-text truncate text-[12px] font-medium text-ink-2" title={lightTitle} data-testid="viewer-window-title">
                  {lightTitle}
                </span>
                <button
                  type="button"
                  onClick={() => void shell.moveTab(myTabs[0], "main").catch(moveErr)}
                  className="shrink-0 rounded-md border border-line bg-surface-2 px-2 py-0.5 text-[11px] text-ink-2 hover:border-line-3 hover:text-ink"
                  title="Move this file into a tab of the main Lastshot window, at the same place in the video"
                  data-testid="viewer-dock"
                >
                  Dock into Lastshot
                </button>
              </div>
            ) : (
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
            )
            }
          />
          <div className={lightViewer ? "hidden" : "contents"}>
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
            suggestAsync={native ? suggestAsync : undefined}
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
                      ? `Instant replay is on, keeping the last ${lengthText(stats.buffer_seconds || settings.bufferSeconds)} at ${pillFps(stats.target_fps || fpsNow(settings, !!stats.integrated_gpu).fps, limits)}. ${withKey("save", settings.hotkeySave)}${limits.filter((l) => l.id !== "cap").map((l) => `\n${l.why}`).join("")}`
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
            <NotificationsButton onOpenFile={(p) => openAnything(p, { newTab: isDocRoute(p), safe: true })} />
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
          </div>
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
      {openMenu && (
        <PopMenu
          at={openMenu}
          label="Open"
          onClose={() => setOpenMenu(null)}
          items={[
            { label: "Open", run: () => void goPage(openMenu.address, hereOrTab()) },
            { label: "Open in new tab", key: "Ctrl+click", run: () => void openTabAt(openMenu.address, "background", openMenu.name) },
            { label: "Open in new tab (front)", key: "Ctrl+Shift+click", run: () => void openTabAt(openMenu.address, "front", openMenu.name) },
            { label: "Open in new window", key: "Shift+click", run: () => void openTabAt(openMenu.address, "window", openMenu.name) },
            "-",
            { label: "Copy link", run: () => void navigator.clipboard?.writeText(openMenu.address).catch(() => undefined) },
          ]}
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
            { label: "History tree: every step, every branch", key: keyHint(APP_SCOPE, "history-panel"), run: () => historyPanel.open("tab") },
            { label: "History: next branch", key: keyHint(APP_SCOPE, "history-branch-next"), run: () => void branchFocus(1) },
            { label: "History: previous branch", key: keyHint(APP_SCOPE, "history-branch-prev"), run: () => void branchFocus(-1) },
            { label: "History: name this state", key: keyHint(APP_SCOPE, "history-name"), run: () => void nameFocus() },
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



      {/* Main View Area, and the History dock beside it (card T42: the page narrows, the panel covers nothing) */}
      {safeNote && (
        <div role="status" data-testid="safe-start-note" className="relative z-20 flex items-center gap-3 border-b border-amber-400/40 bg-amber-500/10 px-4 py-2 text-[12.5px] text-ink">
          <span className="min-w-0 flex-1">
            <b>Lastshot did not start properly twice in a row, so it opened Home only.</b> Your other tabs are kept: click one to load it.
          </span>
          <button type="button" onClick={() => setSafeNote(false)} className="shrink-0 rounded-md border border-line bg-surface-2 px-2.5 py-1 text-[12px] hover:border-line-3" title="Hide this line">
            OK
          </button>
        </div>
      )}
      <div className="relative z-10 flex min-h-0 flex-1">
      <main className="relative min-w-0 flex-1 overflow-hidden">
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
                  {(() => {
                    const h = heldFor(heldList, id, tabAddress(id, layout));
                    return h ? (
                      <TabHeldCard held={h} title={tabTitle(id, layout)} onLoad={() => releaseHeld(id)} onClose={() => (releaseHeld(id), closeTab(id))} />
                    ) : (
                      <TabBoundary tab={id} address={tabAddress(id, layout)}>
                        <Suspense fallback={<div className="flex h-full w-full items-center justify-center gap-2 text-[13px] text-ink-3" role="status" data-testid="pane-loading"><span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-ink-3 border-t-transparent" aria-hidden />{tabTitle(id, layout)}</div>}>{renderPane(id)}</Suspense>
                      </TabBoundary>
                    );
                  })()}
                </div>
              </TabActiveContext.Provider>
            ))
        )}
      </main>
      <HistoryPanel place="dock" onSettings={() => openSettingsAt("history")} />
      {/* The Pop-outs panel is docked beside the page like the History dock: the page narrows, nothing is covered. */}
      {(framesOpen || framesSeen.current) && (framesSeen.current = true) && (
        <Suspense fallback={null}>
          <FramesPanel open={framesOpen} onClose={() => setFramesOpen(false)} onToast={pushToast} />
        </Suspense>
      )}
      </div>

      {/* Toast Notifications: the one live region (the cards inside carry no role of their own). It rides up over the Viewer's bar and the editor's timeline. */}
      <Portal>
<div
        role="log"
        aria-live="polite"
        aria-atomic="false"
        data-testid="toast-stack"
        style={{ right: toasts.length ? toastRight : "calc(var(--history-dock, 0px) + 1rem)" }}
        className={cn(
          "pointer-events-none fixed z-[950] flex w-80 flex-col gap-2 transition-[bottom] duration-200 motion-reduce:transition-none",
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
        {primary && <UpdateNotice current={APP_VERSION} pref={settings.updateTrack ?? "auto"} />}
        {visibleToasts(toasts, toastRoomN).shown.map((t) => (
          <ToastCard key={t.id} toast={t} onClose={closeToast} />
        ))}
        {visibleToasts(toasts, toastRoomN).waiting > 0 && (
          <div className="pointer-events-auto self-end rounded-full border border-line-3 bg-surface-2 px-2.5 py-0.5 text-[11px] text-ink-3 shadow-lg" data-testid="toast-waiting">
            +{visibleToasts(toasts, toastRoomN).waiting} more waiting
          </div>
        )}
      </div>
</Portal>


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

      <WhatsNewDialog current={APP_VERSION} betas={followsBetas(settings.updateTrack, APP_VERSION)} />
      <DeleteAskHost />
      <ConfirmHost />
      <TextAskHost />
      <Suspense fallback={null}>
        <ShareHost onToast={pushToast} />
      </Suspense>
      {homeMenu.node}
      <HistoryPanel place="float" onSettings={() => openSettingsAt("history")} />
      {overlay && (
        <ShortcutsOverlay
          mode={overlay}
          initial={overlay === "commands" ? (overlayText ?? undefined) : undefined}
          filterInitial={overlayTyped}
          onGo={overlay === "commands" ? goAddress : undefined}
          lookup={overlay === "commands" && native ? lookupRows : undefined}
          onSearchPc={overlay === "commands" && native ? searchPc : undefined}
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
      {picking && primary && (
        <ModulePicker settings={settings} mode={picking} onCancel={() => setPicking(false)} onDone={(m, c) => void applyModules(m, picking === "first" ? c : undefined)} />
      )}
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


/** The Share button on a Home clip card: its size badge says what the click will do, the menu has the rest. */
function ShareButton({ clip, limitMb, progress }: { clip: ClipMetadata; limitMb: number; progress: number | undefined }) {
  const share = useClipShare(clip);
  const fits = clip.size_bytes <= limitMb * MB;
  if (!share) return null;
  return (
    <ShareMenuButton
      input={share.input}
      ops={share.ops}
      settingsMb={share.settingsMb}
      testid="home-share"
      title={fits ? `Share: it is under ${limitMb} MB, so Copy works as it is` : `Share: over ${limitMb} MB, so Discord needs a smaller copy (the menu shows the size it will make)`}
      className="shrink-0 rounded-md border border-accent/40 bg-accent/10 px-2 py-0.5 font-sans text-[11px] font-semibold text-accent-fg transition-colors hover:bg-accent/20 disabled:cursor-wait"
    >
      {progress !== undefined ? `${Math.round(progress * 100)}%` : "Share"}
    </ShareMenuButton>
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
