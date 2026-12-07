import { getScope, setFocusScope, releaseScope } from "../lib/history/scope";
import { stepHere } from "../lib/history/record";
import "../lib/history/ops";
import { TOAST_EVENT } from "../lib/errorFixes";
import { monitorKey, snapWidget } from "./hubLayout";
import { CloseX } from "./Popup";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { attachDismiss, fitInWindow } from "../lib/popupDismiss";
import { assetUrl, lastshot } from "../lib/bridge";
import { formatBytes } from "../lib/format";
import { lengthText } from "../lib/quality";
import { replayStatus } from "../lib/replayState";
import { replayBrief } from "../lib/replayTruth";
import type { AppSettings, ClipMetadata, EngineStats, MonitorInfo, RecentShot } from "../lib/types";
import { describeQuery, entryMatches, matchClip, parseQuery, setPendingSearch } from "../lib/explorer";
import { cn } from "../utils/cn";
import { keyOf, library, useLibrary, useLibraryDelta, FRESH_MS } from "../lib/libraryStore";
import LoadState from "./LoadState";
import ConfirmHost from "./ConfirmHost";
import { onHistoryNotice } from "../lib/history/panel";
import { whenVisible } from "../lib/whenVisible";
import { thumbFor } from "../lib/thumbQueue";
import { getCachedThumbnail } from "../lib/thumbCache";
import QuickSettings from "./QuickSettings";
import { Slider } from "./ValueControl";
import { HUB_LABEL, hubKeymap } from "../editor/keys";
import { useHubSettingsUndo, type LocalSettingsHistory } from "../lib/hubSettingsUndo";
import { hubKey, toRegistry } from "../editor/keyTables";
import { useShortcuts } from "../lib/useShortcuts";
import { frames, popOutClip, popOutPicturePath } from "../popout/frames";
import { openHome, openPage } from "../lib/shell";
import { useClipMenu } from "./ClipMenu";
import { postToEditor } from "../editor/inbox";
import { captionText, loadCaptionTemplate } from "../lib/share";
import { ACTIONS } from "../lib/actions";
import { errSentence } from "../lib/errors";
import { fs } from "../lib/files";
import { recycleSafely } from "../lib/safeDelete";
import { popDeleted, pushDeleted, type Deleted } from "../lib/deleteStack";
import { overLimitNote } from "../lib/copyNote";
import EmptyState from "./EmptyState";

/**
 * The hub: the top of the capture layer (Alt+S), Xbox Game Bar style.
 * Widgets over the frozen screen (Capture, Recent, Quick settings, and the
 * full Settings as a floating panel), each movable by its title and
 * remembered where the user put it. Single keys work here (S screenshot,
 * R record an area, ...), shown on the tiles and in the tooltips; the
 * deeper layers use combos. Tab or a click on the empty screen hides the
 * widgets for snipping; Esc / Alt+S closes the layer.
 */

export type HubAction = "snip" | "last" | "rec-area" | "rec-screen" | "text" | "colour" | "free" | "draw" | "live";
type TileId = HubAction | "replay" | "pin" | "screen";

interface Props {
  /** What just happened ("Copied: paste it with Ctrl+V"), shown when the hub comes back after an action. */
  note?: string | null;
  /** The screen the mouse is on, CSS px of the overlay. */
  work: { x: number; y: number; w: number; h: number };
  /** Keys shown on the tiles (the user's own). */
  keys: Partial<Record<HubAction | "hub", string>>;
  onAction: (a: HubAction) => void;
  /** Back to the screenshot. */
  onBack: () => void;
  /** Closes the whole overlay. */
  onClose: () => void;
  /** Opens the key list at the capture section (the ? button). */
  onKeys?: () => void;
  /** Only the pinned widgets, over the snip (no backdrop, no top bar, no keys): the hub closed but they stay. */
  pinnedOnly?: boolean;
  /** Over a full-screen game: the hub has no focus (the game keeps it and never minimises). */
  live?: LiveHub;
}

/** The live hub's extras: its keys are short-lived global ones (`mods` + each). */
export interface LiveHub {
  mods: string;
  lengths: { seconds: number | null; key: string }[];
  shotKey: string | null;
  closeKey: string;
  missing: string[];
  /** The buffer's length and how much of it is recorded so far (s). */
  buffer: number;
  kept: number;
  replayOn: boolean;
  /** Clip the last `seconds` (null: all of it). */
  clip: (seconds: number | null) => Promise<string>;
  /** A screenshot of the game's whole screen. */
  shot: () => void;
  /** No full-screen app in front: the hub has the focus (its own keys and typing work). */
  focus?: boolean;
  /** Why the picking tools (snip, record an area, copy text, pick a colour) are off here (null: they work). */
  toolsOff?: string | null;
}

/** The next custom clip length up or down (5 s steps below a minute, 15 s below 5 min, then minutes). */
export function stepLength(s: number, dir: 1 | -1, max: number): number {
  const step = (v: number) => (v < 60 ? 5 : v < 300 ? 15 : 60);
  const next = dir > 0 ? s + step(s) : s - step(s - 1);
  return Math.max(5, Math.min(Math.max(5, max), next));
}

const ICONS: Record<string, string> = {
  snip: "M2 5V3a1 1 0 0 1 1-1h2M11 2h2a1 1 0 0 1 1 1v2M14 11v2a1 1 0 0 1-1 1h-2M5 14H3a1 1 0 0 1-1-1v-2",
  last: "M2 5V3a1 1 0 0 1 1-1h2M11 2h2a1 1 0 0 1 1 1v2M14 11v2a1 1 0 0 1-1 1h-2M5 14H3a1 1 0 0 1-1-1v-2M8 5.5V8l1.6 1",
  "rec-area": "M2 5V3a1 1 0 0 1 1-1h2M11 2h2a1 1 0 0 1 1 1v2M14 11v2a1 1 0 0 1-1 1h-2M5 14H3a1 1 0 0 1-1-1v-2",
  "rec-screen": "M2 3.5h12v8H2zM6 14h4M8 11.5V14",
  screen: "M2 3.5h12v8H2zM6 14h4M8 11.5V14M6.5 7.5l1.5-1.5 1.5 1.5",
  replay: "M3 8a5 5 0 1 0 1.6-3.7M3 3v2.5h2.5M8 5.5V8l1.8 1.2",
  draw: "M10.5 2.5l3 3L6 13H3v-3zM9 4l3 3",
  text: "M3 4V3h10v1M8 3v10M6 13h4",
  free: "M3 9c-1-3 1-6 4-6s3 2 6 2 1 4-1 6-4 2-6 2-2-3-3-4z",
  colour: "M8 2.5s4 4.2 4 7a4 4 0 0 1-8 0c0-2.8 4-7 4-7z",
  home: "M2.5 7.5L8 3l5.5 4.5V13h-3.5V9.5h-4V13H2.5z",
  clips: "M2 3.5h12v9H2zM2 6h12M5 3.5V6M8 3.5V6M11 3.5V6",
  editor: "M2 5h12M2 8h7M2 11h10M11 7l3 2-3 2z",
  settings: "M8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4",
  bar: "M2 6h12v4H2zM4.5 8h.01M7 8h3",
  copy: "M5.5 5.5h7v8h-7zM3.5 10.5v-8h7",
  pin: "M9.5 2.5l4 4-2 .6-2.2 2.2.3 3-1.3 1.3L6 11 3 14M6 11L2.4 7.4l1.3-1.3 3 .3 2.2-2.2z",
  folder: "M2 4.5h4l1.5 1.5H14v6.5H2z",
  trash: "M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M7 7v4M9 7v4",
};

const icon = (id: string, cls = "h-4 w-4") => (
  <svg viewBox="0 0 16 16" className={cn(cls, "fill-none stroke-current")} strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d={ICONS[id]} />
    {id === "rec-area" && <circle cx="8" cy="8" r="2.2" className="fill-[#ff5c5f] stroke-none" />}
  </svg>
);

function clockOf(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function agoText(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

const HUB_SCOPE = "hub";
const hubScope = () => getScope<unknown>(HUB_SCOPE, { title: "Hub", kind: "cmd", group: "Hub" });

/** How long the Undo strip stays after a delete (ms). */
const UNDO_MS = 8000;

/** One recent clip: its picture, length and age; Copy and Show in folder on it. */
function ClipTile({ clip, fresh, named, onOpen, onPin, onNote, onMenu, onDelete }: { clip: ClipMetadata; fresh?: boolean; /** While searching: the caption is the clip's name (what was matched), not its game. */ named?: boolean; onOpen: () => void; onPin: () => void; onNote: (text: string) => void; onMenu?: (e: React.MouseEvent) => void; onDelete?: () => void }) {
  const [thumb, setThumb] = useState<string | null>(clip.thumbnail ?? getCachedThumbnail(clip.path) ?? null);
  useEffect(() => {
    let alive = true;
    const ctl = new AbortController();
    // A clip still being written has no picture yet: it comes when it is done.
    // A clip saved mid-match (the hub hidden) is decoded when the hub shows.
    const stop =
      !clip.thumbnail && !clip.writing
        ? whenVisible(() => void thumbFor(clip.path, { at: Math.min(1, clip.duration_seconds / 2), signal: ctl.signal }).then((t) => alive && setThumb(t)))
        : () => undefined;
    return () => {
      alive = false;
      ctl.abort();
      stop();
    };
  }, [clip.path, clip.thumbnail, clip.duration_seconds, clip.writing]);
  const copy = (e: { stopPropagation: () => void }) => {
    e.stopPropagation();
    void lastshot
      .copyClip(clip.path)
      .then(() => {
        const over = overLimitNote(clip.size_bytes, hubCache.settings?.shareSizeMb ?? 0);
        onNote(`Copied “${clip.title || clip.file_name}”: paste it with Ctrl+V${over ? ` · ${over}` : ""}`);
      })
      .catch((err) => onNote(errSentence(err)));
  };
  return (
    <div
      role="group"
      aria-label={clip.title || clip.file_name}
      tabIndex={0}
      title={clip.writing ? `${clip.file_name}\nStill being saved (${formatBytes(clip.size_bytes)} so far)` : `${clip.file_name}\n${clockOf(clip.duration_seconds)} · ${formatBytes(clip.size_bytes)} · ${agoText(clip.created_unix_ms)}\nClick to open it in Lastshot`}
      onClick={onOpen}
      onContextMenu={onMenu}
      // Only the card itself opens on Enter or Space: Copy, Pin and Show inside it run their own button.
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") (e.preventDefault(), onOpen());
        // One-key copy on the focused card (Explorer's Ctrl+C).
        else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && !clip.writing) (e.preventDefault(), copy(e));
        // Delete puts it in the Recycle Bin; the strip below offers Undo.
        else if (e.key === "Delete" && !clip.writing && onDelete) (e.preventDefault(), onDelete());
      }}
      // A real file drag out of the hub: Discord, Explorer and other apps take it.
      draggable={!clip.writing}
      onDragStart={(e) => (e.preventDefault(), !clip.writing && void fs.startDrag([clip.path]).catch(() => undefined))}
      className={cn(
        "group relative aspect-video cursor-pointer overflow-hidden rounded-lg border border-white/10 bg-black/40 outline-none hover:border-white/40 focus-visible:border-[#8ea0ff]",
        fresh && "lib-fresh",
      )}
      data-testid="hub-clip"
      data-fresh={fresh || undefined}
    >
      {clip.writing ? (
        <div className="grid h-full place-items-center text-[10px] text-white/60" data-testid="hub-clip-saving">
          <span className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#8ea0ff]" />
            Saving… {formatBytes(clip.size_bytes)}
          </span>
        </div>
      ) : thumb ? (
        <img src={thumb} alt="" draggable={false} className="h-full w-full object-cover" />
      ) : (
        <div className="grid h-full place-items-center text-[10px] text-white/30">{clip.file_name.split(".").pop()?.toUpperCase()}</div>
      )}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between bg-gradient-to-t from-black/85 to-transparent px-1.5 pb-1 pt-4 text-[10px] text-white/90">
        <span className="min-w-0">
          <span className="block truncate font-medium">{clip.title || clip.file_name.replace(/.[^.]+$/, "")}</span>
          {!named && <span className="block truncate text-[9px] text-white/60">{clip.game ? `${clip.game} · ${agoText(clip.created_unix_ms)}` : agoText(clip.created_unix_ms)}</span>}
        </span>
        {!clip.writing && <span className="ml-1 shrink-0 font-mono tabular-nums">{clockOf(clip.duration_seconds)}</span>}
      </div>
      <div className="absolute right-1 top-1 flex gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
        <button type="button" title="Copy the clip (paste it in a chat with Ctrl+V)" onClick={copy} className="flex h-6 items-center gap-1 rounded-md bg-[#5d72db] px-1.5 text-[11px] font-medium text-white hover:bg-[#6f83e6]" data-testid="hub-clip-copy">
          {icon("copy", "h-3.5 w-3.5")}Copy
        </button>
        <button
          type="button"
          title="Pin it: the clip plays in a small window that stays on top"
          onClick={(e) => {
            e.stopPropagation();
            onPin();
          }}
          className="grid h-6 w-6 place-items-center rounded-md bg-black/70 text-white/85 hover:bg-black/90"
          data-testid="hub-clip-pin"
        >
          {icon("pin", "h-3.5 w-3.5")}
        </button>
        <button
          type="button"
          title="Show in folder"
          onClick={(e) => {
            e.stopPropagation();
            void lastshot.revealClip(clip.path);
          }}
          className="grid h-6 w-6 place-items-center rounded-md bg-black/70 text-white/85 hover:bg-black/90"
        >
          {icon("folder", "h-3.5 w-3.5")}
        </button>
        <button
          type="button"
          title="Delete (Recycle Bin): Undo stays on screen for a few seconds"
          onClick={(e) => {
            e.stopPropagation();
            onDelete?.();
          }}
          className="grid h-6 w-6 place-items-center rounded-md bg-black/70 text-white/85 hover:bg-[#b3261e]"
          data-testid="hub-clip-delete"
          hidden={!onDelete || clip.writing}
        >
          {icon("trash", "h-3.5 w-3.5")}
        </button>
      </div>
    </div>
  );
}

/** One recent screenshot: the picture itself; Copy, Pin and Show in folder on it. */
function ShotTile({ shot, fresh, onOpen, onPin, onNote, onDelete }: { shot: RecentShot; fresh?: boolean; onOpen: () => void; onPin: () => void; onNote: (text: string) => void; onDelete?: () => void }) {
  const [broken, setBroken] = useState(false);
  const copy = (e: { stopPropagation: () => void }) => {
    e.stopPropagation();
    void lastshot
      .copyPictureFile(shot.path)
      .then(() => onNote(`Copied “${shot.file_name}”: paste it with Ctrl+V`))
      .catch((err) => onNote(errSentence(err)));
  };
  return (
    <div
      role="group"
      aria-label={shot.file_name}
      tabIndex={0}
      title={`${shot.file_name}\n${formatBytes(shot.size_bytes)} · ${agoText(shot.modified_ms)}\nClick to open it in Lastshot`}
      onClick={onOpen}
      // Only the card itself opens on Enter or Space: Copy, Pin and Show inside it run their own button.
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") (e.preventDefault(), onOpen());
        else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") (e.preventDefault(), copy(e));
        else if (e.key === "Delete" && onDelete) (e.preventDefault(), onDelete());
      }}
      draggable
      onDragStart={(e) => (e.preventDefault(), void fs.startDrag([shot.path]).catch(() => undefined))}
      className={cn(
        "group relative aspect-video cursor-pointer overflow-hidden rounded-lg border border-white/10 bg-black/40 outline-none hover:border-white/40 focus-visible:border-[#8ea0ff]",
        fresh && "lib-fresh",
      )}
      data-testid="hub-shot"
      data-fresh={fresh || undefined}
    >
      {!broken ? (
        <img src={assetUrl(shot.path)} alt="" draggable={false} loading="lazy" onError={() => setBroken(true)} className="h-full w-full object-contain" />
      ) : (
        <div className="grid h-full place-items-center text-[10px] text-white/30">{shot.file_name.split(".").pop()?.toUpperCase()}</div>
      )}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between bg-gradient-to-t from-black/85 to-transparent px-1.5 pb-1 pt-4 text-[10px] text-white/90">
        <span className="min-w-0 truncate">{agoText(shot.modified_ms)}</span>
        <span className="ml-1 shrink-0 rounded bg-white/15 px-1 text-[9px] font-semibold uppercase tracking-wide">Picture</span>
      </div>
      <div className="absolute right-1 top-1 flex gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
        <button type="button" title="Copy the picture (paste it with Ctrl+V)" onClick={copy} className="flex h-6 items-center gap-1 rounded-md bg-[#5d72db] px-1.5 text-[11px] font-medium text-white hover:bg-[#6f83e6]" data-testid="hub-shot-copy">
          {icon("copy", "h-3.5 w-3.5")}Copy
        </button>
        <button
          type="button"
          title="Pin it: the picture stays on top in its own window"
          onClick={(e) => {
            e.stopPropagation();
            onPin();
          }}
          className="grid h-6 w-6 place-items-center rounded-md bg-black/70 text-white/85 hover:bg-black/90"
          data-testid="hub-shot-pin"
        >
          {icon("pin", "h-3.5 w-3.5")}
        </button>
        <button
          type="button"
          title="Show in folder"
          onClick={(e) => {
            e.stopPropagation();
            void lastshot.revealClip(shot.path);
          }}
          className="grid h-6 w-6 place-items-center rounded-md bg-black/70 text-white/85 hover:bg-black/90"
        >
          {icon("folder", "h-3.5 w-3.5")}
        </button>
        <button
          type="button"
          title="Delete (Recycle Bin): Undo stays on screen for a few seconds"
          onClick={(e) => {
            e.stopPropagation();
            onDelete?.();
          }}
          className="grid h-6 w-6 place-items-center rounded-md bg-black/70 text-white/85 hover:bg-[#b3261e]"
          data-testid="hub-shot-delete"
          hidden={!onDelete}
        >
          {icon("trash", "h-3.5 w-3.5")}
        </button>
      </div>
    </div>
  );
}

type RecentItem = { kind: "clip"; at: number; clip: ClipMetadata } | { kind: "shot"; at: number; shot: RecentShot };
type RecentFilter = "all" | "clips" | "shots";

const SettingsPanel = lazy(() => import("./SettingsPanel"));

type WidgetId = "capture" | "recent" | "quick" | "settings";
const WIDGETS_KEY = "lastshot.hub.widgets";
const POS_KEY = "lastshot.hub.pos.";
const PIN_KEY = "lastshot.hub.pinned";
/** The widgets pinned to the layer: they stay on the frozen screen after the hub closes (Game Bar's pin). */
export function pinnedWidgets(): WidgetId[] {
  try {
    const v = JSON.parse(localStorage.getItem(PIN_KEY) ?? "[]");
    return Array.isArray(v) ? (v.filter((x) => typeof x === "string") as WidgetId[]) : [];
  } catch {
    return [];
  }
}
/** Every saved widget layout (all widgets, all monitors), for "Reset layout". */
function clearLayouts() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(POS_KEY)) localStorage.removeItem(k);
  } catch {
    /* storage blocked */
  }
}
const MIN_W = 240;
/** The widget touched last is on top (Game Bar). */
let topWidget = 1;
const MIN_H = 120;

function readJson<T>(key: string, def: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? ({ ...def, ...JSON.parse(raw) } as T) : def;
  } catch {
    return def;
  }
}
function writeJson(key: string, v: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* storage blocked */
  }
}

/**
 * A widget: a dark card with a title bar. Drag the title to move it (it
 * stays there next time, relative to the screen); a double-click on the
 * title puts it back. Always whole on the screen.
 */
function Widget({
  id,
  title,
  work,
  def,
  width,
  maxHeight,
  hotkey,
  onHide,
  pinned,
  onPin,
  extra,
  children,
}: {
  id: WidgetId;
  title: string;
  work: Props["work"];
  /** Default place, relative to the screen. */
  def: { x: number; y: number };
  width: number;
  maxHeight?: number;
  hotkey?: string;
  onHide: () => void;
  pinned?: boolean;
  onPin?: () => void;
  extra?: React.ReactNode;
  children: React.ReactNode;
}) {
  // Remembered per monitor: the same widget sits differently on a laptop screen and a 4K one.
  const key = POS_KEY + id + "@" + monitorKey(work);
  const saved = useMemo(() => readJson<{ x?: number; y?: number; w?: number; h?: number; o?: number }>(key, {}), [key]);
  /** See-through, where it sits over what you are snipping (40-100 %). */
  const [opacity, setOpacityState] = useState<number>(typeof saved.o === "number" ? Math.max(0.4, Math.min(1, saved.o)) : 1);
  const [opOpen, setOpOpen] = useState(false);
  useEffect(() => {
    if (!opOpen) return;
    const close = () => setOpOpen(false);
    window.addEventListener("lastshot-hub-esc", close);
    // A press outside closes it; a second press on its button only closes (popupDismiss).
    const off = attachDismiss({ close, press: "pointerdown", inside: (t) => !!(t as Element | null)?.closest?.("[data-pop]"), onResize: false });
    return () => {
      window.removeEventListener("lastshot-hub-esc", close);
      off();
    };
  }, [opOpen]);
  useLayoutEffect(() => {
    if (opOpen) document.querySelectorAll<HTMLElement>("[data-pop]").forEach((el) => fitInWindow(el));
  }, [opOpen]);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(() =>
    typeof saved.x === "number" && typeof saved.y === "number" ? { x: saved.x, y: saved.y } : null,
  );
  /** The size the user gave it (null = the default width, as tall as its content). */
  const [size, setSize] = useState<{ w: number | null; h: number | null }>({ w: typeof saved.w === "number" ? saved.w : null, h: typeof saved.h === "number" ? saved.h : null });
  const [height, setHeight] = useState(200);
  const [z, setZ] = useState(0);
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setHeight(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const at = pos ?? def;
  const wNow = Math.max(MIN_W, Math.min(size.w ?? width, work.w - 8));
  const x = Math.max(0, Math.min(at.x, work.w - wNow));
  const y = Math.max(0, Math.min(at.y, work.h - Math.min(size.h ?? height, work.h)));
  const save = (p: { x: number; y: number }, s: { w: number | null; h: number | null }, o = opacity) =>
    writeJson(key, { x: p.x, y: p.y, ...(s.w ? { w: s.w } : {}), ...(s.h ? { h: s.h } : {}), ...(o < 1 ? { o } : {}) });
  const setOpacity = (v: number) => {
    const o = Math.max(0.4, Math.min(1, v));
    setOpacityState(o);
    save({ x, y }, size, o);
  };
  /** The other widgets' boxes, relative to the screen, for snapping. */
  const othersRects = () =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-kind="widget"]'))
      .filter((e) => e !== ref.current)
      .map((e) => {
        const r = e.getBoundingClientRect();
        return { x: r.left - work.x, y: r.top - work.y, w: r.width, h: r.height };
      });
  /** Sizes it from any edge or corner: Shift keeps its shape, Esc puts it back (like every window). */
  const startResize = (edge: string) => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    // Captured, so the click that ends the drag lands on this handle and never on the empty screen (which closes the hub).
    e.currentTarget.setPointerCapture(e.pointerId);
    const r0 = { x, y, w: wNow, h: ref.current?.offsetHeight ?? height };
    const x0 = e.clientX;
    const y0 = e.clientY;
    const p0 = pos;
    const s0 = size;
    let last = { pos: { x, y }, size: { w: wNow as number | null, h: r0.h as number | null } };
    const mv = (ev: PointerEvent) => {
      const dx = ev.clientX - x0;
      const dy = ev.clientY - y0;
      let { x: nx, y: ny, w: nw, h: nh } = r0;
      if (edge.includes("e")) nw = Math.max(MIN_W, Math.min(r0.w + dx, work.w - r0.x));
      if (edge.includes("w")) {
        nw = Math.max(MIN_W, Math.min(r0.w - dx, r0.x + r0.w));
        nx = r0.x + r0.w - nw;
      }
      if (edge.includes("s")) nh = Math.max(MIN_H, Math.min(r0.h + dy, work.h - r0.y));
      if (edge.includes("n")) {
        nh = Math.max(MIN_H, Math.min(r0.h - dy, r0.y + r0.h));
        ny = r0.y + r0.h - nh;
      }
      if (ev.shiftKey && edge.length === 2) {
        const f = Math.max(nw / r0.w, nh / r0.h);
        nw = Math.max(MIN_W, Math.min(r0.w * f, edge.includes("w") ? r0.x + r0.w : work.w - r0.x));
        nh = Math.max(MIN_H, Math.min(r0.h * (nw / r0.w), edge.includes("n") ? r0.y + r0.h : work.h - r0.y));
        if (edge.includes("w")) nx = r0.x + r0.w - nw;
        if (edge.includes("n")) ny = r0.y + r0.h - nh;
      }
      // Only what the user dragged is fixed: a width change leaves the height following the content, and the other way round.
      const touchW = edge.includes("e") || edge.includes("w");
      const touchH = edge.includes("n") || edge.includes("s");
      last = { pos: { x: nx, y: ny }, size: { w: touchW ? Math.round(nw) : s0.w, h: touchH ? Math.round(nh) : s0.h } };
      setPos(last.pos);
      setSize(last.size);
    };
    const end = (commit: boolean) => {
      window.removeEventListener("pointermove", mv, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("keydown", key, true);
      if (commit) save(last.pos, last.size);
      else {
        setPos(p0);
        setSize(s0);
      }
    };
    const up = () => end(true);
    const cancel = () => end(false);
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      end(false);
    };
    // Capture phase: the hub's root stops pointer events from bubbling to the window.
    window.addEventListener("pointermove", mv, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("keydown", key, true);
  };
  return (
    <div
      ref={ref}
      className="pointer-events-auto absolute flex flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#17191f]/[0.97] text-[12px] text-white shadow-[0_18px_60px_rgba(0,0,0,0.55)] outline-none focus-visible:ring-2 focus-visible:ring-[#8da0ff]"
      style={{ opacity, zIndex: z || undefined, left: work.x + x, top: work.y + y, width: wNow, ...(size.h ? { height: Math.min(size.h, work.h - y - 56), maxHeight: work.h - y - 56 } : { maxHeight: maxHeight ?? work.h - y - 56 }) }}
      onPointerDownCapture={() => setZ(++topWidget)}
      onPointerDown={(e) => e.stopPropagation()}
      tabIndex={0}
      role="group"
      aria-label={title + " panel"}
      onKeyDown={(e) => {
        // Keyboard: arrows move it (Shift: 1 px), Ctrl+arrows size it, Delete hides it. Only when the widget itself has focus.
        if (e.target !== e.currentTarget) return;
        const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key as string];
        if (e.key === "Delete") return void (e.preventDefault(), onHide());
        if (!d) return;
        e.preventDefault();
        e.stopPropagation();
        const step = e.shiftKey ? 1 : 10;
        if (e.ctrlKey) {
          const s = { w: Math.max(MIN_W, Math.min(work.w - x, wNow + d[0] * step)), h: Math.max(MIN_H, Math.min(work.h - y, (size.h ?? height) + d[1] * step)) };
          setSize(s);
          save({ x, y }, s);
        } else {
          const p = { x: Math.max(0, Math.min(work.w - wNow, x + d[0] * step)), y: Math.max(0, y + d[1] * step) };
          setPos(p);
          save(p, size);
        }
      }}
      data-testid={`hub-widget-${id}`}
      data-kind="widget"
      data-widget-id={id}
    >
      <div
        className="flex h-9 shrink-0 cursor-grab touch-none select-none items-center gap-2 border-b border-white/[0.07] pl-3 pr-1.5 active:cursor-grabbing"
        title="Drag to move · double-click to put it back"
        onPointerDown={(e) => {
          if (e.button !== 0 || (e.target as HTMLElement).closest("button,input,select")) return;
          // Window listeners in the capture phase (the hub's root stops pointer events, and a focus change would drop an element capture).
          e.preventDefault();
          const x0 = e.clientX;
          const y0 = e.clientY;
          const start = { x, y };
          const p0 = pos;
          let cur = start;
          const mv = (ev: PointerEvent) => {
            cur = { x: start.x + ev.clientX - x0, y: start.y + ev.clientY - y0 };
            setPos(cur);
          };
          const end = (commit: boolean) => {
            window.removeEventListener("pointermove", mv, true);
            window.removeEventListener("pointerup", up, true);
            window.removeEventListener("pointercancel", cancel, true);
            window.removeEventListener("keydown", key, true);
            if (!commit) return void setPos(p0);
            // Magnetism to the screen's edges and to the other widgets (Game Bar, Windows snap).
            const cx = Math.max(0, Math.min(work.w - wNow, cur.x));
            const cy = Math.max(0, cur.y);
            const s = snapWidget({ x: cx, y: cy, w: wNow, h: ref.current?.offsetHeight ?? height }, othersRects(), work);
            const sx = Math.max(0, Math.min(work.w - wNow, s.x));
            const sy = Math.max(0, s.y);
            setPos({ x: sx, y: sy });
            save({ x: sx, y: sy }, size);
          };
          const up = () => end(true);
          const cancel = () => end(false);
          const key = (ev: KeyboardEvent) => {
            if (ev.key !== "Escape") return;
            ev.preventDefault();
            ev.stopImmediatePropagation();
            end(false);
          };
          window.addEventListener("pointermove", mv, true);
          window.addEventListener("pointerup", up, true);
          window.addEventListener("pointercancel", cancel, true);
          window.addEventListener("keydown", key, true);
        }}
        onDoubleClick={() => {
          setPos(null);
          setSize({ w: null, h: null });
          setOpacityState(1);
          try {
            localStorage.removeItem(key);
          } catch {
            /* storage blocked */
          }
        }}
      >
        <span className="text-[11px] font-semibold uppercase tracking-wide text-white/55">{title}</span>
        {extra}
        <span className="flex-1" />
        {onPin && (
          <button
            type="button"
            title={pinned ? "Unpin: it goes when the hub closes" : "Pin: it stays on the screen while you take a screenshot, after the hub closes"}
            aria-pressed={!!pinned}
            onClick={onPin}
            className={cn("grid h-6 w-6 place-items-center rounded-md hover:bg-white/10", pinned ? "bg-white/15 text-[#9fb0ff]" : "text-white/45 hover:text-white")}
            data-testid={`hub-widget-${id}-pin`}
          >
            <svg viewBox="0 0 16 16" className="h-3 w-3 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M6 2h4l-.5 4 2.5 2.5H4L6.5 6zM8 8.5V14" />
            </svg>
          </button>
        )}
        <div className="relative">
          <button
            type="button"
            title="See-through: how much of the screen shows behind it"
            onClick={() => setOpOpen((v) => !v)}
            className={cn("grid h-6 w-6 place-items-center rounded-md hover:bg-white/10", opOpen || opacity < 1 ? "text-[#9fb0ff]" : "text-white/45 hover:text-white")}
            data-testid={`hub-widget-${id}-opacity`}
          >
            <svg viewBox="0 0 16 16" className="h-3 w-3 stroke-current" strokeWidth="1.5">
              <circle cx="8" cy="8" r="5.5" fill="none" />
              <path d="M8 2.5a5.5 5.5 0 0 1 0 11z" className="fill-current" />
            </svg>
          </button>
          {opOpen && (
            <div data-pop="" role="group" aria-label="Opacity" data-esc-layer="" data-note-side="below" onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setOpOpen(false))} className="absolute right-0 top-full z-20 mt-1 flex w-[190px] items-center gap-2 rounded-lg border border-white/10 bg-[#1c1e25] p-2 pb-7 shadow-2xl">
              <Slider
                onDark
                min={40}
                max={100}
                step={1}
                unit="%"
                value={Math.round(opacity * 100)}
                defaultValue={100}
                wheelOver
                onChange={(n) => setOpacity(n / 100)}
                aria-label="Opacity"
                id="hub-opacity"
                testid={`hub-widget-${id}-opacity-slider`}
                className="min-w-0 flex-1"
              />
            </div>
          )}
        </div>
        <button
          type="button"
          title={`Hide this panel (${hotkey ? hotkey + " or " : ""}Delete)`}
          onClick={onHide}
          className="grid h-6 w-6 place-items-center rounded-md text-white/45 hover:bg-white/10 hover:text-white"
          data-testid={`hub-widget-${id}-hide`}
        >
          <svg viewBox="0 0 16 16" className="h-3 w-3 fill-none stroke-current" strokeWidth="1.8" strokeLinecap="round">
            <path d="M3.5 8h9" />
          </svg>
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">{children}</div>
      {/* Resize: every edge and corner (Game Bar, any window). */}
      {(["n", "s", "e", "w", "ne", "nw", "se", "sw"] as const).map((g) => {
        const corner = g.length === 2;
        const cur = g === "n" || g === "s" ? "ns-resize" : g === "e" || g === "w" ? "ew-resize" : g === "ne" || g === "sw" ? "nesw-resize" : "nwse-resize";
        return (
          <div
            key={g}
            className="absolute z-10 touch-none"
            style={{
              cursor: cur,
              ...(corner ? { width: 14, height: 14 } : g === "n" || g === "s" ? { left: 14, right: 14, height: 6 } : { top: 14, bottom: 14, width: 6 }),
              ...(g.includes("n") ? { top: 0 } : g.includes("s") ? { bottom: 0 } : {}),
              ...(g.includes("w") ? { left: 0 } : g.includes("e") ? { right: 0 } : {}),
            }}
            onPointerDown={startResize(g)}
            data-testid={`hub-widget-${id}-size-${g}`}
          />
        );
      })}
      {/* A visible grip in the corner, so the size handle can be found. */}
      <svg viewBox="0 0 10 10" className="pointer-events-none absolute bottom-1 right-1 h-2.5 w-2.5 stroke-white/30" strokeWidth="1.2" strokeLinecap="round">
        <path d="M9 3 3 9M9 6.5 6.5 9" />
      </svg>
    </div>
  );
}

/**
 * What the hub showed last time. The layer's page stays loaded between opens
 * (its window is hidden, not closed), so the next open paints this at once
 * and refreshes it a moment later.
 */
const hubCache: { settings: AppSettings | null; stats: EngineStats | null; shots: RecentShot[] } = {
  settings: null,
  stats: null,
  shots: [],
};

/** The full Settings, floating in the layer (not in the main window). */
function SettingsWidget({ history, settings, stats, onPatch, focus, failed, onRetry }: { history: LocalSettingsHistory; settings: AppSettings; stats: EngineStats | null; onPatch: (p: Partial<AppSettings>) => Promise<void>; focus: string | null; failed?: boolean; onRetry?: () => void }) {
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const root = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    void lastshot.getMonitors().then(setMonitors, () => undefined);
  }, []);
  useEffect(() => {
    if (!focus) return;
    const t = window.setTimeout(() => root.current?.querySelector(`#settings-${focus}`)?.scrollIntoView({ block: "start" }), 150);
    return () => window.clearTimeout(t);
  }, [focus]);
  const pick = async (title: string, start?: string): Promise<string | null> => {
    try {
      // The window's own dialog API when it has one (the viewer does the same; the driver's stub answers it), else the plugin.
      const own = (window.__TAURI__ as unknown as { dialog?: { open: (o: object) => Promise<string | string[] | null> } } | undefined)?.dialog?.open;
      const opts = { directory: true, multiple: false, title, defaultPath: start || undefined };
      const dir = own ? await own(opts) : await (await import("@tauri-apps/plugin-dialog")).open(opts);
      return typeof dir === "string" && dir ? dir : null;
    } catch (e) {
      setMsg(errSentence(e));
      return null;
    }
  };
  if (!stats) return <LoadState className="text-white/60" failed={failed ? "Could not load the settings." : undefined} onRetry={onRetry} />;
  return (
    <div ref={root} className="text-ink" data-testid="hub-settings">
      {msg && (
        <div role="status" className="mb-2 flex items-start gap-1 rounded-md bg-amber-500/15 py-1 pl-2 pr-1 text-amber-200">
          <span className="min-w-0 flex-1">{msg}</span>
          <CloseX onClick={() => setMsg(null)} className="h-5 w-5 text-amber-200" />
        </div>
      )}
      <Suspense fallback={<LoadState className="text-white/60" />}>
        <SettingsPanel
          settings={settings}
          stats={stats}
          monitors={monitors}
          version=""
          native
          localHistory={history}
          onChange={(p) => void onPatch(p)}
          onApply={async (p) => {
            await onPatch(p);
            return true;
          }}
          onRestartEngine={() => setMsg("Restart instant replay from Lastshot's window (Settings › Instant replay).")}
          onOpenFolder={() => void lastshot.openOutputFolder()}
          onChooseFolder={() =>
            void pick("Choose where Lastshot saves clips", settings.outputDir).then((d) => {
              if (d) void onPatch({ outputDir: d });
            })
          }
          onAddLibraryFolder={() =>
            void pick("Add this folder to Clips", settings.outputDir).then((d) => {
              if (d) void onPatch({ libraryFolders: [...(settings.libraryFolders ?? []), d] });
            })
          }
          onPickFolder={pick}
          onOpenPath={(p) => void lastshot.openFolder(p)}
          onCheckForUpdates={() => setMsg("Check for updates from Lastshot's window (Settings › About).")}
          onOpenScreenshots={() => void lastshot.openScreenshotsFolder()}
          page={focus ?? null}
        />
      </Suspense>
    </div>
  );
}

export default function SnipHub({ note: firstNote, work, keys, onAction, onBack, onClose, onKeys, pinnedOnly = false, live }: Props) {
  // Over a game (the live hub) the layer's own keys do nothing: it has no
  // focus. On the desktop the live hub has it, and its keys work.
  const noFocus = !!live && !live.focus;
  const hk = (label: string) => (noFocus ? "" : hubKey(label));
  const [pinned, setPinnedState] = useState<WidgetId[]>(pinnedWidgets);
  const togglePin = (id: WidgetId) =>
    setPinnedState((p) => {
      const next = p.includes(id) ? p.filter((x) => x !== id) : [...p, id];
      writeJson(PIN_KEY, next);
      try {
        localStorage.setItem(PIN_KEY, JSON.stringify(next));
      } catch {
        /* storage blocked */
      }
      return next;
    });
  // Settings is nearly as wide as a small window: it cannot sit beside the other panels, so while it is open (and no room beside them) the unpinned ones rest hidden, not drawn through it; they come back when it closes.
  // Settings is wide: it sits beside Capture when there is room (Capture stays), else the panels it would cover rest hidden until it closes.
  const roomBesideCapture = work.w >= Math.min(820, work.w - 32) + 300 + 48;
  const showW = (id: WidgetId) => (pinnedOnly ? pinned.includes(id) : id !== "settings" && open.settings && !pinned.includes(id) && (id !== "capture" || !roomBesideCapture) ? false : true);
  // What the last open showed, at once; fresh copies follow (hubCache).
  const [settings, setSettings] = useState<AppSettings | null>(hubCache.settings);
  const [stats, setStats] = useState<EngineStats | null>(hubCache.stats);
  // A first read that failed: said on screen with Try again, never an endless Loading.
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadTry, setLoadTry] = useState(0);
  // The clips are this page's live library: it keeps listening while the
  // hub is hidden, so every open shows what is there now (also a clip saved
  // a second ago, or one renamed or deleted since).
  const lib = useLibrary();
  const clips = lib.status === "ready" || lib.status === "error" ? lib.clips : null;
  const [shots, setShots] = useState<RecentShot[]>(hubCache.shots);
  // Screenshots that just arrived (a short highlight, like new clips).
  const [freshShots, setFreshShots] = useState<ReadonlySet<string>>(new Set());
  const [filter, setFilter] = useState<RecentFilter>("all");
  const [query, setQuery] = useState("");
  const [note, setNote] = useState<string | null>(null);
  // The keys hint at the bottom can be closed for good (this PC); notes close on their own x.
  const [keysOff, setKeysOff] = useState(() => {
    try {
      return localStorage.getItem("lastshot.hub.keyhint") === "0";
    } catch {
      return false;
    }
  });
  /** Bumped by "Reset layout": every widget remounts at its default place and size. */
  const [layoutVer, setLayoutVer] = useState(0);
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState<Record<WidgetId, boolean>>(() => ({
    ...readJson(WIDGETS_KEY, { capture: true, recent: true, quick: true, settings: false }),
    settings: false,
  }));
  const [settingsFocus, setSettingsFocus] = useState<string | null>(null);
  const noteTimer = useRef<number | null>(null);
  const say = useCallback((text: string) => {
    setNote(text);
    if (noteTimer.current) window.clearTimeout(noteTimer.current);
    noteTimer.current = window.setTimeout(() => setNote(null), 4000);
  }, []);
  useEffect(() => {
    if (firstNote) say(firstNote);
  }, [firstNote, say]);
  // Settings Undo / Redo say what they took back ("Undone: Light recording for games off"): the hub has no History panel to show it.
  useEffect(() => onHistoryNotice((m) => say(m)), [say]);
  const toggle = (id: WidgetId, on?: boolean) =>
    setOpen((o) => {
      const next = { ...o, [id]: on ?? !o[id] };
      writeJson(WIDGETS_KEY, { capture: next.capture, recent: next.recent, quick: next.quick });
      return next;
    });

  useEffect(() => {
    let alive = true;
    const keep = <K extends keyof typeof hubCache>(k: K, set: (v: (typeof hubCache)[K]) => void) => (v: (typeof hubCache)[K]) => {
      hubCache[k] = v;
      if (alive) set(v);
    };
    // The layer shows first (it is painted from what the last open had);
    // the fresh lists come right after, so the folder scans never hold it.
    const t = window.setTimeout(() => {
      const bad = () => {
        // Only a first read matters: what the last open showed stays on screen.
        if (alive) setLoadFailed(true);
      };
      if (alive) setLoadFailed(false);
      void lastshot.getSettings().then(keep("settings", setSettings)).catch(bad);
      void lastshot.getStats().then(keep("stats", setStats)).catch(bad);
      void lastshot.recentShots(12).then(keep("shots", setShots)).catch(bad);
    }, hubCache.settings && loadTry === 0 ? 120 : 0);
    const off = lastshot.onSettings(keep("settings", setSettings));
    // The replay state follows the engine (a switch turned here or in Lastshot's window shows at once).
    const offStats = lastshot.onBufferState(keep("stats", setStats));
    return () => {
      alive = false;
      window.clearTimeout(t);
      void off.then((f) => f());
      void offStats.then((f) => f());
    };
  }, [loadTry]);

  // A screenshot made, renamed or deleted (here or in File Explorer): the
  // list is read again, and the new ones glow for a moment.
  const shotsTimer = useRef<number | null>(null);
  const freshTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (shotsTimer.current) window.clearTimeout(shotsTimer.current);
      if (freshTimer.current) window.clearTimeout(freshTimer.current);
    },
    [],
  );
  const shotsWait = useRef<(() => void) | null>(null);
  useEffect(() => () => shotsWait.current?.(), []);
  useLibraryDelta((d) => {
    if (!d.shots) return;
    if (shotsTimer.current) window.clearTimeout(shotsTimer.current);
    shotsTimer.current = window.setTimeout(() => {
      shotsTimer.current = null;
      // Read when the hub is on screen (a snip mid-match waits for the next open).
      shotsWait.current?.();
      shotsWait.current = whenVisible(readShots);
    }, 200);
  });
  const readShots = () => {
    shotsWait.current = null;
    void lastshot
      .recentShots(12)
      .then((next) => {
        const had = new Set(hubCache.shots.map((x) => keyOf(x.path)));
        hubCache.shots = next;
        setShots(next);
        const added = next.filter((x) => !had.has(keyOf(x.path))).map((x) => keyOf(x.path));
        if (!added.length) return;
        setFreshShots(new Set(added));
        if (freshTimer.current) window.clearTimeout(freshTimer.current);
        freshTimer.current = window.setTimeout(() => setFreshShots(new Set()), FRESH_MS);
      })
      .catch(() => undefined);
  };
  const readShotsRef = useRef(readShots);
  readShotsRef.current = readShots;

  // The one replay status: Save only when it writes a clip (also while it recovers).
  // Over a game it is the same one, read live (the snapshot the layer opened with only stands until the first read).
  const replayOn = stats ? replayStatus(stats).can_save : (live?.replayOn ?? false);
  const replaySwitch = stats ? replayStatus(stats).switch_on : replayOn;
  const [turning, setTurning] = useState(false);
  /** Turns instant replay on or off from the hub (the same two calls as the Home switch). */
  const setReplay = (on: boolean) => {
    if (turning || !settings) return;
    setTurning(true);
    void (on ? lastshot.startBuffer(settings.bufferSeconds, settings.targetFps) : lastshot.stopBuffer())
      .then((st) => {
        hubCache.stats = st;
        setStats(st);
        say(on ? `Instant replay on: it keeps the last ${lengthText(settings.bufferSeconds)}` : "Instant replay off: nothing is kept now");
      })
      .catch((e) => say(errSentence(e)))
      .finally(() => setTurning(false));
  };
  /** What the layer shows of the replay: one truth for the pill, the Save tile and the clip block. */
  const liveShown: LiveHub | null = live
    ? { ...live, replayOn, kept: stats ? Math.min(stats.buffer_seconds || live.buffer, replayStatus(stats).held_seconds) : live.kept, buffer: stats?.buffer_seconds || live.buffer }
    : null;
  // What the replay really does now (paused for the game, shorter, lowered), in the same words as the window's pill.
  const brief = replayBrief(stats, settings);
  // Clips and screenshots together, newest first (what you just made is first).
  const { shown, found } = useMemo(() => {
    const q = query.trim();
    const pq = parseQuery(query);
    const items: RecentItem[] = [
      ...(filter === "shots"
        ? []
        : (clips ?? [])
            .filter((c) => !q || matchClip(pq, c))
            .map((c) => ({ kind: "clip" as const, at: c.created_unix_ms, clip: c }))),
      ...(filter === "clips" ? [] : shots.filter((x) => !q || entryMatches(pq, x.file_name, false, { path: x.path, size: x.size_bytes, modified: x.modified_ms, created: x.modified_ms })).map((x) => ({ kind: "shot" as const, at: x.modified_ms, shot: x }))),
    ];
    items.sort((x, y) => y.at - x.at);
    return { shown: items.slice(0, 9), found: items.length };
  }, [clips, shots, query, filter]);

  /** The hub's page buttons open pages by their lastshot:// address: a bare "home" is a folder path named home (Files showed an empty folder). */
  const PAGE_OF = { home: "lastshot://home", clips: "lastshot://clips", editor: "lastshot://editor" } as const;
  /** Opens a page in Lastshot's window (a clip, a picture, Clips) and closes the layer. */
  const go = (address: string) => {
    void (address === "lastshot://home" ? openHome() : openPage(address));
    onClose();
  };
  /** The hub's search in Lastshot's window: a new Files tab on All clips with the same words (the hub shows the newest 9). */
  const searchInApp = (text: string) => {
    setPendingSearch(text.trim(), "library", { kind: "all" });
    go(`lastshot://clips/find/${Date.now()}`);
  };
  // Right-click on a clip tile: the registry's hub menu (quick verbs only: nothing that types or deletes).
  const clipMenu = useClipMenu({
    surface: "hub",
    say: (_tone, title, body) => say(body ? `${title}: ${body}` : title),
    own: (clip) => ({
      open: () => go(clip.path),
      "open-editor": () => {
        postToEditor([clip.path], { mode: "open" });
        go("lastshot://editor");
      },
      pin: () => void popOutClip(clip).then(onClose).catch((e) => say(errSentence(e))),
      // The hub has no share hub: the caption is built here from the clip's own facts.
      "copy-caption": () => {
        const text = captionText(loadCaptionTemplate(), { title: clip.title || clip.file_name, game: clip.game, createdMs: clip.created_unix_ms, seconds: clip.duration_seconds });
        void navigator.clipboard?.writeText(text).then(() => say(`Caption copied: ${text}`), () => say("Could not copy the caption"));
      },
    }),
  });
  // Delete from a card: the Recycle Bin, then a strip with Undo for a few seconds (the hub never asks "for good": no bin, no delete).
  const [undo, setUndo] = useState<Deleted[]>([]);
  const undoRef = useRef(undo);
  undoRef.current = undo;
  const undoTimer = useRef<number | null>(null);
  useEffect(() => () => void (undoTimer.current && window.clearTimeout(undoTimer.current)), []);
  const deleteItem = async (path: string, name: string) => {
    try {
      const r = await recycleSafely([path], async () => false);
      if (!r.recycled.length) return say("Not deleted: that drive has no Recycle Bin, so Lastshot leaves it alone.");
      // One history step in the hub's scope (fs.bin): Ctrl+Z (keyFocus) and the strip's Undo are the same step (card T29).
      hubScope().recordCmd(`Delete “${name}”`, { kind: "fs.bin", data: { paths: r.recycled, deleted: true, name } }, { noGroup: true });
      readShots();
    } catch (e) {
      say(errSentence(e));
    }
  };
  const undoDelete = async () => {
    // The same step as Ctrl+Z; the strip follows the scope (below), so both ways end alike.
    const r = await stepHere("undo", null);
    if (r.moved > 0) readShots();
  };
  // Ctrl+Z is keyFocus's: it steps the hub's scope (the delete). What the step says shows in the hub's own note, as the main window shows it as a toast.
  useEffect(() => {
    setFocusScope(HUB_SCOPE);
    // The strip follows the history: a step undone (Ctrl+Z, the strip's Undo, the History panel) takes its name off; the rest stays for the timer.
    const sc = hubScope();
    let at = sc.tree.cur;
    const off = sc.subscribe(() => {
      const now = sc.tree.cur;
      // A step done or redone puts its name on the strip (the scope is the one source: a delete, then Ctrl+Y after an undo).
      const d = now.cmd?.kind === "fs.bin" ? (now.cmd.data as { paths: string[]; name?: string }) : null;
      if (now !== at && now.parent === at.id && d) {
        setUndo((st) => pushDeleted(st, { paths: d.paths, name: d.name ?? "item" }));
        if (undoTimer.current) window.clearTimeout(undoTimer.current);
        undoTimer.current = window.setTimeout(() => setUndo([]), UNDO_MS);
        readShotsRef.current();
      } else if (now !== at && at.parent === now.id) {
        const { rest } = popDeleted(undoRef.current);
        setUndo(rest);
        if (undoTimer.current) window.clearTimeout(undoTimer.current);
        if (rest.length) undoTimer.current = window.setTimeout(() => setUndo([]), UNDO_MS);
        readShotsRef.current();
      }
      at = now;
    });
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ title?: string; body?: string }>).detail;
      if (d?.title) say(d.body ? `${d.title}. ${d.body}` : d.title);
    };
    window.addEventListener(TOAST_EVENT, on);
    return () => {
      window.removeEventListener(TOAST_EVENT, on);
      off();
      releaseScope(HUB_SCOPE);
    };
  }, [say]);
  const openSettings = (section: string | null) => {
    setSettingsFocus(section);
    toggle("settings", true);
  };
  const saveReplay = () => {
    if (saving || !replayOn) return;
    setSaving(true);
    void lastshot
      .saveInstantReplay(undefined, "hub")
      .then((clip) => {
        // The list gets it from the live library (the save sends a delta).
        say(`Saved the last ${clockOf(clip.duration_seconds)} to Clips`);
      })
      .catch((e) => say(errSentence(e)))
      .finally(() => setSaving(false));
  };
  const onlyBar = () => {
    void lastshot.showBar();
    void window.__TAURI__?.core.invoke("hide_main_window").catch(() => undefined);
    onClose();
  };
  // The hub window has no app history (it lives in the main window): its changes keep their old values for a minute.
  const settingsNow = useRef(settings);
  settingsNow.current = settings;
  const writeSettings = async (p: Partial<AppSettings>) => {
    try {
      setSettings(await lastshot.updateSettings(p));
    } catch (e) {
      say(errSentence(e));
    }
  };

  const { history: settingsHistory, record: recordSettingsStep } = useHubSettingsUndo(writeSettings as (p: Record<string, unknown>) => Promise<void>);
  const patch = async (p: Partial<AppSettings>) => {
    if (settingsNow.current) recordSettingsStep(settingsNow.current as unknown as Record<string, unknown>, p as Record<string, unknown>);
    await writeSettings(p);
  };

  const pinClipboard = () =>
    void frames
      .fromClipboard()
      .then(onClose)
      .catch(() => say("No picture on the clipboard: copy one first (a screenshot, or a picture from any app)."));
  const tiles: { id: TileId; label: string; sub: string; key: string; global?: string; run: () => void; off?: boolean; why?: string | null }[] = [
    { id: "snip", label: HUB_LABEL.snip, sub: "Drag an area or click a window", key: hk(HUB_LABEL.snip), global: keys.snip, run: () => onAction("snip") },
    { id: "last", label: "Last area", sub: "The area you picked last, to adjust", key: hk(HUB_LABEL.last), global: keys.last, run: () => onAction("last") },
    { id: "rec-area", label: HUB_LABEL.recArea, sub: "Drag a box or click a window", key: hk(HUB_LABEL.recArea), global: keys["rec-area"], run: () => onAction("rec-area") },
    { id: "rec-screen", label: HUB_LABEL.recScreen, sub: "Starts at once", key: hk(HUB_LABEL.recScreen), global: keys["rec-screen"], run: () => onAction("rec-screen") },
    {
      id: "replay",
      label: saving ? "Saving…" : "Save replay",
      sub: replayOn ? `The last ${lengthText(settings?.bufferSeconds ?? stats?.buffer_seconds ?? 60)}` : replaySwitch ? "Instant replay is starting" : "Instant replay is off: click to turn it on",
      key: hk(HUB_LABEL.replay),
      global: settings?.hotkeySave,
      run: replayOn ? saveReplay : () => !replaySwitch && setReplay(true),
      off: !replayOn && replaySwitch,
    },
    { id: "draw", label: HUB_LABEL.draw, sub: "Pen, arrows, boxes, text", key: hk(HUB_LABEL.draw), global: keys.draw, run: () => onAction("draw") },
    { id: "text", label: HUB_LABEL.text, sub: "From anything on screen", key: hk(HUB_LABEL.text), global: keys.text, run: () => onAction("text") },
    { id: "colour", label: HUB_LABEL.colour, sub: "Click anywhere", key: hk(HUB_LABEL.colour), global: keys.colour, run: () => onAction("colour") },
    { id: "free", label: HUB_LABEL.free, sub: "Draw round what you want", key: hk(HUB_LABEL.free), run: () => onAction("free") },
    { id: "live" as const, label: HUB_LABEL.live, sub: "A part of the screen, live, in a frame", key: hk(HUB_LABEL.live), global: keys.live, run: () => onAction("live") },
    { id: "pin", label: HUB_LABEL.pin, sub: "The copied picture stays on top", key: hk(HUB_LABEL.pin), run: pinClipboard },
  ];
  if (live) {
    const at = tiles.findIndex((t) => t.id === "snip");
    tiles.splice(at, 1, {
      id: "screen",
      label: "Screenshot",
      sub: "The whole screen, at once",
      key: live.shotKey ? `${live.mods}+${live.shotKey}` : "",
      run: live.shot,
    }, { id: "snip", label: ACTIONS.area.label, sub: "Drag an area or click a window", key: hk(HUB_LABEL.snip), run: () => onAction("snip") });
    // The clip block has the replay; drawing needs the live desktop.
    for (let i = tiles.length - 1; i >= 0; i--) if (tiles[i].id === "replay" || (noFocus && tiles[i].id === "draw")) tiles.splice(i, 1);
    if (live.toolsOff) for (const t of tiles) if (t.id === "snip" || t.id === "last" || t.id === "rec-area" || t.id === "text" || t.id === "colour" || t.id === "free" || t.id === "live") t.why = live.toolsOff;
  }
  const tileRun = (id: TileId) => () => {
    const t = tiles.find((x) => x.id === id);
    if (!t) return;
    if (t.why) say(t.why);
    else if (t.off) say("Instant replay is off: turn it on in Quick settings first.");
    else t.run();
  };
  const widgetIds: WidgetId[] = ["capture", "recent", "quick", "settings"];
  const hubList = toRegistry(
    hubKeymap({
      snip: tileRun("snip"),
      last: tileRun("last"),
      recArea: tileRun("rec-area"),
      recScreen: tileRun("rec-screen"),
      replay: tileRun("replay"),
      draw: tileRun("draw"),
      text: tileRun("text"),
      colour: tileRun("colour"),
      free: tileRun("free"),
      pin: tileRun("pin"),
      live: tileRun("live"),
      onlyBar,
      widget: (n) => toggle(widgetIds[n - 1]),
      go,
      resetLayout: () => (clearLayouts(), setLayoutVer((v) => v + 1)),
    }),
  );
  // The registry runs them (single keys at this top layer, never while
  // typing in a field), and F1 / ? and Settings › Shortcuts show and rebind them.
  useShortcuts("hub", hubList, !pinnedOnly);
  // F6 / Shift+F6 walk the widgets (the Windows way between panes); each has a visible focus ring.
  useEffect(() => {
    if (pinnedOnly) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "F6") return;
      const ws = Array.from(document.querySelectorAll<HTMLElement>('[data-kind="widget"]'));
      if (!ws.length) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const i = ws.findIndex((w) => w === document.activeElement || w.contains(document.activeElement));
      ws[(i + (e.shiftKey ? -1 : 1) + ws.length) % ws.length].focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [pinnedOnly]);

  // A bare one-letter key works only while the hub has the keys: it reads "T (in the hub)", and it is never "from anywhere"
  // (the screenshot overlay's own tool keys are not Windows-wide keys). Any longer name (Alt+C, F8) is a real global key.
  const tip = (label: string, key: string, global?: string) => {
    const realGlobal = global && !/^[A-Za-z0-9]$/.test(global) ? global : undefined;
    const shown = key && /^[A-Za-z0-9]$/.test(key) ? `${key} (in the hub)` : key;
    return `${label}${shown ? `\nKey: ${shown}` : ""}${realGlobal ? `${shown ? " · " : "\n"}from anywhere: ${realGlobal}` : ""}`;
  };
  const barRef = useRef<HTMLDivElement | null>(null);
  const [barBottom, setBarBottom] = useState(work.w < 1000 ? 98 : 58);
  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const measure = () => setBarBottom(Math.round(el.getBoundingClientRect().bottom - work.y));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [work.y, work.w, pinnedOnly]);
  const gap = 16;
  const capW = Math.min(300, work.w - 2 * gap);
  // Three columns need about 974 px; narrower (a small window, 150 % scaling) Recent takes the column beside Capture and Quick settings sits under it, and the top bar wraps: panels never overlap (card T30).
  const narrow = work.w < 974;
  const recentW = narrow ? Math.max(MIN_W, work.w - capW - 3 * gap) : Math.max(280, Math.min(640, work.w - capW - Math.min(330, work.w - 2 * gap) - 4 * gap));
  const quickW = narrow ? recentW : Math.min(330, work.w - 2 * gap);
  // The panels start under the top bar as it is (one row, or two when the window is small): measured, never guessed.
  const top = pinnedOnly ? 64 : Math.max(64, barBottom + 6);
  const recentH = narrow ? Math.max(140, Math.min(300, work.h - top - 200 - 2 * gap - 56)) : Math.min(520, work.h - top - 104); // 104: the widget keeps 56 px above the bottom bar (trial playlist)
  const toggles: [WidgetId, string, string][] = [
    ["capture", "Capture", hk(HUB_LABEL.panels[0])],
    ["recent", "Recent", hk(HUB_LABEL.panels[1])],
    ["quick", "Quick settings", hk(HUB_LABEL.panels[2])],
    ["settings", "Settings", hk(HUB_LABEL.panels[3])],
  ];
  const settingsW = Math.min(820, work.w - 2 * gap);

  return (
    <div
      className={pinnedOnly ? "pointer-events-none absolute inset-0 z-[40]" : cn("absolute inset-0 z-[60]", live ? "bg-black/25" : "bg-black/50")}
      onPointerDown={(e) => {
        e.stopPropagation();
        if (e.target !== e.currentTarget || pinnedOnly) return;
        // A click on the empty screen hides the widgets: snip. On the live
        // desktop it closes the hub (the screen is the user's again); over a
        // game it never comes here (it goes to the game).
        if (!live) onBack();
        else if (live.focus) onClose();
      }}
      onPointerMove={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      data-testid="snip-hub"
    >
      {clipMenu.node}
      {/* The layer's top bar: status, widget switches, the ways into the app, close. */}
      {!pinnedOnly && (
      <div
        ref={barRef}
        className="absolute flex -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-2xl border border-white/10 bg-[#17191f]/[0.97] p-1.5 text-[12px] text-white shadow-[0_18px_60px_rgba(0,0,0,0.55)]"
        style={{ left: work.x + work.w / 2, top: work.y + 12, width: "max-content", maxWidth: work.w - 24 }}
        onPointerDown={(e) => e.stopPropagation()}
        data-testid="hub-topbar"
      >
        <span
          className="flex items-center gap-1.5 px-2 font-semibold tracking-tight"
          title={stats ? brief.title : undefined}
        >
          <span className={cn("h-2 w-2 shrink-0 rounded-full", brief.tone === "on" ? "bg-emerald-400" : brief.tone === "warn" ? "bg-amber-400" : "bg-white/25")} />
          Lastshot
          {stats && <span className={cn("hidden text-[11px] font-normal xl:inline", brief.tone === "warn" ? "text-amber-300/90" : "text-white/50")}>{!replayOn && replaySwitch ? "Starting" : brief.word}</span>}
        </span>
        <div className="mx-0.5 h-6 w-px bg-white/15" />
        {toggles.map(([id, label, k]) => (
          <button
            key={id}
            type="button"
            aria-pressed={open[id]}
            title={`${open[id] ? "Hide" : "Show"} ${label}${k ? ` · key ${k}` : ""}`}
            onClick={() => toggle(id)}
            className={cn("flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 min-[1000px]:px-2.5", open[id] ? "bg-white/15 text-white" : "text-white/60 hover:bg-white/10 hover:text-white")}
            data-testid={`hub-toggle-${id}`}
          >
            {icon(id === "capture" ? "snip" : id === "recent" ? "clips" : "settings")}
            {label}
          </button>
        ))}
        <div className="mx-0.5 h-6 w-px bg-white/15" />
        {(
          [
            ["home", "Home"],
            ["clips", "Clips"],
            ["editor", "Editor"],
          ] as const
        ).map(([tab, label]) => (
          <button key={tab} type="button" title={`${live ? `${label}: opens in Lastshot's window (you leave the game)` : `${label}: opens in Lastshot's window`}${hk(HUB_LABEL[tab]) ? ` (${hk(HUB_LABEL[tab])})` : ""}`} onClick={() => go(PAGE_OF[tab])} className="flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-[12px] text-white/70 hover:bg-white/10 hover:text-white" data-testid={`hub-go-${tab}`}>
            {icon(tab)}
            <span className="hidden min-[1100px]:inline">{label}</span>
          </button>
        ))}
        <button
          type="button"
          onClick={onlyBar}
          title={tip("Only the control bar: hides Lastshot's window and keeps the control bar on screen (record, save replay, screenshot)", hk(HUB_LABEL.onlyBar))}
          className="flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-[12px] text-white/70 hover:bg-white/10 hover:text-white"
          aria-label="Control bar"
          data-testid="hub-only-bar"
        >
          {icon("bar")}
          <span className="hidden min-[1000px]:inline">Control bar</span>
        </button>
        <button
          type="button"
          title={`Reset the layout: every panel back to its default place and size${hk(HUB_LABEL.reset) ? ` (${hk(HUB_LABEL.reset)})` : ""}`}
          aria-label="Reset layout"
          onClick={() => (clearLayouts(), setLayoutVer((v) => v + 1))}
          className="grid h-8 w-8 place-items-center rounded-lg text-white/50 hover:bg-white/10 hover:text-white"
          data-testid="hub-reset-layout"
        >
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 8a5 5 0 1 0 1.6-3.7M3 2.5V5h2.5" />
          </svg>
        </button>
        <div className="mx-0.5 h-6 w-px bg-white/15" />
        <button
          type="button"
          onClick={() => (live?.toolsOff ? say(live.toolsOff) : onBack())}
          title={live?.toolsOff ?? (live?.focus ? "Take a screenshot of an area (Tab)" : live ? "Take a screenshot of an area (the game waits behind its picture)" : "Hide the panels and take a screenshot (Tab, or click the empty screen)")}
          className={cn("h-8 rounded-lg bg-[#5d72db] px-3 font-medium text-white hover:bg-[#6f83e6]", live?.toolsOff && "opacity-45")}
          data-testid="hub-back"
        >
          Screenshot
        </button>
        {noFocus && live && (
          <span
            className="hidden whitespace-nowrap px-1 text-[11px] text-white/45 min-[1360px]:inline"
            title={`While the hub is open, Esc${live.lengths.length ? `, ${live.mods}+1-${live.lengths.length}` : ""}${live.shotKey ? ` and ${live.mods}+${live.shotKey}` : ""} are the hub's; every other key and shortcut goes to the game.`}
            data-testid="hub-live-keys"
          >
            Esc closes · everything else goes to the game
          </span>
        )}
        {onKeys && (
          <button type="button" title="All shortcuts in the capture hub (F1 or ?)" aria-label="All keys" onClick={onKeys} className="grid h-8 w-8 place-items-center rounded-lg font-semibold text-white/60 hover:bg-white/10 hover:text-white" data-testid="hub-keys">
            ?
          </button>
        )}
        <button type="button" title={live ? `Close (${live.closeKey && live.closeKey !== "Esc" ? `Esc or ${live.closeKey}` : "Esc"}). Every other key goes to the game` : `Close (Esc${keys.hub ? ` or ${keys.hub}` : ""})`} onClick={onClose} className="grid h-8 w-8 place-items-center rounded-lg text-white/60 hover:bg-white/10 hover:text-white" data-testid="hub-close">
          ✕
        </button>
      </div>
      )}

      {open.capture && showW("capture") && (
        <Widget key={"capture" + layoutVer} id="capture" title="Capture" work={work} def={{ x: gap, y: top }} width={capW} maxHeight={work.h - top - 56} hotkey={hk(HUB_LABEL.panels[0])} onHide={() => toggle("capture", false)} pinned={pinned.includes("capture")} onPin={() => togglePin("capture")}>
          {liveShown && <LiveClips live={liveShown} onSaved={(text) => say(text)} onTurnOn={() => setReplay(true)} turning={turning} starting={replaySwitch && !replayOn} />}
          <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(118px, 1fr))" }}>
            {tiles.map((t) => (
              <button
                key={t.id}
                type="button"
                disabled={t.off}
                aria-disabled={t.why ? true : undefined}
                onClick={t.why ? () => say(t.why ?? "") : t.run}
                title={t.why ?? (t.off ? `${tip(t.label, t.key, t.global)}
Turn instant replay on first (Quick settings, Home, or its shortcut)` : tip(t.label, t.key, t.global))}
                className="group flex min-h-[70px] flex-col items-start gap-1 rounded-xl border border-white/10 bg-white/[0.05] p-2 text-left transition-colors hover:border-[#6f83e6] hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:border-white/10 disabled:hover:bg-white/[0.05]"
                data-testid={`hub-${t.id}`}
                data-off={t.why ? "" : undefined}
                style={t.why ? { opacity: 0.45 } : undefined}
              >
                <span className="flex w-full items-center justify-between text-white/85">
                  {icon(t.id, "h-[18px] w-[18px]")}
                  {t.key && <kbd className="rounded bg-black/40 px-1.5 py-px font-mono text-[10.5px] text-white/70">{t.key}</kbd>}
                </span>
                <span className="text-[12px] font-medium leading-tight">{t.label}</span>
                <span className="text-[10.5px] leading-tight text-white/45">{t.sub}</span>
              </button>
            ))}
          </div>
        </Widget>
      )}

      {open.recent && showW("recent") && (
        <Widget
          key={"recent" + layoutVer}
          id="recent"
          title="Recent"
          work={work}
          def={{ x: narrow ? capW + 2 * gap : Math.max(gap, (work.w - recentW) / 2), y: top }}
          width={recentW}
          maxHeight={recentH}
          hotkey={hk(HUB_LABEL.panels[1])}
          onHide={() => toggle("recent", false)}
          pinned={pinned.includes("recent")}
          onPin={() => togglePin("recent")}
          extra={
            <div className="flex rounded-md border border-white/12 p-0.5" role="group" aria-label="Show">
              {(
                [
                  ["all", "All"],
                  ["clips", "Clips"],
                  ["shots", "Pictures"],
                ] as [RecentFilter, string][]
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={filter === id}
                  onClick={() => setFilter(id)}
                  className={cn("h-5 rounded px-1.5 text-[11px]", filter === id ? "bg-white/15 text-white" : "text-white/55 hover:text-white")}
                  data-testid={`hub-recent-${id}`}
                >
                  {label}
                </button>
              ))}
            </div>
          }
        >
          <div className="mb-2 flex items-center gap-2">
            <span className="relative flex min-w-0 flex-1 items-center">
            <input
              aria-label="Search clips and pictures"
              data-esc-clears=""
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && query) {
                  // Esc clears the search first (one layer back), then closes.
                  e.preventDefault();
                  e.stopPropagation();
                  setQuery("");
                } else if (e.key === "Escape") (e.target as HTMLInputElement).blur();
                else if (e.key === "Enter" && query.trim() && shown[0]) {
                  // Enter opens the newest match (Ctrl+Enter: every match, in Lastshot's Files).
                  e.preventDefault();
                  e.stopPropagation();
                  if (e.ctrlKey) searchInApp(query);
                  else go(shown[0].kind === "clip" ? shown[0].clip.path : shown[0].shot.path);
                } else if (e.key !== "Tab") e.stopPropagation();
              }}
              placeholder={noFocus ? "Search: open Lastshot to type" : "Search…"}
              disabled={noFocus}
              title={noFocus ? "Typing would take the focus from the game (it could minimise). Search in Lastshot's Clips page." : undefined}
              className="h-7 min-w-0 flex-1 rounded-md disabled:opacity-60 border border-white/12 bg-black/30 pl-2 pr-7 text-[12px] text-white outline-none placeholder:text-white/35 focus:border-[#6f83e6]"
              data-testid="hub-search"
            />
            {query && (
              <button type="button" aria-label="Clear search" title="Clear the search" onMouseDown={(e) => e.preventDefault()} onClick={() => setQuery("")} className="absolute right-1 grid h-5 w-5 place-items-center rounded text-[11px] text-white/55 hover:bg-white/10 hover:text-white" data-testid="hub-search-clear">
                ✕
              </button>
            )}
            </span>
            {query.trim() && found > 0 && (
              <span className="shrink-0 text-[11px] tabular-nums text-white/55" data-testid="hub-search-count" title={describeQuery(query).sentence || undefined}>
                {found > shown.length ? `${shown.length} of ${found}` : `${found} found`}
              </span>
            )}
            <button type="button" onClick={() => (query.trim() ? searchInApp(query) : go("lastshot://clips/all"))} title={query.trim() ? "Every match, in Lastshot's Files (Ctrl+Enter in the box)" : "All clips and pictures, in Lastshot's window"} className="shrink-0 rounded-md px-2 py-1 text-[#9fb0ff] hover:bg-white/10" data-testid="hub-all">
              All ›
            </button>
          </div>
          {clips === null ? (
            <LoadState className="h-[84px] !py-0 text-white/60" onRetry={() => void library.reload(true)} />
          ) : lib.status === "error" && clips.length === 0 ? (
            <LoadState className="h-[84px] !py-0 text-white/60" failed="Could not read your clips." onRetry={() => void library.reload(true)} />
          ) : shown.length === 0 ? (
            <div className="grid min-h-[84px] place-items-center rounded-lg border border-dashed border-white/12">
              <EmptyState
                tone="dark"
                compact
                testid="hub-recent-empty"
                title={
                  query
                    ? `Nothing matches ${describeQuery(query).sentence || query.trim()}`
                    : filter === "shots"
                      ? "No screenshots yet. Take one: it shows up here."
                      : filter === "clips"
                        ? "No clips yet. Use Save replay or record something: it shows up here."
                        : "Nothing yet. Use Save replay, record or take a screenshot: it shows up here."
                }
                actions={
                  query
                    ? [{ label: "Clear search", run: () => setQuery("") }, { label: "Search all clips", run: () => searchInApp(query) }]
                    : filter === "clips"
                      ? [{ label: "Record an area", run: () => onAction("rec-area") }]
                      : [{ label: "Screenshot", run: () => onAction("snip") }]
                }
              />
            </div>
          ) : (
            <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))" }}>
              {shown.map((it) =>
                it.kind === "clip" ? (
                  <ClipTile
                    key={it.clip.path}
                    clip={it.clip}
                    fresh={lib.fresh.has(keyOf(it.clip.path))}
                    named={!!query.trim()}
                    onOpen={() => go(it.clip.path)}
                    onPin={() =>
                      void popOutClip(it.clip)
                        .then(onClose)
                        .catch((e) => say(errSentence(e)))
                    }
                    onNote={say}
                    onMenu={(e) => clipMenu.open(e, it.clip)}
                    onDelete={() => void deleteItem(it.clip.path, it.clip.title || it.clip.file_name)}
                  />
                ) : (
                  <ShotTile
                    key={it.shot.path}
                    shot={it.shot}
                    fresh={freshShots.has(keyOf(it.shot.path))}
                    onOpen={() => go(it.shot.path)}
                    onPin={() =>
                      void popOutPicturePath(it.shot.path)
                        .then(onClose)
                        .catch((e) => say(errSentence(e)))
                    }
                    onNote={say}
                    onDelete={() => void deleteItem(it.shot.path, it.shot.file_name)}
                  />
                ),
              )}
            </div>
          )}
        </Widget>
      )}

      {open.quick && showW("quick") && settings && (
        <Widget key={"quick" + layoutVer} id="quick" title="Quick settings" work={work} def={narrow ? { x: capW + 2 * gap, y: top + recentH + gap } : { x: work.w - quickW - gap, y: top }} width={quickW} maxHeight={narrow ? Math.max(120, work.h - top - recentH - gap - 56) : undefined} hotkey={hk(HUB_LABEL.panels[2])} onHide={() => toggle("quick", false)} pinned={pinned.includes("quick")} onPin={() => togglePin("quick")}>
          <button
            type="button"
            role="switch"
            aria-checked={replaySwitch}
            aria-label="Instant replay"
            disabled={turning}
            onClick={() => setReplay(!replaySwitch)}
            title={replayOn ? `Instant replay is on: it keeps the last ${lengthText(settings.bufferSeconds)}. Click to turn it off` : "Instant replay is off: nothing is kept to save. Click to turn it on"}
            className="mb-2 flex w-full items-center justify-between gap-2 rounded-lg border border-white/12 bg-white/[0.04] px-2.5 py-1.5 text-left text-[12px] text-white/85 hover:bg-white/10 disabled:opacity-60"
            data-testid="hub-replay-switch"
          >
            <span>
              Instant replay <span className="text-white/50">{turning ? "…" : replaySwitch ? "on" : "off"}</span>
            </span>
            <span className={cn("relative h-4 w-7 shrink-0 rounded-full transition-colors", replaySwitch ? "bg-[#5d72db]" : "bg-white/20")}>
              <span className={cn("absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all", replaySwitch ? "left-3.5" : "left-0.5")} />
            </span>
          </button>
          <QuickSettings tone="overlay" drop="down" settings={settings} picture={stats ? { width: stats.width, height: stats.height } : undefined} onPatch={patch} onAdvanced={(section) => openSettings(section)} />
          <button type="button" onClick={() => openSettings(null)} title={tip("Every setting, here over the screen", hk(HUB_LABEL.panels[3]))} className="mt-2 w-full rounded-lg border border-white/12 py-1.5 text-white/80 hover:bg-white/10" data-testid="hub-all-settings">
            All settings
          </button>
        </Widget>
      )}

      {open.settings && showW("settings") && settings && (
        <Widget
          key={"settings" + layoutVer}
          id="settings"
          title="Settings"
          work={work}
          def={{ x: roomBesideCapture && open.capture ? capW + 2 * gap : Math.max(gap, (work.w - settingsW) / 2), y: top + 8 }}
          width={settingsW}
          maxHeight={work.h - top - 84}
          hotkey={hk(HUB_LABEL.panels[3])}
          onHide={() => toggle("settings", false)}
          pinned={pinned.includes("settings")}
          onPin={() => togglePin("settings")}
        >
          <SettingsWidget history={settingsHistory} settings={settings} stats={stats} onPatch={patch} focus={settingsFocus} failed={loadFailed} onRetry={() => setLoadTry((n) => n + 1)} />
        </Widget>
      )}

      {/* Restore defaults and the other questions Settings asks: the hub is a window of its own and needs its own host. */}
      <ConfirmHost />

      {/* The first read of the settings failed: the Quick and Settings panels have nothing to show. */}
      {loadFailed && !settings && (
        <div className="pointer-events-auto absolute left-1/2 top-16 -translate-x-1/2 rounded-xl bg-black/75 px-4 text-white" data-testid="hub-load-failed">
          <LoadState failed="Could not load your settings." onRetry={() => setLoadTry((n) => n + 1)} />
        </div>
      )}

      {/* A card was deleted: Undo for a few seconds (Ctrl+Z too). */}
      {undo.length > 0 && (
        <div
          className="pointer-events-auto absolute flex -translate-x-1/2 items-center gap-2 rounded-full bg-[#262a35]/95 py-1 pl-3 pr-1.5 text-[12px] text-white shadow-lg"
          style={{ left: work.x + work.w / 2, top: work.y + work.h - 82, maxWidth: work.w - 24 }}
          role="status"
          data-testid="hub-undo"
        >
          <span className="min-w-0 truncate">Deleted “{undo[undo.length - 1].name}”{undo.length > 1 ? ` (and ${undo.length - 1} more)` : ""}</span>
          <button type="button" onClick={() => void undoDelete()} className="rounded-full bg-[#5d72db] px-2.5 py-0.5 font-medium text-white hover:bg-[#6f83e6]" data-testid="hub-undo-btn">
            Undo
          </button>
          <CloseX testid="hub-undo-x" onClick={() => setUndo([])} />
        </div>
      )}

      {/* What just happened, and the keys of this layer. */}
      {(note || !keysOff) && (
      <div
        className="pointer-events-auto absolute flex -translate-x-1/2 items-center gap-1 rounded-full bg-black/70 py-0.5 pl-3 pr-1 text-[11.5px]"
        style={{ left: work.x + work.w / 2, top: work.y + work.h - 44, maxWidth: work.w - 24 }}
        role="status"
        data-testid="hub-note"
      >
       <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
        {note ? (
          <span className="font-medium text-[#ffd479]">{note}</span>
        ) : (
          <span className="text-white/55">
            {noFocus && live ? (
              <>
                {live.lengths.length > 0 && (
                  <>
                    <b className="font-mono text-white/85">{live.mods}+1-{live.lengths.length}</b> save a clip ·{" "}
                  </>
                )}
                {live.shotKey && (
                  <>
                    <b className="font-mono text-white/85">{live.mods}+{live.shotKey}</b> screenshot ·{" "}
                  </>
                )}
                <b className="font-mono text-white/85">Esc{live.closeKey && live.closeKey !== "Esc" ? ` / ${live.closeKey}` : ""}</b> close
              </>
            ) : (
            <>
            {(
              [
                ["Screenshot", "screenshot"],
                ["Record an area", "record area"],
                ["Record this screen", "record screen"],
                ["Save replay", "save replay"],
              ] as const
            ).map(([label, what]) => (
              <span key={label}>
                <b className="font-mono text-white/85">{hk(label)}</b> {what} ·{" "}
              </span>
            ))}
            <b className="font-mono text-white/85">Tab</b> screenshot · <b className="font-mono text-white/85">Esc</b> close
            </>
            )}
          </span>
        )}
       </span>
        <CloseX
          testid="hub-note-x"
          onClick={() => {
            if (note) setNote(null);
            else {
              setKeysOff(true);
              try {
                localStorage.setItem("lastshot.hub.keyhint", "0");
              } catch {
                /* the hint just comes back next time */
              }
            }
          }}
        />
      </div>
      )}
    </div>
  );
}

/**
 * The live hub's clip block: one button per length (each with its global key),
 * the length you choose (minus / plus, or the wheel over it), and how much is
 * recorded so far. Lengths longer than that are dimmed: they save what there is.
 */
function LiveClips({ live, onSaved, onTurnOn, turning, starting }: { live: LiveHub; onSaved: (text: string) => void; onTurnOn: () => void; turning: boolean; starting: boolean }) {
  const [custom, setCustom] = useState(() => Math.min(45, Math.max(5, live.buffer)));
  const [busy, setBusy] = useState<number | null | undefined>(undefined);
  const label = (s: number | null) => (s == null ? `All ${lengthText(live.buffer)}` : s < 60 ? `${s} s` : s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`);
  const run = (s: number | null) => {
    if (busy !== undefined) return;
    setBusy(s);
    void live
      .clip(s)
      .then(onSaved)
      .catch((e) => onSaved(errSentence(e)))
      .finally(() => setBusy(undefined));
  };
  if (!live.replayOn && starting)
    return <div className="mb-3 rounded-xl border border-white/10 bg-white/[0.04] p-3 text-[12px] text-white/60" data-testid="hub-live-starting">Instant replay is starting: you can clip in a moment.</div>;
  if (!live.replayOn)
    return (
      <div className="mb-3 rounded-xl border border-white/10 bg-white/[0.04] p-3 text-[12px] text-white/60">
        Instant replay is off: nothing is being kept to clip.
        <button type="button" onClick={onTurnOn} disabled={turning} className="mt-2 block h-7 rounded-md bg-[#5d72db] px-3 text-[12px] font-medium text-white hover:bg-[#6f83e6] disabled:opacity-60" data-testid="hub-replay-on">
          {turning ? "Turning on…" : "Turn on instant replay"}
        </button>
      </div>
    );
  const kbd = "rounded bg-black/40 px-1.5 py-px font-mono text-[10px] text-white/65";
  return (
    <div className="mb-3 rounded-xl border border-white/10 bg-white/[0.04] p-2.5" data-testid="hub-live-clips">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <span className="whitespace-nowrap text-[12px] font-semibold text-white/90">Clip the last</span>
        <span className="text-[10.5px] text-white/45">{lengthText(Math.round(live.kept))} recorded so far</span>
      </div>
      <div className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${Math.min(5, Math.max(1, live.lengths.length))}, minmax(0, 1fr))` }}>
        {live.lengths.map((l) => (
          <button
            key={l.key}
            type="button"
            onClick={() => run(l.seconds)}
            title={`Save the last ${l.seconds == null ? "of the buffer" : label(l.seconds)} as a clip (${live.mods}+${l.key})${l.seconds != null && l.seconds > live.kept + 1 ? ` (only ${Math.round(live.kept)} s are recorded yet: that much is saved)` : ""}`}
            className={cn(
              "flex flex-col items-center gap-1 rounded-lg border border-white/10 bg-white/[0.06] px-1 py-2 transition-colors hover:border-[#6f83e6] hover:bg-white/10",
              l.seconds != null && l.seconds > live.kept + 1 && "opacity-60",
              busy === l.seconds && "border-[#6f83e6]",
            )}
            data-testid={`hub-clip-${l.seconds ?? "all"}`}
          >
            <span className="text-[13px] font-semibold text-white">{busy === l.seconds ? "Saving…" : label(l.seconds)}</span>
            <kbd className={kbd} title={`${live.mods}+${l.key}, from anywhere while the hub is open`}>{l.key}</kbd>
          </button>
        ))}
      </div>
      <div className="mt-2 flex items-center gap-1.5">
        <span className="mr-auto text-[11px] text-white/55">Your length</span>
        <button type="button" title="Shorter" aria-label="Shorter" onClick={() => setCustom((c) => stepLength(c, -1, live.buffer))} className="grid h-7 w-7 place-items-center rounded-md border border-white/10 bg-white/[0.06] text-white/80 hover:bg-white/10">−</button>
        <span
          className="min-w-[72px] select-none rounded-md bg-black/30 px-2 py-1 text-center font-mono text-[12px] text-white"
          title="The wheel changes it too"
          onWheel={(e) => setCustom((c) => stepLength(c, e.deltaY < 0 ? 1 : -1, live.buffer))}
          data-testid="hub-clip-custom-value"
        >
          {label(custom)}
        </span>
        <button type="button" title="Longer" aria-label="Longer" onClick={() => setCustom((c) => stepLength(c, 1, live.buffer))} className="grid h-7 w-7 place-items-center rounded-md border border-white/10 bg-white/[0.06] text-white/80 hover:bg-white/10">+</button>
        <button type="button" onClick={() => run(custom)} title={`Save the last ${label(custom)} as a clip`} className="h-7 rounded-md bg-[#5d72db] px-3 text-[12px] font-medium text-white hover:bg-[#6f83e6]" data-testid="hub-clip-custom">
          {busy === custom ? "Saving…" : "Save"}
        </button>
      </div>
      {live.missing.length > 0 && (
        <p className="mt-2 text-[10.5px] text-amber-300/90">Taken by another app or a Lastshot key: {live.missing.join(", ")} (the buttons still work).</p>
      )}
    </div>
  );
}

/**
 * Warm-up (warm.rs idle scheduler): everything the first open would wait on,
 * done while the PC is idle and the layer is hidden: the clip list, settings,
 * stats, the recent shots, the first pictures, the Settings chunk. The same
 * caches the open reads (hubCache, library, thumbCache), so the first open
 * paints like the second. Costs about 1 to 3 MB of the layer's page.
 */
export async function warmHub(): Promise<void> {
  library.start();
  void import("./SettingsPanel");
  void lastshot.getMonitors().catch(() => undefined);
  const [s, st, sh] = await Promise.all([lastshot.getSettings().catch(() => null), lastshot.getStats().catch(() => null), lastshot.recentShots(12).catch(() => null)]);
  if (s) hubCache.settings = s;
  if (st) hubCache.stats = st;
  if (sh) {
    hubCache.shots = sh;
    for (const shot of sh.slice(0, 8)) {
      const im = new Image();
      im.decoding = "async";
      im.src = assetUrl(shot.path);
    }
  }
  // The clip list: wait for its first read (10 s at most), then the first pictures, in turn.
  for (let i = 0; i < 50 && library.getSnapshot().status !== "ready"; i++) await new Promise((r) => setTimeout(r, 200));
  for (const clip of library.getSnapshot().clips.slice(0, 8)) {
    await thumbFor(clip.path, { at: Math.min(1, clip.duration_seconds / 2) }).catch(() => null);
  }
}
