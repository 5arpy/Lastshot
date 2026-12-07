/**
 * The inside of a pop-out frame window (`frame-<id>`): a borderless,
 * see-through window showing a picture, a playing clip or (Pro) a board.
 *
 * - The window is the content. Its tools are a strip that grows the window
 *   *outside* the content while the mouse is over it (below; above near a
 *   screen's bottom), so they never cover the picture. "View tools" adds the
 *   viewer's tool row to that strip.
 * - Resize edges keep the shape (Shift frees it) and the picture follows the
 *   window; the frame snaps to screen edges and other frames (Alt: no snap).
 * - Right-click anywhere: every action in one menu.
 * - Click-through: clicks reach the app below. It says how to get back when
 *   it turns on, keeps a small marker, and holding Ctrl+Alt over the frame
 *   makes it clickable again with "Turn off click-through" in its strip.
 *   The Pinned pictures, the tray and the shortcut also turn it off.
 */
import { isTextField } from "../lib/keyFocus";
import { pickChoice, useOutputLists, useSinkChoices } from "../components/LastshotSoundRow";
import { thisKind } from "../lib/sink";
import { CloseX, StatusPill, usePopupLayer } from "../components/Popup";
import { scrubSeek } from "../lib/scrub";
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import pro from "lastshot-pro";
import { readPrefs } from "../viewer/prefs";
import Viewer, { DEFAULT_SETTINGS, type ViewerApi, type ViewerSettings } from "../viewer/Viewer";
import { Btn, Icon } from "../viewer/ui";
import { actualView, fitView, flipScreenH, flipScreenV, zoomAt, type Size, type View } from "../viewer/math";
import { naturalSize } from "../viewer/render";
import { assetUrl } from "../lib/bridge";
import { dblHandler, useMediaDoubleClick } from "../lib/dblclick";
import { useShortcuts } from "../lib/useShortcuts";
import { fk } from "./frameKeys";
import { keyHint } from "../lib/shortcuts";
import NumberField from "../components/NumberField";
import { Knob, Slider } from "../components/ValueControl";
import { cn } from "../utils/cn";
import {
  badgesOf,
  BAR_KEY,
  barDetached,
  saveBarDetached,
  hintAlways,
  saveHintAlways,
  takeHint,
  closeFrame,
  DEFAULT_LOOK,
  frames,
  inApp,
  isPictureType,
  lookCss,
  MANY_FRAMES,
  onFlush,
  pickEcho,
  popOutMany,
  popOutPicture,
  type ContentInfo,
  type Frame,
  type FrameCmd,
  type FrameViewState,
  type Layout,
} from "./frames";
import { dragRect, snapRect, snapTargets, type Edge, type R } from "./snap";
import LookRows from "./LookRows";
import LiveBody from "./LiveBody";
import { focusFirstRow, useMenuKeys } from "../lib/menuKeys";
import LoadState from "../components/LoadState";
import ErrorCard from "../components/ErrorCard";
import { saveCanvasAs } from "../lib/snipSave";
import { errSentence } from "../lib/errors";
import { postToEditor } from "../editor/inbox";
import { openPage } from "../lib/shell";
import { clock as plainClock, clockMs } from "../lib/timefmt";

const SNAP_PX = 10;
/** How long the strip stays after the mouse left the frame. */
const HIDE_MS = 900;
/** The strip's own row (CSS px); the tool row adds to it. */
export const STRIP_H = 30;
/** How long the "click-through is on" hint stays (it fades at the end; an x closes it at once). */
const HINT_MS = 3500;
const TOOLS_KEY = "lastshot.frame.tools";

/** Why a pinned picture or clip cannot take a typed value (it never takes the keyboard, so a game keeps it). */
export const TYPE_BLOCKED = "This frame never takes the keyboard, so a game keeps it. Type exact values in Pinned pictures.";

export const FI = {
  pin: "M6 2h4l-.5 4 2.5 2.5H4L6.5 6zM8 8.5V14",
  through: "M4 2l9 5-4 1 3 5-1.5.8-3-5L4 11z",
  full: "M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4",
  hide: "M2 8s2.5-4 6-4 6 4 6 4-2.5 4-6 4-6-4-6-4zM2 2l12 12",
  close: "M4 4l8 8M12 4l-8 8",
  opacity: "M8 2a6 6 0 1 0 0 12zM8 2a6 6 0 0 1 0 12",
  panel: "M2 3h12v10H2zM2 6h12M5 9h6",
  more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
  tools: "M2 4h12M2 8h12M2 12h7",
  play: "M5 3.5v9l7-4.5z",
  pause: "M5 3.5v9M11 3.5v9",
  sound: "M3 6h2.5L9 3v10L5.5 10H3zM11.5 5.5a3.5 3.5 0 0 1 0 5",
  mute: "M3 6h2.5L9 3v10L5.5 10H3zM11 6l3.5 4M14.5 6 11 10",
};

/** A yes/no question shown inside the frame window (frames have no dialogs). */
export interface Ask {
  text: string;
  yes: string;
  onYes: () => void;
  /** A destructive ask: Cancel has the focus, so Enter backs out. Otherwise the action does (Enter confirms). */
  danger?: boolean;
}

// The view tools bar is remembered per kind: pictures and videos each keep their own choice (the old shared key is the fallback).
const toolsKey = (video: boolean) => `${TOOLS_KEY}.${video ? "video" : "picture"}`;
const readTools = (video: boolean) => {
  try {
    const own = localStorage.getItem(toolsKey(video));
    return (own ?? localStorage.getItem(TOOLS_KEY)) === "1";
  } catch {
    return false;
  }
};

export const fmtTime = (t: number, ms = false) => (ms ? clockMs(t) : plainClock(t));

export default function FrameWindow({ id }: { id: string }) {
  const [frame, setFrame] = useState<Frame | null>(null);
  const [gone, setGone] = useState(false);
  // The frame list could not be read (or is slow): said in the window, never a blank one.
  const [listFailed, setListFailed] = useState(false);
  const [listTry, setListTry] = useState(0);
  const [showLoad, setShowLoad] = useState(false);
  const [status, setStatus] = useState("");
  const [ask, setAsk] = useState<Ask | null>(null);
  const statusTimer = useRef(0);
  // A history note carries its Redo / Undo button (T43): the same note the app shows, in the frame's own line.
  const [statusAct, setStatusAct] = useState<{ label: string; run: () => void } | null>(null);
  const say = useCallback((msg: string, action?: { label: string; run: () => void }) => {
    setStatus(msg);
    setStatusAct(action ?? null);
    window.clearTimeout(statusTimer.current);
    statusTimer.current = window.setTimeout(() => setStatus(""), msg.length > 60 || action ? 5000 : 2200);
  }, []);
  // When the opacity was last changed here: older values echoed back by the
  // app do not move the slider back.
  const opacityAt = useRef(0);

  // A see-through window: no page background.
  useEffect(() => {
    for (const el of [document.documentElement, document.body, document.getElementById("root")]) {
      if (el) el.style.background = "transparent";
    }
    // A picture dropped on a frame pops out as a frame of its own (and the
    // window never navigates to the file).
    const over = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (!files.length) return;
      e.preventDefault();
      const pics = files.filter((f) => isPictureType(f.type));
      if (!pics.length) return say("Only pictures (PNG, JPG, GIF, WebP, BMP) can be pinned to screen");
      const open = () => void popOutMany(pics, (f) => popOutPicture(f), () => true, say);
      if (pics.length > MANY_FRAMES)
        setAsk({ text: `Pin ${pics.length} pictures to screen? Each stays on top of other apps.`, yes: `Open ${pics.length}`, onYes: open });
      else open();
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, [say]);

  useEffect(() => {
    let off: (() => void) | undefined;
    let alive = true;
    setListFailed(false);
    void frames
      .list()
      .then((l) => {
        if (!alive) return;
        const f = l.find((x) => x.id === id) ?? null;
        setFrame(f);
        if (!f) setGone(true);
      })
      .catch(() => alive && setListFailed(true));
    void frames
      .onChange((l) => {
        // Change events carry no views: only update a frame that has loaded
        // its own (a board must never start from an empty view).
        const f = l.find((x) => x.id === id);
        if (f)
          setFrame((old) =>
            old ? { ...f, view: old.view, opacity: pickEcho(old.opacity, f.opacity, opacityAt.current, Date.now()) } : old,
          );
      })
      .then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, [id, listTry]);

  // The spinner shows only if loading is not instant (a flash of dark panel on every open would be worse).
  useEffect(() => {
    if (frame) return;
    const t = window.setTimeout(() => setShowLoad(true), 400);
    return () => window.clearTimeout(t);
  }, [frame]);

  useEffect(() => {
    if (frame) document.title = `${frame.title} – Lastshot`;
  }, [frame?.title]); // eslint-disable-line react-hooks/exhaustive-deps

  if (gone)
    return (
      <div className="grid h-screen place-items-center bg-black/70 text-white/80" data-testid="frame-gone">
        <div className="flex flex-col items-center gap-2 text-[12px]">
          This frame is closed.
          <button
            type="button"
            className="rounded-md border border-white/30 px-2.5 py-1 hover:bg-white/10"
            onClick={() => {
              const w = window.__TAURI__?.window?.getCurrentWindow() as unknown as { close?: () => Promise<void> } | undefined;
              if (w?.close) void w.close();
              else window.close();
            }}
          >
            Close this window
          </button>
        </div>
      </div>
    );
  if (!frame) {
    if (!listFailed && !showLoad) return null;
    return (
      <div className="grid h-screen place-items-center bg-black/70 text-white">
        <LoadState failed={listFailed ? "Could not load this frame." : undefined} onRetry={() => setListTry((n) => n + 1)} />
      </div>
    );
  }
  return (
    <>
      <FrameChrome
        frame={frame}
        setFrame={setFrame}
        status={status}
        statusAct={statusAct}
        say={say}
        setAsk={setAsk}
        markOpacity={() => (opacityAt.current = Date.now())}
      />
      {ask && <AskBox ask={ask} onDone={() => setAsk(null)} />}
    </>
  );
}

function AskBox({ ask, onDone }: { ask: Ask; onDone: () => void }) {
  // The shared popup layer: focus goes to Cancel (the safe choice), Tab stays inside, Esc cancels,
  // Enter follows whatever has focus, and focus returns to where it was. Capture phase, so the
  // frame's own keys never see the Esc or Tab meant for the question.
  const panel = useRef<HTMLDivElement | null>(null);
  usePopupLayer(onDone, panel, true, { modal: true, focusIn: true, capture: true });
  // While the question is open no key but Tab and Esc reaches the frame's own handlers
  // (Space, Enter and the arrows would nudge, play or close the frame behind it); the focused
  // button still runs on Enter or Space through the browser's own click.
  useEffect(() => {
    const swallow = (e: KeyboardEvent) => {
      if (e.key === "Tab" || e.key === "Escape") return;
      e.stopPropagation();
      if (!panel.current?.contains(e.target as Node)) e.preventDefault();
    };
    window.addEventListener("keydown", swallow, true);
    window.addEventListener("keyup", swallow, true);
    return () => {
      window.removeEventListener("keydown", swallow, true);
      window.removeEventListener("keyup", swallow, true);
    };
  }, []);
  return (
    <div
      className="absolute inset-0 z-[80] grid place-items-center bg-black/55 p-3"
      data-testid="frame-ask"
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <div ref={panel} tabIndex={-1} data-kind="dialog" data-popup-layer="" className="relative max-w-[340px] rounded-lg border border-white/15 bg-[#14161c] p-3 text-[12px] text-white/85 shadow-2xl outline-none" role="dialog" aria-modal="true" aria-label="Confirm">
        <CloseX corner onClick={onDone} className="text-white/70" />
        <p className="pr-6 leading-relaxed">{ask.text}</p>
        <div className="mt-3 flex justify-end gap-1.5">
          <button type="button" data-autofocus={ask.danger ? "" : undefined} className="rounded px-2.5 py-1 text-white/70 outline-none hover:bg-white/10 hover:text-white focus-visible:ring-2 focus-visible:ring-white/60" onClick={onDone}>
            Cancel
          </button>
          <button
            type="button"
            data-testid="frame-ask-yes"
            data-autofocus={ask.danger ? undefined : ""}
            className="rounded bg-red-500/80 px-2.5 py-1 font-semibold text-white outline-none hover:bg-red-500 focus-visible:ring-2 focus-visible:ring-white/60"
            onClick={() => {
              onDone();
              ask.onYes();
            }}
          >
            {ask.yes}
          </button>
        </div>
      </div>
    </div>
  );
}

/** What the media body hands up for the strip and the menu. */
interface MediaHandle {
  api: ViewerApi | null;
  video: HTMLVideoElement | null;
  run: (cmd: FrameCmd) => void;
}

type FramePatch = Partial<Pick<Frame, "opacity" | "onTop" | "clickThrough" | "hidden" | "look">>;

function FrameChrome({
  frame,
  setFrame,
  status,
  statusAct,
  say,
  setAsk,
  markOpacity,
}: {
  frame: Frame;
  setFrame: (f: Frame) => void;
  status: string;
  statusAct: { label: string; run: () => void } | null;
  say: (m: string, action?: { label: string; run: () => void }) => void;
  setAsk: (a: Ask | null) => void;
  markOpacity: () => void;
}) {
  const id = frame.id;
  const media = frame.kind === "image" || frame.kind === "video";
  // Picture and clip frames never take the keyboard focus (the app you trace
  // in keeps it); a board does once clicked, so only boards have keys.
  const takesKeys = frame.kind === "board";
  // The click-through shortcut, as set in Pinned pictures.
  const [hotkey, setHotkey] = useState("");
  const loadHotkey = useCallback(() => void frames.getHotkey().then(setHotkey, () => undefined), []);
  useEffect(loadHotkey, [loadHotkey]);
  const [full, setFull] = useState(false);

  // ---------------------------------------------------------------- content size and the strip
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1);
  const [content, setContent] = useState<{ w: number; h: number }>({ w: frame.w, h: frame.h });
  const [side, setSide] = useState<ContentInfo["side"]>("none");
  const [winW, setWinW] = useState(() => window.innerWidth);
  const [winH, setWinH] = useState(() => window.innerHeight);
  useEffect(() => {
    const r = () => {
      setDpr(window.devicePixelRatio || 1);
      setWinW(window.innerWidth);
      setWinH(window.innerHeight);
    };
    window.addEventListener("resize", r);
    let off: (() => void) | undefined;
    let alive = true;
    void frames
      .onContent((c) => {
        setContent({ w: c.w, h: c.h });
        setSide(c.side);
      })
      .then((u) => (alive ? (off = u) : u()));
    // Asks for the current content size (and drops a strip left from before).
    void frames.chrome(id, 0).then(setSide, () => undefined);
    return () => {
      alive = false;
      off?.();
      window.removeEventListener("resize", r);
    };
  }, [id]);

  const [hover, setHover] = useState(false);
  const leaveTimer = useRef(0);
  const enter = useCallback(() => {
    window.clearTimeout(leaveTimer.current);
    setHover(true);
  }, []);
  const leave = useCallback(() => {
    window.clearTimeout(leaveTimer.current);
    // The same "hide after" the viewer's bars use (Settings > App > Viewer): 0 keeps the controls up.
    const d = readPrefs().barsDelay;
    if (d === 0) return;
    leaveTimer.current = window.setTimeout(() => setHover(false), Math.max(HIDE_MS, d * 450));
  }, []);
  useEffect(() => {
    document.documentElement.addEventListener("mouseleave", leave);
    return () => document.documentElement.removeEventListener("mouseleave", leave);
  }, [leave]);

  // The controls attached under the frame (default) or in their own small window.
  const [detached, setDetachedState] = useState(barDetached);
  const setDetached = useCallback((on: boolean) => {
    saveBarDetached(on);
    setDetachedState(on);
  }, []);
  useEffect(() => {
    // Another window (Pinned pictures, another frame) changed the choice.
    const onStore = (e: StorageEvent) => {
      if (e.key === BAR_KEY) setDetachedState(barDetached());
    };
    window.addEventListener("storage", onStore);
    return () => window.removeEventListener("storage", onStore);
  }, []);
  useEffect(() => {
    if (!inApp()) return;
    void frames.bar(id, detached).catch(() => undefined);
  }, [detached, id]);

  const [peek, setPeek] = useState(false);
  useEffect(() => {
    let off: (() => void) | undefined;
    let alive = true;
    void frames
      .onPeek((on) => {
        setPeek(on);
        if (on) {
          loadHotkey();
          enter();
        }
      })
      .then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, [enter, loadHotkey]);
  useEffect(() => {
    if (!frame.clickThrough) setPeek(false);
  }, [frame.clickThrough]);

  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  // A click activates the frame anyway (WebView2); the app hands the keyboard
  // straight back to the app you trace in, except while the menu is open
  // (so it can close when you click elsewhere).
  const menuOpen = !!menu;
  useLayoutEffect(() => {
    if (takesKeys || !inApp()) return;
    void frames.keys(id, menuOpen).catch(() => undefined);
  }, [menuOpen, takesKeys, id]);
  const [tools, setToolsState] = useState(() => readTools(frame.kind === "video"));
  const setTools = useCallback((on: boolean) => {
    setToolsState(on);
    try {
      localStorage.setItem(toolsKey(frame.kind === "video"), on ? "1" : "0");
    } catch {
      /* a preference only */
    }
  }, [frame.kind]);
  const [dragging, setDragging] = useState(false);

  const stripRef = useRef<HTMLDivElement | null>(null);
  const [stripH, setStripH] = useState(STRIP_H);
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStripH(Math.ceil(el.getBoundingClientRect().height)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [toolTarget, setToolTarget] = useState<HTMLDivElement | null>(null);

  // The strip shows while the mouse is over the frame (and it can be used).
  const usable = !frame.clickThrough || peek;
  const want = !full && !detached && usable && (hover || peek || dragging || !!menu);
  const asked = useRef(-1);
  useEffect(() => {
    const h = want ? stripH : 0;
    if (asked.current === h) return;
    asked.current = h;
    void frames.chrome(id, h).then(setSide, () => undefined);
  }, [want, stripH, id]);

  // ---------------------------------------------------------------- settings
  const patch = useCallback(
    (p: FramePatch) => {
      if (p.opacity !== undefined) markOpacity();
      setFrame({ ...frame, ...p });
      void frames.update(id, p).catch((e) => say(errSentence(e)));
    },
    [frame, id, markOpacity, say, setFrame],
  );

  // "Click-through is on": how to get back, said each time it turns on.
  const [hintOn, setHintOn] = useState(false);
  const [hintFade, setHintFade] = useState(false);
  const wasThrough = useRef(frame.clickThrough);
  useEffect(() => {
    const was = wasThrough.current;
    wasThrough.current = frame.clickThrough;
    if (!frame.clickThrough) return setHintOn(false);
    if (was) return;
    loadHotkey();
    // Only the first time ever (or every time, if the user asked): the frame sits over other apps.
    if (!takeHint()) return;
    setHintFade(false);
    setHintOn(true);
    const fade = window.setTimeout(() => setHintFade(true), HINT_MS - 700);
    const t = window.setTimeout(() => setHintOn(false), HINT_MS);
    return () => {
      window.clearTimeout(fade);
      window.clearTimeout(t);
    };
  }, [frame.clickThrough, loadHotkey]);

  const dblFull = useMediaDoubleClick() === "fullscreen";
  const toggleFull = useCallback(() => {
    void frames.fullscreen(id).then(setFull);
  }, [id]);
  // A frame holding things (a board's pictures) asks first; what it owned
  // goes to "Recently closed" in Pinned pictures for 7 days.
  const items = frame.items ?? 0;
  const askClose = useCallback(() => {
    const what = items ? ` with its ${items} picture${items === 1 ? "" : "s"}` : "";
    setAsk({
      text: `Close “${frame.title}”${what}? You can reopen it for 7 days from Recently closed in Lastshot's Pinned pictures.`,
      yes: "Close",
      danger: true,
      onYes: () => void closeFrame(id, true).catch((e) => say(errSentence(e))),
    });
  }, [frame.title, id, items, say, setAsk]);
  const close = useCallback(() => {
    void closeFrame(id)
      .then((closed) => {
        if (!closed) askClose();
      })
      .catch((e) => say(errSentence(e)));
  }, [askClose, id, say]);
  useEffect(() => {
    let off: (() => void) | undefined;
    let alive = true;
    void frames.onAskClose(askClose).then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, [askClose]);

  // ---------------------------------------------------------------- moving / resizing
  // The frame follows the cursor's physical position (asked from the app), so
  // a move onto a monitor with other scaling does not jump. Rectangles are
  // the content's; the strip stays outside.
  const drag = useRef<{ edge: Edge; pointer: number; cx: number; cy: number; start: R; layout: Layout; aspect: number } | null>(null);
  const dragToken = useRef(0);
  const mods = useRef({ shift: false, alt: false });
  const raf = useRef(0);
  const stepping = useRef(false);
  const again = useRef(false);
  const step = useCallback(async () => {
    if (stepping.current) {
      again.current = true;
      return;
    }
    stepping.current = true;
    try {
      do {
        again.current = false;
        const d = drag.current;
        if (!d) break;
        const c = await frames.cursor().catch(() => null);
        if (!c || drag.current !== d) break;
        let r = dragRect(d.start, d.edge, c[0] - d.cx, c[1] - d.cy, { aspect: mods.current.shift ? null : d.aspect });
        if (!mods.current.alt) {
          const others = d.layout.frames.map(([, x, y, w, h]) => ({ x, y, w, h }));
          r = snapRect(r, d.edge, snapTargets(d.layout.screens, others), SNAP_PX * (d.layout.scale || 1));
        }
        await frames.setRect(id, r.x, r.y, r.w, r.h).catch(() => undefined);
      } while (again.current);
    } finally {
      stepping.current = false;
    }
  }, [id]);
  const endDrag = useCallback((e?: React.PointerEvent) => {
    if (e && drag.current && e.pointerId !== drag.current.pointer) return;
    dragToken.current++;
    drag.current = null;
    setDragging(false);
    if (e && e.type !== "lostpointercapture") {
      const el = e.currentTarget as HTMLElement;
      if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
    }
  }, []);
  const startDrag = useCallback(
    (edge: Edge) => (e: React.PointerEvent) => {
      if (e.button !== 0 || full) return;
      e.preventDefault();
      e.stopPropagation();
      const el = e.currentTarget as HTMLElement;
      const pointer = e.pointerId;
      el.setPointerCapture(pointer);
      const token = ++dragToken.current;
      mods.current = { shift: e.shiftKey, alt: e.altKey };
      setDragging(true);
      void frames.layout(id).then(
        (layout) => {
          // A quick click may be over already: never start a drag after the button is up.
          if (token !== dragToken.current || !el.hasPointerCapture(pointer)) return;
          const me = layout.me ?? [frame.x, frame.y, frame.w, frame.h];
          const start = { x: me[0], y: me[1], w: me[2], h: me[3] };
          // The drag starts where the cursor is now (physical px): the window
          // is the content plus the strip, so window-relative offsets would not do.
          const cur = layout.cursor ?? [me[0], me[1]];
          drag.current = { edge, pointer, cx: cur[0], cy: cur[1], start, layout, aspect: start.w / Math.max(1, start.h) };
        },
        () => setDragging(false),
      );
    },
    [frame.x, frame.y, frame.w, frame.h, full, id],
  );
  const onDragMove = useCallback(
    (e: React.PointerEvent) => {
      const d = drag.current;
      if (!d || e.pointerId !== d.pointer) return;
      // The button came up where we did not hear about it.
      if (e.buttons === 0) return endDrag(e);
      mods.current = { shift: e.shiftKey, alt: e.altKey };
      if (!raf.current)
        raf.current = requestAnimationFrame(() => {
          raf.current = 0;
          void step();
        });
    },
    [endDrag, step],
  );
  const handle = (edge: Edge, cls: string) => (
    <div
      key={edge}
      onPointerDown={startDrag(edge)}
      onPointerMove={onDragMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      style={{ cursor: `${edge}-resize` }}
      className={cn("absolute z-40", cls)}
      data-testid={`frame-edge-${edge}`}
    />
  );

  // ---------------------------------------------------------------- media (viewer + video)
  const mediaRef = useRef<MediaHandle>({ api: null, video: null, run: () => undefined });
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [vt, setVt] = useState({ t: 0, d: 0, playing: false, muted: true, vol: 1 });
  useEffect(() => {
    if (!video) return;
    const sync = () => {
      const s = { t: video.currentTime, d: video.duration || 0, playing: !video.paused, muted: video.muted, vol: video.volume };
      setVt(s);
      if (inApp()) void frames.sendState({ id, ...s }).catch(() => undefined);
    };
    const evs = ["timeupdate", "play", "pause", "loadedmetadata", "volumechange", "seeked"];
    evs.forEach((e) => video.addEventListener(e, sync));
    sync();
    return () => evs.forEach((e) => video.removeEventListener(e, sync));
  }, [video, id]);
  useEffect(() => {
    let off: (() => void) | undefined;
    let alive = true;
    void frames
      .onControl(id, (c) => {
        if (c.op === "detach") return setDetached(true);
        if (c.op === "attach") return setDetached(false);
        if (!video) return;
        if (c.op === "playPause") {
          if (video.paused) void video.play().catch(() => undefined);
          else video.pause();
        } else if (c.op === "mute") video.muted = !video.muted;
        else if (c.op === "volume") {
          video.volume = Math.min(1, Math.max(0, c.v));
          if (c.v > 0) video.muted = false;
        }
        else if (c.op === "seek") scrubSeek(video, c.t);
      })
      .then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, [id, video, setDetached]);
  const playPause = () => {
    if (!video) return;
    if (video.paused) void video.play().catch(() => undefined);
    else video.pause();
  };

  // ---------------------------------------------------------------- keys (boards) and wheel
  // Only frames that take the keyboard (boards) have keys; for picture and
  // clip frames everything is on the strip, the right-click menu and the
  // Pinned pictures.
  const setOpacityBy = (d: number) => patch({ opacity: Math.min(1, Math.max(0.05, Math.round((frame.opacity + d) * 100) / 100)) });
  useShortcuts(
    "frame",
    [
      { ...fk("close"), run: close },
      { ...fk("full"), run: toggleFull },
      {
        ...fk("leave-full"),
        run: () => void frames.fullscreen(id, false).then(setFull),
        when: () => full,
      },
      { ...fk("on-top"), run: () => patch({ onTop: !frame.onTop }) },
      { ...fk("through"), run: () => patch({ clickThrough: true }) },
      { ...fk("opacity-down"), run: () => setOpacityBy(-0.1) },
      { ...fk("opacity-up"), run: () => setOpacityBy(0.1) },
      { ...fk("bar"), run: () => setDetached(!detached) },
      { ...fk("menu"), run: () => setMenu({ x: 12, y: 12 }) },
    ],
    takesKeys,
  );
  /** " (T)": a frame key in effect, only for frames that take the keyboard (boards). */
  const k = (id: string) => (takesKeys && keyHint("frame", id) ? ` (${keyHint("frame", id)})` : "");

  const opacityRef = useRef(frame.opacity);
  opacityRef.current = frame.opacity;
  const wrap = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (!e.shiftKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      const d = e.deltaY || e.deltaX;
      const next = Math.min(1, Math.max(0.05, Math.round((opacityRef.current + (d > 0 ? -0.05 : 0.05)) * 100) / 100));
      patch({ opacity: next });
      say(`Opacity ${Math.round(next * 100)}%`);
    };
    el.addEventListener("wheel", wheel, { passive: false, capture: true });
    return () => el.removeEventListener("wheel", wheel, { capture: true });
  }, [patch, say]);

  // A live view of a screen part is free (LiveBody); boards are Lastshot Pro.
  const Body = frame.kind === "board" ? pro.FrameBody : null;

  // ---------------------------------------------------------------- layout
  // The content keeps its size and place while the window grows around it:
  // anchored to the top when the strip is below, to the bottom when above.
  const contentCssH = full ? Math.max(40, winH - STRIP_H) : Math.max(1, Math.min(winH, content.h / dpr));
  const stripAbove = side === "top" && !full;
  const contentStyle: React.CSSProperties = stripAbove ? { bottom: 0, height: contentCssH } : { top: 0, height: contentCssH };
  const stripStyle: React.CSSProperties = full ? { bottom: 0 } : stripAbove ? { bottom: contentCssH } : { top: contentCssH };
  const narrow = winW < 300;
  const stripBtn = "grid h-6 w-6 shrink-0 place-items-center rounded text-white/80 hover:bg-white/12 hover:text-white";

  return (
    <div
      ref={wrap}
      className="group/frame relative h-screen w-screen overflow-hidden"
      onPointerEnter={enter}
      onPointerMove={enter}
      onPointerDown={enter}
      onPointerLeave={leave}
      onContextMenu={(e) => {
        if ((isTextField(e.target) || (e.target as HTMLElement).closest("[data-frame-menu]"))) return;
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      {/* The content: the picture or clip, at the frame's own size. */}
      <div className="absolute inset-x-0" style={contentStyle} data-testid="frame-content">
        {/* Opacity applies to the content only, so the strip stays readable. */}
        <div className="absolute inset-0" style={{ opacity: frame.opacity }}>
          {/* The chosen background (letterbox, see-through pixels). */}
          {lookCss(frame.look).background && <div className="absolute inset-0" style={{ background: lookCss(frame.look).background }} data-testid="frame-bg" />}
          {media ? (
            <MediaBody
              frame={frame}
              say={say}
              onFullscreen={toggleFull}
              handle={mediaRef}
              onVideo={setVideo}
              tools={tools}
              toolTarget={toolTarget}
            />
          ) : frame.kind === "live" ? (
            <LiveBody frame={frame} say={say} />
          ) : Body ? (
            <Suspense fallback={null}>
              <Body frame={frame} status={say} />
            </Suspense>
          ) : (
            <div className="grid h-full place-items-center bg-black/70 p-4 text-center text-[12px] text-white/75" data-testid="frame-not-in-lite"><div className="flex flex-col items-center gap-2"><span>This kind of frame is not in Lite.</span><button type="button" className="rounded border border-white/30 px-2 py-0.5 text-[11px] text-white hover:bg-white/10" onClick={close}>Close frame</button></div></div>
          )}
          {/* Outline and edge shade, so the picture does not blend into the screen behind it. */}
          {!full && lookCss(frame.look).boxShadow && (
            <div className="pointer-events-none absolute inset-0 z-20" style={{ boxShadow: lookCss(frame.look).boxShadow }} data-testid="frame-edge" />
          )}
        </div>

        {/* A faint outline so a see-through frame can be found while the mouse is over it. */}
        {!full && (
          <div className={cn("pointer-events-none absolute inset-0 z-30 border transition-colors", want ? "border-white/25" : "border-transparent")} />
        )}

        {/* Click-through: a small, quiet marker while it is on. */}
        {frame.clickThrough && !peek && (
          <div
            className="pointer-events-none absolute right-1 top-1 z-30 grid h-[18px] w-[18px] place-items-center rounded-full bg-black/55 text-white/80 ring-1 ring-white/20"
            data-testid="frame-through-marker"
          >
            <svg viewBox="0 0 16 16" className="h-3 w-3 fill-none stroke-current" strokeWidth="1.6" strokeLinejoin="round">
              <path d={FI.through} />
            </svg>
          </div>
        )}
        {hintOn && frame.clickThrough && !peek && (
          <div
            className={cn(
              "absolute right-1 top-8 z-40 flex max-w-[260px] items-start gap-1.5 rounded-md bg-black/80 py-1.5 pl-2.5 pr-1 text-[11px] leading-snug text-white shadow-lg transition-opacity duration-700",
              hintFade ? "pointer-events-none opacity-0" : "opacity-100",
            )}
            data-testid="frame-through-hint"
          >
            <span className="pointer-events-none min-w-0 flex-1">
              <b>Click-through is on.</b> Hold <b>Ctrl+Alt</b> over the frame to use it
              {hotkey ? (
                <>
                  , or press <b>{hotkey}</b>
                </>
              ) : null}
              .
            </span>
            <button
              type="button"
              className="shrink-0 rounded px-1.5 text-[13px] leading-none text-white/80 hover:bg-white/15 hover:text-white"
              title="Close this hint"
              aria-label="Close this hint"
              data-testid="frame-through-hint-x"
              onClick={() => setHintOn(false)}
            >
              ×
            </button>
            <button
              type="button"
              className="shrink-0 rounded px-1 text-[10px] text-white/60 underline hover:text-white"
              title="Never show this hint again (Pinned picture menu › Remind me when click-through turns on brings it back)"
              data-testid="frame-through-hint-never"
              onClick={() => {
                saveHintAlways(false);
                setHintOn(false);
              }}
            >
              Never
            </button>
          </div>
        )}

        {status && (
          <StatusPill onClose={() => say("")} testid="frame-status" className="absolute bottom-10 left-1/2 z-50 max-w-[90%] -translate-x-1/2 text-center text-[11px]">
            {status}
            {statusAct && (
              <button
                type="button"
                data-testid="frame-status-action"
                className="ml-2 rounded bg-white/15 px-1.5 py-px font-semibold hover:bg-white/25"
                onClick={() => {
                  const run = statusAct.run;
                  say("");
                  run();
                }}
              >
                {statusAct.label}
              </button>
            )}
          </StatusPill>
        )}

        {/* Resize edges and corners of the content (not in full screen or click-through). */}
        {!full && usable && (
          <>
            {handle("n", "inset-x-3 top-0 h-1.5")}
            {handle("s", "inset-x-3 bottom-0 h-1.5")}
            {handle("w", "inset-y-3 left-0 w-1.5")}
            {handle("e", "inset-y-3 right-0 w-1.5")}
            {handle("nw", "left-0 top-0 h-3 w-3")}
            {handle("ne", "right-0 top-0 h-3 w-3")}
            {handle("sw", "bottom-0 left-0 h-3 w-3")}
            {handle("se", "bottom-0 right-0 h-3 w-3")}
          </>
        )}
      </div>

      {/* The strip: outside the content (the window grows to show it). Detached: it is its own window (FrameBar). */}
      <div
        ref={stripRef}
        className={cn(
          "absolute inset-x-0 z-50 flex flex-col bg-[#14161c] text-white",
          detached && "hidden",
          stripAbove ? "border-b border-white/10" : "border-t border-white/10",
        )}
        style={stripStyle}
        data-testid="frame-strip"
        onPointerEnter={loadHotkey}
        // The wheel on the controls seeks a video (a picture has nothing to scroll).
        onWheel={(e) => {
          const v = document.querySelector("video");
          if (!v || !Number.isFinite(v.duration) || (isTextField(e.target) || (e.target as HTMLElement).closest("[role=slider]"))) return;
          v.currentTime = Math.max(0, Math.min(v.duration, v.currentTime + (e.deltaY > 0 ? 1 : -1) * (e.shiftKey ? 1 : 5)));
        }}
      >
        {peek && frame.clickThrough && (
          <div className="flex items-center gap-1.5 bg-[#5d72db]/30 px-1.5 py-1 text-[11px]" data-testid="frame-peek">
            <span className="min-w-0 flex-1 truncate text-white/85">Clickable while the mouse is here</span>
            <button
              type="button"
              data-testid="frame-peek-off"
              onClick={() => patch({ clickThrough: false })}
              className="shrink-0 rounded bg-[#5d72db] px-2 py-0.5 font-semibold text-white hover:bg-[#6f83ea]"
            >
              Turn off click-through
            </button>
          </div>
        )}
        <div className="flex items-center gap-0.5 pl-1 pr-1" style={{ height: STRIP_H }}>
          <Btn
            title="Hide these controls (they come back when the mouse enters the frame)"
            onClick={() => {
              window.clearTimeout(leaveTimer.current);
              setHover(false);
            }}
          >
            <Icon d="M3 6l5 4 5-4" />
          </Btn>
          <div
            onPointerDown={startDrag("move")}
            onPointerMove={onDragMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onLostPointerCapture={endDrag}
            onDoubleClick={dblFull ? toggleFull : undefined}
            title={`Drag to move (snaps to screen edges and other frames; hold Alt to stop snapping).${dblFull ? " Double-click: full screen." : ""} Right-click: everything.`}
            className="flex h-full min-w-[24px] flex-1 cursor-move items-center gap-1.5 px-1"
            data-testid="frame-grip"
          >
            <span className="h-3 w-1 shrink-0 rounded-sm bg-white/30" />
            {!narrow && <span className="truncate text-[11px] text-white/80">{frame.title}</span>}
          </div>
          {frame.kind === "video" && video && (
            <>
              <button type="button" className={stripBtn} title={vt.playing ? "Pause" : "Play"} onClick={playPause} data-testid="frame-play">
                <Icon d={vt.playing ? FI.pause : FI.play} />
              </button>
              {winW >= 360 && (
                <Slider
                  onDark
                  readout="none"
                  min={0}
                  max={Math.max(0.01, vt.d)}
                  step={0.01}
                  arrowStep={1}
                  fineStep={0.1}
                  unit=" s"
                  format={(t) => fmtTime(t)}
                  value={Math.min(vt.t, vt.d || 0)}
                  onChange={(t) => scrubSeek(video, t)}
                  typeBlocked={TYPE_BLOCKED}
                  className="w-20 shrink"
                  aria-label="Position"
                  title="Position. Drag; arrows 1 s (Shift 0.1 s, Ctrl 10 s)."
                />
              )}
              {winW >= 260 && <span className="shrink-0 px-0.5 font-mono text-[10px] text-white/70">{fmtTime(vt.t)}</span>}
              <button
                type="button"
                className={stripBtn}
                title={vt.muted ? "Sound on" : "Mute"}
                onClick={() => {
                  video.muted = !video.muted;
                }}
              >
                <Icon d={vt.muted ? FI.mute : FI.sound} />
              </button>
              {winW >= 300 && (
                <Knob
                  size={20}
                  onDark
                  readout="none"
                  min={0}
                  max={100}
                  step={1}
                  unit=" %"
                  defaultValue={100}
                  value={vt.muted ? 0 : Math.round(vt.vol * 100)}
                  onChange={(v) => {
                    video.volume = v / 100;
                    video.muted = v === 0;
                  }}
                  typeBlocked={TYPE_BLOCKED}
                  aria-label="Volume"
                  title="Volume. Drag up or down (Shift: fine), double-click: 100 %."
                />
              )}
            </>
          )}
          {winW >= 420 && (
            <div className="flex shrink-0 items-center gap-1 px-1" title="Opacity of the picture (Shift + mouse wheel anywhere on the frame)">
              <span className="text-white/60">
                <Icon d={FI.opacity} />
              </span>
              <Slider onDark readout="none" min={5} max={100} step={1} unit=" %" defaultValue={100} value={Math.round(frame.opacity * 100)} onChange={(v) => patch({ opacity: v / 100 })} typeBlocked={takesKeys ? undefined : TYPE_BLOCKED} className="w-16" aria-label="Opacity" id="frame-opacity" />
              {takesKeys ? (
                // A frame that takes the keyboard: type any value (Enter sets it).
                <>
                  <NumberField
                    value={Math.round(frame.opacity * 100)}
                    min={5}
                    max={100}
                    step={1}
                    digits={0}
                    onChange={(v) => patch({ opacity: Math.round(v) / 100 })}
                    aria-label="Opacity, percent"
                    defaultValue={100}
                    title="Type any opacity from 5 to 100 %"
                    testid="frame-opacity"
                    className="w-7 rounded border border-transparent bg-transparent px-0.5 text-right font-mono text-[10px] text-white/80 hover:border-white/20 focus:border-white/30 focus:bg-black/40 focus:outline-none"
                  />
                  <span className="-ml-1 font-mono text-[10px] text-white/60">%</span>
                </>
              ) : (
                // Picture and clip frames never take the keyboard: presets are in the menu, exact values in Pinned pictures.
                <span className="w-8 text-right font-mono text-[10px] text-white/70" title="Right-click for presets; type an exact value in Lastshot's Pinned pictures">
                  {Math.round(frame.opacity * 100)}%
                </span>
              )}
            </div>
          )}
          {frame.kind === "image" && winW >= 260 && (
            <Btn
              title="Copy the picture (Save picture as… is in the menu)"
              onClick={() => {
                const a = mediaRef.current.api;
                if (a) void a.copyFrame().then(() => say("Copied the picture"), (e) => say(errSentence(e)));
              }}
            >
              <Icon d="M5.5 5.5h7v8h-7zM3.5 10.5v-8h7" />
            </Btn>
          )}
          {media && (
            <Btn title={tools ? "Hide the view tools" : "View tools: zoom, turn, mirror, grid, colour, compare…"} on={tools} onClick={() => setTools(!tools)}>
              <Icon d={FI.tools} />
            </Btn>
          )}
          {winW >= 200 && (
            <Btn title={`Always on top${k("on-top")}`} on={frame.onTop} onClick={() => patch({ onTop: !frame.onTop })}>
              <Icon d={FI.pin} />
            </Btn>
          )}
          <Btn
            title={
              frame.clickThrough
                ? "Click-through is on: turn it off"
                : `Click-through${k("through")}: clicks go to the app below. To get the frame back, hold Ctrl+Alt over it${hotkey ? `, press ${hotkey}` : ""}, or use the tray or Pinned pictures.`
            }
            on={frame.clickThrough}
            onClick={() => patch({ clickThrough: !frame.clickThrough })}
          >
            <Icon d={FI.through} />
          </Btn>
          {winW >= 240 && (
            <Btn title={full ? `Leave full screen${k("full")}${takesKeys ? " or Esc" : ""}` : `Full screen${k("full")}`} on={full} onClick={toggleFull}>
              <Icon d={FI.full} />
            </Btn>
          )}
          <Btn
            title="Everything (or right-click the frame)"
            on={!!menu}
            onClick={(e) => {
              const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
              setMenu(menu ? null : { x: r.left, y: stripAbove ? r.bottom + 2 : Math.max(0, r.top - 4) });
            }}
          >
            <Icon d={FI.more} />
          </Btn>
          {winW >= 220 && (
            <Btn title={`Controls in their own small window (move them anywhere; Pinned pictures in Lastshot controls them too)${k("bar")}`} onClick={() => setDetached(true)}>
              <Icon d="M9 2h5v5M14 2L8 8M7 3H3v10h10V9" />
            </Btn>
          )}
          {frame.kind === "video" && winW >= 200 && (
            <Btn title="Open in the editor (trim, cut, crop, draw, export)" onClick={() => void openInEditor(frame.src)}>
              <Icon d="M2 14l2.5-.5 8-8-2-2-8 8zM9.5 4.5l2 2" />
            </Btn>
          )}
          {winW >= 280 && (
            <Btn title="Hide (bring it back from Pinned pictures or the tray)" onClick={() => patch({ hidden: true })}>
              <Icon d={FI.hide} />
            </Btn>
          )}
          <Btn title={`Close${k("close")}`} onClick={close} className="hover:bg-red-500/70">
            <Icon d={FI.close} />
          </Btn>
        </div>
        {/* The viewer's tool row, when "View tools" is on. */}
        <div ref={setToolTarget} className={cn(!(tools && media) && "hidden")} data-testid="frame-tools" />
      </div>

      {menu && (
        <FrameMenu
          at={menu}
          onClose={() => setMenu(null)}
          frame={frame}
          full={full}
          tools={tools}
          hotkey={hotkey}
          media={media ? mediaRef.current : null}
          say={say}
          video={video}
          patch={patch}
          setTools={setTools}
          toggleFull={toggleFull}
          close={close}
          detached={detached}
          setDetached={setDetached}
        />
      )}
    </div>
  );
}

/** The right-click menu: every action of a frame in one place. */
function FrameMenu({
  at,
  onClose,
  frame,
  full,
  tools,
  hotkey,
  media,
  say,
  video,
  patch,
  setTools,
  toggleFull,
  close,
  detached,
  setDetached,
}: {
  at: { x: number; y: number };
  onClose: () => void;
  frame: Frame;
  full: boolean;
  tools: boolean;
  hotkey: string;
  media: MediaHandle | null;
  say: (m: string) => void;
  video: HTMLVideoElement | null;
  patch: (p: FramePatch) => void;
  setTools: (on: boolean) => void;
  toggleFull: () => void;
  close: () => void;
  detached: boolean;
  setDetached: (on: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState(at);
  const [page, setPage] = useState<"main" | "view" | "look" | "sound">("main");
  // Where this pop-out's sound plays (Pop-outs follow Lastshot unless set).
  const soundKind = thisKind();
  useOutputLists();
  const soundList = useSinkChoices(soundKind);
  // Kept inside the window (it scrolls when the window is small).
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ x: Math.max(4, Math.min(at.x, window.innerWidth - r.width - 4)), y: Math.max(4, Math.min(at.y, window.innerHeight - r.height - 4)) });
  }, [at, page]);
  // Esc, the focus return and the arrow keys: the same layer and menu keys as every other menu.
  usePopupLayer(onClose, ref, true, { capture: true });
  const menuKeys = useMenuKeys(ref, onClose, undefined, false);
  useEffect(() => focusFirstRow(ref.current), [page]);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const blur = () => onClose();
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("blur", blur);
    };
  }, [onClose]);
  const item = (label: string, run: () => void, opts: { on?: boolean; hint?: string; danger?: boolean; testid?: string } = {}): ReactNode => (
    <button
      key={label}
      type="button"
      role="menuitem"
      data-testid={opts.testid}
      onClick={() => {
        onClose();
        run();
      }}
      className={cn(
        "flex w-full items-center gap-2 rounded px-2 py-1 text-left text-[11.5px] outline-none",
        opts.danger ? "text-red-300 hover:bg-red-500/25 focus-visible:bg-red-500/25" : "text-white/85 hover:bg-white/10 focus-visible:bg-white/15",
      )}
    >
      <span className="w-3 text-center text-[10px] text-[#9fb0ff]">{opts.on ? "✓" : ""}</span>
      <span className="flex-1">{label}</span>
      {opts.hint && <span className="font-mono text-[10px] text-white/40">{opts.hint}</span>}
    </button>
  );
  const sep = (key: string) => <div key={key} className="my-1 h-px bg-white/10" />;
  // Long lists live on their own page of the menu (a small pop-out has no
  // room for them all), with a back row on top.
  const more = (label: string, to: "view" | "look" | "sound", testid: string): ReactNode => (
    <button
      key={label}
      type="button"
      role="menuitem"
      data-testid={testid}
      onClick={() => setPage(to)}
      className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-[11.5px] text-white/85 outline-none hover:bg-white/10 focus-visible:bg-white/15"
    >
      <span className="w-3" />
      <span className="flex-1">{label}</span>
      <span className="text-[11px] text-white/40">›</span>
    </button>
  );
  /** A row of small buttons (zoom, turn), each one menu action. */
  const chips = (testid: string, list: [string, string, () => void, boolean, string?][]): ReactNode => (
    <div key={testid} className="flex items-center gap-1 px-2 py-1" data-testid={testid}>
      {list.map(([label, title, go, on, tid]) => (
        <button
          key={label}
          type="button"
          role="menuitem"
          title={title}
          aria-label={title}
          data-testid={tid}
          onClick={() => {
            onClose();
            go();
          }}
          className={cn("min-w-7 flex-1 rounded px-1.5 py-0.5 text-[11px]", on ? "bg-[#5d72db] text-white" : "bg-white/10 text-white/85 hover:bg-white/20")}
        >
          {label}
        </button>
      ))}
    </div>
  );
  const a = media?.api ?? null;
  const run = (cmd: FrameCmd) => media?.run(cmd);
  return (
    <div
      ref={ref}
      data-frame-menu
      data-popup-layer=""
      role="menu"
      onKeyDown={menuKeys}
      className="absolute z-[70] max-h-[calc(100vh-8px)] w-[230px] overflow-y-auto rounded-lg border border-white/15 bg-[#1c1e25] p-1 shadow-2xl"
      style={{ left: pos.x, top: pos.y }}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      data-testid="frame-menu"
    >
      {page !== "main" ? (
        <>
          <button
            type="button"
            role="menuitem"
            onClick={() => setPage("main")}
            className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-[11.5px] text-white/60 outline-none hover:bg-white/10 focus-visible:bg-white/15"
            data-testid="frame-menu-back"
          >
            <span className="w-3 text-center text-[10px]">‹</span>
            <span className="flex-1">{page === "look" ? "Look" : page === "sound" ? "Sound plays on" : "View"}</span>
          </button>
          {sep("back")}
          {page === "view" &&
            a && [
              item("Grey", () => run("gray")),
              item("Grid", () => run("grid")),
              item("Undo", () => void a.undo()),
              item("Reset the view", () => a.resetAll()),
              sep("vt"),
              item("View tools in the strip", () => setTools(!tools), { on: tools, testid: "frame-menu-tools" }),
            ]}
          {page === "sound" && soundList.map((c) => item(c.label, () => pickChoice(soundKind, c), { on: c.on, testid: `frame-menu-sound-${c.key}` }))}
          {page === "look" && (
            <>
              <LookRows
                look={{ ...DEFAULT_LOOK, ...(frame.look ?? {}) }}
                set={(l) => patch({ look: l })}
                variant="menu"
                // While the menu is open the frame keeps the keyboard, so
                // colours can be typed here too.
                typed
              />
              {item("Edge shadow", () => patch({ look: { ...DEFAULT_LOOK, ...(frame.look ?? {}), shadow: !frame.look?.shadow } }), { on: !!frame.look?.shadow, testid: "frame-menu-shadow" })}
              {item("Use this look for new pinned pictures", () => void frames.setDefaultLook({ ...DEFAULT_LOOK, ...(frame.look ?? {}) }).catch(() => undefined), { testid: "frame-menu-look-default" })}
            </>
          )}
        </>
      ) : (
        <>
          {frame.clickThrough && [item("Turn off click-through", () => patch({ clickThrough: false }), { testid: "frame-menu-through-off" }), sep("ct")]}
          {video && [
            item(video.paused ? "Play" : "Pause", () => (video.paused ? void video.play().catch(() => undefined) : video.pause())),
            item(video.muted ? "Sound on" : "Mute", () => {
              video.muted = !video.muted;
            }),
            more("Sound plays on", "sound", "frame-menu-sound"),
            sep("v"),
          ]}
          {a && (
            <>
              {chips("frame-menu-zoom", [
                ["Fit", "Fit", () => a.fit(), a.fitted(), "frame-menu-fit"],
                ["100 %", "100 %", () => a.zoom100(), false],
                ["−", "Zoom out (or the wheel, or Ctrl+drag left / up on the picture)", () => a.zoomBy(1 / 1.5), false],
                ["+", "Zoom in (or the wheel, or Ctrl+drag right / down on the picture)", () => a.zoomBy(1.5), false],
              ])}
              {chips("frame-menu-turn-row", [
                ["⟲", "Turn left 90°", () => a.turn(-90), false],
                ["⟳", "Turn right 90°", () => a.turn(90), false, "frame-menu-turn"],
                ["↔", "Mirror left↔right", () => a.mirror(), false],
                ["↕", "Flip upside down", () => a.flipV(), false],
              ])}
              {more("View", "view", "frame-menu-view")}
              {sep("view")}
              {item("Copy picture", () => void a.copyFrame())}
              {item("Save picture to Screenshots", () => void a.saveFrame(), { testid: "frame-menu-save" })}
              {item(
                "Save picture as…",
                () => {
                  const c = a.frame();
                  if (!c) return say("Nothing to save yet");
                  void saveCanvasAs(c, { stem: frame.title || "Picture", title: "Save picture as" }).then(
                    (p) => p && say(`Saved ${p.split(/[\\/]/).pop()}`),
                    (e) => say(errSentence(e)),
                  );
                },
                { testid: "frame-menu-save-as" },
              )}
              {sep("pic")}
            </>
          )}
          <div className="flex items-center gap-1 px-2 py-1 text-[11px] text-white/60" data-testid="frame-menu-opacity">
            <span className="flex-1">Opacity</span>
            {[100, 75, 50, 25].map((o) => (
              <button
                key={o}
                type="button"
                onClick={() => patch({ opacity: o / 100 })}
                className={cn(
                  "rounded px-1.5 py-0.5 font-mono text-[10px]",
                  Math.round(frame.opacity * 100) === o ? "bg-[#5d72db] text-white" : "bg-white/10 text-white/80 hover:bg-white/20",
                )}
              >
                {o}
              </button>
            ))}
          </div>
          {more("Look: background, outline", "look", "frame-menu-look")}
          {sep("look")}
          {item("Always on top", () => patch({ onTop: !frame.onTop }), { on: frame.onTop })}
          {!frame.clickThrough && item("Click-through", () => patch({ clickThrough: true }), { hint: hotkey || undefined, testid: "frame-menu-through" })}
          {item(full ? "Leave full screen" : "Full screen", toggleFull, { on: full, hint: "double-click" })}
          {item(detached ? "Controls attached to the frame" : "Controls in their own window", () => {
            setDetached(!detached);
            onClose();
          }, { on: detached, testid: "frame-menu-detach" })}
          {item("Remind me when click-through turns on", () => {
            saveHintAlways(!hintAlways());
            onClose();
          }, { on: hintAlways(), testid: "frame-menu-hint" })}
          {!a && media && item("View tools in the strip", () => setTools(!tools), { on: tools, testid: "frame-menu-tools" })}
          {sep("frame")}
          {item("Pinned pictures in Lastshot", () => void frames.showPanel())}
          {item("Hide", () => patch({ hidden: true }))}
          {item("Close", close, { danger: true })}
        </>
      )}
    </div>
  );
}

/** A picture or a playing clip in the viewer; remembers its view and settings. */
function MediaBody({
  frame,
  say,
  onFullscreen,
  handle,
  onVideo,
  tools,
  toolTarget,
}: {
  frame: Frame;
  say: (m: string) => void;
  onFullscreen: () => void;
  handle: React.MutableRefObject<MediaHandle>;
  onVideo: (v: HTMLVideoElement | null) => void;
  tools: boolean;
  toolTarget: HTMLElement | null;
}) {
  const saved = useMemo(() => (frame.view ?? {}) as FrameViewState, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [settings, setSettings] = useState<ViewerSettings>({ ...DEFAULT_SETTINGS, ...(saved.s ?? {}) });
  const [source, setSource] = useState<HTMLImageElement | HTMLVideoElement | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const state = useRef<FrameViewState>({ ...saved, s: settings });
  const saveTimer = useRef(0);
  const dirty = useRef(false);
  // Saves the view (and the panel's badges) now, if anything waits.
  const saveNow = useCallback(() => {
    window.clearTimeout(saveTimer.current);
    if (!dirty.current) return Promise.resolve();
    dirty.current = false;
    return frames.update(frame.id, { view: state.current, badges: badgesOf(state.current) }).catch(() => undefined);
  }, [frame.id]);
  const save = useCallback(
    (p: Partial<FrameViewState>) => {
      state.current = { ...state.current, ...p };
      dirty.current = true;
      window.clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => void saveNow(), 700);
    },
    [saveNow],
  );
  // Before the frame closes or the page goes away, nothing waits.
  useEffect(() => {
    const off = onFlush(saveNow);
    const gone = () => void saveNow();
    window.addEventListener("pagehide", gone);
    window.addEventListener("beforeunload", gone);
    return () => {
      off();
      window.removeEventListener("pagehide", gone);
      window.removeEventListener("beforeunload", gone);
      void saveNow();
    };
  }, [saveNow]);
  const url = useMemo(() => assetUrl(frame.src) || frame.src, [frame.src]);

  // The Pinned pictures in the main window and the menu drive the view (a
  // click-through frame cannot be clicked).
  const api = useRef<ViewerApi | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const run = useCallback(
    (cmd: FrameCmd) => {
      const setS = (s: ViewerSettings) => {
        setSettings(s);
        save({ s });
      };
      const a = api.current;
      const s = settingsRef.current;
      if (cmd === "gray") return setS({ ...s, adjust: { ...s.adjust, grayscale: s.adjust.grayscale >= 0.5 ? 0 : 1 } });
      if (cmd === "grid")
        return setS({ ...s, grid: { ...s.grid, kind: s.grid.kind === "off" ? (s.grid.cols === 4 && s.grid.rows === 4 ? "thirds" : "custom") : "off" } });
      if (!a) return;
      const v = a.getView();
      const st = a.stage();
      const n = naturalSize(sourceRef.current);
      const c = n.w > 0 && n.h > 0 ? n : null;
      const dpr = window.devicePixelRatio || 1;
      const centre = { x: st.w / 2, y: st.h / 2 };
      if (cmd === "zoomIn") a.setView(zoomAt(v, centre, 1.25, dpr));
      else if (cmd === "zoomOut") a.setView(zoomAt(v, centre, 1 / 1.25, dpr, c ? fitView(c, st).scale / 4 : undefined));
      else if (cmd === "fit") a.fit();
      else if (cmd === "actual") a.setView(actualView(st, v, dpr));
      else if (cmd === "flipH") a.setView(flipScreenH(v));
      else if (cmd === "flipV") a.setView(flipScreenV(v));
      else if (cmd === "reset") {
        setS({ ...s, adjust: { ...s.adjust, grayscale: 0 }, grid: { ...s.grid, kind: "off" } });
        if (c) a.setView(fitView(c, st));
      }
    },
    [save],
  );
  handle.current.run = run;
  useEffect(() => {
    let off: (() => void) | undefined;
    let alive = true;
    void frames.onCommand(frame.id, run).then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, [frame.id, run]);

  useEffect(() => {
    if (frame.kind !== "image") return;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => setSource(img);
    img.onerror = () => setError("This picture could not be opened. Was it moved or deleted, or is it a format Lastshot cannot show?");
    img.src = url;
    return () => {
      img.onload = null;
      img.onerror = null;
    };
  }, [frame.kind, url, attempt]);

  const videoRef = useCallback(
    (v: HTMLVideoElement | null) => {
      handle.current.video = v;
      onVideo(v);
      if (!v) return;
      setSource(v);
      v.muted = saved.muted ?? true;
      v.volume = Math.min(1, Math.max(0, saved.vol ?? 1));
      v.addEventListener(
        "loadedmetadata",
        () => {
          if (saved.t && saved.t < v.duration) v.currentTime = saved.t;
          if (saved.playing !== false) void v.play().catch(() => undefined);
        },
        { once: true },
      );
      v.addEventListener("pause", () => save({ t: v.currentTime, playing: false }));
      v.addEventListener("play", () => save({ playing: true }));
      v.addEventListener("volumechange", () => save({ muted: v.muted, vol: v.volume }));
    },
    [save, saved, handle, onVideo],
  );

  const dbl = useMediaDoubleClick();
  const toggle = useCallback(() => {
    const v = source instanceof HTMLVideoElement ? source : null;
    if (!v) return;
    if (v.paused) void v.play().catch(() => undefined);
    else v.pause();
  }, [source]);

  // A remembered view: a fitted one fits again; a zoomed one is scaled from
  // the stage it was made for (a frame restored at another size or DPI). A
  // view handed in without its stage (older saves) starts fitted, keeping
  // its turn and flips.
  const initialFitted = saved.v ? (saved.fit ?? !saved.st) : undefined;

  if (error)
    return (
      <div className="grid h-full place-items-center-safe overflow-y-auto bg-black/70 p-2" data-testid="frame-error">
        <ErrorCard
          tone="dark"
          compact
          title={`Could not ${frame.kind === "video" ? "play" : "open"} ${frame.title}`}
          text={error}
          details={/^[a-z]:[\\/]|^\\\\/i.test(frame.src) ? frame.src : undefined}
          onRetry={() => {
            setError("");
            setAttempt((n) => n + 1);
          }}
          actions={[{ label: "Close", run: () => void closeFrame(frame.id, true).catch((e) => say(errSentence(e))), testid: "frame-error-close" }]}
        />
      </div>
    );
  return (
    <>
      {frame.kind === "video" && (
        <video
          ref={videoRef}
          src={url}
          crossOrigin="anonymous"
          playsInline
          preload="auto"
          onError={() => setError("This clip could not be played. Was it moved or deleted, or is it a format Lastshot cannot play?")}
          className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0"
        />
      )}
      <Viewer
        className="absolute inset-0"
        source={source}
        video={source instanceof HTMLVideoElement ? source : null}
        fps={60}
        name={frame.title}
        nameTemplate={readPrefs().shotName}
        background="none"
        bar={tools && toolTarget ? "show" : "none"}
        barTarget={tools ? toolTarget : null}
        barPlace="bottom"
        videoBar={frame.kind === "video"}
        keys={false}
        follow="scale"
        apiRef={(a: ViewerApi | null) => {
          api.current = a;
          handle.current.api = a;
        }}
        initialView={(saved.v as View | undefined) ?? null}
        initialStage={(saved.st as Size | undefined) ?? null}
        initialFitted={initialFitted}
        onViewChange={(v, st, _c, fitted) => save({ v, st, fit: fitted })}
        settings={settings}
        onSettingsChange={(s) => {
          setSettings(s);
          save({ s });
        }}
        onTap={frame.kind === "video" ? toggle : undefined}
        onDoubleClick={dblHandler(dbl, onFullscreen, toggle)}
        onStatus={say}
      />
    </>
  );
}

/** Hands a clip to the editor (the app-wide queue) and shows the Editor tab in its window. */
async function openInEditor(path: string) {
  postToEditor([path], { mode: "open" });
  await openPage("lastshot://editor");
}
