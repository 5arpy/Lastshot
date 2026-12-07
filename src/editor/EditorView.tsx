import { keyIsRepeating } from "../viewer/frameStep";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { recycleSafely } from "../lib/safeDelete";
import { Dialog } from "../components/Popup";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { ImageCache, rasterize } from "../annotate/draw";
import { type Shape, type Style, type Tool, DEFAULT_STYLE, shapeId, align as alignShapes, flip as flipShape, moveBy, reorder, rotateBy } from "../annotate/shapes";
import { TOOLS } from "../annotate/StyleControls";
import { isTauri, lastshot } from "../lib/bridge";
import { reportUnsaved } from "../lib/jobs";
import { openPage } from "../lib/shell";
import { MB, formatBytes } from "../lib/format";
import EtaText from "../components/EtaText";
import type { ClipMetadata } from "../lib/types";
import { popOutCanvas, popOutClip } from "../popout/frames";
import { type Marker, type Track, editPoints, end, newId, rateOf, withLinked } from "../timeline/model";
import {
  addMarker,
  addTrack,
  closeAllGaps,
  closeGap,
  extractRange,
  itemsFrom,
  moveItems,
  nextPoint,
  pasteItems,
  patchItems as patchTl,
  patchMarker,
  patchTrack,
  place,
  removeItems,
  removeMarker,
  removeTrack,
  rippleTrimToPlayhead,
  shiftItems,
  splitAt,
  trimItem,
  type Move,
} from "../timeline/ops";
import { type Scope, getScope, setFocusScope } from "../lib/history/scope";
import { describeStep, panel as historyPanel, usePanel } from "../lib/history/panel";
import { useTabActive } from "../lib/tabActive";
import TimelineView, { type ContextHit, type EditPhase, type TimelineApi } from "../timeline/TimelineView";
import { type TlView, clampScroll, clampZoom, easeView, fitView, follow, keyZoomAnchor, reveal, timecode, zoomAt } from "../timeline/view";
import NumberField from "../components/NumberField";
import { acrossText, parseAcross, pxPerSecAt, secondsAcross, sliderAt } from "./zoomSpan";
import { cn } from "../utils/cn";
import { type ExportArgs, type ExportDone, editorApi } from "./api";
import ExportPanel from "./ExportPanel";
import { loadEndCard, withEndCard } from "./endCard";
import { type Queue, clearQueue, enqueue, loadQueue, queueText, removeItem, saveQueue, setPaused, takeNext } from "./exportQueue";
import { type ExportSettings, DEFAULT_SETTINGS, applyPreset, decide, estimateBytes, howText, loadSettings, presets, saveSettings } from "./exportSettings";
import { isVerticalShort, mainPicture, makeVerticalShort } from "./vertical";
import CaptionsPanel from "./CaptionsPanel";
import { ShareButton } from "../components/ShareMenu";
import { shareInput, shareOps, type ShareSubject } from "../lib/shareOps";
import { shareAvailable, shareChannels, shareSendFile, shareSettingsMb } from "../lib/shareHub";
import { openGifDialog } from "../lib/shareUi";
import { readText as readTextFile } from "../viewer/io";
import { freezeFrame, hasSpeed, setSpeed, speedLabel } from "./speed";
import { type AttrGroup, loadPick, pasteAttrs, savePick } from "./pasteAttrs";
import PasteAttrsDialog from "./PasteAttrsDialog";
import { JobCancelled, cancelJob, queuedJob, runJob, setJobResult } from "../lib/jobs";
import { baseBox, drawFrame } from "./compose";
import Inspector, { type ClipActions } from "./Inspector";
import { ItemContent, TrackHeader, itemTone, type FxEdit } from "./ItemContent";
import { EDITOR_TOOL_LABELS, editorKeymap, type EditorActions } from "./keys";
import { keyOfLabel, keyTip, toRegistry } from "./keyTables";
import { onShortcutsChange, isTextField as isTextTarget, keyHint } from "../lib/shortcuts";
import { APP_SCOPE } from "../lib/appKeys";
import { recordFiles, tagsNow } from "../lib/history/ops";
import "./historyOps";
import type { ProjectDeleteData } from "./historyOps";
import { PAN_HINT, wheelScrubStep } from "../lib/gestures";
import { useShortcuts } from "../lib/useShortcuts";
import MediaBin, { DRAG_TYPE } from "./MediaBin";
import { media } from "./media";
import { type EditorRequest, onEditorRequest, takeEditorRequests } from "./inbox";
import { Player } from "./player";
import Preview, { type PreviewApi, type SafeZone } from "./Preview";
import { type PView, FIT, isFit } from "./previewView";
import {
  type EdItem,
  type EdProject,
  type Picture,
  type TrackKind,
  DEFAULT_FX,
  accepts,
  audioJob,
  exportPlan,
  exportRange,
  exportRoute,
  exportStem,
  dropTrack,
  freeStart,
  freeTrack as findFreeTrack,
  nextTrackNumber,
  homeKind,
  kindOf,
  mainTrack,
  newProject,
  outputFps,
  outputSize,
  pictureTracks,
  projectLength,
  renderJob,
  track as makeTrack,
  trackLimit,
  tracksOf,
} from "./project";
import pro from "lastshot-pro";
import { baseName, isEmpty, itemFromPath, lastOpen, loadProjects, projectFileOf, readProjectFile, recentProjectFiles, recycleProjectFile, saveProjects, stillPng, urlOf, writeProjectFile, renameProjectFile, duplicateProjectFile, MEDIA_RE, MEDIA_EXTS, AUDIO_RE, IMAGE_RE, stillSeconds, uiNum } from "./store";
import type { ProjectFile } from "../lib/types";
import { Btn, Ico, I, Menu, type MenuItem, Sep, usePersist } from "./ui";
import { dirOf, exportDefaultPath } from "./exportPath";
import { errSentence, errText } from "../lib/errors";
import { Slider } from "../components/ValueControl";
import { matchName } from "../lib/explorer";
import { TimeBox } from "./TimeBox";
import { checkName } from "../lib/checkName";

/**
 * The editor: one window-sized place for everything that used to be split
 * between the quick trimmer and the old editor. Preview on top (with drawing
 * and picture handles), the timeline below, media on the left, settings on
 * the right. Panels open and close and remember it; every action has a key.
 */

type Tone = "ok" | "warn" | "err" | "info";
/** An export that is sent on to a Discord channel (its index in Settings) when made. */
type SendTo = { channel: number; title: string };

export interface EditorProps {
  clips: ClipMetadata[];
  onToast: (tone: Tone, title: string, body?: string, action?: { label: string; run: () => void }, more?: { label: string; run: () => void }[], file?: string) => void;
  onRendered: (c: ClipMetadata) => void;
  /** Files in the library changed (saved, renamed, deleted). */
  onClipsChanged?: () => void;
  shareLimitMb?: number;
  /** The clips folder and the linked folders: where the media bin's Find looks. */
  searchRoots?: string[];
  /** The tab it lives in (its exports keep it loaded and "Show" comes back to it). */
  tabId?: string;
  /** Keys work only while the editor is showing. */
  active?: boolean;
}

const TRACK_H: Record<string, number> = { video: 62, overlay: 30, audio: 50, spare: 50 };
/** Tracks per kind: one in the free app (plus the spare lane); a Pro build may allow more. */
const PER_KIND = pro.editorTracksPerKind;
const limitHint = (kind: TrackKind) =>
  kind === "spare" ? "There is one spare track" : PER_KIND === undefined ? "Lite has one track of each kind, plus a spare" : `Up to ${trackLimit(kind, PER_KIND)}`;
const SHAPE_SECONDS = 4;
/** Row height presets (Editor defaults). */
const ROW_SCALE: Record<string, number> = { compact: 0.75, normal: 1, tall: 1.4 };

type Ask = { title: string; body?: string; ok: string; danger?: boolean; field?: string; /** An empty field is refused with a message (the dialog stays). */ required?: boolean; run: (v: string) => void };

/**
 * The open project and its undo history, kept while the editor is not on
 * screen (switching tabs unmounts it) so coming back finds both as they were.
 */
const session: { p: EdProject | null; savedAt: number; view: { id: string; v: TlView } | null } = {
  p: null,
  savedAt: 0,
  view: null,
};

/** Same cut, same tracks, same settings (the timeline's own zoom and the save time do not count). */
const sameWork = (a: EdProject, b: EdProject) => a === b || JSON.stringify([a.tl, a.size, a.fps, a.name]) === JSON.stringify([b.tl, b.size, b.fps, b.name]);

/**
 * The project's history: a tree that lives as long as the project (kept while
 * the editor is off screen, saved with the app's data so it survives a
 * restart). When the stored project differs from where the history stopped
 * (another window saved it, or the app closed between save and history), a
 * marked step joins the tree: nothing is cleared.
 */
function editorScope(p: EdProject, fromStore: boolean): Scope<EdProject> {
  const s = getScope<EdProject>(`editor:${p.id}`, { title: p.name || "Project", kind: "state", persist: true, group: "Editor", rootState: p });
  const at = s.tree.cur.state;
  if (fromStore && at && !sameWork(at, p)) s.external(p, s.restoredFromSession && s.tree.cur.restored ? "Changed since last time" : "Saved in another window");
  return s;
}

/** The project with the timeline's zoom and scroll as they are now. */
const withView = (p: EdProject): EdProject => (session.view?.id === p.id ? { ...p, view: session.view.v } : p);

/** Discarding `path` keeps the project: it holds other media or objects. */
const discardKeeps = (p: EdProject, path: string) => p.tl.items.some((i) => i.path !== path);

/** The kept project, unless another window saved a newer version of it meanwhile. */
function resume(): EdProject {
  const list = loadProjects();
  const kept = session.p;
  const stored = kept ? list.find((x) => x.id === kept.id) : undefined;
  if (kept && ((stored && stored.updated <= session.savedAt) || (!stored && isEmpty(kept)))) return kept;
  return lastOpen(list);
}

/** Saves the open project first in the list; false when storage is full. */
function saveOpen(cur: EdProject, rest = loadProjects().filter((x) => x.id !== cur.id)): boolean {
  const stamp = Date.now();
  session.savedAt = stamp;
  return saveProjects([{ ...withView(cur), updated: stamp }, ...rest]);
}

export default function EditorView(props: EditorProps) {
  const { onToast } = props;
  const shareMb = props.shareLimitMb ?? 10;
  // ------------------------------------------------------------ project + history
  const [p, setP] = useState<EdProject>(resume);
  const pRef = useRef(p);
  pRef.current = p;
  const fromStore = useRef(p !== session.p);
  session.p = p;
  const hist = useRef<Scope<EdProject>>(null as unknown as Scope<EdProject>);
  if (!hist.current) hist.current = editorScope(p, fromStore.current);
  const tabOn = useTabActive();
  const histOpen = usePanel();
  // Ctrl+Z / the history panel follow the tab you are in.
  useEffect(() => {
    if (tabOn) setFocusScope(hist.current.id);
  }, [tabOn, p.id]);
  const [, setHv] = useState(0);
  const gesture = useRef<{ before: EdProject; label: string } | null>(null);
  /** Esc cancelled a drag: its remaining moves and its release change nothing. */
  const dragCancelled = useRef(false);

  /** Every change goes through here: one undo step per click or per drag. */
  const apply = useCallback((next: EdProject, phase: EditPhase, label: string) => {
    const cur = pRef.current;
    if (dragCancelled.current && (phase === "live" || phase === "end" || phase === "start")) return;
    switch (phase) {
      case "start":
        gesture.current = { before: cur, label };
        break;
      case "live":
        if (!gesture.current) gesture.current = { before: cur, label };
        break;
      case "end": {
        const g = gesture.current;
        gesture.current = null;
        if (g && g.before !== next) {
          hist.current.record(g.before, next, g.label || label);
          setHv((x) => x + 1);
        }
        break;
      }
      case "once":
        if (next === cur) return;
        hist.current.record(cur, next, label, /^Nudge|^Volume|^Opacity/.test(label) ? { group: label } : {});
        setHv((x) => x + 1);
        break;
      case "cancel": {
        const g = gesture.current;
        gesture.current = null;
        if (g) next = g.before;
        break;
      }
    }
    pRef.current = next;
    setP(next);
  }, []);
  const setTl = useCallback((tl: EdProject["tl"], phase: EditPhase, label: string) => apply({ ...pRef.current, tl }, phase, label), [apply]);

  // Esc cancels a drag in progress (move, trim, size, turn, draw): everything goes back.
  useEffect(() => {
    let down = false;
    const dn = () => (down = true);
    const key = (e: KeyboardEvent) => {
      // Only while a mouse button is held (a stale gesture must never be rolled back later).
      if (e.key !== "Escape" || !gesture.current || !down) return;
      e.preventDefault();
      e.stopPropagation();
      apply(pRef.current, "cancel", "");
      dragCancelled.current = true;
    };
    const up = () => {
      down = false;
      // The release that ends the cancelled drag (after the drag's own handlers ran).
      if (dragCancelled.current) window.setTimeout(() => (dragCancelled.current = false), 0);
    };
    window.addEventListener("pointerdown", dn, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointerdown", dn, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, [apply]);

  // ------------------------------------------------------------ saving
  const saveTimer = useRef(0);
  const warnedFull = useRef(false);
  useEffect(() => {
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      if (saveOpen(pRef.current)) warnedFull.current = false;
      else if (!warnedFull.current) {
        // Never lose projects quietly: say so (once) and keep this one in memory.
        warnedFull.current = true;
        onToast("err", "Projects could not be saved", "The project list is full. Delete old projects (Projects menu) to save again; this edit stays open.");
      }
    }, 500);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p]);
  // The project's file (Videos\Lastshot\Projects): a moment after the
  // last change, and when the editor goes.
  const fileTimer = useRef(0);
  const fileErr = useRef(false);
  const saveFile = useCallback(
    (proj: EdProject) =>
      void writeProjectFile(proj)
        .then(() => {
          fileErr.current = false;
          reportUnsaved("project-file", null);
        })
        .catch((e) => {
          reportUnsaved("project-file", "The project file could not be saved. Quitting loses the last edits to it.");
          if (fileErr.current) return;
          fileErr.current = true;
          onToast("err", "The project file could not be saved", `${errSentence(e)} The project stays in Lastshot's list.`);
        }),
    [onToast],
  );
  useEffect(() => {
    window.clearTimeout(fileTimer.current);
    fileTimer.current = window.setTimeout(() => saveFile(withView(pRef.current)), 1500);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p]);
  useEffect(() => () => saveFile(withView(pRef.current)), [saveFile]);
  /** Ctrl+S: write the project now (autosave stays) and say so. */
  const saveNow = async () => {
    const cur = pRef.current;
    window.clearTimeout(fileTimer.current);
    saveOpen(cur);
    if (!isTauri()) return say("Saved");
    try {
      await writeProjectFile(withView(cur));
      fileErr.current = false;
      reportUnsaved("project-file", null);
      say("Saved");
    } catch (e) {
      onToast("err", "The project file could not be saved", `${errSentence(e)} The project stays in Lastshot's list.`);
    }
  };
  // The app is about to quit or its window to close (the shell says so first): write the project now,
  // so the last 1.5 s of edits are not lost to the autosave timer.
  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    window.__TAURI__?.event
      ?.listen("lastshot://flush-now", () => {
        window.clearTimeout(fileTimer.current);
        saveOpen(pRef.current);
        void writeProjectFile(withView(pRef.current)).catch(() => undefined);
      })
      .then((u: () => void) => (alive ? (off = u) : u()))
      .catch(() => undefined);
    return () => {
      alive = false;
      off?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Save straight away when the editor goes (tab switch, window close).
  useEffect(() => {
    const flush = () => void saveOpen(pRef.current);
    window.addEventListener("beforeunload", flush);
    return () => {
      window.removeEventListener("beforeunload", flush);
      flush();
    };
  }, []);

  // ------------------------------------------------------------ player
  const player = useMemo(() => new Player(urlOf), []);
  useEffect(() => () => player.dispose(), [player]);
  // For the proof harness and the console: the preview's sound-track copies (read only).
  useEffect(() => {
    (window as unknown as { __lastshotEditorCopies?: () => unknown }).__lastshotEditorCopies = () => player.copiesNow();
  }, [player]);
  useEffect(() => player.setProject(p), [player, p]);
  const [imgVer, setImgVer] = useState(0);
  const images = useMemo(() => new ImageCache(() => setImgVer((v) => v + 1)), []);
  const clock = useMemo(() => ({ get time() { return player.time; }, subscribe: (fn: (t: number, playing: boolean) => void) => player.subscribe(fn), seek: (t: number) => player.seek(t) }), [player]);
  const [playing, setPlaying] = useState(false);
  useEffect(() => player.subscribe((_t, pl) => setPlaying((o) => (o === pl ? o : pl))), [player]);
  const fps = outputFps(p);

  // ------------------------------------------------------------ UI state
  const [sel, setSel] = useState<Set<string>>(new Set());
  const selRef = useRef(sel);
  selRef.current = sel;
  const [gap, setGap] = useState<{ track: string; t: number; start: number; end: number } | null>(null);
  const [tool, setToolState] = useState<Tool | "blade" | "slip">("select");
  const [style, setStyle] = usePersist<Style>("style", DEFAULT_STYLE);
  const [editing, setEditing] = useState<string | null>(null);
  const [crop, setCrop] = useState<{ id: string; aspect: import("../lib/edit").CropAspect } | null>(null);
  const [quality, setQuality] = usePersist<number>("quality", 1);
  const [safe, setSafe] = usePersist<SafeZone>("safe", "off");
  const [showBin, setShowBin] = usePersist<boolean>("bin", true);
  /** Bumped when clips arrive in the media bin: it shows "In project". */
  const [binFocus, setBinFocus] = useState(0);
  const [showInsp, setShowInsp] = usePersist<boolean>("inspector", true);
  /** The Captions panel, docked in the Inspector's place (the toolbar button and the Edit menu switch between them). */
  const [capsOpen, setCapsOpen] = usePersist<boolean>("captions", false);
  // Editor defaults (settings panel, nothing selected): picture and object length, row height, track-name width.
  const [stillSec, setStillSec] = usePersist<number>("stillSec", 5);
  const [shapeSec, setShapeSec] = usePersist<number>("shapeSec", SHAPE_SECONDS);
  const [rowSize, setRowSize] = usePersist<string>("rowSize", "normal");
  const [headW, setHeadW] = usePersist<number>("headW", 176);
  // A narrow window (small screen, 150 % scale) has room for one side panel, not two:
  // the one opened last stays, the other waits (its button is unlit: a button shows what is on screen, and one click brings it back).
  const [rootW, setRootW] = useState(1400);
  const lastPanel = useRef<"bin" | "insp">("insp");
  const bothFit = rootW >= 900;
  // `lastPanel` is a ref: a click that only changes it (the flag is already true) still has to draw again.
  const [, drawAgain] = useState(0);
  const openBin = () => ((lastPanel.current = "bin"), setShowBin(true), drawAgain((n) => n + 1));
  const openInsp = () => ((lastPanel.current = "insp"), setShowInsp(true), drawAgain((n) => n + 1));
  const binOn = showBin && (bothFit || !showInsp || lastPanel.current === "bin");
  const inspOn = showInsp && (bothFit || !showBin || lastPanel.current === "insp");
  const [showDraw, setShowDraw] = usePersist<boolean>("drawbar", false);
  const [tlHeight, setTlHeight] = usePersist<number>("tlh", 300);
  const [menu, setMenu] = useState<{ at: { x: number; y: number }; items: MenuItem[] } | null>(null);
  /** Zoom and pan of the picture (a view setting, not saved). */
  const [pview, setPview] = useState<PView>(FIT);
  /** The Hand tool: a plain left-drag pans the picture (Alt+drag does it with any tool). */
  const [hand, setHand] = useState(false);
  const previewApi = useRef<PreviewApi | null>(null);
  const [ppct, setPpct] = useState(100);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [busy, setBusy] = useState<{ label: string; p: number | null; t0?: number; pass?: number; key?: string } | null>(null);
  // Exports asked while one runs wait in line (see exportQueue.ts) and start by themselves, in order.
  const [queue, setQueueState] = useState<Queue<{ s: ExportSettings; cur: EdProject; file: string | null; send?: SendTo }>>(() => loadQueue());
  const queueRef = useRef(queue);
  const setQueue = (q: typeof queue) => {
    queueRef.current = q;
    setQueueState(q);
    saveQueue(q);
  };
  /** The jobs-list entries ("Queued") of the waiting exports, by queue id. */
  const queuedJobs = useRef(new Map<number, { remove: () => void }>());
  const listQueued = (item: (typeof queue.items)[number]) => {
    const qj = queuedJob({
      label: item.label,
      detail: item.detail,
      tab: props.tabId,
      source: item.work.cur.source ?? undefined,
      cancel: () => {
        setQueue(removeItem(queueRef.current, item.id));
        queuedJobs.current.get(item.id)?.remove();
        queuedJobs.current.delete(item.id);
      },
    });
    queuedJobs.current.set(item.id, qj);
  };
  const unlistQueued = (id: number) => {
    queuedJobs.current.get(id)?.remove();
    queuedJobs.current.delete(id);
  };
  // Exports that were waiting when Lastshot closed: listed again, held, with a way to go on.
  const restored = useRef(false);
  useEffect(() => {
    const q = queueRef.current;
    if (restored.current || !q.items.length) return;
    restored.current = true;
    q.items.forEach(listQueued);
    onToast("info", `${q.items.length} export${q.items.length > 1 ? "s were" : " was"} waiting when Lastshot closed`, "They are held. Resume starts them in order, Clear drops them.", { label: "Resume", run: () => { setQueue(setPaused(queueRef.current, false)); if (!busyRef.current) startNext(); } }, [{ label: "Clear", run: () => { queueRef.current.items.forEach((i) => unlistQueued(i.id)); setQueue(clearQueue(queueRef.current)); } }]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The tab closes: its "Queued" entries go (their Cancel would act on a gone editor). The saved line stays for the next start.
  useEffect(
    () => () => {
      queuedJobs.current.forEach((q) => q.remove());
      queuedJobs.current.clear();
      restored.current = false; // a StrictMode remount lists them again, once
    },
    [],
  );
  const busyRef = useRef(busy);
  busyRef.current = busy;
  /** The running export's job (to stop it). */
  const exportJob = useRef<string | null>(null);
  /** Esc pressed once during an export (a second press stops it). */
  const escArmed = useRef(0);
  const [exportPanel, setExportPanel] = useState(false);
  /** Open Export… on this target instead of the last one used (Export short opens the vertical preset). */
  const [exportFirst, setExportFirst] = useState<ExportSettings | null>(null);
  const [pasteAsk, setPasteAsk] = useState<{ src: EdItem; ids: string[] } | null>(null);
  // What the Copy button makes: the edit at full quality, or a copy under
  // the share size limit (Discord). The last one picked is remembered.
  const [copyKind, setCopyKind] = usePersist<"full" | "discord">("copyKind", "full");
  const [ghost, setGhost] = useState<{ track: string; start: number; duration: number; label: string } | null>(null);
  const [belowHint, setBelowHint] = useState<string | null>(null);
  const [view, setViewState] = useState<TlView>(() => (session.view?.id === p.id ? session.view.v : p.view) ?? { pxPerSec: 40, scroll: 0 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const glide = useRef(0);
  /** Zoom and scroll, kept in reach: never before 0 or far past the end. */
  const showView = useCallback((v: TlView) => {
    const w = tlApi.current?.lanesWidth() ?? 800;
    const c = clampScroll({ pxPerSec: clampZoom(v.pxPerSec), scroll: Math.max(0, v.scroll) }, projectLength(pRef.current), w);
    viewRef.current = c;
    session.view = { id: pRef.current.id, v: c };
    setViewState(c);
  }, []);
  /** Straight away (wheel, drags): stops a glide in progress. */
  const setView = useCallback(
    (v: TlView) => {
      cancelAnimationFrame(glide.current);
      showView(v);
    },
    [showView],
  );
  /** Smoothly (keys, buttons, fit). */
  const glideTo = useCallback(
    (to: TlView) => {
      cancelAnimationFrame(glide.current);
      const from = viewRef.current;
      const t0 = performance.now();
      const step = () => {
        const k = Math.min(1, (performance.now() - t0) / 170);
        showView(easeView(from, to, k));
        if (k < 1) glide.current = requestAnimationFrame(step);
      };
      glide.current = requestAnimationFrame(step);
    },
    [showView],
  );
  useEffect(() => () => cancelAnimationFrame(glide.current), []);
  const [followMode, setFollowMode] = usePersist<"off" | "page" | "smooth">("follow", "page");
  // Edge auto-scroll while dragging a clip, a trim, a box or the playhead.
  const [edgeScroll, setEdgeScroll] = usePersist<number>("edgeScroll", 1);
  const followRef = useRef(followMode);
  followRef.current = followMode;
  const [flash, setFlash] = useState<string | null>(null);
  const flashTimer = useRef(0);
  const timeRef = useRef<HTMLInputElement | null>(null);
  const say = (text: string) => {
    setFlash(text);
    window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlash(null), 1800);
  };
  /** Undo, redo or a jump in the history tree: the state is put on screen by the scope's applier below. */
  const stepTo = async (verb: "Undo" | "Redo" | "Go to", run: () => Promise<import("../lib/history/scope").StepResult>) => {
    const label = verb === "Undo" ? hist.current.tree.undoLabel : verb === "Redo" ? hist.current.tree.redoLabel : null;
    const r = await run();
    const d = describeStep(verb, r, verb === "Undo" ? "Nothing to undo" : verb === "Redo" ? "Nothing to redo" : "");
    say(r.moved > 0 && label ? `${verb}: ${label}` : d.text);
  };
  // The history tree (and its panel) puts a state on screen through this.
  useEffect(
    () =>
      hist.current.attach((st) => {
        gesture.current = null;
        pRef.current = st;
        setP(st);
        setHv((x) => x + 1);
      }),
    [p.id],
  );
  const focusArea = useRef<"preview" | "timeline" | "other">("timeline");
  const tlApi = useRef<TimelineApi | null>(null);
  const clipboard = useRef<EdItem[]>([]);
  const dragPaths = useRef<string[] | null>(null);
  const flushMsRef = useRef<number | undefined>(undefined);
  const shuttle = useRef(0);

  const setTool = (t: Tool | "blade" | "slip") => {
    setToolState(t);
    if (t !== "select" && t !== "blade" && t !== "slip") setShowDraw(true);
  };

  const selItems = useMemo(() => p.tl.items.filter((i) => sel.has(i.id)), [p.tl.items, sel]);
  const selShapes = selItems.filter((i) => i.kind === "shape" && i.shape);
  const objectFocus = () => focusArea.current === "preview" && pRef.current.tl.items.some((i) => selRef.current.has(i.id) && i.kind === "shape");

  const fit = useCallback(() => {
    const w = tlApi.current?.lanesWidth() ?? 800;
    glideTo(fitView(Math.max(5, projectLength(pRef.current)), w));
  }, [glideTo]);
  // First open of a project without a saved view: the whole edit.
  useEffect(() => {
    if (!view.scroll && view.pxPerSec === 40 && !p.view && session.view?.id !== p.id) requestAnimationFrame(() => setView(fitView(Math.max(5, projectLength(pRef.current)), tlApi.current?.lanesWidth() ?? 800)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the playhead in view while playing: a page at a time, or smoothly.
  // A jump while stopped (typed time, Home / End, markers, J / L steps) that
  // lands off screen brings the playhead back into view (Premiere does too).
  const wasPlaying = useRef(false);
  const lastT = useRef(player.time);
  useEffect(
    () =>
      player.subscribe((t, pl) => {
        const mode = followRef.current;
        const playedBefore = wasPlaying.current;
        const moved = Math.abs(t - lastT.current) > 1e-6;
        wasPlaying.current = pl;
        lastT.current = t;
        if (!pl) {
          // Edits also notify (same time): never move the view for those.
          if (!moved || playedBefore || tlApi.current?.dragging()) return;
          const w = tlApi.current?.lanesWidth() ?? 800;
          const v = viewRef.current;
          const x = (t - v.scroll) * v.pxPerSec;
          if (x < 0 || x > w) setView(reveal(v, t, w));
          return;
        }
        if (mode === "off") return;
        const w = tlApi.current?.lanesWidth() ?? 800;
        const v = viewRef.current;
        const next = follow(v, t, w, mode);
        // Smooth: only whole steps of 2 px (one re-render per step, not per frame).
        if (next !== v && Math.abs(next.scroll - v.scroll) * v.pxPerSec >= 2) setView(next);
      }),
    [player, setView],
  );

  // ------------------------------------------------------------ library clip of this project
  const sourceClip = useMemo(() => (p.source ? props.clips.find((c) => c.path === p.source) ?? null : null), [p.source, props.clips]);

  // ------------------------------------------------------------ adding media
  const firstTrack = (tl: EdProject["tl"], it: EdItem): string | null => {
    const kind = homeKind(it);
    if (kind === "video") return mainTrack(tl);
    return tracksOf(tl, kind).find((t) => !t.locked)?.id ?? null;
  };

  /** A track of `kind` free over [a, b]: adds one when allowed, else the spare track (see project.ts). */
  const freeTrack = (tl: EdProject["tl"], kind: TrackKind, a: number, b: number, prefer?: string) => findFreeTrack(tl, kind, a, b, PER_KIND, prefer);

  const clipByPath = (path: string) => props.clips.find((c) => c.path === path);

  const loadItems = async (paths: string[]): Promise<EdItem[]> => {
    const out: EdItem[] = [];
    const bad: string[] = [];
    await editorApi.allowMedia(paths.filter((x) => !x.startsWith("blob:"))).catch(() => undefined);
    for (const path of paths) {
      try {
        const it = await itemFromPath(path, clipByPath(path));
        if (it && it.duration > 0) out.push(it);
        else bad.push(baseName(path));
      } catch {
        bad.push(baseName(path));
      }
    }
    if (bad.length) onToast("warn", bad.length === 1 ? "Could not add this file" : `Could not add ${bad.length} files`, bad.slice(0, 4).join(", "));
    return out;
  };

  /**
   * Puts files on the timeline. `at`: where they were dropped; without it
   * they go at the playhead (pictures and clips on the main track, after the
   * clip under the playhead; sound on a free audio track).
   */
  const addPaths = async (paths: string[], at?: { track: string | null; t: number; below: boolean; insert: boolean }) => {
    const list = paths.filter((x) => MEDIA_RE.test(x) || clipByPath(x) || x.startsWith("blob:"));
    if (!list.length) {
      if (paths.length) onToast("warn", "Not a video, picture or sound", `The editor takes ${MEDIA_EXTS.map((x) => x.toUpperCase()).join(", ")}.`);
      return;
    }
    const items = await loadItems(list);
    if (!items.length) return;
    let tl = pRef.current.tl;
    let t = at?.t ?? player.time;
    const placed: EdItem[] = [];
    let mode: "insert" | "overwrite" = at?.insert ? "insert" : "overwrite";
    let spared = "";
    // Every lane busy: move on to the next gap instead of cutting, unless Overwrite mode was chosen.
    const mayCut = (pRef.current.placeMode ?? "fit") === "overwrite";
    let slid: number | null = null;
    for (const it0 of items) {
      const kind = homeKind(it0);
      let track: string | null = null;
      const span: [number, number] = [t, t + it0.duration];
      let full = false;
      if (at?.below) {
        const r = freeTrack(tl, kind, ...span);
        tl = r.tl;
        track = r.track;
        full = !!r.full;
      } else if (at) {
        // The track under the pointer; when it is busy there, a free one (at the limit: the spare lane).
        const r = dropTrack(tl, it0, at.track, ...span, { insert: at.insert, perKind: PER_KIND });
        tl = r.tl;
        track = r.track;
        full = !!r.full && !at.insert;
        if (at.track && track && track !== at.track && kindOf(tl, track) === "spare") spared = tl.tracks.find((x) => x.id === at.track)?.name ?? "";
      } else if (kind === "video") {
        track = mainTrack(tl);
        // After the clip under the playhead, pushing the rest along.
        const under = tl.items.find((i) => i.track === track && i.start < t - 1e-6 && end(i) > t + 1e-6);
        if (under) t = end(under);
        mode = tl.items.some((i) => i.track === track && i.start >= t - 1e-6) ? "insert" : "overwrite";
      } else {
        const r = freeTrack(tl, kind, ...span);
        tl = r.tl;
        track = r.track;
        full = !!r.full;
      }
      if (!track) continue;
      if (full && !mayCut) {
        const s0 = freeStart(tl, [{ track, off: 0, dur: it0.duration }], t);
        if (s0 > t + 1e-6) {
          slid ??= s0;
          t = s0;
        }
      }
      const it = { ...it0, id: newId("i"), track, start: t };
      placed.push(it);
      tl = place(tl, [it], mode, { magnet: pRef.current.magnet ? mainTrack(tl) : null });
      t += it.duration;
    }
    if (!placed.length) return;
    // Recorded markers of a library clip become timeline markers too.
    apply({ ...pRef.current, tl }, "once", placed.length === 1 ? `Add ${placed[0].name}` : `Add ${placed.length} files`);
    setSel(new Set(placed.map((x) => x.id)));
    if (slid !== null) onToast("info", "No free lane there", `Added after what was there, at ${timecode(slid, fps)}. Hold Ctrl while dropping to insert.`);
    else if (spared) onToast("info", "Put on the second lane", `${spared} is busy there. Hold Ctrl while dropping to insert instead.`);
    if (pRef.current.tl.items.length === placed.length) requestAnimationFrame(fit);
  };

  // Files that moved or were deleted: flagged on the bar and in the Inspector (checked on open, on return to the tab and when the paths change).
  const pathKey = [...new Set(p.tl.items.map((i) => i.path).filter((x): x is string => !!x && !x.startsWith("blob:") && !x.startsWith("data:")))].join("|");
  useEffect(() => {
    if (!isTauri() || props.active === false || !pathKey) return;
    let off = false;
    void editorApi
      .allowMedia(pathKey.split("|"))
      .then((gone) => {
        if (off) return;
        const g = new Set(gone);
        setP((x) => {
          let changed = false;
          const items = x.tl.items.map((i) => {
            const m = !!i.path && g.has(i.path);
            if (m === !!i.missing) return i;
            changed = true;
            return { ...i, missing: m || undefined };
          });
          return changed ? (pRef.current = { ...x, tl: { ...x.tl, items } }) : x;
        });
      })
      .catch(() => undefined);
    return () => {
      off = true;
    };
  }, [pathKey, props.active, p.id]);

  /** Inspector → Find the file: every item that used the old path points at the new one (one undo step). */
  const relink = async (it: EdItem) => {
    if (!isTauri() || !it.path) return;
    const old = it.path;
    const picked = await openDialog({
      multiple: false,
      title: `Find ${baseName(old)}`,
      filters: [
        { name: "Video, picture or sound", extensions: MEDIA_EXTS },
        { name: "All files", extensions: ["*"] },
      ],
    }).catch(() => null);
    if (typeof picked !== "string" || picked === old) return;
    await editorApi.allowMedia([picked]).catch(() => undefined);
    const cur = pRef.current;
    apply({ ...cur, source: cur.source === old ? picked : cur.source, tl: { ...cur.tl, items: cur.tl.items.map((i) => (i.path === old ? { ...i, path: picked, missing: undefined } : i)) } }, "once", "Find the file");
    say("File found");
  };
  const removeMissing = (it: EdItem) => removeIds(pRef.current.tl.items.filter((i) => i.path === it.path).map((i) => i.id), false, "Remove from the edit");

  /** Opens a library clip (or video file) as its own project. */
  const openClip = async (path: string, range?: { start: number; end: number }, parts?: [number, number][]) => {
    const cur = pRef.current;
    const existing = loadProjects().find((x) => x.source === path);
    if (cur.source === path) return;
    if (existing) {
      // Edit again: the project made from this clip comes back with its edits (an export never replaced it).
      switchTo(existing);
      if (range) keepRange(range);
      return;
    }
    const items = await loadItems([path]);
    if (!items.length) return;
    const clip = clipByPath(path);
    const np = newProject(clip?.title || baseName(path).replace(/\.[^.]+$/, ""));
    np.source = path;
    const v = mainTrack(np.tl)!;
    const it = { ...items[0], track: v, start: 0 };
    const marks = clip?.markers ?? it.srcMarkers ?? [];
    // A quick edit with holes: its kept parts go onto the timeline back to back, as the viewer plays them (markers move with them).
    const cuts = (parts ?? []).filter(([a, b]) => b - a >= 0.05 && a < it.duration);
    if (cuts.length > 1) {
      let at = 0;
      const pieces = cuts.map(([a, b]) => {
        const len = Math.min(b, it.duration) - a;
        const p = { ...it, id: newId("i"), start: at, srcIn: it.srcIn + a, duration: len };
        at += len;
        return p;
      });
      const moved = marks.flatMap((t) => {
        let off = 0;
        for (const [a, b] of cuts) {
          if (t >= a && t <= b) return [off + (t - a)];
          off += b - a;
        }
        return [];
      });
      np.tl = { ...np.tl, items: pieces, markers: moved.map((t) => ({ id: newId("m"), t, label: "", color: "#4fb3ff" })) };
      switchTo(np);
      return;
    }
    np.tl = {
      ...np.tl,
      items: [it],
      markers: marks.map((t) => ({ id: newId("m"), t, label: "", color: "#4fb3ff" })),
    };
    switchTo(np);
    if (range) keepRange(range);
  };

  /** The part marked in the viewer becomes the in and out of the edit (the export and the vertical short use just that). */
  const keepRange = (r: { start: number; end: number }) => {
    const cur = pRef.current;
    const len = projectLength(cur);
    const a = Math.max(0, Math.min(r.start, len));
    const b = Math.max(0, Math.min(r.end, len));
    if (b - a < 0.05 || (a <= 0.05 && b >= len - 0.05)) return;
    apply({ ...cur, tl: { ...cur.tl, inPoint: a, outPoint: b } }, "once", "Keep the marked part");
    player.seek(a);
  };

  /** Make vertical short: the edit becomes 1080x1920 with a 9:16 window over the picture, ready to drag, then Export short. */
  const verticalShort = () => {
    const cur = pRef.current;
    if (!mainPicture(cur)) return onToast("info", "Add a clip first", "A vertical short is cut from a video on the timeline.");
    const next = isVerticalShort(cur) ? cur : makeVerticalShort(cur);
    if (next !== cur) apply(next, "once", "Make vertical short");
    const m = mainPicture(next);
    if (!m) return;
    setSel(new Set([m.id]));
    const r = exportRange(next);
    player.seek(Math.max(m.start, Math.min(r.start, end(m) - 0.05)) + Math.min(0.1, m.duration / 2));
    setCrop({ id: m.id, aspect: "9:16" });
    say("Drag the 9:16 window over the picture, then Export short. Ctrl+Z undoes it.");
  };
  /** Export short: the Export panel on the Shorts, TikTok, Reels target (1080x1920). */
  const exportShort = () => {
    setCrop(null);
    player.pause();
    const v = presets(shareMb).find((x) => x.id === "vertical")!;
    setExportFirst(applyPreset(loadSettings(), v));
    setExportPanel(true);
  };
  /** Picks an .srt or .vtt and returns its text (the Captions panel makes the captions). */
  const importCaptionFile = async (): Promise<string | null> => {
    if (!isTauri()) {
      onToast("info", "Importing a subtitle file works in the installed app", "In this preview, paste the lines instead.");
      return null;
    }
    const picked = await openDialog({ multiple: false, title: "Import captions", filters: [{ name: "Subtitles", extensions: ["srt", "vtt", "ass", "ssa"] }] }).catch(() => null);
    if (typeof picked !== "string") return null;
    try {
      return await readTextFile(picked);
    } catch (e) {
      onToast("err", "Could not read that file", errText(e));
      return null;
    }
  };
  /** The Share menu for the edit: the facts of what an export of it would be, and the verbs that run on the edit. */
  const editShareSubject = (): ShareSubject => {
    const out = outputSize(pRef.current);
    const sound = pRef.current.tl.items.some((i) => !i.disabled && (i.kind === "audio" || (i.kind === "video" && i.hasAudio !== false)));
    return { path: pRef.current.source ?? "", title: pRef.current.name, game: sourceClip?.game, createdMs: sourceClip?.created_unix_ms, sizeBytes: 0, seconds: Math.max(0.1, range.end - range.start), width: out.w, height: out.h, fps, hasAudio: sound, video: true };
  };
  const editShareOps = () =>
    shareOps(editShareSubject(), null, {
      copy: () => void runExport(copyKind === "discord" ? "share" : "copy"),
      shrink: (mb) => void doExport({ ...quick("share"), targetMb: mb }),
      discord: shareAvailable() ? sendEdit : undefined,
      edit: (intent) => (intent === "vertical" ? verticalShort() : openExportPanel()),
      toast: (tone, title, body) => onToast(tone, title, body),
      native: isTauri(),
    });
  /** Send to a Discord channel: the edit is made like the Discord copy (under the limit) into a temp file, never the clipboard, then sent. -1 opens Settings. */
  const sendEdit = (mb: number, channel: number) => {
    if (channel < 0 || channel >= shareChannels().length) return shareSendFile("", -1, "");
    void doExport({ ...quick("share"), targetMb: mb }, undefined, { channel, title: exportStem(pRef.current) });
  };
  /** GIF of the edit: made from the clip itself when the edit is that one clip (cut to the range); anything more is exported first. */
  const gifOfEdit = (mb: number) => {
    const cur = pRef.current;
    const vids = cur.tl.items.filter((i) => i.kind === "video" && !i.disabled);
    const m = vids.length === 1 && cur.tl.items.every((i) => i.kind === "video" || i.disabled) ? vids[0] : null;
    const r = exportRange(cur);
    if (!m || !m.path || rateOf(m) !== 1) return onToast("info", "A GIF is made from a clip", "This edit has more than one piece, objects or a speed change. Export it to Clips, then Share ▸ GIF from that clip.");
    const a = Math.max(r.start, m.start);
    const b = Math.min(r.end, end(m));
    openGifDialog({ path: m.path, title: cur.name, start: m.srcIn + (a - m.start), seconds: Math.max(0.5, Math.min(b - a, 8)), duration: m.srcIn + m.duration, width: m.width ?? 1920, height: m.height ?? 1080, limitMb: mb });
  };
  /** What the sender wants done once the clip is open. */
  const runIntent = (intent: "vertical" | "export" | undefined) => {
    if (intent === "vertical") verticalShort();
    else if (intent === "export") openExportPanel();
  };
  const switchTo = (next: EdProject) => {
    const cur = pRef.current;
    if (cur.id !== next.id) saveFile(withView(cur));
    const list = loadProjects().filter((x) => x.id !== cur.id && x.id !== next.id);
    saveProjects([{ ...next, updated: Date.now() }, ...(isEmpty(cur) && !cur.source ? [] : [{ ...withView(cur), updated: cur.updated }]), ...list]);
    hist.current = editorScope(next, true);
    gesture.current = null;
    player.pause();
    pRef.current = next;
    setP(next);
    setSel(new Set());
    setGap(null);
    setEditing(null);
    setCrop(null);
    player.setProject(next);
    player.seek(0);
    session.view = null;
    if (next.view) setView(next.view);
    else requestAnimationFrame(() => setView(fitView(Math.max(5, projectLength(pRef.current)), tlApi.current?.lanesWidth() ?? 800)));
  };

  // Files sent from the rest of the app (Open in editor, drops on the tab,
  // snips, frames): an app-wide queue; the editor on screen takes each once.
  const handleRequest = async (r: EditorRequest) => {
    flushMsRef.current = r.flushMs;
    const projFile = r.paths.find((x) => /\.lsproj$/i.test(x));
    if (projFile) return openProjectFile(projFile);
    const single = r.paths.length === 1 && !IMAGE_RE.test(r.paths[0]) && !AUDIO_RE.test(r.paths[0]);
    // "Open in editor" on one clip edits that clip; everything else sent here
    // (drops on the Editor tab, several files, Send to editor) goes to the
    // library only. The timeline gets a file only when it is dropped on it
    // (user, 2026-11-19 and 2026-11-20).
    if (r.mode === "open" && single) {
      await openClip(r.paths[0], r.range, r.parts);
      runIntent(r.intent);
      return;
    }
    // "Open in editor" on one picture or sound: a new project with it on the timeline
    // (an empty editor takes it as it is).
    if (r.mode === "open" && r.paths.length === 1 && MEDIA_RE.test(r.paths[0])) {
      if (!isEmpty(pRef.current) || pRef.current.source) {
        const np = newProject(baseName(r.paths[0]).replace(/\.[^.]+$/, ""));
        switchTo(np);
      }
      await addPaths(r.paths);
      if (r.marks) addMarksLayer(r.paths[0], r.marks);
      return;
    }
    addToBin(r.paths);
  };
  /** The snip's marks, as one object over the picture (the picture itself stays clean; delete or move the "Marks" object). */
  const addMarksLayer = (picture: string, marks: string) => {
    const cur = pRef.current;
    const norm = (x?: string) => (x ?? "").replace(/\//g, "\\").toLowerCase();
    const pics = cur.tl.items.filter((i) => i.kind === "image");
    // The same file by its path (case and slashes ignored), else the picture just added: the marks are never dropped silently.
    const pic = pics.find((i) => norm(i.path) === norm(picture)) ?? pics[pics.length - 1];
    if (!pic) return onToast("warn", "The marks were not added", "They are saved next to the picture as a separate file.");
    const out = outputSize(cur);
    // Sized and placed like the picture itself on the frame (not the whole frame), so they sit on what they mark.
    const box = baseBox(pic, pic.width || out.w, pic.height || out.h, out.w, out.h);
    const r = freeTrack(cur.tl, "overlay", pic.start, pic.start + pic.duration);
    if (!r.track) return onToast("warn", "No overlay track for the marks", "They are saved next to the picture as a separate file.");
    const id = shapeId();
    const shape: Shape = { id, kind: "image", x: (out.w - box.w) / 2, y: (out.h - box.h) / 2, w: box.w, h: box.h, rot: 0, color: DEFAULT_STYLE.color, width: DEFAULT_STYLE.width, opacity: 1, src: marks };
    const it: EdItem = { id, track: r.track, kind: "shape", name: "Marks", start: pic.start, duration: pic.duration, srcIn: 0, shape };
    apply({ ...cur, tl: place(r.tl, [it], "overwrite") }, "once", "Add the marks");
  };
  /** Puts files in the library (media bin) without touching the timeline. */
  const addToBin = (paths: string[]) => {
    const cur = pRef.current;
    const media = paths.filter((x) => MEDIA_RE.test(x));
    const bin = [...new Set([...(cur.bin ?? []), ...media])];
    const added = bin.length - (cur.bin ?? []).length;
    if (added) apply({ ...cur, bin }, "once", "Add to the library");
    openBin();
    setBinFocus((n) => n + 1);
    if (added) onToast("ok", added === 1 ? "Added to the library" : `${added} files added to the library`, "Drag them onto the timeline to use them.");
    else if (media.length) onToast("info", "Already in the library", "Drag it onto the timeline to use it.");
  };
  const handleRef = useRef(handleRequest);
  handleRef.current = handleRequest;
  useEffect(() => {
    // A hidden editor (its tab is loaded but not showing) still takes clips
    // sent to its media bin; everything else waits until it shows.
    const shown = props.active !== false;
    let chain = Promise.resolve();
    const take = () => {
      for (const r of takeEditorRequests(shown ? undefined : (x) => x.mode === "bin")) chain = chain.then(() => handleRef.current(r)).catch(() => undefined);
    };
    take();
    return onEditorRequest(take);
  }, [props.active]);

  /** Opens a saved project file (.lsproj). */
  const openProjectFile = async (path: string) => {
    try {
      const proj = await readProjectFile(path);
      if (proj.id === pRef.current.id) return;
      switchTo(proj);
    } catch (e) {
      onToast("err", "Could not open the project", errText(e));
    }
  };
  const pickProjectFile = async () => {
    if (!isTauri()) return;
    const picked = await openDialog({
      multiple: false,
      title: "Open a project",
      defaultPath: (await lastshot.projectDir().catch(() => "")) || undefined,
      filters: [{ name: "Lastshot projects", extensions: ["lsproj"] }],
    }).catch(() => null);
    if (typeof picked === "string") await openProjectFile(picked);
  };
  // Recent project files for the start list (an empty editor).
  const [recentFiles, setRecentFiles] = useState<ProjectFile[]>([]);
  const emptyNow = isEmpty(p);
  const [startQ, setStartQ] = useState("");
  const refreshList = () => void recentProjectFiles().then((l) => setRecentFiles(l.slice(0, 30)));
  const renameListed = (f: ProjectFile) =>
    setAsk({
      title: "Rename project",
      ok: "Rename",
      required: true,
      field: f.name,
      run: (v) => void renameProjectFile(f.path, v.trim()).then(refreshList, (e) => onToast("err", "Could not rename", errText(e))),
    });
  const duplicateListed = async (f: ProjectFile) => {
    try {
      const copy = await duplicateProjectFile(f.path);
      refreshList();
      onToast("ok", "Made a copy", copy.name);
    } catch (e) {
      onToast("err", "Could not copy the project", errText(e));
    }
  };
  useEffect(() => {
    if (!emptyNow || props.active === false) return;
    let alive = true;
    void recentProjectFiles().then((l) => alive && setRecentFiles(l.slice(0, 30)));
    return () => {
      alive = false;
    };
  }, [emptyNow, props.active]);

  const importFiles = async () => {
    if (!isTauri()) return onToast("info", "Add files works in the installed app", "In this preview, drag clips from the Clips list.");
    const picked = await openDialog({
      multiple: true,
      title: "Add to the timeline",
      filters: [
        { name: "Videos, pictures and sound", extensions: MEDIA_EXTS },
      ],
    }).catch(() => null);
    if (!picked) return;
    void addPaths(Array.isArray(picked) ? picked : [picked]);
  };

  // ------------------------------------------------------------ drops (library list, Explorer, other windows)
  const dropKind = (e: React.DragEvent): TrackKind | null => {
    const paths = dragPaths.current;
    if (paths?.length) return AUDIO_RE.test(paths[0]) ? "audio" : "video";
    const it = Array.from(e.dataTransfer.items ?? []).find((x) => x.kind === "file");
    if (it) return it.type.startsWith("audio/") ? "audio" : "video";
    return e.dataTransfer.types.includes(DRAG_TYPE) ? "video" : null;
  };
  const droppable = (e: React.DragEvent) => e.dataTransfer.types.includes("Files") || e.dataTransfer.types.includes(DRAG_TYPE);
  const hitFor = (e: React.DragEvent) => {
    const h = tlApi.current?.hit(e.clientX, e.clientY);
    return h ?? null;
  };
  const onTlDragOver = (e: React.DragEvent) => {
    if (!droppable(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    const h = hitFor(e);
    const kind = dropKind(e) ?? "video";
    if (!h) return;
    const tl = pRef.current.tl;
    const clip = dragPaths.current?.[0] ? clipByPath(dragPaths.current[0]) : undefined;
    const label = dragPaths.current?.length ? baseName(dragPaths.current[0]) : "Drop here";
    const dur = clip?.duration_seconds ?? stillSeconds();
    if (h.below) {
      setGhost(null);
      const r = freeTrack(tl, kind, h.t, h.t + dur);
      const name = r.track ? tl.tracks.find((x) => x.id === r.track)?.name : "";
      setBelowHint(r.tl !== tl ? `Drop for a new ${kind} track` : name ? `Drop on ${name}` : "No free track here");
      return;
    }
    setBelowHint("");
    // Same choice as the drop: a busy track hands the item to a free one (the spare lane at the limit).
    const r = dropTrack(tl, { kind: kind === "audio" ? "audio" : "video" }, h.track?.id ?? null, h.t, h.t + dur, { insert: e.ctrlKey, perKind: PER_KIND });
    const fresh = r.tl !== tl;
    const track = fresh ? (h.track?.id ?? null) : r.track;
    const moved = !fresh && !!track && track !== h.track?.id && kindOf(tl, track) === "spare";
    if (track) setGhost({ track, start: h.t, duration: dur, label: `${label}${e.ctrlKey ? " · insert" : ""}${fresh ? " · new track" : moved ? " · spare track (busy here)" : ""}` });
  };
  const clearDrag = () => {
    setGhost(null);
    setBelowHint(null);
  };
  const pathsOf = async (e: React.DragEvent): Promise<string[]> => {
    const raw = e.dataTransfer.getData(DRAG_TYPE);
    if (raw) {
      try {
        return JSON.parse(raw) as string[];
      } catch {
        return [];
      }
    }
    const files = Array.from(e.dataTransfer.files ?? []);
    if (!files.length) return [];
    if (isTauri()) {
      const got = await editorApi.dropPaths(files);
      if (!got.length) onToast("warn", "Could not read the dropped files", `Use Add files${kl("Add files") ? ` (${kl("Add files")})` : ""} instead.`);
      return got;
    }
    // Browser preview: play the files from memory.
    return files.map((f) => `${URL.createObjectURL(f)}#${f.name}`);
  };
  const onTlDrop = async (e: React.DragEvent) => {
    if (!droppable(e)) return;
    e.preventDefault();
    const h = hitFor(e);
    const insert = e.ctrlKey;
    clearDrag();
    dragPaths.current = null;
    const paths = await pathsOf(e);
    if (!paths.length) return;
    void addPaths(paths, h ? { track: h.track?.id ?? null, t: h.t, below: h.below, insert } : undefined);
  };
  const onRootDrop = async (e: React.DragEvent) => {
    if (!droppable(e) || e.defaultPrevented) return;
    e.preventDefault();
    clearDrag();
    dragPaths.current = null;
    const paths = await pathsOf(e);
    if (!paths.length) return;
    const projFile = paths.find((x) => /\.lsproj$/i.test(x));
    if (projFile) return void openProjectFile(projFile);
    // An empty editor says "Drop clips here": they start the edit, on the timeline.
    // Once there is something, a drop away from the timeline goes to the library only
    // (the timeline has its own drop; user, 2026-11-19 and 2026-11-20).
    if (isEmpty(pRef.current)) return void addPaths(paths);
    addToBin(paths);
  };

  // ------------------------------------------------------------ edits
  const editOpts = useCallback(() => ({ magnet: pRef.current.magnet ? mainTrack(pRef.current.tl) : null }), []);
  const sounds = (it: EdItem) => it.kind === "audio" || (it.kind === "video" && !!it.hasAudio);

  const patchSel = (fn: (it: EdItem) => Partial<EdItem>, commit: boolean, label: string, ids?: Iterable<string>) => {
    const set = new Set(ids ?? selRef.current);
    const tl = patchTl(pRef.current.tl, set, (it) => fn(it));
    apply({ ...pRef.current, tl }, commit ? (gesture.current ? "end" : "once") : "live", label);
  };

  const onFx: FxEdit = (it, patch, phase) => {
    const ids = selRef.current.has(it.id) ? [...selRef.current].filter((id) => pRef.current.tl.items.find((x) => x.id === id && sounds(x))) : [it.id];
    if (phase === "start") return apply(pRef.current, "start", "Audio");
    if (phase === "end") return apply(pRef.current, "end", "Audio");
    const tl = patchTl(pRef.current.tl, ids, (x) => ({ audio: { ...DEFAULT_FX, ...x.audio, ...patch } }));
    apply({ ...pRef.current, tl }, "live", "Audio");
  };

  const onPic = (id: string, patch: Partial<Picture>, phase: EditPhase, label: string) => {
    if (phase === "end") return apply(pRef.current, "end", label);
    const tl = patchTl(pRef.current.tl, [id], (x) => ({ pic: { ...x.pic, ...patch } }));
    apply({ ...pRef.current, tl }, phase, label);
  };

  const onShapes = (changed: Shape[], commit: boolean, label: string) => {
    const by = new Map(changed.map((s) => [s.id, s]));
    const tl = patchTl(pRef.current.tl, by.keys(), (it) => ({ shape: by.get(it.id) }));
    apply({ ...pRef.current, tl }, commit ? (gesture.current ? "end" : "once") : "live", label);
  };

  const onCreateShape = (s: Shape) => {
    const cur = pRef.current;
    const t = player.time;
    const len = projectLength(cur);
    let d = uiNum("shapeSec", SHAPE_SECONDS);
    if (len > 0 && t < len && len - t < d) d = Math.max(1, len - t);
    const r = freeTrack(cur.tl, "overlay", t, t + d);
    if (!r.track) return onToast("warn", "No overlay track", "Add an overlay track or unlock one.");
    let t0 = t;
    if (r.full && (cur.placeMode ?? "fit") !== "overwrite") {
      // Both object lanes are busy at the playhead: start after the object there, never cut it.
      t0 = freeStart(r.tl, [{ track: r.track, off: 0, dur: d }], t);
      if (t0 > t + 1e-6) onToast("info", "No free lane there", `Added after the other object, at ${timecode(t0, fps)}.`);
    }
    // On a busy track, use the free space up to the next object.
    const next = r.tl.items.filter((i) => i.track === r.track && i.start >= t0).sort((a, b) => a.start - b.start)[0];
    if (next && next.start < t0 + d) d = Math.max(0.2, next.start - t0);
    const names: Record<string, string> = { text: "Text", rect: "Rectangle", ellipse: "Ellipse", arrow: "Arrow", line: "Line", pen: "Drawing", highlight: "Highlight", step: "Step", pixelate: "Pixelate", blur: "Blur", redact: "Black box", spotlight: "Spotlight", image: "Picture" };
    const it: EdItem = { id: s.id, track: r.track, kind: "shape", name: names[s.kind] ?? s.kind, start: t0, duration: d, srcIn: 0, shape: s };
    apply({ ...cur, tl: place(r.tl, [it], "overwrite") }, "once", `Add ${it.name.toLowerCase()}`);
    setSel(new Set([it.id]));
  };

  const removeIds = (ids: Iterable<string>, ripple: boolean, label: string) => {
    const set = new Set(ids);
    if (!set.size) return;
    const tl = removeItems(pRef.current.tl, set, ripple, editOpts());
    apply({ ...pRef.current, tl }, "once", label);
    setSel(new Set());
    if (editing && set.has(editing)) setEditing(null);
  };

  const unlocked = (ids: Iterable<string>) => {
    const tl = pRef.current.tl;
    return [...ids].filter((id) => {
      const it = tl.items.find((i) => i.id === id);
      return it && !tl.tracks.find((t) => t.id === it.track)?.locked && !it.shape?.locked;
    });
  };

  const split = (all: boolean) => {
    const cur = pRef.current;
    const t = player.time;
    const selected = [...selRef.current].filter((id) => {
      const it = cur.tl.items.find((i) => i.id === id);
      return it && it.start < t - 1e-3 && end(it) > t + 1e-3;
    });
    let ids: string[] | null;
    if (all) ids = null;
    else if (selected.length) ids = [...withLinked(cur.tl, selected)];
    else ids = cur.tl.items.filter((i) => kindOf(cur.tl, i.track) !== "overlay" && i.start < t && end(i) > t).map((i) => i.id);
    const r = splitAt(cur.tl, t, ids ? unlocked(ids) : unlocked(cur.tl.items.map((i) => i.id)));
    if (!r.created.length) return onToast("info", "Nothing to split here", "Put the playhead over a clip.");
    apply({ ...cur, tl: r.tl }, "once", "Split");
  };

  const del = (ripple: boolean) => {
    const cur = pRef.current;
    if (gap && !selRef.current.size) {
      apply({ ...cur, tl: closeGap(cur.tl, gap.track, gap.t) }, "once", "Close gap");
      setGap(null);
      return;
    }
    const ids = unlocked(withLinked(cur.tl, selRef.current));
    removeIds(ids, ripple, ripple ? "Ripple delete" : "Delete");
  };

  const copySel = () => {
    const cur = pRef.current;
    const ids = withLinked(cur.tl, selRef.current);
    clipboard.current = cur.tl.items.filter((i) => ids.has(i.id)).map((i) => ({ ...i }));
    return clipboard.current.length;
  };

  const paste = (at?: number) => {
    const cur = pRef.current;
    if (!clipboard.current.length) return say(`Nothing copied yet. Select a clip and copy it first${kl("Copy") ? ` (${kl("Copy")})` : ""}`);
    const at0 = at ?? player.time;
    if (clipboard.current.every((i) => i.kind === "shape")) {
      // Objects never cut into other objects: each goes on a free overlay track.
      const a = Math.min(...clipboard.current.map((i) => i.start));
      let tl = cur.tl;
      const made: string[] = [];
      const mayCut = (cur.placeMode ?? "fit") === "overwrite";
      let slid: number | null = null;
      for (const src of clipboard.current) {
        let start = at0 + src.start - a;
        const f = freeTrack(tl, "overlay", start, start + src.duration);
        if (!f.track) break;
        tl = f.tl;
        if (f.full && !mayCut) {
          start = freeStart(tl, [{ track: f.track, off: 0, dur: src.duration }], start);
          slid ??= start;
        }
        const id = newId("i");
        const busy = tl.items.some((i) => i.track === f.track && i.start < start + src.duration - 1e-6 && end(i) > start + 1e-6);
        const placed = { ...src, id, start, link: undefined, track: f.track, shape: { ...src.shape!, id } };
        tl = busy ? place(tl, [placed], "overwrite", editOpts()) : { ...tl, items: [...tl.items, placed] };
        made.push(id);
      }
      apply({ ...cur, tl }, "once", "Paste");
      setSel(new Set(made));
      if (slid !== null) onToast("info", "No free lane there", `Pasted after the other object, at ${timecode(slid, fps)}.`);
      return;
    }
    const fallback = (i: EdItem) => firstTrack(cur.tl, i);
    const items = clipboard.current.map((i) => (i.shape ? { ...i, shape: { ...i.shape, id: "" } } : i));
    // Never cut what is there (unless Overwrite mode is on): move the whole paste to where every clip fits.
    let at1 = at0;
    if ((cur.placeMode ?? "fit") !== "overwrite") {
      const first = Math.min(...items.map((c) => c.start));
      const spans = items.flatMap((c) => {
        const tr = cur.tl.tracks.find((x) => x.id === c.track && !x.locked) ? c.track : fallback(c);
        return tr ? [{ track: tr, off: c.start - first, dur: c.duration }] : [];
      });
      at1 = freeStart(cur.tl, spans, at0);
    }
    const r = pasteItems(cur.tl, items, at1, fallback, "overwrite", editOpts());
    // Shapes keep item id = shape id.
    const tl = { ...r.tl, items: r.tl.items.map((i) => (r.created.includes(i.id) && i.shape ? { ...i, shape: { ...i.shape, id: i.id } } : i)) };
    apply({ ...cur, tl }, "once", "Paste");
    setSel(new Set(r.created));
    if (at1 > at0 + 1e-6) onToast("info", "No free lane there", `Pasted after what was there, at ${timecode(at1, fps)}. Overwrite mode pastes over it.`);
  };

  /** Duplicate reads the selection through the clipboard slot but puts the user's Ctrl+C back afterwards. */
  const duplicate = () => {
    const kept = clipboard.current;
    try {
      duplicateInner();
    } finally {
      clipboard.current = kept;
    }
  };
  const duplicateInner = () => {
    const cur = pRef.current;
    if (!copySel()) return;
    const objs = clipboard.current.every((i) => i.kind === "shape");
    if (objs && focusArea.current === "preview") {
      // Objects: a copy slightly offset on the picture, at the same time, on
      // a free overlay track (one is added when needed and allowed).
      let tl = cur.tl;
      const copies: EdItem[] = [];
      for (const src of clipboard.current) {
        const f = freeTrack(tl, "overlay", src.start, end(src));
        tl = f.tl;
        const busy = !f.track || tl.items.some((i) => i.track === f.track && i.start < end(src) - 1e-6 && end(i) > src.start + 1e-6);
        if (busy) return paste(Math.max(...clipboard.current.map((i) => end(i))));
        const id = newId("i");
        const copy: EdItem = { ...src, id, track: f.track!, link: undefined, shape: { ...moveBy(src.shape!, 24, 24), id } };
        tl = { ...tl, items: [...tl.items, copy] };
        copies.push(copy);
      }
      apply({ ...cur, tl }, "once", "Duplicate");
      setSel(new Set(copies.map((c) => c.id)));
      return;
    }
    paste(Math.max(...clipboard.current.map((i) => end(i))));
  };

  const shapeEdit = (fn: (s: Shape) => Shape, label: string) => {
    const ids = selShapesNow();
    if (!ids.length) return false;
    const tl = patchTl(pRef.current.tl, ids, (it) => (it.shape && !it.shape.locked ? { shape: fn(it.shape) } : {}));
    apply({ ...pRef.current, tl }, "once", label);
    return true;
  };
  const selShapesNow = () => pRef.current.tl.items.filter((i) => selRef.current.has(i.id) && i.shape).map((i) => i.id);

  const picEdit = (fn: (q: Picture) => Partial<Picture>, label: string) => {
    const ids = pRef.current.tl.items.filter((i) => selRef.current.has(i.id) && (i.kind === "video" || i.kind === "image")).map((i) => i.id);
    if (!ids.length) return false;
    const tl = patchTl(pRef.current.tl, ids, (it) => ({ pic: { ...it.pic, ...fn(it.pic ?? {}) } }));
    apply({ ...pRef.current, tl }, "once", label);
    return true;
  };

  const detachAudio = () => {
    let tl = pRef.current.tl;
    const vids = tl.items.filter((i) => selRef.current.has(i.id) && i.kind === "video" && i.hasAudio);
    if (!vids.length) return onToast("info", "Select a clip with sound first");
    const made: string[] = [];
    let noRoom = 0;
    for (const v of vids) {
      const r = freeTrack(tl, "audio", v.start, end(v));
      tl = r.tl;
      if (!r.track) continue;
      if (r.full) {
        noRoom++;
        continue;
      }
      const link = v.link ?? newId("l");
      const a: EdItem = { id: newId("i"), track: r.track, kind: "audio", name: `${v.name} (sound)`, path: v.path, start: v.start, duration: v.duration, srcIn: v.srcIn, srcDuration: v.srcDuration, hasAudio: true, audio: { ...DEFAULT_FX, ...v.audio }, link, ...(v.rate !== undefined ? { rate: v.rate } : {}) };
      tl = place(tl, [a], "overwrite");
      tl = patchTl(tl, [v.id], { hasAudio: false, link, audio: { ...DEFAULT_FX } });
      made.push(a.id);
    }
    if (noRoom) onToast("warn", "No free sound lane there", noRoom === vids.length ? "Move or shorten the other sound first." : `${noRoom} clip${noRoom === 1 ? "" : "s"} kept their sound: the sound lanes are busy there.`);
    if (!made.length) return;
    apply({ ...pRef.current, tl }, "once", "Detach audio");
    setSel(new Set(made));
  };

  const setLink = (on: boolean) => {
    const ids = [...selRef.current];
    if (on && ids.length < 2) return;
    const link = on ? newId("l") : undefined;
    patchSel(() => ({ link }), true, on ? "Link" : "Unlink", on ? ids : withLinked(pRef.current.tl, ids));
  };

  const moveTo = (id: string, t: number) => {
    const cur = pRef.current;
    const it = cur.tl.items.find((i) => i.id === id);
    if (!it) return;
    apply({ ...cur, tl: shiftItems(cur.tl, withLinked(cur.tl, [id]), t - it.start, "fit", editOpts()) }, "once", "Move");
  };
  const setLength = (id: string, d: number) => {
    const cur = pRef.current;
    const it = cur.tl.items.find((i) => i.id === id);
    if (!it) return;
    // A ripple trim of the end: what follows moves along instead of being
    // cut, linked sound keeps the same length, and it stops at the source.
    const tl = trimItem(cur.tl, id, "right", it.start + Math.max(0.05, d), { ripple: true, ...editOpts() });
    apply({ ...cur, tl }, "once", "Length");
  };

  const markRange = (a: number | null, b: number | null, label: string) => apply({ ...pRef.current, tl: { ...pRef.current.tl, inPoint: a, outPoint: b } }, "once", label);
  const lastSeconds = (s: number) => {
    const len = projectLength(pRef.current);
    markRange(Math.max(0, len - s), len, `Last ${s} s`);
  };
  const cutRange = (keep: boolean) => {
    const cur = pRef.current;
    const { inPoint: a, outPoint: b } = cur.tl;
    if (a === null && b === null) return onToast("info", "Set a range first", "Press I at the start and O at the end.");
    const r = exportRange(cur);
    const tl = extractRange(cur.tl, r.start, r.end, keep);
    apply({ ...cur, tl: { ...tl, inPoint: null, outPoint: null } }, "once", keep ? "Keep only the range" : "Cut out the range");
    player.seek(keep ? 0 : r.start);
    say(keep ? `Kept ${(r.end - r.start).toFixed(1)} s` : `Cut out ${(r.end - r.start).toFixed(1)} s`);
  };

  // ------------------------------------------------------------ export
  const preloadImages = async (cur: EdProject) => {
    const srcs = new Set<string>();
    for (const i of cur.tl.items) if (i.shape?.kind === "image" && i.shape.src) srcs.add(urlOf(i.shape.src));
    await Promise.all(
      [...srcs].map(
        (u) =>
          new Promise<void>((res) => {
            if (images.get(u)) return res();
            const t0 = Date.now();
            const poll = () => (images.get(u) || Date.now() - t0 > 4000 ? res() : setTimeout(poll, 50));
            poll();
          }),
      ),
    );
  };

  /**
   * - `save`: a new clip (lossless when it is a plain cut of one clip).
   * - `copy`: the same, then onto the clipboard, ready to paste.
   * - `share`: under the share size limit, onto the clipboard (never
   *   re-encoded when it already fits).
   */
  /** What every export says when it is done: the file, its folder, and what to do with it. */
  const exported = (title: string, path: string, extra = "") => {
    const dir = path.replace(/[\/][^\/]+$/, "");
    onToast("ok", title, `${baseName(path)}${extra} · ${dir}`, { label: "Open", run: () => void openPage(path) }, [
      { label: "Show in folder", run: () => void lastshot.revealClip(path) },
      { label: "Show in Files", run: () => void openPage(dir) },
      { label: "Copy path", run: () => void navigator.clipboard?.writeText(path).then(() => say("Path copied"), () => say("Could not copy the path")) },
    ], path);
  };

  /** The quick exports (buttons, menus and keys) as panel settings: the best export, to one place. */
  const quick = (mode: "save" | "share" | "copy" | "file"): ExportSettings =>
    mode === "share" ? { ...DEFAULT_SETTINGS, preset: "discord", targetMb: shareMb, dest: "copy" } : { ...DEFAULT_SETTINGS, dest: mode === "save" ? "clips" : mode };
  const runExport = (mode: "save" | "share" | "copy" | "file") => doExport(quick(mode));

  /** Stops the running export (the bar's x, Esc twice, or the jobs list). */
  const stopExport = () => {
    const key = busyRef.current?.key;
    if (exportJob.current) cancelJob(exportJob.current);
    else if (key) void lastshot.cancelShrink(key);
  };

  /** What the toast says about how it was made. */
  const madeHow = (out: ExportDone, why: string | null) =>
    out.route === "copy" ? "instant cut, the same quality" : out.route === "as-is" ? "the clip itself (it already fits)" : out.route === "shrink" ? "made smaller to fit" : `rendered${why ? ` (${why})` : ""}`;

  /** The running export ended: the next one in line starts (unless the line is paused). */
  const startNext = () => {
    const t = takeNext(queueRef.current);
    setQueue(t.q);
    if (t.next) unlistQueued(t.next.id);
    if (t.next) void doExport(t.next.work.s, { cur: t.next.work.cur, file: t.next.work.file }, t.next.work.send);
  };

  /** A waiting export that returns early (nothing to export, a file missing) never reaches the run's `finally`: the line must still go on. */
  /** The path of what was made, or null (nothing made, stopped, failed, or put in the queue). `send`: made into a temp file and sent to that Discord channel. */
  const doExport = async (s: ExportSettings, snap?: { cur: EdProject; file: string | null }, send?: SendTo): Promise<string | null> => {
    const ran: { v: boolean; path?: string } = { v: false };
    try {
      await doExportRun(s, snap, ran, send);
    } finally {
      if (snap && !ran.v) startNext();
    }
    return ran.path ?? null;
  };

  const doExportRun = async (s: ExportSettings, snap: { cur: EdProject; file: string | null } | undefined, ran: { v: boolean; path?: string }, send?: SendTo) => {
    // The optional end card (Export panel) is added to the edit once, when asked; a waiting export already has it.
    const cur = snap ? snap.cur : withEndCard(pRef.current, loadEndCard());
    if (!cur.tl.items.some((i) => !i.disabled)) return onToast("info", "Nothing to export yet", "Add a clip to the timeline first.");
    const r = exportRange(cur);
    if (r.end - r.start < 0.05) return onToast("warn", "The range is empty", `Clear in and out${kl("Clear in and out") ? ` (${kl("Clear in and out")})` : ""} or set them again.`);
    const gone = cur.tl.items.find((i) => i.missing && !i.disabled);
    if (gone)
      return onToast(
        "warn",
        "A file is missing",
        `${gone.name} is not where the edit expects it.`,
        { label: "Find the file", run: () => (setSel(new Set([gone.id])), openInsp()) },
        [{ label: "Remove it from the edit", run: () => removeMissing(gone) }],
      );
    const d = decide(cur, s);
    const route = exportPlan(cur).route;
    player.pause();
    // "A file": the user picks where first (the folder is remembered).
    let file: string | null = snap?.file ?? null;
    if (s.dest === "file" && !snap) {
      if (!isTauri()) return onToast("info", "Exporting a file works in the installed app");
      let dir = "";
      try { dir = localStorage.getItem("lastshot.editor.exportDir") ?? ""; } catch { /* no storage */ }
      file = await saveDialog({ title: "Export video", defaultPath: exportDefaultPath(dir, exportStem(cur)), filters: [{ name: "MP4 video", extensions: ["mp4"] }] }).catch(() => null);
      if (!file) return;
      try { localStorage.setItem("lastshot.editor.exportDir", dirOf(file)); } catch { /* no storage */ }
    }
    const key = `editor-${Date.now()}`;
    const share = s.dest === "copy" && !!s.targetMb;
    const label = s.targetMb ? `Making it ${s.targetMb} MB or less` : s.dest === "copy" ? "Making the copy" : "Exporting";
    // One is running: this one waits its turn, with the edit as it is now.
    if (!snap && busyRef.current) {
      const r2 = enqueue(queueRef.current, label, exportStem(cur), { s, cur, file, send });
      setQueue(r2.q);
      listQueued(r2.item);
      return onToast("info", "Added to the export queue", `${exportStem(cur)} starts when the one running is done (${queueText(r2.q)}). The edit can keep changing: this one is made from it as it is now.`);
    }
    ran.v = true;
    setBusy({ label: `${label}…`, p: null, t0: Date.now(), key });
    const prog = (x: number, pass?: number) => setBusy((b) => (b && b.key === key ? { ...b, p: x, pass: pass && pass > 1 ? pass : undefined } : b));
    let off: () => void = () => undefined;
    try {
      const out = await runJob({ label, detail: exportStem(cur), tab: props.tabId, source: cur.source ?? undefined, cancel: () => lastshot.cancelShrink(key) }, async (j) => {
        exportJob.current = j.id;
        off = await editorApi.onExportProgress((e) => {
          if (e.key !== key) return;
          j.pass(e.pass);
          j.progress(e.progress);
          prog(e.progress, e.pass);
        });
        const base = { key, dest: s.dest === "file" ? "file" : send && share ? "send" : share ? "share" : "clips", file: file ?? undefined, name: exportStem(cur), targetMb: s.targetMb } as const;
        let args: ExportArgs;
        if (d.kind === "copy" && route.kind === "copy") args = { ...base, route: "copy", path: route.path, start: route.start, end: route.end };
        else if (d.kind === "segments" && route.kind === "segments") args = { ...base, route: "segments", segments: route.segments, crop: route.crop };
        else {
          j.detail(`${exportStem(cur)} · getting pictures and sound ready`);
          await preloadImages(cur);
          // Normalise needs each file's peaks: wait for them (never export at gain 1).
          await media.whenPeaks(cur.tl.items.filter((i) => i.audio?.normalize));
          if (j.cancelled) throw new JobCancelled();
          const env = { image: (x: string) => images.get(urlOf(x)), content: outputSize(cur) };
          const job = await renderJob(d.bg ? { ...cur, bg: d.bg } : cur, {
            range: r,
            targetMb: null,
            norm: (it) => media.normGain(it),
            still: (it) => stillPng(it),
            raster: (x) => rasterize(x, env),
            size: d.size,
            fps: d.fps,
            quality: s.quality,
          });
          j.detail(exportStem(cur));
          args = { ...base, route: "render", project: job };
        }
        if (j.cancelled) throw new JobCancelled();
        const res = await editorApi.export(args);
        // "Copy to paste" at full quality is a clip in Clips, also put on the clipboard.
        if (s.dest === "copy" && !share) await lastshot.copyClip(res.path);
        setJobResult(j.id, `${formatBytes(res.size_bytes)} · ${madeHow(res, d.why)}`);
        return res;
      });
      // Made smaller to fit: say the size it came out at.
      const smaller = out.height > 0 && out.height < d.size.h - 2 ? ` at ${out.width}×${out.height}` : "";
      const how = madeHow(out, d.why) + smaller;
      const note = (out.note ? ` ${out.note}` : "") + (cur.tl.items.some((i) => i.name === "End card") ? " · with an end card (Export ▸ End card)" : "");
      if (out.clip) props.onRendered(out.clip);
      if (s.dest !== "copy" || !share) props.onClipsChanged?.();
      ran.path = out.path;
      // A send: no "Copied" toast; the send shows its own progress and result.
      if (send && share) {
        if (out.over) onToast("warn", "Over the limit, sending anyway", `${out.file_name} · ${formatBytes(out.size_bytes)} · ${how}. The channel may refuse a file this big.${note}`, undefined, undefined, out.path);
        shareSendFile(out.path, send.channel, send.title);
      } else if (out.copy_warning) onToast("warn", "Made, but not copied", `${out.copy_warning} ${out.path}`, { label: "Show in folder", run: () => void lastshot.revealClip(out.path) }, undefined, out.path);
      else if (s.dest === "file") exported("Exported", out.path, ` · ${formatBytes(out.size_bytes)} · ${how}${note}`);
      else if (s.dest === "clips") exported("Saved to Clips", out.path, ` · ${formatBytes(out.size_bytes)} · ${how}${note}`);
      else if (share && out.over) onToast("warn", "Copied, but over the limit", `${out.file_name} · ${formatBytes(out.size_bytes)} · ${how}.${note}`, undefined, undefined, out.path);
      else if (share) onToast("ok", "Copied, ready to paste", `${out.file_name} · ${formatBytes(out.size_bytes)} · ${how}. Paste it in Discord with Ctrl+V.${note}`, undefined, undefined, out.path);
      else onToast("ok", "Copied, ready to paste", `${out.file_name} · ${formatBytes(out.size_bytes)} · ${how}. Paste it with Ctrl+V; it is also saved in Clips.${note}`, undefined, undefined, out.path);
    } catch (e) {
      if (e instanceof JobCancelled || /cancel+ed/i.test(String(e))) onToast("info", "Export stopped", "Nothing was saved.");
      else onToast("err", share ? "Could not make the Discord copy" : s.dest === "copy" ? "Could not copy the edit" : "Could not export the edit", errText(e));
    } finally {
      off();
      exportJob.current = null;
      setBusy(null);
      startNext();
    }
  };

  /** Opens Export… with the settings used last. */
  const openExportPanel = () => {
    player.pause();
    setExportPanel(true);
  };

  /** The edit becomes 9:16 with the blurred background (the short-form look); undo brings it back. */
  const makeVertical = () => {
    const cur = pRef.current;
    apply({ ...cur, size: { w: 1080, h: 1920 }, bg: cur.bg ?? { kind: "blur" } }, "once", "Make it vertical");
    say("The edit is vertical (9:16) with a blurred background. Ctrl+Z undoes it.");
  };

  /** Speed of the selection (and what is linked to it); what follows moves along. */
  const changeSpeed = (rate: number) => {
    const ids = [...selRef.current].filter((id) => {
      const it = pRef.current.tl.items.find((i) => i.id === id);
      return it && hasSpeed(it);
    });
    if (!ids.length) return onToast("info", "Select a video or sound clip first", "Speed changes how fast the selected clip plays.");
    const tl = setSpeed(pRef.current.tl, ids, rate);
    apply({ ...pRef.current, tl }, "once", rate === 1 ? "Normal speed" : `Speed ${speedLabel(rate)}`);
  };

  /** The clip under the playhead that a key acts on: the selected one there, else the top picture there. */
  const clipAtPlayhead = (): EdItem | null => {
    const t = player.time;
    const cur = pRef.current;
    const under = cur.tl.items.filter((i) => i.kind === "video" && !i.disabled && t >= i.start - 1e-6 && t < end(i));
    const picked = under.find((i) => selRef.current.has(i.id));
    if (picked) return picked;
    const order = pictureTracks(cur.tl).map((tr) => tr.id);
    return under.sort((a, b) => order.indexOf(a.track) - order.indexOf(b.track))[0] ?? null;
  };

  const freezeAtPlayhead = () => {
    const it = clipAtPlayhead();
    if (!it) return onToast("info", "Put the playhead over a video clip", "The frame under the playhead is held for 2 seconds.");
    const r = freezeFrame(pRef.current.tl, it.id, player.time, 2, 1 / Math.max(1, it.fps ?? fps));
    if (!r.created) return;
    apply({ ...pRef.current, tl: r.tl }, "once", "Freeze frame");
    setSel(new Set([r.created]));
    say("Freeze frame: 2 seconds. Drag its edge to make it longer or shorter.");
  };

  /** Puts the copied clip's look (picture), sound settings and speed on the selected clips. */
  const pasteAttributes = () => {
    const src = clipboard.current.find((i) => i.kind !== "shape") ?? null;
    if (!src) return onToast("info", "Copy a clip first", `${kl("Copy") || "Ctrl+C"} a clip, select others, then ${kl("Paste attributes (look, sound, speed)") || "Ctrl+Shift+V"}.`);
    const ids = [...selRef.current];
    if (!ids.length) return onToast("info", "Select the clips to change", "Then pick which of the copied clip's settings go onto them.");
    setPasteAsk({ src, ids });
  };
  const doPasteAttributes = (src: EdItem, ids: string[], pick: AttrGroup[]) => {
    savePick(pick);
    const cur = pRef.current;
    const tl = pasteAttrs(cur.tl, ids, src, pick);
    if (tl === cur.tl) return;
    apply({ ...cur, tl }, "once", "Paste attributes");
    say(`Pasted from ${src.name} onto ${ids.length} item${ids.length === 1 ? "" : "s"}.`);
  };

  const exportAudio = async () => {
    const cur = pRef.current;
    if (!isTauri()) return onToast("info", "Audio export works in the installed app");
    const chosen = cur.tl.items.filter((i) => selRef.current.has(i.id) && sounds(i));
    const items = chosen.length ? chosen : cur.tl.items;
    const range = chosen.length ? { start: Math.min(...chosen.map((i) => i.start)), end: Math.max(...chosen.map((i) => end(i))) } : exportRange(cur);
    if (busy) return onToast("info", "An export is running", "Wait for it to finish, or stop it from the bar at the top.");
    const norm = items.filter((i) => i.audio?.normalize);
    if (norm.length) { setBusy({ label: "Reading sound…", p: null }); await media.whenPeaks(norm); setBusy(null); }
    const job = audioJob(cur, items.filter((i) => !i.disabled), (it) => media.normGain(it), range);
    if (!job.length) return onToast("info", "No sound to export", "The selection has no sound (or it is muted).");
    const formats = await editorApi.audioFormats().catch(() => ["wav", "m4a"]);
    const filters = [
      { name: "WAV (lossless)", extensions: ["wav"] },
      ...(formats.includes("mp3") ? [{ name: "MP3", extensions: ["mp3"] }] : []),
      { name: "M4A (AAC)", extensions: ["m4a"] },
    ];
    const dest = await saveDialog({ title: "Export audio", defaultPath: `${exportStem(cur)}_audio.wav`, filters }).catch(() => null);
    if (!dest) return;
    const key = `editor-audio-${Date.now()}`;
    setBusy({ label: "Exporting audio…", p: null, t0: Date.now(), key });
    let off: () => void = () => undefined;
    try {
      off = await editorApi.onExportProgress((e) => (e.key === key ? setBusy((b) => (b && b.key === key ? { ...b, p: e.progress } : b)) : undefined));
      const out = await editorApi.exportAudio(job, range.end - range.start, dest, key);
      exported("Audio saved", out);
    } catch (e) {
      if (/cancel+ed/i.test(String(e))) onToast("info", "Audio export stopped", "Nothing was written (an older file there stays).");
      else onToast("err", "Could not export the sound", errText(e));
    } finally {
      off();
      setBusy(null);
    }
  };

  /** The frame at the playhead at full size. */
  const frameCanvas = (): HTMLCanvasElement => {
    const cur = pRef.current;
    const { w, h } = outputSize(cur);
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    drawFrame(c.getContext("2d")!, cur, player.time, w, h, 1, { video: (it) => player.videoOf(it), image: images.get, urlOf });
    return c;
  };
  const snapshot = async (how: "save" | "copy") => {
    try {
      const c = frameCanvas();
      if (how === "copy") {
        const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/png"));
        if (!blob) throw new Error("No picture");
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        onToast("ok", "Frame copied", "Paste it with Ctrl+V.");
      } else {
        const where = await lastshot.snapshotToOutput(c.toDataURL("image/png"), `${exportStem(pRef.current)}_${timecode(player.time, fps).replace(/[:.]/g, "-")}`);
        exported("Frame saved", where);
      }
    } catch (e) {
      onToast("err", "Could not take the frame", errText(e));
    }
  };

  // ------------------------------------------------------------ clip file actions (project opened from a clip)
  /**
   * The file on disk was renamed or moved: every state the project has been in (the open one and every Undo and Redo step)
   * points at the new path, so Undo never leaves the project on a file that is not there. Not a history step itself.
   */
  const retarget = (old: string, np: string) => {
    const fix = (x: EdProject): EdProject =>
      x.source === old || x.tl.items.some((i) => i.path === old)
        ? { ...x, source: x.source === old ? np : x.source, tl: { ...x.tl, items: x.tl.items.map((i) => (i.path === old ? { ...i, path: np } : i)) } }
        : x;
    hist.current.tree.mapStates(fix);
    hist.current.emit();
    setP((x) => (pRef.current = fix(x)));
  };
  const clipActions: ClipActions | null = sourceClip
    ? {
        rename: (name) =>
          void lastshot
            .renameClip(sourceClip.path, name)
            .then((np) => {
              retarget(sourceClip.path, np);
              apply({ ...pRef.current, name }, "once", "Rename");
              props.onClipsChanged?.();
            })
            .catch((e) => onToast("err", "Could not rename", errText(e))),
        favorite: () => void lastshot.setClipFavorite(sourceClip.path, !sourceClip.favorite).then(() => props.onClipsChanged?.()),
        tags: (tags) => {
          const was = tagsNow(sourceClip.path);
          void lastshot.setClipTags(sourceClip.path, tags).then(() => {
            recordFiles("Change the clip tags", { kind: "clip.tags", data: { path: sourceClip.path, was, now: tags } });
            props.onClipsChanged?.();
          });
        },
        reveal: () => void lastshot.revealClip(sourceClip.path),
        openExternal: () => void lastshot.openClip(sourceClip.path),
        copyFile: () => void lastshot.copyClip(sourceClip.path).then(() => onToast("ok", "File copied", "Paste it in Discord or Explorer.", undefined, undefined, sourceClip.path)),
        moveToLibrary: sourceClip.folder
          ? () =>
              void lastshot
                .moveClipToLibrary(sourceClip.path)
                .then((np) => {
                  retarget(sourceClip.path, np);
                  say("Moved to Clips");
                  props.onClipsChanged?.();
                })
                .catch((e) => onToast("err", "Could not move", errText(e)))
          : undefined,
        splitFile: () => {
          const it = pRef.current.tl.items.find((i) => i.path === sourceClip.path && player.time >= i.start && player.time < end(i));
          const at = it ? it.srcIn + (player.time - it.start) : player.time;
          if (at < 0.2 || at > sourceClip.duration_seconds - 0.2) return onToast("info", "Move the playhead inside the clip first");
          void lastshot
            .splitClip(sourceClip.path, at)
            .then(() => {
              onToast("ok", "Split into two files", "Both parts are in Clips (lossless).");
              props.onClipsChanged?.();
            })
            .catch((e) => onToast("err", "Could not split", errText(e)));
        },
        // The edit goes too only when it holds nothing but this clip;
        // otherwise only the clip's pieces leave it.
        discardNote: discardKeeps(p, sourceClip.path)
          ? "Move the file to the Recycle Bin? Its pieces leave this edit; everything else stays."
          : "Move the file to the Recycle Bin? This edit (only that clip) is removed too.",
        discard: () =>
          // The one safe delete path: Recycle Bin, or "delete for good?" on a drive without one.
          void recycleSafely([sourceClip.path])
            .then((r) => {
              if (r.kept.length) return;
              onToast("ok", "Moved to the Recycle Bin", sourceClip.file_name);
              props.onClipsChanged?.();
              const cur = pRef.current;
              if (discardKeeps(cur, sourceClip.path)) {
                const gone = new Set(cur.tl.items.filter((i) => i.path === sourceClip.path).map((i) => i.id));
                apply({ ...cur, source: null, tl: removeItems(cur.tl, gone) }, "once", "Discard clip");
                return;
              }
              saveProjects(loadProjects().filter((x) => x.id !== cur.id));
              switchTo(newProject());
            })
            .catch((e) => onToast("err", "Could not discard", errText(e))),
      }
    : null;

  // ------------------------------------------------------------ keys
  /** Selected clips to the next track up or down that takes them (Alt+Up / Alt+Down). */
  const moveToTrack = (dir: -1 | 1) => {
    const cur = pRef.current;
    const tracks = cur.tl.tracks;
    const ids = new Set(unlocked([...selRef.current]));
    const moves: Move[] = [];
    for (const it of cur.tl.items) {
      if (!ids.has(it.id)) continue;
      let k = tracks.findIndex((t) => t.id === it.track) + dir;
      while (k >= 0 && k < tracks.length && (tracks[k].locked || !accepts(tracks[k].kind as TrackKind, it))) k += dir;
      if (k >= 0 && k < tracks.length) moves.push({ id: it.id, start: it.start, track: tracks[k].id });
    }
    if (!moves.length) return say(selRef.current.size ? `No track ${dir < 0 ? "above" : "below"} takes this` : "Select a clip first");
    apply({ ...cur, tl: moveItems(cur.tl, moves, "fit", editOpts()) }, "once", dir < 0 ? "Move up a track" : "Move down a track");
    say(`Moved ${dir < 0 ? "up" : "down"} a track (it slides to a free spot; nothing is cut)`);
  };

  const actions: EditorActions = {
    togglePlay: () => {
      shuttle.current = 0;
      player.loop = null;
      player.toggle();
    },
    shuttle: (dir) => {
      if (dir === 0) {
        shuttle.current = 0;
        return player.pause();
      }
      const s = shuttle.current;
      const next = Math.sign(s) === dir ? Math.min(8, Math.abs(s) * 2) * dir : dir;
      shuttle.current = next;
      player.play(next);
      if (Math.abs(next) > 2) say("Sound is off above 2x");
    },
    step: (n) => {
      // A held key waits for the seek in flight (a lower rate, never skipped or mixed frames); a tap always goes.
      if (keyIsRepeating() && player.seeking()) return;
      player.pause();
      // From the frame on show (snapped to the frame grid), so a held key never drifts or lands between frames.
      const f = Math.max(1, fps);
      player.seek(Math.max(0, (Math.round(player.time * f + 1e-6) + n) / f));
    },
    stepSeconds: (s) => player.seek(player.time + s),
    editPoint: (dir) => {
      const t = nextPoint(editPoints(pRef.current.tl), player.time, dir);
      if (t !== null) player.seek(t);
    },
    home: () => player.seek(0),
    end: () => player.seek(projectLength(pRef.current)),
    loopPlay: () => {
      const r = exportRange(pRef.current);
      say(pRef.current.tl.inPoint !== null || pRef.current.tl.outPoint !== null ? "Loop: in to out" : "Loop: the whole edit");
      player.loop = { a: r.start, b: r.end };
      player.seek(r.start);
      player.play(1);
    },
    markIn: () => {
      const o = pRef.current.tl.outPoint;
      const drop = o !== null && o <= player.time;
      markRange(player.time, drop ? null : o, "Mark in");
      if (drop) say("In point set. The out point was before it, so it was cleared");
    },
    markOut: () => {
      const i = pRef.current.tl.inPoint;
      const drop = i !== null && i >= player.time;
      markRange(drop ? null : i, player.time, "Mark out");
      if (drop) say("Out point set. The in point was after it, so it was cleared");
    },
    clearInOut: () => markRange(null, null, "Clear in and out"),
    split: () => split(false),
    splitAll: () => split(true),
    blade: () => setTool(tool === "blade" ? "select" : "blade"),
    slip: () => setTool(tool === "slip" ? "select" : "slip"),
    select: () => setTool("select"),
    del: () => del(false),
    rippleDelete: () => del(true),
    trimLeft: () => apply({ ...pRef.current, tl: rippleTrimToPlayhead(pRef.current.tl, player.time, "left", selRef.current.size ? selRef.current : null) }, "once", "Trim start"),
    trimRight: () => apply({ ...pRef.current, tl: rippleTrimToPlayhead(pRef.current.tl, player.time, "right", selRef.current.size ? selRef.current : null) }, "once", "Trim end"),
    undo: () => void stepTo("Undo", () => hist.current.undo()),
    redo: () => void stepTo("Redo", () => hist.current.redo()),
    copy: () => {
      const n = copySel();
      say(n ? `Copied ${n} ${n === 1 ? "clip" : "clips"}` : "Select a clip to copy first");
    },
    cut: () => {
      const n = copySel();
      if (!n) return say("Select a clip to cut first");
      del(false);
      say(`Cut ${n} ${n === 1 ? "clip" : "clips"} (Paste puts them back)`);
    },
    paste: () => paste(),
    duplicate,
    selectAll: () => setSel(new Set(pRef.current.tl.items.map((i) => i.id))),
    deselect: () => {
      // During an export Esc twice stops it (once only says so).
      if (busyRef.current?.key && !crop && tool === "select" && !selRef.current.size) {
        if (Date.now() - escArmed.current < 2000) {
          escArmed.current = 0;
          return stopExport();
        }
        escArmed.current = Date.now();
        return say("Press Esc again to stop the export.");
      }
      if (crop) return setCrop(null);
      if (tool !== "select") return setTool("select");
      setSel(new Set());
      setGap(null);
    },
    deselectAll: () => {
      setSel(new Set());
      setGap(null);
    },
    moveTrack: (dir) => moveToTrack(dir),
    toggleFollow: () => {
      const next = followMode === "off" ? "page" : followMode === "page" ? "smooth" : "off";
      setFollowMode(next);
      say(next === "off" ? "Follow the playhead: off" : next === "page" ? "Follow the playhead: by page" : "Follow the playhead: smooth");
    },
    nudge: (n) => {
      const ids = unlocked(withLinked(pRef.current.tl, selRef.current));
      if (!ids.length) return say(selRef.current.size ? "Those clips are locked" : "Select a clip to nudge first");
      apply({ ...pRef.current, tl: shiftItems(pRef.current.tl, ids, n / fps, "fit", editOpts()) }, "once", "Nudge");
    },
    toggleEnable: () => {
      if (!selItems.length) return say("Select a clip first");
      const any = selItems.some((i) => !i.disabled);
      patchSel(() => ({ disabled: any || undefined }), true, any ? "Turn off" : "Turn on", withLinked(pRef.current.tl, selRef.current));
    },
    toggleSnap: () => {
      const on = !pRef.current.snapping;
      setP((x) => (pRef.current = { ...x, snapping: !x.snapping }));
      say(on ? "Snapping on" : "Snapping off");
    },
    toggleMagnet: () => {
      const on = !pRef.current.magnet;
      setP((x) => (pRef.current = { ...x, magnet: !x.magnet }));
      say(on ? "Magnetic main track on: clips close up behind each other" : "Magnetic main track off");
    },
    cyclePlaceMode: () => {
      const next = ({ fit: "insert", insert: "overwrite", overwrite: "fit" } as const)[pRef.current.placeMode ?? "fit"];
      setP((x) => (pRef.current = { ...x, placeMode: next }));
      say(`Drag mode: ${({ fit: "fit (never cuts what is there)", insert: "insert (pushes the rest along)", overwrite: "overwrite (replaces what is there)" } as const)[next]}`);
    },
    marker: () => {
      const r = addMarker(pRef.current.tl, player.time);
      apply({ ...pRef.current, tl: r.tl }, "once", "Add marker");
      say(`Marker added at ${timecode(player.time, fps)}`);
    },
    marker2: (dir) => {
      const t = nextPoint(pRef.current.tl.markers.map((m) => m.t).sort((a, b) => a - b), player.time, dir);
      if (t !== null) player.seek(t);
    },
    zoom: (f) => {
      // Around the playhead when it is on screen, else the middle; smooth.
      const v = viewRef.current;
      const w = tlApi.current?.lanesWidth() ?? 800;
      glideTo(zoomAt(v, f, keyZoomAnchor(v, player.time, w)));
    },
    fit,
    tool: (t) => setTool(t as Tool),
    rotate: (deg) => {
      if (objectFocus() && shapeEdit((s) => rotateBy(s, deg), "Turn")) return;
      if (!picEdit((q) => ({ rot90: ((((q.rot90 ?? 0) + deg) % 360) + 360) % 360 as Picture["rot90"] }), "Turn")) say("Select a picture or object first");
    },
    flip: (axis) => {
      if (objectFocus() && shapeEdit((s) => flipShape(s, axis), "Flip")) return;
      if (!picEdit((q) => (axis === "x" ? { flipH: !q.flipH } : { flipV: !q.flipV }), "Flip")) say("Select a picture or object first");
    },
    order: (dir) => {
      const ids = new Set(selShapesNow());
      if (!ids.size) return;
      apply({ ...pRef.current, tl: { ...pRef.current.tl, items: reorder(pRef.current.tl.items, ids, dir) } }, "once", "Order");
    },
    lock: () => {
      const ids = selShapesNow();
      if (!ids.length) return say("Select an object first (text, box, arrow)");
      const any = pRef.current.tl.items.some((i) => ids.includes(i.id) && !i.shape?.locked);
      const tl = patchTl(pRef.current.tl, ids, (it) => ({ shape: { ...it.shape!, locked: any } }));
      apply({ ...pRef.current, tl }, "once", any ? "Lock" : "Unlock");
    },
    opacity: (v) => {
      if (!shapeEdit((s) => ({ ...s, opacity: v }), "Opacity")) say("Select an object first to set its opacity");
    },
    arrows: (dx, dy) => shapeEdit((s) => moveBy(s, dx, dy), "Nudge"),
    exportSave: () => void runExport("save"),
    exportFile: () => void runExport("file"),
    exportPanel: openExportPanel,
    speed: () => {
      if (!selItems.some(hasSpeed)) {
        const it = clipAtPlayhead();
        if (!it) return onToast("info", "Select a video or sound clip first", "Speed changes how fast the selected clip plays.");
        setSel(new Set([it.id]));
      }
      openInsp();
      // The field shows once the panel has the clip.
      // The field shows once the panel has the clip: look for it for up to half a second.
      let tries = 0;
      const find = () => {
        const f = document.querySelector('[data-testid="speed-input"]') as HTMLInputElement | null;
        if (f) f.select();
        else if (tries++ < 10) window.setTimeout(find, 50);
      };
      window.setTimeout(find, 30);
    },
    freeze: freezeAtPlayhead,
    pasteAttributes,
    saveProject: () => void saveNow(),
    newProject: () => {
      switchTo(newProject());
      say("New project. The last one is in Projects, Open recent");
    },
    openProject: () => void pickProjectFile(),
    exportShare: () => void runExport("share"),
    exportCopy: () => void runExport(copyKind === "discord" ? "share" : "copy"),
    snapshot: () => void snapshot("save"),
    importFiles: () => void importFiles(),
    detachAudio,
    selectSide: (dir) => {
      const ids = itemsFrom(pRef.current.tl, player.time, dir);
      setSel(new Set(ids));
      say(`${ids.length} selected, ${dir < 0 ? "left" : "right"} of the playhead`);
    },
    editText: () => {
      const it = pRef.current.tl.items.find((i) => selRef.current.has(i.id) && i.shape?.kind === "text");
      if (!it) return false;
      setEditing(it.id);
      return true;
    },
    objectFocus,
    cutRange: (keep) => cutRange(keep),
    copyFrame: () => void snapshot("copy"),
    toggleLink: () => {
      const ids = [...selRef.current];
      const tl = pRef.current.tl;
      const linked = ids.some((id) => tl.items.find((i) => i.id === id)?.link);
      if (linked) {
        setLink(false);
        say("Unlinked");
      } else if (ids.length < 2) say("Select two or more clips to link them");
      else {
        setLink(true);
        say(`Linked ${ids.length} clips: they move together`);
      }
    },
    focusTime: () => {
      timeRef.current?.focus();
    },
    crop: () => {
      if (crop) return setCrop(null);
      const it = cropTarget();
      if (it) startCrop(it);
      else onToast("info", "Nothing to crop here", "Select a clip or put the playhead over one.");
    },
    toggleBin: () => (lastPanel.current = "bin", setShowBin(!binOn), drawAgain((n) => n + 1)),
    toggleSettings: () => (lastPanel.current = "insp", setShowInsp(!inspOn), drawAgain((n) => n + 1)),
  };
  const actRef = useRef(actions);
  actRef.current = actions;
  // The editor's keys, registered as scope "editor" while the tab shows:
  // rebinding, the cheat sheet (F1) and the command list (Ctrl+Shift+P) see them.
  const keymap = useMemo(() => {
    const a = new Proxy({} as EditorActions, { get: (_t, k) => (...args: unknown[]) => (actRef.current[k as keyof EditorActions] as (...x: unknown[]) => unknown)(...args) });
    return toRegistry(editorKeymap(a));
  }, []);
  // Tooltips and menus follow the user's keys.
  const [, setKeysVer] = useState(0);
  useEffect(() => onShortcutsChange(() => setKeysVer((n) => n + 1)), []);
  const k = (label: string, text?: string) => keyTip("editor", keymap, label, text);
  /** The key in effect for an action label ("" when it has none). */
  const kl = (label: string) => keyOfLabel("editor", keymap, label);
  const copyFirst = () => `Copy a clip first${kl("Copy") ? ` (${kl("Copy")})` : ""}`;
  /** A menu row for a keyboard action: its key comes from the registry. */
  const mi = (label: string, run: () => void, text?: string, extra?: Partial<MenuItem>): MenuItem => ({ label: text ?? label, key: kl(label), run, ...extra });

  const active = props.active ?? true;
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setRootW(el.clientWidth || 1400));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  /**
   * An app dialog (welcome card, settings sheet…) lies over the editor.
   * Only a real modal counts (a dialog, or a window-sized fixed layer): a
   * small popover or a toast over the middle must not switch the keys off.
   */
  const covered = () => {
    const el = rootRef.current;
    if (!el) return false;
    const r = el.getBoundingClientRect();
    for (const [fx, fy] of [[0.5, 0.5], [0.5, 0.2], [0.5, 0.85]]) {
      const hit = document.elementFromPoint(r.left + r.width * fx, r.top + r.height * fy);
      if (!hit || el.contains(hit)) continue;
      for (let n: Element | null = hit; n && !n.contains(el); n = n.parentElement) {
        if (n.matches('[role="dialog"],[role="alertdialog"],[aria-modal="true"]')) return true;
        if (n instanceof HTMLElement && n.offsetWidth >= window.innerWidth * 0.9 && n.offsetHeight >= window.innerHeight * 0.9 && getComputedStyle(n).position === "fixed") return true;
      }
    }
    return false;
  };
  useShortcuts(
    "editor",
    keymap.map((s) => ({ ...s, when: () => !covered() && (s.when ? s.when() : true) })),
    active && !menu && !ask && !editing && !exportPanel && !pasteAsk,
  );

  // ------------------------------------------------------------ menus
  // Every keyboard action has a mouse path: the Edit menu, the right-click
  // menus or a button (`mousePaths.test.ts` checks that none is left out).
  const goToMenu = (): MenuItem[] => [
    mi("Previous cut", () => actions.editPoint(-1)),
    mi("Next cut", () => actions.editPoint(1)),
    mi("Previous marker", () => actions.marker2(-1), undefined, { disabled: !pRef.current.tl.markers.length }),
    mi("Next marker", () => actions.marker2(1), undefined, { disabled: !pRef.current.tl.markers.length }),
    { sep: true, label: "" },
    mi("Back one second", () => actions.stepSeconds(-1)),
    mi("Forward one second", () => actions.stepSeconds(1)),
    mi("Go to start", actions.home),
    mi("Go to end", actions.end),
  ];
  const playMenu = (): MenuItem[] => [
    mi("Play / pause", actions.togglePlay),
    mi("Play backwards (again = faster)", () => actions.shuttle(-1)),
    mi("Stop", () => actions.shuttle(0)),
    mi("Play forwards (again = faster)", () => actions.shuttle(1)),
    mi("Loop play in → out", actions.loopPlay),
  ];
  const selectMenu = (): MenuItem[] => [
    mi("Select all", actions.selectAll),
    mi("Select none", actions.deselectAll),
    mi("Select everything left of the playhead", () => actions.selectSide(-1)),
    mi("Select everything right of the playhead", () => actions.selectSide(1)),
  ];
  const nudgeMenu = (): MenuItem[] => [
    mi("Nudge left one frame", () => actions.nudge(-1)),
    mi("Nudge right one frame", () => actions.nudge(1)),
    mi("Nudge left ten frames", () => actions.nudge(-10)),
    mi("Nudge right ten frames", () => actions.nudge(10)),
    { sep: true, label: "" },
    mi("Move to the track above", () => actions.moveTrack(-1)),
    mi("Move to the track below", () => actions.moveTrack(1)),
  ];
  /** Order and lock of overlay objects (text, drawings). */
  const arrangeMenu = (): MenuItem[] => [
    mi("Bring forward", () => actions.order(1)),
    mi("Send backward", () => actions.order(-1)),
    mi("Bring to front", () => actions.order(Infinity)),
    mi("Send to back", () => actions.order(-Infinity)),
    { sep: true, label: "" },
    mi("Lock / unlock", actions.lock),
  ];
  /** Turn and flip: overlay objects (`shapes`) or the selected clips' picture. */
  const turnMenu = (shapes: boolean): MenuItem[] => {
    const turn = (deg: number) => (shapes ? arrange.rotate(deg) : picEdit((q) => ({ rot90: (((((q.rot90 ?? 0) + deg) % 360) + 360) % 360) as Picture["rot90"] }), "Turn"));
    const flip = (axis: "x" | "y") => (shapes ? arrange.flip(axis) : picEdit((q) => (axis === "x" ? { flipH: !q.flipH } : { flipV: !q.flipV }), "Flip"));
    return [
      mi("Turn 90° right", () => void turn(90)),
      mi("Turn 90° left", () => void turn(-90)),
      mi("Flip horizontally", () => void flip("x"), "Mirror (left ↔ right)"),
      mi("Flip vertically", () => void flip("y"), "Upside down"),
    ];
  };
  /** The toolbar's Edit menu: every timeline action in one place. */
  const editMenu = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    const any = selRef.current.size > 0;
    setMenu({
      at: { x: r.left, y: r.bottom + 4 },
      items: [
        mi("Undo", actions.undo, undoL ? `Undo ${undoL.toLowerCase()}` : "Undo", { disabled: !undoL }),
        mi("Redo", actions.redo, redoL ? `Redo ${redoL.toLowerCase()}` : "Redo", { disabled: !redoL }),
        { sep: true, label: "" },
        mi("Split at playhead", () => split(false)),
        mi("Split every track", () => split(true)),
        mi("Delete up to the playhead (ripple)", actions.trimLeft),
        mi("Delete from the playhead (ripple)", actions.trimRight),
        mi("Ripple delete (closes the gap)", () => del(true), undefined, { disabled: !any && !gap, hint: "Select a clip first" }),
        { sep: true, label: "" },
        mi("Copy", actions.copy, undefined, { disabled: !any, hint: "Select a clip first" }),
        mi("Cut", actions.cut, undefined, { disabled: !any, hint: "Select a clip first" }),
        mi("Paste at the playhead", () => paste(), undefined, { disabled: !clipboard.current.length, hint: copyFirst() }),
        mi("Duplicate", duplicate, undefined, { disabled: !any, hint: "Select a clip first" }),
        mi("Turn the clip off / on", actions.toggleEnable, undefined, { disabled: !any, hint: "Select a clip first" }),
        mi("Detach audio", detachAudio, undefined, { disabled: !any, hint: "Select a clip first" }),
        { label: "Move", sub: nudgeMenu(), disabled: !any, hint: "Select a clip first" },
        { sep: true, label: "" },
        { label: "Select", sub: selectMenu() },
        { label: "Go to", sub: goToMenu() },
        { label: "Play", sub: playMenu() },
        { sep: true, label: "" },
        mi("Cut out in → out (closes the gap)", () => cutRange(false), undefined, { disabled: !hasRange, hint: "Set in and out first (I and O)" }),
        mi("Keep only in → out", () => cutRange(true), undefined, { disabled: !hasRange, hint: "Set in and out first (I and O)" }),
      ],
      minWidth: 300,
    } as { at: { x: number; y: number }; items: MenuItem[] });
  };
  const projectsMenu = (e: React.MouseEvent) => {
    const list = loadProjects().filter((x) => x.id !== p.id);
    setMenu({
      at: { x: e.currentTarget.getBoundingClientRect().left, y: e.currentTarget.getBoundingClientRect().bottom + 4 },
      items: [
        mi("New project", () => switchTo(newProject())),
        mi("Save the project", () => void saveNow()),
        {
          label: "Open recent",
          disabled: !list.length,
          sub: list.slice(0, 16).map((x) => ({ label: `${x.name} · ${new Date(x.updated).toLocaleDateString()}`, run: () => switchTo(x) })),
        },
        ...(isTauri() ? [mi("Open a project file", () => void pickProjectFile(), "Open a project file…", { hint: ".lsproj" })] : []),
        { sep: true, label: "" },
        { label: "Rename project…", run: () => setAsk({ title: "Rename project", ok: "Rename", required: true, field: p.name, run: (v) => v.trim() && apply({ ...pRef.current, name: v.trim() }, "once", "Rename project") }) },
        ...(isTauri()
          ? [
              {
                label: "Show the project file",
                disabled: !projectFileOf(p.id),
                hint: projectFileOf(p.id) ? undefined : "saved once it has something in it",
                run: () => void lastshot.revealClip(projectFileOf(pRef.current.id)!).catch(() => undefined),
              },
              { label: "Open the projects folder", run: () => void lastshot.projectDir().then((d) => (d ? lastshot.openFolder(d) : undefined)).catch(() => undefined) },
            ]
          : []),
        { label: "Duplicate project", run: () => {
          switchTo({ ...structuredClone(pRef.current), id: newId("p"), name: `${pRef.current.name} copy`, source: null, updated: Date.now() });
          onToast("ok", "Made a copy", `Now editing "${pRef.current.name}".`);
        } },
        {
          label: "Delete project…",
          danger: true,
          run: () =>
            setAsk({
              title: `Delete "${p.name}"?`,
              body: "The edit is removed from the list and its project file goes to the Recycle Bin. Your clips and exported files stay.",
              ok: "Delete",
              danger: true,
              run: async () => {
                // The list entry goes only after the file did (a kept file keeps its project).
                const id = pRef.current.id;
                const was = loadProjects().find((x) => x.id === id) ?? pRef.current;
                const file = projectFileOf(id);
                const gone = await recycleProjectFile(id).catch(() => false);
                if (!gone) return onToast("info", "The project was kept", "Its file is still in the projects folder.");
                recordFiles(`Delete the project "${was.name}"`, { kind: "editor.projectDelete", data: { project: was, file: file ?? null } satisfies ProjectDeleteData });
                saveProjects(loadProjects().filter((x) => x.id !== id));
                const rest = loadProjects();
                pRef.current = newProject();
                switchTo(rest[0] ?? newProject());
                onToast("ok", "Project deleted", "Its file is in the Recycle Bin. Undo (the History tree, Files) brings it back.");
              },
            }),
        },
      ],
    });
  };

  /** The Copy button's choices; the pick is remembered for the button. */
  const copyMenu = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    const lossless = exportRoute(p).kind === "copy";
    const full = decide(p, quick("copy"));
    // Whether the cut already fits a size (from the sources' own bitrate), before pressing.
    const fits = (mb: number) => (sizeGuess > 0 ? (sizeGuess <= mb * MB * 0.98 ? "fits as it is" : `~${formatBytes(sizeGuess)}: fitted to ${mb} MB`) : undefined);
    // Said on the row itself (hints are only tooltips): whether it fits, before pressing.
    const fitTag = (mb: number) => (sizeGuess > 0 ? (sizeGuess <= mb * MB * 0.98 ? " · fits" : ` · from ~${formatBytes(sizeGuess)}`) : "");
    const pick = (kind: "full" | "discord") => {
      setCopyKind(kind);
      void runExport(kind === "discord" ? "share" : "copy");
    };
    setMenu({
      at: { x: r.right - 300, y: r.bottom + 4 },
      items: [
        { label: `Copy at full quality${lossless ? " (instant cut)" : ""}`, hint: copyKind === "full" ? "the Copy button" : undefined, run: () => pick("full") },
        { label: `Copy for Discord (≤ ${shareMb} MB)${fitTag(shareMb)}`, hint: [copyKind === "discord" ? "the Copy button" : "size limit in Settings", fits(shareMb)].filter(Boolean).join(" · "), run: () => pick("discord") },
        ...(shareMb < 50 ? [{ label: `Copy for Discord Nitro (≤ 50 MB)${fitTag(50)}`, hint: fits(50), run: () => void doExport({ ...quick("share"), targetMb: 50 }) }] : []),
        { sep: true, label: "" },
        { label: howText(full, null), disabled: true, run: () => undefined },
        mi("Export… (size, quality, where)", openExportPanel, "Other sizes and sites…"),
      ],
      minWidth: 300,
    } as { at: { x: number; y: number }; items: MenuItem[] });
  };

  /** The last Export… choice in a few words ("Shorts, TikTok, Reels"), or "" before the first. */
  const lastExport = () => {
    try {
      if (!localStorage.getItem("lastshot.editor.export")) return "";
    } catch {
      return "";
    }
    const s = loadSettings();
    const preset = presets(shareMb).find((x) => x.id === s.preset);
    return preset ? preset.label : `${s.res === "project" ? "same size" : s.res}${s.targetMb ? `, ${s.targetMb} MB or less` : ""}`;
  };

  const exportMenu = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    const route = exportRoute(p);
    setMenu({
      at: { x: r.right - 280, y: r.bottom + 4 },
      items: [
        mi("Export… (size, quality, where)", openExportPanel, "Export…", { hint: "YouTube, Shorts, Discord, a size" }),
        ...(lastExport() ? [{ label: `Export again: ${lastExport()}`, hint: "The settings used last in Export…", run: () => void doExport(loadSettings()) }] : []),
        { label: route.kind === "copy" ? "Export video as a file… (instant cut)" : "Export video as a file…", hint: "MP4, you choose the place", run: () => void runExport("file") },
        { label: route.kind === "copy" ? "Save to Clips (instant cut)" : "Save to Clips", key: kl("Export (save as a new clip)"), run: () => void runExport("save") },
        { label: route.kind === "copy" ? "Copy (instant cut, also saved)" : "Copy (also saved)", run: () => void runExport("copy") },
        { label: `Copy for Discord (≤ ${shareMb} MB)`, key: kl("Copy for Discord"), run: () => void runExport("share") },
        { sep: true, label: "" },
        { label: "Make vertical short…", hint: "A 9:16 window over the picture, then export", run: verticalShort },
        { label: capsOpen ? "Hide the captions" : "Captions…", hint: "Timed text with styles", run: () => setCapsOpen(!capsOpen) },
        { sep: true, label: "" },
        { label: "Export audio as a file…", run: () => void exportAudio(), hint: "WAV, MP3 or M4A" },
        mi("Save the frame as a picture", () => void snapshot("save")),
        mi("Copy the frame as a picture", () => void snapshot("copy"), "Copy the frame"),
        ...(sourceClip ? [{ sep: true, label: "" }, { label: "Split the clip file in two at the playhead", run: () => clipActions?.splitFile() }] : []),
      ],
      minWidth: 280,
    } as { at: { x: number; y: number }; items: MenuItem[] });
  };

  const rangeMenu = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    setMenu({
      at: { x: r.left, y: r.top - 8 - 260 },
      items: [
        mi("Mark in", actions.markIn),
        mi("Mark out", actions.markOut),
        ...[5, 10, 15, 30].map((s) => ({ label: `Last ${s} seconds`, run: () => lastSeconds(s) })),
        { sep: true, label: "" },
        mi("Loop play in → out", actions.loopPlay, "Play the range in a loop"),
        mi("Cut out in → out (closes the gap)", () => cutRange(false), "Cut out the range (close the gap)"),
        mi("Keep only in → out", () => cutRange(true), "Keep only the range"),
        mi("Clear in and out", actions.clearInOut),
      ],
    });
  };

  const renameTrack = (tr: Track) => setAsk({ title: "Rename track", ok: "Rename", required: true, field: tr.name, run: (v) => v.trim() && apply({ ...pRef.current, tl: patchTrack(pRef.current.tl, tr.id, { name: v.trim() }) }, "once", "Rename track") });
  const trackMenu = (tr: Track, at: { x: number; y: number }) => {
    const cur = pRef.current;
    const kind = tr.kind as TrackKind;
    const count = tracksOf(cur.tl, kind).length;
    const idx = cur.tl.tracks.findIndex((t) => t.id === tr.id);
    const add = (where: number) => apply({ ...cur, tl: addTrack(cur.tl, makeTrack(kind, nextTrackNumber(cur.tl, kind)), where) }, "once", "Add track");
    setMenu({
      at,
      items: [
        { label: "Rename…", run: () => renameTrack(tr) },
        ...(kind === "spare"
          ? []
          : [
              { label: `Add a ${kind} track above`, disabled: count >= trackLimit(kind, PER_KIND), run: () => add(idx), hint: count >= trackLimit(kind, PER_KIND) ? limitHint(kind) : undefined },
              { label: `Add a ${kind} track below`, disabled: count >= trackLimit(kind, PER_KIND), run: () => add(idx + 1), hint: count >= trackLimit(kind, PER_KIND) ? limitHint(kind) : undefined },
            ]),
        { label: "Remove this track", danger: true, disabled: count <= 1, hint: "Keep at least one track of this kind", run: () => apply({ ...cur, tl: removeTrack(cur.tl, tr.id) }, "once", "Remove track") },
        { sep: true, label: "" },
        { label: "Lock", checked: !!tr.locked, run: () => apply({ ...cur, tl: patchTrack(cur.tl, tr.id, { locked: !tr.locked }) }, "once", "Lock track") },
        ...(kind !== "audio" ? [{ label: "Hide", checked: !!tr.hidden, run: () => apply({ ...cur, tl: patchTrack(cur.tl, tr.id, { hidden: !tr.hidden }) }, "once", "Hide track") }] : []),
        ...(kind !== "overlay"
          ? [
              { label: "Mute", checked: !!tr.muted, run: () => apply({ ...cur, tl: patchTrack(cur.tl, tr.id, { muted: !tr.muted }) }, "once", "Mute track") },
              { label: "Solo", checked: !!tr.solo, run: () => apply({ ...cur, tl: patchTrack(cur.tl, tr.id, { solo: !tr.solo }) }, "once", "Solo track") },
            ]
          : []),
        { label: "Close all gaps on this track", run: () => apply({ ...cur, tl: closeAllGaps(cur.tl, tr.id) }, "once", "Close gaps") },
        { label: "Select everything on this track", run: () => setSel(new Set(cur.tl.items.filter((i) => i.track === tr.id).map((i) => i.id))) },
      ],
    });
  };

  const onContext = (e: React.MouseEvent, h: ContextHit<EdItem>) => {
    const at = { x: e.clientX, y: e.clientY };
    const cur = pRef.current;
    if (h.area === "header" && h.track) return trackMenu(h.track, at);
    if (h.area === "ruler") {
      const near = cur.tl.markers.find((m) => Math.abs(m.t - h.t) * viewRef.current.pxPerSec < 8);
      const { inPoint: a, outPoint: b } = cur.tl;
      setMenu({
        at,
        items: [
          { label: "Move the playhead here", run: () => player.seek(h.t) },
          { label: "Mark in here", key: kl("Mark in"), run: () => markRange(h.t, b !== null && b <= h.t ? null : b, "Mark in") },
          { label: "Mark out here", key: kl("Mark out"), run: () => markRange(a !== null && a >= h.t ? null : a, h.t, "Mark out") },
          { label: "Clear in and out", key: kl("Clear in and out"), disabled: a === null && b === null, run: () => markRange(null, null, "Clear in and out") },
          { sep: true, label: "" },
          { label: "Add a marker here", key: kl("Add a marker"), run: () => apply({ ...cur, tl: addMarker(cur.tl, h.t).tl }, "once", "Add marker") },
          ...(near
            ? [
                { label: "Rename this marker…", run: () => setAsk({ title: "Marker name", ok: "Save", field: near.label ?? "", run: (v) => apply({ ...pRef.current, tl: patchMarker(pRef.current.tl, near.id, { label: v.trim() }) }, "once", "Name marker") }) },
                { label: "Delete this marker", danger: true, run: () => apply({ ...cur, tl: removeMarker(cur.tl, near.id) }, "once", "Delete marker") },
              ]
            : []),
          mi("Previous marker", () => actions.marker2(-1), undefined, { disabled: !cur.tl.markers.length }),
          mi("Next marker", () => actions.marker2(1), undefined, { disabled: !cur.tl.markers.length }),
          { sep: true, label: "" },
          mi("Split every track", () => (player.seek(h.t), split(true)), "Split every track here"),
          mi("Select everything left of the playhead", () => (player.seek(h.t), actions.selectSide(-1)), "Select everything left of here"),
          mi("Select everything right of the playhead", () => (player.seek(h.t), actions.selectSide(1)), "Select everything right of here"),
          { sep: true, label: "" },
          { label: "Zoom to fit", key: kl("Zoom to fit"), run: fit },
          { label: followMode === "off" ? "Follow the playhead: off" : followMode === "page" ? "Follow the playhead: by page" : "Follow the playhead: smooth", key: kl("Follow the playhead (off, page, smooth)"), run: actions.toggleFollow },
          {
            label: "Scroll at the edges while dragging",
            sub: [
              { label: "Off", value: 0 },
              { label: "Slow", value: 0.5 },
              { label: "Normal", value: 1 },
              { label: "Fast", value: 2 },
              { label: "Very fast", value: 4 },
            ].map((o) => ({ label: o.label, checked: edgeScroll === o.value, run: () => setEdgeScroll(o.value) })),
          },
        ],
      });
      return;
    }
    if (!h.item) {
      const g = h.track ? (() => {
        const items = cur.tl.items.filter((i) => i.track === h.track!.id);
        const before = items.filter((i) => end(i) <= h.t).reduce((m, i) => Math.max(m, end(i)), 0);
        const after = items.filter((i) => i.start >= h.t).reduce((m, i) => Math.min(m, i.start), Infinity);
        return after < Infinity ? { start: before, end: after } : null;
      })() : null;
      const near = cur.tl.markers.find((m) => Math.abs(m.t - h.t) * viewRef.current.pxPerSec < 8);
      setMenu({
        at,
        items: [
          { label: "Paste here", key: kl("Paste at the playhead"), disabled: !clipboard.current.length, hint: copyFirst(), run: () => paste(h.t) },
          ...(g && h.track ? [{ label: "Close this gap", run: () => apply({ ...cur, tl: closeGap(cur.tl, h.track!.id, h.t) }, "once", "Close gap") }] : []),
          { label: "Add a marker here", key: kl("Add a marker"), run: () => apply({ ...cur, tl: addMarker(cur.tl, h.t).tl }, "once", "Add marker") },
          ...(near ? [{ label: "Delete this marker", danger: true, run: () => apply({ ...cur, tl: removeMarker(cur.tl, near.id) }, "once", "Delete marker") }] : []),
          { sep: true, label: "" },
          mi("Select all", actions.selectAll),
          mi("Select none", actions.deselectAll, undefined, { disabled: !selRef.current.size }),
          { label: "Select", sub: selectMenu() },
          { label: "Go to", sub: goToMenu() },
          { sep: true, label: "" },
          mi("Add files", () => void importFiles(), "Add files…"),
          ...(h.track ? [{ label: "Track options…", run: () => trackMenu(h.track!, at) }] : []),
        ],
      });
      return;
    }
    const it = h.item;
    const many = selRef.current.size > 1;
    const linked = !!it.link;
    setMenu({
      at,
      items: [
        mi("Split at playhead", () => split(false), "Split at the playhead"),
        mi("Split every track", () => split(true)),
        mi("Delete up to the playhead (ripple)", actions.trimLeft),
        mi("Delete from the playhead (ripple)", actions.trimRight),
        { sep: true, label: "" },
        mi("Copy", () => void copySel()),
        mi("Cut", actions.cut),
        mi("Duplicate", duplicate),
        mi("Paste at the playhead", () => paste(Math.max(player.time, it.start)), "Paste here", { disabled: !clipboard.current.length, hint: copyFirst() }),
        mi("Turn the clip off / on", actions.toggleEnable, it.disabled ? "Turn on" : "Turn off"),
        { label: "Move", sub: nudgeMenu() },
        ...(it.shape ? [{ label: "Arrange", sub: arrangeMenu() }] : []),
        ...(it.shape?.kind === "text" ? [mi("Edit the selected text", () => (player.seek(Math.max(player.time, it.start)), setEditing(it.id)), "Edit the text")] : []),
        ...(it.shape ? [{ label: "Turn and flip", sub: turnMenu(true) }] : []),
        { sep: true, label: "" },
        ...(it.kind === "video" && it.hasAudio ? [mi("Detach audio", detachAudio)] : []),
        linked
          ? mi("Link / unlink the selected clips (they move together)", actions.toggleLink, "Unlink")
          : mi("Link / unlink the selected clips (they move together)", actions.toggleLink, "Link (move together)", { disabled: !many, hint: "Select two or more clips" }),
        ...(sounds(it)
          ? [
              { label: "Mute", checked: !!it.audio?.muted, run: () => patchSel((x) => ({ audio: { ...DEFAULT_FX, ...x.audio, muted: !it.audio?.muted } }), true, "Mute") },
              { label: "Normalise loudness", checked: !!it.audio?.normalize, run: () => patchSel((x) => ({ audio: { ...DEFAULT_FX, ...x.audio, normalize: !it.audio?.normalize } }), true, "Normalise") },
              { label: "Export audio as a file…", run: () => void exportAudio() },
            ]
          : []),
        ...(it.kind === "video" || it.kind === "image"
          ? [
              { label: "Crop…", key: kl("Crop the clip"), run: () => startCrop(it) },
              { label: "Turn and flip", sub: turnMenu(false) },
              { label: "Fill the frame", checked: !!it.pic?.fill, run: () => picEdit((q) => ({ fill: !q.fill }), "Fill") },
            ]
          : []),
        ...(it.kind === "video" && it.path ? [{ label: "Pin the source clip to screen", run: () => void popOutClip({ path: it.path!, title: it.name, width: it.width, height: it.height }, { t: it.srcIn + Math.max(0, player.time - it.start), playing: false, muted: true }).catch((err) => onToast("err", "Could not pin to screen", errText(err))) }] : []),
        ...(it.path && !it.path.startsWith("blob:") ? [{ label: "Show the file in its folder", run: () => void lastshot.revealClip(it.path!) }] : []),
        { sep: true, label: "" },
        mi("Delete (leaves a gap)", () => del(false), "Delete", { danger: true }),
        mi("Ripple delete (closes the gap)", () => del(true), "Ripple delete (close the gap)", { danger: true }),
      ],
    });
  };

  // Picking a tool puts the Hand down (like Premiere's tool row).
  useEffect(() => {
    if (tool !== "select") setHand(false);
  }, [tool]);

  // The Menu key / Shift+F10: the menu for the selected clip (or the picture) without the mouse.
  const ctxKey = useRef<() => void>(() => undefined);
  ctxKey.current = () => {
    const id = [...selRef.current][0] ?? null;
    const it = id ? pRef.current.tl.items.find((i) => i.id === id) : undefined;
    // A selected clip: its menu opens at its bar on the timeline (when it is on screen), else on the picture.
    const bar = id ? document.querySelector<HTMLElement>(`[data-item="${CSS.escape(id)}"]`)?.getBoundingClientRect() : undefined;
    if (it && bar && bar.width > 0 && bar.right > 0 && bar.left < window.innerWidth) {
      const x = Math.min(Math.max(bar.left + 12, bar.left), bar.right - 4);
      return onContext({ clientX: x, clientY: bar.bottom - 6, preventDefault() {} } as unknown as React.MouseEvent, { item: it, track: pRef.current.tl.tracks.find((t) => t.id === it.track) ?? null, t: player.time, area: "lanes" });
    }
    const box = document.querySelector<HTMLElement>("[data-testid=editor-preview]")?.getBoundingClientRect();
    if (!box) return;
    onPictureContext({ clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 } as React.MouseEvent, it ? it.id : null);
  };
  useEffect(() => {
    if (!active) return;
    const key = (e: KeyboardEvent) => {
      if (!(e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) || isTextTarget(e.target)) return;
      e.preventDefault();
      ctxKey.current();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [active]);

  /** Right-click on the picture: a clip or object there (selected first, same menu as the timeline), else the picture's own menu. */
  const onPictureContext = (e: React.MouseEvent, itemId: string | null) => {
    const at = { x: e.clientX, y: e.clientY };
    const cur = pRef.current;
    const it = itemId ? cur.tl.items.find((i) => i.id === itemId) : undefined;
    if (it) {
      if (!selRef.current.has(it.id)) setSel(new Set(withLinked(cur.tl, [it.id])));
      return onContext(e, { item: it, track: cur.tl.tracks.find((t) => t.id === it.track) ?? null, t: player.time, area: "lanes" });
    }
    const pct = previewApi.current?.percent() ?? 100;
    setMenu({
      at,
      items: [
        mi("Play / pause", actions.togglePlay),
        mi("Back one frame", () => actions.step(-1)),
        mi("Forward one frame", () => actions.step(1)),
        { sep: true, label: "" },
        mi("Split at playhead", () => split(false), "Split at the playhead"),
        mi("Add a marker", actions.marker),
        { label: "Go to", sub: goToMenu() },
        { sep: true, label: "" },
        {
          label: "Picture zoom",
          sub: [
            { label: "Fit", checked: isFit(pview), run: () => setPview(FIT) },
            ...[25, 50, 100, 200, 400].map((z) => ({ label: `${z}%`, checked: !isFit(pview) && pct === z, run: () => previewApi.current?.zoomTo(z) })),
            { sep: true, label: "" },
            { label: "Zoom in", run: () => previewApi.current?.zoomBy(1.5) },
            { label: "Zoom out", run: () => previewApi.current?.zoomBy(1 / 1.5) },
          ],
        },
        { label: `Hand (${PAN_HINT} does it too)`, checked: hand, run: () => setHand(!hand) },
        {
          label: "Guides on the picture",
          sub: ([["off", "No guides"], ["title", "Title safe"], ["vertical", "Vertical (9:16) safe"]] as [SafeZone, string][]).map(([v, l]) => ({ label: l, checked: safe === v, run: () => setSafe(v) })),
        },
        { sep: true, label: "" },
        mi("Copy the frame as a picture", actions.copyFrame, "Copy this frame"),
        mi("Save the frame as a picture", actions.snapshot, "Save this frame as a picture"),
        { label: "Pin this frame to screen", run: () => void popOutCanvas(frameCanvas(), `${cur.name} · ${timecode(player.time, fps)}`).catch((err) => onToast("err", "Could not pin to screen", errText(err))) },
        { sep: true, label: "" },
        mi("Select all", actions.selectAll),
      ],
    });
  };

  const startCrop = (it: EdItem) => {
    if (it.kind !== "video" && it.kind !== "image") return;
    setSel(new Set([it.id]));
    if (player.time < it.start || player.time >= end(it)) player.seek(it.start + Math.min(0.1, it.duration / 2));
    setCrop({ id: it.id, aspect: "free" });
  };
  const cropTarget = (): EdItem | null => {
    const cur = pRef.current;
    const s = cur.tl.items.find((i) => selRef.current.has(i.id) && (i.kind === "video" || i.kind === "image"));
    if (s) return s;
    const t = player.time;
    const vids = pictureTracks(cur.tl);
    for (const tr of vids) {
      const it = cur.tl.items.find((i) => i.track === tr.id && (i.kind === "video" || i.kind === "image") && t >= i.start && t < end(i));
      if (it) return it;
    }
    return null;
  };

  // ------------------------------------------------------------ layout bits
  const resizeTl = (e: React.PointerEvent) => {
    e.preventDefault();
    const y0 = e.clientY;
    const h0 = tlHeight;
    const mv = (ev: PointerEvent) => setTlHeight(Math.max(140, Math.min(window.innerHeight - 220, h0 - (ev.clientY - y0))));
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  };

  const length = projectLength(p);
  const range = exportRange(p);
  const hasRange = p.tl.inPoint !== null || p.tl.outPoint !== null;
  const estimate = useMemo(() => {
    // Rough size of a save: the clips' own bit rates over the range.
    let bytes = 0;
    for (const it of p.tl.items) {
      if (it.kind !== "video" || it.disabled) continue;
      const c = props.clips.find((x) => x.path === it.path);
      if (!c || !c.duration_seconds) continue;
      const a = Math.max(it.start, range.start);
      const b = Math.min(end(it), range.end);
      if (b > a) bytes += (c.size_bytes / c.duration_seconds) * (b - a);
    }
    return bytes;
  }, [p.tl.items, props.clips, range.start, range.end]);
  // What a plain export comes out at: the sources' own bit rate for a cut, the encoder's plan for a re-encode (the same guess as the Export panel).
  const sizeGuess = useMemo(() => {
    const d = decide(p, DEFAULT_SETTINGS);
    if (d.kind !== "render") return estimate;
    const sound = p.tl.items.some((it) => !it.disabled && (it.kind === "audio" || (it.kind === "video" && it.hasAudio !== false)));
    return estimateBytes(range.end - range.start, d.size.w, d.size.h, d.fps, DEFAULT_SETTINGS, sound);
  }, [p, estimate, range.start, range.end]);
  const route = useMemo(() => exportRoute(p), [p]);
  const penTarget = (() => {
    if (tool !== "pen" && tool !== "highlight") return null;
    const s = selShapes.length === 1 ? selShapes[0] : null;
    return s && s.shape!.kind === tool ? s.id : null;
  })();
  /** The way back along the current path (undo) or forward (redo), nearest first, for the list under the arrow. */
  const pathSteps = (kind: "undo" | "redo") => {
    const t = hist.current.tree;
    const out: { id: number; label: string }[] = [];
    if (kind === "undo") {
      for (let n = t.cur; n.parent !== null && out.length < 30; n = t.node(n.parent)!) out.push({ id: n.parent, label: n.label });
    } else {
      for (let id = t.redoTarget(); id !== null && out.length < 30; ) {
        const n = t.node(id)!;
        out.push({ id: n.id, label: n.label });
        const v = t.visibleChildren(id);
        id = v.length ? (n.follow !== null && v.includes(n.follow) ? n.follow : v[v.length - 1]) : null;
      }
    }
    return out;
  };
  const historyMenu = (kind: "undo" | "redo") => (e: React.MouseEvent) => {
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    const items: MenuItem[] = pathSteps(kind).map((s, i) => ({
      label: s.label,
      run: () => void stepTo("Go to", () => hist.current.jump(kind === "undo" ? s.id : s.id)),
      key: i === 0 ? kl(kind === "undo" ? "Undo" : "Redo") : undefined,
    })) as MenuItem[];
    items.push({ label: "Open the history tree…", run: () => historyPanel.open("tab", hist.current.id), key: keyHint(APP_SCOPE, "history-panel") } as MenuItem);
    setMenu({ at: { x: r.left, y: r.bottom + 4 }, items, minWidth: 220 } as { at: { x: number; y: number }; items: MenuItem[] });
  };
  const undoL = hist.current.tree.undoLabel;
  const redoL = hist.current.tree.redoLabel;
  const trackHeight = useCallback((t: Track) => t.height ?? Math.round((TRACK_H[t.kind] ?? 48) * (ROW_SCALE[rowSize] ?? 1)), [rowSize]);
  // Row heights are a view setting: no undo step, saved with the project.
  const onTrackHeight = useCallback((t: Track, h: number) => setP((x) => (pRef.current = { ...x, tl: patchTrack(x.tl, t.id, { height: h }) })), []);
  const previewTool: Tool = tool === "blade" || tool === "slip" ? "select" : tool;

  const arrange = {
    flip: (axis: "x" | "y") => void shapeEdit((s) => flipShape(s, axis), "Flip"),
    rotate: (deg: number) => void shapeEdit((s) => rotateBy(s, deg), "Turn"),
    duplicate: () => {
      focusArea.current = "preview";
      duplicate();
    },
    remove: () => removeIds(selShapesNow(), false, "Delete"),
    order: actions.order,
    lock: actions.lock,
    align: (how: "left" | "centre" | "right" | "top" | "middle" | "bottom") => {
      const ids = selShapesNow();
      const shapes = pRef.current.tl.items.filter((i) => ids.includes(i.id)).map((i) => i.shape!);
      const out = alignShapes(shapes, how, outputSize(pRef.current));
      onShapes(out, true, "Align");
    },
  };

  return (
    <div
      ref={rootRef}
      className="flex h-full min-h-0 flex-col bg-app text-ink"
      onDragOver={(e) => {
        if (droppable(e)) e.preventDefault();
      }}
      onDrop={(e) => void onRootDrop(e)}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) clearDrag();
      }}
    >
      {/* ------------------------------------------------ toolbar */}
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-0.5 gap-y-1 border-b border-line bg-surface px-2 py-1">
        <Btn title={k("Show / hide the media", binOn ? "Hide media" : "Show media")} on={binOn} onClick={actions.toggleBin}>
          <Ico d={I.media} />
        </Btn>
        <button type="button" onClick={projectsMenu} title={`${p.name}
Projects: new, recent, rename, duplicate · autosaved ${new Date(p.updated).toLocaleTimeString()}`} className="ml-1 flex h-7 max-w-[220px] items-center gap-1 rounded-md px-2 text-[12px] font-semibold text-ink hover:bg-surface-4">
          <span className="truncate">{p.name}</span>
          <span className="text-[9px] text-ink-4">▼</span>
        </button>
        <Sep />
        <Btn title={undoL ? k("Undo", `Undo ${undoL.toLowerCase()}`) : "Nothing to undo"} disabled={!undoL} onClick={actions.undo}>
          <Ico d={I.undo} />
        </Btn>
        <Btn title="Undo history: pick how far back to go (right-click Undo does the same)" disabled={!undoL} why="nothing to undo" onClick={historyMenu("undo")} onContextMenu={historyMenu("undo")} className="-ml-1 !w-4">
          <span className="text-[8px]">▼</span>
        </Btn>
        <Btn title={redoL ? k("Redo", `Redo ${redoL.toLowerCase()}`) : "Nothing to redo"} disabled={!redoL} onClick={actions.redo}>
          <Ico d={I.redo} />
        </Btn>
        <Btn title="Redo history" disabled={!redoL} why="nothing to redo" onClick={historyMenu("redo")} onContextMenu={historyMenu("redo")} className="-ml-1 !w-4">
          <span className="text-[8px]">▼</span>
        </Btn>
        <Btn title={`History tree: every step and branch, go to any state, name states (${keyHint(APP_SCOPE, "history-panel")})`} on={histOpen.open} onClick={() => historyPanel.open("tab", hist.current.id)} data-testid="editor-history">
          <Ico d={I.tree} />
        </Btn>
        <Sep />
        <Btn title={k("Select / move tool")} on={tool === "select"} onClick={() => setTool("select")}>
          <Ico d={I.select} />
        </Btn>
        <Btn title={k("Blade tool (click a clip to cut it)")} on={tool === "blade"} onClick={actions.blade}>
          <Ico d={I.blade} />
        </Btn>
        <Btn title={k("Slip tool (drag what a clip shows; Alt+drag a cut rolls it)")} on={tool === "slip"} onClick={actions.slip}>
          <Ico d={I.slip} />
        </Btn>
        <Btn title={k("Split at playhead")} onClick={() => split(false)}>
          <Ico d={I.split} />
        </Btn>
        <Btn title={`${k("Delete (leaves a gap)", "Delete")} · ${k("Ripple delete (closes the gap)")}`} disabled={!sel.size && !gap} why="select a clip first" onClick={() => del(false)} tone="danger">
          <Ico d={I.trash} />
        </Btn>
        <Btn title="Edit menu: split every track, ripple trims, select, nudge, go to a marker, cut… Every key is listed there" onClick={editMenu} wide data-testid="editor-edit-menu">
          Edit <span className="text-[9px] text-ink-4">▼</span>
        </Btn>
        <Sep />
        <Btn title="Draw and write on the picture: text, boxes, arrows, pen, pixelate" on={showDraw} onClick={() => setShowDraw(!showDraw)} wide>
          <Ico d={I.annotate} /> Annotate
        </Btn>
        <Btn title={k("Crop the clip", "Crop the clip: the selected one, or the one under the playhead (16:9, 9:16, 1:1, 4:3, free)")} on={!!crop} onClick={actions.crop}>
          <Ico d={I.crop} />
        </Btn>
        <Btn title={k("Save the frame as a picture", "Snapshot: save the frame as a picture")} onClick={() => void snapshot("save")}>
          <Ico d={I.camera} />
        </Btn>
        <Btn
          title="Pin the frame to screen (zoom, inspect, keep on top)"
          onClick={() => void popOutCanvas(frameCanvas(), `${p.name} · ${timecode(player.time, fps)}`).catch((e) => onToast("err", "Could not pin to screen", errText(e)))}
        >
          <Ico d={I.popout} />
        </Btn>
        <span className="flex-1" />
        {busy && (
          <div className="mr-2 flex items-center gap-2 text-[11px] text-ink-3" data-testid="editor-busy">
            <span className="max-w-[280px] truncate" title={busy.label}>
              {busy.label}
              {busy.pass ? ` · try ${busy.pass}` : ""}
              <EtaText p={busy.p} id={`${busy.t0}:${busy.pass ?? 1}`} />
            </span>
            <span className="h-1.5 w-24 overflow-hidden rounded-full bg-surface-4">
              <span className={cn("block h-full bg-accent transition-[width]", busy.p === null && "animate-pulse")} style={{ width: `${Math.round((busy.p ?? 0.3) * 100)}%` }} />
            </span>
            {busy.key && (
              <button type="button" onClick={stopExport} title="Stop the export (Esc twice). Nothing half-made is kept." aria-label="Stop the export" data-testid="editor-stop-export" className="inline-flex h-5 items-center gap-1 rounded px-1 text-ink-3 hover:bg-surface-4 hover:text-ink">
                <span aria-hidden="true">×</span>
                <span className="text-[9.5px] text-ink-4">Esc ×2</span>
              </button>
            )}
          </div>
        )}
        {(queue.items.length > 0 || queue.paused) && (
          <div className="mr-2 flex items-center gap-1.5 text-[11px] text-ink-3" data-testid="export-queue">
            <span title={queue.items.map((i) => `${i.label}: ${i.detail}`).join(", ")} data-testid="export-queue-count">{queueText(queue)}</span>
            <button type="button" className="rounded border border-line px-1.5 text-[10.5px] hover:text-ink" onClick={() => { setQueue(setPaused(queue, !queue.paused)); if (queue.paused && !busyRef.current) startNext(); }} title={queue.paused ? "Start the waiting exports" : "Hold the waiting exports (the one running finishes)"} data-testid="export-queue-pause">
              {queue.paused ? "Resume" : "Pause"}
            </button>
            {queue.items.length > 0 && (
              <button type="button" className="rounded border border-line px-1.5 text-[10.5px] hover:text-ink" onClick={() => { queue.items.forEach((i) => unlistQueued(i.id)); setQueue(clearQueue(queue)); }} title="Drop the waiting exports (finished ones stay in Clips)" data-testid="export-queue-clear">
                Clear
              </button>
            )}
            {!busy && queue.items.length > 0 && !queue.paused && <button type="button" className="rounded border border-line px-1.5 text-[10.5px] hover:text-ink" onClick={startNext}>Start now</button>}
          </div>
        )}
        <span className={cn("mr-2 shrink-0 font-mono text-[10.5px]", range.end - range.start > 3 * 3600 ? "text-amber-300" : "text-ink-4")} title={range.end - range.start > 3 * 3600 ? "Longer than 3 hours: the export takes at most 3 hours" : "Length, and about how big a Save at the best quality comes out (Export… shows other sizes)"}>
          {timecode(range.end - range.start, fps)}
          {sizeGuess > 0 && ` · ~${formatBytes(sizeGuess)}`}
        </span>
        <Btn
          title={
            copyKind === "discord"
              ? `${k("Copy the edit (render and copy)")}: a copy under ${shareMb} MB on the clipboard, ready to paste in Discord`
              : `${k("Copy the edit (render and copy)")}: the edit on the clipboard, ready to paste${route.kind === "copy" ? " (instant cut, the same quality)" : ""}; also saved in Clips`
          }
          tone="accent"
          onClick={() => void runExport(copyKind === "discord" ? "share" : "copy")}
          wide
          data-testid="editor-copy"
        >
          <Ico d={copyKind === "discord" ? I.discord : I.copy} /> {copyKind === "discord" ? `Copy ≤ ${shareMb} MB` : "Copy"}
        </Btn>
        <Btn title="Copy choices: full quality, or under the size limit for Discord" onClick={copyMenu} className="-ml-0.5" data-testid="editor-copy-menu">
          <span className="text-[9px]">▼</span>
        </Btn>
        <Btn title={`${k("Export (save as a new clip)")} · more in the menu`} onClick={exportMenu} wide className="ml-1" data-testid="editor-save">
          <Ico d={I.exportI} /> Export ▼
        </Btn>
        <ShareButton
          input={(mb) => shareInput(editShareSubject(), mb, null, isTauri(), shareAvailable() ? shareChannels() : undefined)}
          ops={{ ...editShareOps(), gif: gifOfEdit }}
          settingsMb={shareSettingsMb()}
          testid="editor-share"
          title="Share: copy, shrink for Discord (it shows the size first), export, make a vertical short, GIF"
          className="ml-1 flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-line px-2.5 text-[12px] font-medium text-ink-2 transition-colors hover:bg-surface-2 hover:text-ink"
        >
          <Ico d={I.exportI} /> Share ▼
        </ShareButton>
        <Btn title="Captions: timed text over the picture, with styles; type, paste lines or import an .srt" on={capsOpen} onClick={() => setCapsOpen(!capsOpen)} wide className="ml-1" data-testid="editor-captions">
          <Ico d={I.text} /> Captions
        </Btn>
        <Sep />
        <Btn title={k("Show / hide the settings", inspOn && !capsOpen ? "Hide settings" : "Show settings")} on={inspOn && !capsOpen} onClick={() => (capsOpen ? (setCapsOpen(false), setShowInsp(true)) : actions.toggleSettings())}>
          <Ico d={I.panel} />
        </Btn>
      </div>

      {/* ------------------------------------------------ media | preview | inspector */}
      <div className="flex min-h-0 flex-1">
        {binOn && (
          <div className="w-[260px] shrink-0 border-r border-line bg-surface" onPointerDownCapture={() => (focusArea.current = "other")}>
            <MediaBin
              clips={props.clips}
              searchRoots={props.searchRoots}
              p={p}
              focusProject={binFocus}
              onAdd={(paths) => void addPaths(paths)}
              onImport={() => void importFiles()}
              onDragPaths={(x) => (dragPaths.current = x)}
              onRemoveFromBin={(paths) => apply({ ...pRef.current, bin: (pRef.current.bin ?? []).filter((x) => !paths.includes(x)) }, "once", "Remove from the media bin")}
              onReveal={(path) => void lastshot.revealClip(path)}
              say={(tone, title, body) => onToast(tone, title, body)}
            />
          </div>
        )}
        <div className="relative flex min-w-0 flex-1 flex-col">
          {showDraw && (
            <div className="flex h-9 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-line bg-surface-2 px-2">
              {TOOLS.filter((t) => t.id !== "eyedropper" && t.id !== "magnifier").map((t) => (
                <Btn key={t.id} title={k(EDITOR_TOOL_LABELS[t.id] ?? "", t.label)} on={tool === t.id} onClick={() => setTool(t.id)}>
                  <Ico d={t.icon} />
                </Btn>
              ))}
              <Sep />
              <span className="text-[10.5px] text-ink-4">Objects show for {shapeSec} s from the playhead (change it in the settings panel); drag their ends on the Overlay track.</span>
              <span className="flex-1" />
              <Btn title="Close the drawing tools" onClick={() => (setShowDraw(false), setTool("select"))}>
                <Ico d={I.close} />
              </Btn>
            </div>
          )}
          <div className="min-h-0 flex-1">
            <Preview
              p={p}
              player={player}
              images={images}
              imgVer={imgVer}
              selection={sel}
              onSelect={(ids) => {
                setSel(ids);
                setGap(null);
              }}
              tool={previewTool}
              style={style}
              onShapes={onShapes}
              onCreateShape={onCreateShape}
              onDeleteItems={(ids) => removeIds(ids, false, "Delete")}
              editing={editing}
              setEditing={setEditing}
              onPic={onPic}
              crop={crop}
              setCrop={setCrop}
              onExportShort={crop && isVerticalShort(p) ? exportShort : undefined}
              quality={quality}
              safe={safe}
              onFocus={() => (focusArea.current = "preview")}
              onToolDone={() => setTool("select")}
              penTarget={penTarget}
              view={pview}
              onView={setPview}
              apiRef={previewApi}
              onPercent={setPpct}
              hand={hand}
              wheelStep={() => wheelScrubStep(viewRef.current.pxPerSec, fps)}
              onContext={onPictureContext}
              empty={
                <div className="max-w-sm text-center text-[12px] leading-relaxed text-ink-3">
                  <div className="mb-2 text-[14px] font-semibold text-ink-2">Drop clips, pictures or music here</div>
                  Anywhere here, from Clips on the left, or Explorer. Or{" "}
                  <button type="button" className="font-semibold text-accent-fg hover:underline" onClick={() => void importFiles()}>
                    add files
                  </button>
                  .
                  <div className="mt-2 text-[11px] text-ink-4">Space plays · I and O mark · S splits · Ctrl+Z undoes · F1 lists every key</div>
                  {(recentFiles.length > 0 || isTauri()) && (
                    <div className="mt-5 text-left" data-testid="editor-recent-projects">
                      {recentFiles.length > 0 && <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-ink-4">Recent projects</div>}
                      {recentFiles.length > 5 && (
                        <input data-live-box="" value={startQ} onChange={(e) => setStartQ(e.target.value)} placeholder="Search projects" aria-label="Search projects" className="mb-1 w-full rounded-md border border-line bg-surface-2 px-2 py-1 text-[11.5px] text-ink placeholder:text-ink-4 focus:border-accent focus:outline-none" />
                      )}
                      <div className="max-h-[220px] overflow-y-auto">
                      {recentFiles
                        .filter((f) => f.path !== projectFileOf(p.id) && matchName(startQ, f.name))
                        .map((f) => (
                          <div key={f.path} className="group flex items-center gap-1 rounded-md pr-1 hover:bg-surface-3">
                            <button type="button" onClick={() => void openProjectFile(f.path)} title={f.path} className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left">
                              <span className="grid h-7 w-12 shrink-0 place-items-center overflow-hidden rounded bg-surface-4">
                                {f.firstMedia ? <StartThumb path={f.firstMedia} /> : <Ico d={I.media} className="h-4 w-4 text-ink-4" />}
                              </span>
                              <span className="min-w-0 flex-1 truncate text-[12px] text-ink-2">{f.name}</span>
                              <span className="shrink-0 text-[11px] text-ink-4">{f.clips ? `${timecode(f.duration ?? 0, 30)} · ${f.clips} ${f.clips === 1 ? "clip" : "clips"}` : "empty"}</span>
                              <span className="shrink-0 text-[11px] text-ink-4">{new Date(f.modified).toLocaleDateString()}</span>
                            </button>
                            <button type="button" title="Rename this project" aria-label={`Rename ${f.name}`} onClick={() => renameListed(f)} className="rounded px-1 text-[11px] text-ink-3 opacity-0 hover:text-ink focus-visible:opacity-100 group-hover:opacity-100">
                              Rename
                            </button>
                            <button type="button" title="Make a copy of this project" aria-label={`Duplicate ${f.name}`} onClick={() => void duplicateListed(f)} className="rounded px-1 text-[11px] text-ink-3 opacity-0 hover:text-ink focus-visible:opacity-100 group-hover:opacity-100">
                              Copy
                            </button>
                          </div>
                        ))}
                      </div>
                      {isTauri() && (
                        <button type="button" onClick={() => void pickProjectFile()} className="mt-1 px-2 text-[12px] font-semibold text-accent-fg hover:underline">
                          Open a project file…
                        </button>
                      )}
                    </div>
                  )}
                </div>
              }
            />
          </div>
          {/* Transport */}
          <Transport
            player={player}
            timeRef={timeRef}
            playing={playing}
            fps={fps}
            length={length}
            p={p}
            k={k}
            kl={kl}
            actions={actions}
            hasRange={hasRange}
            range={range}
            onRangeMenu={rangeMenu}
            quality={quality}
            setQuality={setQuality}
            safe={safe}
            setSafe={setSafe}
            pzoom={{ fit: isFit(pview), pct: ppct, set: (v) => (v === "fit" ? setPview(FIT) : previewApi.current?.zoomTo(v)) }}
            hand={hand}
            setHand={setHand}
          />
        </div>
        {capsOpen && (
          <div className="w-[320px] shrink-0 border-l border-line bg-surface" onPointerDownCapture={() => (focusArea.current = "other")}>
            <CaptionsPanel
              p={p}
              playhead={player.time}
              onApply={(next, label) => apply(next, "once", label)}
              onSeek={(t) => player.seek(t)}
              onSelect={(id) => setSel(new Set([id]))}
              selected={sel}
              onImport={importCaptionFile}
              onToast={onToast}
              onClose={() => setCapsOpen(false)}
            />
          </div>
        )}
        {inspOn && !capsOpen && (
          <div className="w-[290px] shrink-0 border-l border-line bg-surface" onPointerDownCapture={() => (focusArea.current = "other")}>
            <Inspector
              p={p}
              sel={selItems}
              patchItems={(fn, commit, label) => patchSel(fn, commit, label)}
              patchProject={(patch, label) => apply({ ...pRef.current, ...patch }, "once", label)}
              onMoveTo={moveTo}
              onLength={setLength}
              style={style}
              onStyle={(x) => setStyle((s) => ({ ...s, ...x }))}
              tool={previewTool}
              arrange={arrange}
              onCrop={startCrop}
              onDetachAudio={detachAudio}
              onSpeed={changeSpeed}
              onFreeze={freezeAtPlayhead}
              onMakeVertical={makeVertical}
              onVerticalShort={verticalShort}
              onAudioExport={() => void exportAudio()}
              onRelink={(it) => void relink(it)}
              onRemoveMissing={removeMissing}
              clip={sourceClip}
              flushMs={flushMsRef.current}
              clipActions={clipActions}
              fps={fps}
              defaults={{ stillSec, shapeSec, rowSize, setStillSec, setShapeSec, setRowSize }}
            />
          </div>
        )}
      </div>

      {/* ------------------------------------------------ timeline */}
      <div className="h-1.5 shrink-0 cursor-ns-resize bg-line/40 hover:bg-accent/50" onPointerDown={resizeTl} title="Drag to resize the timeline" />
      <div className="flex shrink-0 flex-col border-t border-line bg-surface" style={{ height: tlHeight }}>
        <div className="flex h-8 shrink-0 items-center gap-0.5 overflow-x-auto overflow-y-hidden border-b border-line px-2">
          <Btn title={k("Snapping on / off")} on={p.snapping} onClick={actions.toggleSnap}>
            <Ico d={I.snap} />
          </Btn>
          <Btn title={`${k("Magnetic main track on / off")}: clips on the main video track stay back to back`} on={p.magnet} onClick={actions.toggleMagnet}>
            <Ico d={I.magnet} />
          </Btn>
          <Btn title="Ripple trims: trimming a clip moves everything after it (or hold Ctrl while trimming)" on={p.ripple} onClick={() => apply({ ...pRef.current, ripple: !p.ripple }, "once", "Ripple")}>
            <Ico d={I.ripple} />
          </Btn>
          <span className="mx-0.5 inline-flex overflow-hidden rounded-md border border-line" role="group" aria-label="What dragging a clip onto another does" data-testid="editor-place-mode">
            {(
              [
                ["fit", "Fit", "Dragging a clip onto another slides it to the nearest free spot; nothing is cut (Ctrl+drag inserts)"],
                ["insert", "Insert", "Dragging a clip onto another cuts it there and pushes everything after to the right (Ctrl+drag fits instead)"],
                ["overwrite", "Overwrite", "Dragging a clip onto another replaces the part it covers (Ctrl+drag inserts)"],
              ] as const
            ).map(([m, label, tip]) => (
              <button
                key={m}
                type="button"
                title={`${tip} (${m === (p.placeMode ?? "fit") ? "on" : "click to use"}; ${k("Drag mode: fit, insert, overwrite", "Drag mode")} cycles through the three)`}
                aria-label={`${label}: ${tip}`}
                aria-pressed={m === (p.placeMode ?? "fit")}
                data-testid={`editor-place-${m}`}
                onClick={() => apply({ ...pRef.current, placeMode: m }, "once", `Drag mode: ${label}`)}
                className={cn("h-7 px-1.5 text-[10.5px] font-medium transition-colors", m === (p.placeMode ?? "fit") ? "bg-accent/20 text-ink" : "text-ink-3 hover:bg-surface-2 hover:text-ink")}
              >
                {label}
              </button>
            ))}
          </span>
          <Btn
            title={`${k("Add a marker")} · right-click: previous / next marker`}
            onClick={actions.marker}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({
                at: { x: e.clientX, y: e.clientY },
                items: [
                    mi("Add a marker", actions.marker),
                    mi("Previous marker", () => actions.marker2(-1), undefined, { disabled: !pRef.current.tl.markers.length, hint: "No markers yet (M adds one)" }),
                    mi("Next marker", () => actions.marker2(1), undefined, { disabled: !pRef.current.tl.markers.length, hint: "No markers yet (M adds one)" }),
                  ],
                });
            }}
          >
            <Ico d={I.marker} />
          </Btn>
          <Btn
            title={k("Link / unlink the selected clips (they move together)", "Link the selected clips: they move together")}
            on={selItems.some((i) => i.link)}
            disabled={!selItems.length}
            why="select two or more clips"
            onClick={actions.toggleLink}
          >
            <Ico d={I.link} />
          </Btn>
          <Btn
            title={`${k("Follow the playhead (off, page, smooth)", followMode === "off" ? "Follow the playhead: off" : followMode === "page" ? "Follow the playhead: a page at a time" : "Follow the playhead: smoothly")}`}
            on={followMode !== "off"}
            onClick={actions.toggleFollow}
          >
            <Ico d={followMode === "smooth" ? "M2 8h9M8 5l3 3-3 3M13 3v10" : "M2 8h8M7 5l3 3-3 3M12 3v10M14 3v10"} />
          </Btn>
          <Sep />
          <AddTrack p={p} onAdd={(kind) => apply({ ...pRef.current, tl: addTrack(pRef.current.tl, makeTrack(kind, nextTrackNumber(pRef.current.tl, kind)), kind === "audio" ? pRef.current.tl.tracks.length : pRef.current.tl.tracks.findIndex((t) => t.kind === kind)) }, "once", "Add track")} />
          <span className="flex-1" />
          <span className="mr-2 flex min-w-0 items-center gap-2 text-[10.5px]" aria-live="polite">
            {flash && <span className="truncate text-ink-2">{flash}</span>}
            {/* The count stays; a message never replaces it. */}
            <span className="shrink-0 text-ink-4">{sel.size ? `${sel.size} selected` : gap ? "Gap selected: Del closes it" : ""}</span>
          </span>
          <Btn title={k("Zoom out")} onClick={() => actions.zoom(1 / 1.5)}>
            <Ico d={I.zoomOut} />
          </Btn>
          <Slider
            min={0}
            max={1000}
            step={1}
            readout="none"
            value={sliderAt(view.pxPerSec)}
            format={(v) => `${acrossText(secondsAcross(v, tlApi.current?.lanesWidth() ?? 800))} across`}
            typeText={(v) => acrossText(secondsAcross(v, tlApi.current?.lanesWidth() ?? 800))}
            parse={(t) => parseAcross(t, tlApi.current?.lanesWidth() ?? 800)}
            onChange={(v) => {
              const z = pxPerSecAt(v);
              const w = tlApi.current?.lanesWidth() ?? 800;
              setView(zoomAt(view, z / view.pxPerSec, keyZoomAnchor(view, player.time, w)));
            }}
            aria-label="Timeline zoom"
            title={`Zoom: Ctrl+drag the ruler, Ctrl+wheel or Z+wheel on the timeline, ${kl("Zoom in") || "+"} and ${kl("Zoom out") || "-"}`}
            className="w-28"
          />
          <Btn title={k("Zoom in")} onClick={() => actions.zoom(1.5)}>
            <Ico d={I.zoomIn} />
          </Btn>
          <Btn title={k("Zoom to fit")} onClick={fit}>
            <Ico d={I.fit} />
          </Btn>
        </div>
        <div
          className="min-h-0 flex-1"
          onPointerDownCapture={() => (focusArea.current = "timeline")}
          onDragOver={onTlDragOver}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) clearDrag();
          }}
          onDrop={(e) => void onTlDrop(e)}
        >
          <TimelineView<EdItem>
            tl={p.tl}
            clock={clock}
            selection={sel}
            onSelection={(s) => {
              setSel(s);
              if (s.size) setGap(null);
            }}
            view={view}
            onView={setView}
            snapping={p.snapping}
            edgeScroll={edgeScroll}
            tool={tool === "blade" || tool === "slip" ? tool : "select"}
            ripple={p.ripple}
            placeMode={p.placeMode ?? "fit"}
            editOpts={editOpts}
            onEdit={setTl}
            accepts={(tr, it) => accepts(tr.kind as TrackKind, it)}
            trackHeight={trackHeight}
            onTrackHeight={onTrackHeight}
            cloneItem={(it, id) => ({ ...it, id, shape: it.shape ? { ...it.shape, id } : undefined })}
            renderItem={(it, g, s) => <ItemContent it={it} g={g} selected={s} onFx={onFx} />}
            itemClass={itemTone}
            renderHeader={(tr) => (
              <TrackHeader
                track={tr}
                onRename={() => renameTrack(tr as Track)}
                canHide={tr.kind !== "audio"}
                sound={tr.kind !== "overlay"}
                onPatch={(patch, label, phase) => apply({ ...pRef.current, tl: patchTrack(pRef.current.tl, tr.id, patch) }, phase ?? "once", label)}
                onMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  trackMenu(tr, { x: e.clientX, y: e.clientY });
                }}
              />
            )}
            onContext={onContext}
            onItemDoubleClick={(it) => {
              if (it.shape?.kind === "text") {
                player.seek(Math.max(player.time, it.start));
                setEditing(it.id);
              } else {
                // Select it and show its settings.
                setSel(new Set([it.id]));
                setGap(null);
                openInsp();
              }
            }}
            onGap={(g) => {
              if (!g) return setGap(null);
              const items = pRef.current.tl.items.filter((i) => i.track === g.track);
              const before = items.filter((i) => end(i) <= g.t + 1e-6).reduce((m, i) => Math.max(m, end(i)), 0);
              const after = items.filter((i) => i.start >= g.t - 1e-6).reduce((m, i) => Math.min(m, i.start), Infinity);
              setGap(after < Infinity && after - before > 0.01 ? { ...g, start: before, end: after } : null);
            }}
            gap={gap}
            onMarkerEdit={(m: Marker) => setAsk({ title: "Marker name", ok: "Save", field: m.label ?? "", run: (v) => apply({ ...pRef.current, tl: patchMarker(pRef.current.tl, m.id, { label: v.trim() }) }, "once", "Name marker") })}
            ghost={ghost}
            belowHint={belowHint === null ? undefined : belowHint}
            fps={fps}
            apiRef={tlApi}
            headerWidth={headW}
            onHeaderWidth={setHeadW}
          />
        </div>
      </div>

      {menu && <Menu at={menu.at} items={menu.items} onClose={() => setMenu(null)} />}
      {ask && <AskDialog ask={ask} onClose={() => setAsk(null)} />}
      {pasteAsk && (
        <PasteAttrsDialog
          from={pasteAsk.src.name}
          count={pasteAsk.ids.length}
          initial={loadPick()}
          onClose={() => setPasteAsk(null)}
          onPaste={(pick) => {
            setPasteAsk(null);
            doPasteAttributes(pasteAsk.src, pasteAsk.ids, pick);
          }}
        />
      )}
      {exportPanel && (
        <ExportPanel
          p={p}
          seconds={range.end - range.start}
          sound={p.tl.items.some((i) => !i.disabled && (i.kind === "audio" || (i.kind === "video" && i.hasAudio)))}
          sourceBytes={estimate}
          shareMb={shareMb}
          initial={exportFirst ?? loadSettings()}
          onClose={() => (setExportPanel(false), setExportFirst(null))}
          onMakeVertical={() => {
            setExportPanel(false);
            makeVertical();
          }}
          onExport={(x) => {
            saveSettings(x);
            setExportPanel(false);
            setExportFirst(null);
            void doExport(x);
          }}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------ pieces

function Transport({
  player,
  playing,
  fps,
  length,
  p,
  k,
  kl,
  actions,
  hasRange,
  range,
  onRangeMenu,
  quality,
  setQuality,
  safe,
  setSafe,
  pzoom,
  hand,
  setHand,
  timeRef,
}: {
  timeRef: React.MutableRefObject<HTMLInputElement | null>;
  player: Player;
  playing: boolean;
  fps: number;
  length: number;
  p: EdProject;
  k: (label: string, text?: string) => string;
  kl: (label: string) => string;
  actions: EditorActions;
  hasRange: boolean;
  range: { start: number; end: number };
  onRangeMenu: (e: React.MouseEvent) => void;
  quality: number;
  setQuality: (q: number) => void;
  safe: SafeZone;
  setSafe: (s: SafeZone) => void;
  /** The picture's zoom (Fit or a percent). */
  pzoom: { fit: boolean; pct: number; set: (v: "fit" | number) => void };
  hand: boolean;
  setHand: (v: boolean) => void;
}) {
  /** "Custom…" was picked in the picture zoom list: the typed field takes the focus. */
  const [zoomEdit, setZoomEdit] = useState(false);
  return (
    // Wraps onto a second row when the preview column is narrow (it used to
    // run under the inspector at 1040 px wide).
    <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-1 gap-y-0.5 border-t border-line bg-surface px-2 py-1">
      <Btn title={k("Go to start")} onClick={actions.home}>
        <Ico d="M4 3v10M13 3L6 8l7 5z" />
      </Btn>
      <Btn title={k("Previous cut")} onClick={() => actions.editPoint(-1)}>
        <Ico d="M12 4L8 8l4 4M6 3v10" />
      </Btn>
      <Btn title={k("Back one frame")} onClick={() => actions.step(-1)}>
        <Ico d="M10 4L6 8l4 4" />
      </Btn>
      <Btn title={`${k("Play / pause")} · ${kl("Play backwards (again = faster)") ? `${kl("Play backwards (again = faster)")} back, ${kl("Stop")} stop, ${kl("Play forwards (again = faster)")} forward (again = faster)` : "more in Edit ▸ Play"}`} onClick={actions.togglePlay} tone="accent">
        <Ico d={playing ? I.pause : I.play} />
      </Btn>
      <Btn title={k("Forward one frame")} onClick={() => actions.step(1)}>
        <Ico d="M6 4l4 4-4 4" />
      </Btn>
      <Btn title={k("Next cut")} onClick={() => actions.editPoint(1)}>
        <Ico d="M4 4l4 4-4 4M10 3v10" />
      </Btn>
      <Btn title={k("Go to end")} onClick={actions.end}>
        <Ico d="M12 3v10M3 3l7 5-7 5z" />
      </Btn>
      <TimeBox player={player} fps={fps} boxRef={timeRef} title={`Playhead. Type a time (1:05.10) or +2 / -0.5 to jump${kl("Go to a time (type it)") ? ` · ${kl("Go to a time (type it)")}` : ""}`} />
      <span className="whitespace-nowrap font-mono text-[11px] text-ink-4" title="Length of the edit">/ {timecode(length, fps)}</span>
      <Sep />
      <Btn title={k("Mark in")} onClick={actions.markIn} wide>
        I
      </Btn>
      <Btn title={k("Mark out")} onClick={actions.markOut} wide>
        O
      </Btn>
      <button
        type="button"
        onClick={onRangeMenu}
        title="Range: what export and loop use. Without in and out set, the whole edit is used. Last 5/10/15/30 s, cut out, keep only"
        className={cn("h-7 whitespace-nowrap rounded-md px-2 font-mono text-[10.5px]", hasRange ? "bg-accent/15 text-accent-fg" : "text-ink-3 hover:bg-surface-4 hover:text-ink")}
      >
        {hasRange ? `${timecode(range.start, fps)} → ${timecode(range.end, fps)}` : "Range ▾"}
      </button>
      <Btn title={k("Loop play in → out")} on={!!player.loop && playing} onClick={actions.loopPlay}>
        <Ico d={I.loop} />
      </Btn>
      <span className="flex-1" />
      <Btn title={`Hand: drag the picture to move around it, with no key (${PAN_HINT} does the same with any tool)`} on={hand} onClick={() => setHand(!hand)} data-testid="editor-hand">
        <Ico d={I.hand} />
      </Btn>
      <select
        value={pzoom.fit ? "fit" : "now"}
        onChange={(e) => {
          if (e.target.value === "type") {
            setZoomEdit(true);
            pzoom.set(Math.round(pzoom.pct));
          } else if (e.target.value !== "now") {
            setZoomEdit(false);
            pzoom.set(e.target.value === "fit" ? "fit" : Number(e.target.value));
          }
        }}
        title={`Picture zoom. Without the wheel: Z+drag on the picture (right or down = closer); ${PAN_HINT}, the Hand button or the middle button pans`}
        className="h-7 rounded-md border border-line bg-surface-2 px-1 text-[11px] text-ink-2"
        data-testid="editor-zoom"
      >
        <option value="fit">Fit</option>
        {!pzoom.fit && <option value="now">{pzoom.pct}%</option>}
        {[25, 50, 100, 200, 400].map((z) => (
          <option key={z} value={z}>
            {z}%
          </option>
        ))}
        <option value="type">Custom…</option>
      </select>
      {!pzoom.fit && (
        <NumberField aria-label="Picture zoom in percent" autoFocus={zoomEdit} value={Math.round(pzoom.pct)} min={5} max={3200} step={5} digits={0} unit="%" defaultValue={100} onChange={(v) => pzoom.set(v)} className="h-7 w-14 rounded-md border border-line bg-surface-2 px-1 text-right text-[11px] text-ink-2" />
      )}
      <select
        value={quality}
        onChange={(e) => setQuality(Number(e.target.value))}
        title="Preview quality (lower is smoother on slow PCs; export is always full)"
        className="h-7 rounded-md border border-line bg-surface-2 px-1 text-[11px] text-ink-2"
      >
        <option value={1}>Full</option>
        <option value={0.5}>Half</option>
        <option value={0.25}>Quarter</option>
      </select>
      <select
        value={safe}
        onChange={(e) => setSafe(e.target.value as SafeZone)}
        title="Guides on the picture"
        className="h-7 rounded-md border border-line bg-surface-2 px-1 text-[11px] text-ink-2"
      >
        <option value="off">No guides</option>
        <option value="title">Title safe</option>
        <option value="vertical">Vertical (9:16) safe</option>
      </select>
      <span className="ml-1 whitespace-nowrap font-mono text-[10px] text-ink-4">
        {outputSize(p).w}×{outputSize(p).h}
      </span>
    </div>
  );
}

/** A project's first picture on the start list (a video's frame comes from the thumbnail cache). */
function StartThumb({ path }: { path: string }) {
  useSyncExternalStore((l) => media.subscribe(l), () => media.version);
  const url = IMAGE_RE.test(path) ? urlOf(path) : media.thumb(path, 1, 1, 72);
  return url ? <img src={url} alt="" draggable={false} className="h-full w-full object-cover" /> : <Ico d={I.media} className="h-4 w-4 text-ink-4" />;
}

function AddTrack({ p, onAdd }: { p: EdProject; onAdd: (k: TrackKind) => void }) {
  const [m, setM] = useState<{ x: number; y: number } | null>(null);
  return (
    <>
      <Btn
        title="Add a track"
        wide
        onClick={(e) => {
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          setM({ x: r.left, y: r.top - 110 });
        }}
      >
        <Ico d={I.plus} /> Add track
      </Btn>
      {m && (
        <Menu
          at={m}
          onClose={() => setM(null)}
          items={(["video", "overlay", "audio"] as TrackKind[]).map((kind) => ({
            label: `${kind === "video" ? "Video" : kind === "overlay" ? "Overlay (text, drawings)" : "Audio"} track`,
            disabled: tracksOf(p.tl, kind).length >= trackLimit(kind, PER_KIND),
            hint: tracksOf(p.tl, kind).length >= trackLimit(kind, PER_KIND) ? limitHint(kind) : undefined,
            run: () => onAdd(kind),
          }))}
        />
      )}
    </>
  );
}

function AskDialog({ ask, onClose }: { ask: Ask; onClose: () => void }) {
  const [v, setV] = useState(ask.field ?? "");
  const [empty, setEmpty] = useState<string | null>(null);
  const ok = () => {
    if (ask.required) {
      const c = checkName(v, { free: true });
      if (!c.ok) return setEmpty(c.why);
    }
    onClose();
    ask.run(v);
  };
  // The shared Dialog: focus in on open (the field, or Cancel for a plain question, never a red Yes),
  // Tab stays inside, Esc and the x close, focus returns to the opener.
  return (
    <Dialog title={ask.title} onClose={onClose} className="w-[360px] max-w-[360px] rounded-xl p-4" testid="editor-ask">
      {ask.body && <p className="mt-1 text-[12px] text-ink-3">{ask.body}</p>}
      {ask.field !== undefined && (
        <input
          aria-label={ask.title}
          data-form-field=""
          aria-invalid={empty ? true : undefined}
          value={v}
          onChange={(e) => (setV(e.target.value), setEmpty(null))}
          onKeyDown={(e) => e.key === "Enter" && ok()}
          className="mt-3 w-full rounded-md border border-line bg-surface-2 px-2 py-1.5 text-[12px] text-ink focus:border-accent focus:outline-none"
        />
      )}
      {empty && (
        <p role="alert" className="mt-1 text-[11px] text-danger">
          {empty}
        </p>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" onClick={onClose} data-autofocus={ask.field === undefined && ask.danger ? "" : undefined} className="rounded-md px-3 py-1.5 text-[12px] text-ink-3 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent">
          Cancel
        </button>
        <button type="button" onClick={ok} data-autofocus={ask.field === undefined && !ask.danger ? "" : undefined} className={cn("rounded-md px-3 py-1.5 text-[12px] font-semibold text-white outline-none focus-visible:ring-2 focus-visible:ring-accent-fg", ask.danger ? "bg-red-600 hover:bg-red-500" : "bg-accent hover:bg-accent-hover")}>
          {ask.ok}
        </button>
      </div>
    </Dialog>
  );
}

