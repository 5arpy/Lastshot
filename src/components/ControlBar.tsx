import { useEffect, useRef, useState } from "react";
import { CloseX } from "./Popup";
import { lastshot } from "../lib/bridge";
import type { BarState } from "../lib/types";
import type { BarMode } from "../lib/bridge";
import { timeLeftText } from "../lib/recordOptions";
import { useCountdown } from "../lib/useCountdown";
import { errSentence } from "../lib/errors";

/** "Pause (Alt+Shift+R)", or just "Pause" without a key. */
const withKey = (label: string, key?: string | null) => (key ? `${label} (${key})` : label);

/** mm:ss, or h:mm:ss past an hour. */
export function clockTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

function Btn({
  title,
  onClick,
  children,
  tone = "plain",
  disabled,
  onContextMenu,
}: {
  title: string;
  onClick: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  children: React.ReactNode;
  tone?: "plain" | "red" | "on" | "main";
  disabled?: boolean;
}) {
  const tones = {
    plain: "text-white/85 hover:bg-white/10",
    red: "bg-red-500/90 text-white hover:bg-red-500",
    on: "bg-white/15 text-white",
    main: "bg-[#5d72db] text-white hover:bg-[#6f83e6]",
  };
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      onContextMenu={onContextMenu}
      className={`flex h-8 min-w-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2 text-[12px] font-medium transition-colors disabled:opacity-40 ${tones[tone]}`}
    >
      {children}
    </button>
  );
}

const ICON = "h-4 w-4 fill-none stroke-current";

/** 12.3 MB / 1.24 GB */
function sizeText(bytes: number): string {
  if (bytes >= 2 ** 30) return `${(bytes / 2 ** 30).toFixed(2)} GB`;
  return `${(bytes / 2 ** 20).toFixed(bytes >= 1e8 ? 0 : 1)} MB`;
}

/**
 * The small always-on-top bar shown while recording (or always, if chosen in
 * Settings). Windows leaves it out of every capture, so it never appears in
 * recordings, replays or screenshots.
 */
export default function ControlBar() {
  // A notice the user closed stays closed (a different one shows again).
  const [noticeShut, setNoticeShut] = useState<string | null>(null);
  const [state, setState] = useState<BarState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Discard asks once: the first click arms it for a few seconds.
  const [armed, setArmed] = useState(false);
  // Failed reads of the bar state in a row: from the second the bar says it lost contact
  // (a stale recording clock must not pass for the truth).
  const [pollFails, setPollFails] = useState(0);
  const [flash, setFlash] = useState<string | null>(null);
  const [flashShot, setFlashShot] = useState<string | null>(null);
  // How much of the bar shows (0 full, 1 timer only, 2 one tiny button) and whether it is locked: the backend owns both (the collapse key works over a game).
  const [barMode, setBarModeState] = useState<BarMode>({ mode: 0, locked: false });
  const compact = barMode.mode === 1;
  const mini = barMode.mode === 2;
  const locked = barMode.locked;
  // Local clock between backend updates: seconds at `at`.
  const base = useRef({ seconds: 0, at: Date.now() });
  // Nothing to count when nothing is recording: the bar then does not re-render four times a second.
  const counting = useRef(false);
  const [, tick] = useState(0);

  useEffect(() => {
    document.documentElement.style.background = "transparent";
    document.body.style.background = "rgb(24 26 32)";
    const apply = (s: BarState) => {
      setPollFails(0);
      setState(s);
      base.current = { seconds: s.recording?.seconds ?? 0, at: Date.now() };
      counting.current = !!s.recording;
    };
    const poll = () => void lastshot.getBarState().then(apply).catch(() => setPollFails((n) => n + 1));
    poll();
    const off = lastshot.onRecording(apply);
    void lastshot.getBarMode().then(setBarModeState, () => undefined);
    const offMode = lastshot.onBarMode((m) => setBarModeState(m));
    // Re-sync now and then: the backend count is the truth.
    const sync = setInterval(() => {
      if (!document.hidden) poll();
    }, 3000);
    const t = setInterval(() => {
      if (counting.current) tick((n) => n + 1);
    }, 250);
    return () => {
      void off.then((f) => f());
      void offMode.then((f) => f());
      clearInterval(sync);
      clearInterval(t);
    };
  }, []);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      // Stays until it is closed or the next action starts (a timer used to wipe it before it was read).
      setError(errSentence(e));
    } finally {
      setBusy(false);
    }
  };

  const rec = state?.recording ?? null;
  const saved = !rec && state?.finishing == null ? (state?.saved ?? null) : null;
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [saved?.path]);
  // The saved card needs the whole bar.
  useEffect(() => {
    if (saved && (compact || mini)) void lastshot.setBarMode(0);
  }, [saved, compact, mini]);
  // Locked: the bar cannot be dragged (every drag handle of the page stops here).
  useEffect(() => {
    if (!locked) return;
    const stop = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest?.("[data-tauri-drag-region]")) e.stopPropagation();
    };
    window.addEventListener("mousedown", stop, true);
    return () => window.removeEventListener("mousedown", stop, true);
  }, [locked]);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 3500);
    return () => clearTimeout(t);
  }, [armed]);
  useEffect(() => {
    if (!rec) setArmed(false);
  }, [rec]);

  const unmark = (e: React.MouseEvent) => {
    e.preventDefault();
    void run(async () => {
      if (await lastshot.undoMark()) {
        setFlash("Mark removed");
        setTimeout(() => setFlash(null), 1200);
      }
    });
  };
  const mark = () =>
    void run(async () => {
      const n = await lastshot.addMarker();
      setFlash(`Marked (${n})`);
      setTimeout(() => setFlash(null), 1200);
    });
  const sinceUpdate = rec && !rec.paused ? (Date.now() - base.current.at) / 1000 : 0;
  const seconds = base.current.seconds + sinceUpdate;
  const secondsLeft = rec?.seconds_left != null ? Math.max(0, rec.seconds_left - sinceUpdate) : null;
  const countdown = useCountdown(rec ? null : state?.countdown);
  const cancelCountdown = () => void run(() => lastshot.cancelRecordCountdown());

  // Draw on screen over the recorded screen (its own toolbar and keys).
  const drawing = !!state?.drawing;
  const toggleDrawing = () => void run(() => lastshot.setDrawing(!drawing));
  const toggleCompact = (on: boolean) => void lastshot.setBarMode(on ? 1 : 0);
  const keyTitle = (t: string) => withKey(t, state?.hotkeyBars);
  const lockBtn = (
    <Btn
      title={locked ? "Unlock the bar so it can be moved" : "Lock the bar where it is (no accidental drag)"}
      tone={locked ? "on" : "plain"}
      onClick={() => void lastshot.setBarLocked(!locked)}
    >
      <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
        <rect x="3.5" y="7" width="9" height="6.5" rx="1.3" />
        <path d={locked ? "M5.5 7V5a2.5 2.5 0 0 1 5 0v2" : "M5.5 7V5a2.5 2.5 0 0 1 4.9-.7"} strokeLinecap="round" />
      </svg>
    </Btn>
  );
  const [uiInCaptures, setUiInCaptures] = useState(false);
  useEffect(() => {
    void lastshot.getSettings().then((s) => setUiInCaptures(!!s.showUiInCaptures), () => undefined);
  }, []);
  const capBtn = (
    <Btn
      title={uiInCaptures ? "Lastshot's bars are drawn into screenshots and recordings (click: leave them out)" : "Lastshot's bars are left out of screenshots and recordings (click: draw them in, for a tutorial)"}
      tone={uiInCaptures ? "on" : "plain"}
      onClick={() => void lastshot.updateSettings({ showUiInCaptures: !uiInCaptures }).then((s) => setUiInCaptures(!!s.showUiInCaptures), () => undefined)}
    >
      <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
        <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" strokeLinejoin="round" />
        <circle cx="8" cy="8" r="1.8" />
        {!uiInCaptures && <path d="M2.5 13.5l11-11" strokeLinecap="round" />}
      </svg>
    </Btn>
  );
  const miniBtn = (
    <Btn title={keyTitle("Collapse to a tiny button (it covers nothing; click it to bring the bar back)")} onClick={() => void lastshot.setBarMode(2)}>
      <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
        <rect x="9" y="9" width="5" height="5" rx="1.2" />
        <path d="M2.5 2.5l4 4M2.5 2.5v3M2.5 2.5h3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </Btn>
  );
  // At a recorded area the bar is short: Stop first, then what is used while recording.
  const atArea = !!state?.atArea;
  const snap = () =>
    void run(async () => {
      const done = await lastshot.snapRecording();
      if (done) {
        setFlashShot(done.copied ? "Copied" : "Saved");
        setTimeout(() => setFlashShot(null), 1400);
      }
    });

  if (mini) {
    // One tiny button: the recording's dot (or the bar's mark); a click brings the whole bar back, the border drags it.
    return (
      <div data-tauri-drag-region className="grid h-screen w-screen select-none place-items-center overflow-hidden bg-[rgb(24,26,32)]">
        <button
          type="button"
          title={keyTitle(rec ? `Recording ${clockTime(seconds)}: show the whole bar` : "Show the whole bar")}
          aria-label="Show the whole bar"
          onClick={() => void lastshot.toggleBarCollapsed()}
          className="grid h-[26px] w-[30px] place-items-center rounded-md text-white/85 hover:bg-white/10"
          data-testid="bar-mini"
        >
          {rec ? (
            <span className={`h-3 w-3 rounded-full ${rec.paused ? "bg-amber-400" : "animate-pulse bg-red-500"}`} />
          ) : (
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <path d="M3 5.5h10M3 8h10M3 10.5h6" strokeLinecap="round" />
            </svg>
          )}
        </button>
      </div>
    );
  }

  if (compact) {
    return (
      <div
        data-tauri-drag-region
        className="flex h-screen w-screen select-none items-center gap-1 overflow-hidden bg-[rgb(24,26,32)] px-1.5 text-white"
      >
        <span data-tauri-drag-region className="cursor-grab px-0.5 text-white/35" title="Drag to move (it stays there) · double-click: back to the corner" onDoubleClick={() => void window.__TAURI__?.core.invoke("reset_bar_position").catch(() => undefined)}>
          ⋮⋮
        </span>
        <span data-tauri-drag-region className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-[13px] tabular-nums">
          {pollFails >= 2 ? (
            <span className="font-sans text-[11px] text-amber-300" title="Could not reach Lastshot: show the whole bar to retry" role="alert">
              No contact
            </span>
          ) : rec ? (
            <>
              <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${rec.paused ? "bg-amber-400" : "animate-pulse bg-red-500"}`} />
              {clockTime(seconds)}
              {rec.notice && (
                <span className="font-sans font-bold text-amber-300" title={rec.notice}>
                  !
                </span>
              )}
            </>
          ) : countdown != null ? (
            <span className="font-sans text-[12px] text-white/85" title="Recording starts in…">
              In <span className="font-mono font-semibold">{countdown}</span>…
            </span>
          ) : state?.finishing != null ? (
            <span className="font-sans text-[11px] text-white/70">Saving…</span>
          ) : (
            <span className="font-sans text-[11px] text-white/60">Lastshot</span>
          )}
        </span>
        {countdown != null && !rec && (
          <Btn title="Cancel the countdown (the recording does not start)" onClick={cancelCountdown}>
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
            </svg>
          </Btn>
        )}
        <Btn title="Show the whole bar" onClick={() => toggleCompact(false)}>
          <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
            <path d="M3 6l5 5 5-5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </Btn>
      </div>
    );
  }

  return (
    <div
      data-tauri-drag-region
      className="flex h-screen w-screen select-none items-center gap-1 overflow-hidden bg-[rgb(24,26,32)] px-1.5 text-white"
    >
      <span data-tauri-drag-region className="cursor-grab px-1 text-white/35" title="Drag to move (it stays there) · double-click: back to the corner" onDoubleClick={() => void window.__TAURI__?.core.invoke("reset_bar_position").catch(() => undefined)}>
        ⋮⋮
      </span>

      {error ? (
        <span className="flex min-w-0 flex-1 items-center gap-1 text-[11px] text-amber-300" title={error} role="alert">
          <span className="min-w-0 flex-1 truncate">{error}</span>
          <CloseX onClick={() => setError(null)} className="h-5 w-5 text-amber-300" />
        </span>
      ) : pollFails >= 2 ? (
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] text-amber-300" role="alert" data-testid="bar-lost">
          <span className="min-w-0 flex-1 truncate" title="The bar cannot read what Lastshot is doing, so the time and state shown may be out of date.">
            Could not reach Lastshot
          </span>
          <Btn
            title="Try to reach Lastshot again"
            onClick={() =>
              void lastshot
                .getBarState()
                .then((s) => {
                  setPollFails(0);
                  setState(s);
                  base.current = { seconds: s.recording?.seconds ?? 0, at: Date.now() };
                  counting.current = !!s.recording;
                })
                .catch(() => undefined)
            }
          >
            Retry
          </Btn>
        </span>
      ) : saved ? (
        <div
          className="flex min-w-0 flex-1 items-center gap-1"
          onMouseEnter={() => void lastshot.keepSavedCard(true)}
          onMouseLeave={() => void lastshot.keepSavedCard(false)}
          data-testid="bar-saved"
        >
          {/* Dragging the name drags the file itself: into a chat, a folder, an upload box. */}
          <span
            draggable
            onDragStart={(e) => {
              e.preventDefault();
              void lastshot.keepSavedCard(true);
              void lastshot.startClipDrag(saved.path).catch(() => undefined);
            }}
            className="flex min-w-0 flex-1 cursor-grab items-center gap-1.5 rounded-md px-1 py-1.5 text-[12px] hover:bg-white/10 active:cursor-grabbing"
            title={`${saved.fileName} · ${saved.width}×${saved.height}
Drag it into a chat or a folder`}
            data-testid="bar-saved-drag"
          >
            <svg viewBox="0 0 16 16" className="h-4 w-4 shrink-0 fill-none stroke-emerald-400" strokeWidth="2">
              <path d="M3 8.5l3.2 3L13 4.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="font-medium">Saved</span>
            <span className="truncate font-mono text-[11px] tabular-nums text-white/55">
              {clockTime(saved.seconds)} · {sizeText(saved.bytes)}
            </span>
          </span>
          <Btn
            title="Copy the recording: paste it in a chat or a folder"
            tone="main"
            onClick={() =>
              void run(async () => {
                await lastshot.copyClip(saved.path);
                setCopied(true);
              })
            }
          >
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <path d="M5.5 5.5h7v8h-7zM3.5 10.5v-8h7" strokeLinejoin="round" />
            </svg>
            {copied ? "Copied" : "Copy"}
          </Btn>
          <Btn
            title="Open it in Lastshot"
            onClick={() =>
              void run(async () => {
                await lastshot.openInLastshot(saved.path);
                await lastshot.dismissSavedCard();
              })
            }
          >
            Open
          </Btn>
          <Btn title="Show it in its folder" onClick={() => void run(() => lastshot.revealClip(saved.path))}>
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <path d="M2 4.5h4l1.5 1.5H14v6.5H2z" strokeLinejoin="round" />
            </svg>
          </Btn>
          <Btn title="Close" onClick={() => void lastshot.dismissSavedCard()}>
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
            </svg>
          </Btn>
        </div>
      ) : state?.finishing != null ? (
        <span className="flex min-w-0 flex-1 items-center gap-2 text-[12px] text-white/85">
          <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-[#6b80e4]" />
          {state.finishingLabel ?? "Saving the recording"}…
          {state.finishingLabel?.startsWith("Cutting") && ` ${Math.round(state.finishing * 100)}%`}
          {state.finishingLabel?.startsWith("Cutting") && (
            <button
              type="button"
              title="Stop cutting and keep the whole screen (the record key does the same)"
              className="ml-auto rounded-md border border-white/20 px-2 py-0.5 text-[11px] text-white/85 hover:bg-white/10"
              onClick={() => void lastshot.cancelAreaCrop()}
            >
              Cancel
            </button>
          )}
        </span>
      ) : countdown != null && !rec ? (
        <>
          <span data-tauri-drag-region className="flex items-center gap-2 text-[13px] font-medium">
            <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-red-500" />
            Recording in
            <span className="min-w-[1.2em] font-mono text-[17px] font-semibold tabular-nums" aria-live="polite">
              {countdown}
            </span>
          </span>
          <Btn title="Cancel the countdown (the recording does not start)" tone="red" onClick={cancelCountdown} disabled={busy}>
            Cancel
          </Btn>
        </>
      ) : rec && atArea ? (
        <>
          <span
            data-tauri-drag-region
            role="timer"
            className="flex min-w-[64px] shrink-0 items-center gap-1.5 pr-1 font-mono text-[13px] tabular-nums"
            title={`Recording this area (${state?.area ?? ""}). ${sizeText(rec.bytes ?? state?.bytes ?? 0)} so far${secondsLeft != null ? `, stops by itself in about ${timeLeftText(secondsLeft).replace(/ left$/, "")}` : ""}.${rec.notice ? ` ${rec.notice}` : ""}`}
            data-testid="bar-timer"
          >
            <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${rec.paused ? "bg-amber-400" : "animate-pulse bg-red-500"}`} />
            {clockTime(seconds)}
            {rec.notice && <span className="font-sans font-bold text-amber-300">!</span>}
          </span>
          <Btn
            title={withKey("Stop and save", state?.hotkeyRecord)}
            tone="red"
            onClick={() => void run(() => lastshot.stopRecording())}
            disabled={busy}
          >
            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-current"><rect x="3" y="3" width="10" height="10" rx="1.5" /></svg>
            Stop
          </Btn>
          <Btn
            title={withKey(rec.paused ? "Resume" : "Pause", state?.hotkeyPause)}
            onClick={() => void run(() => lastshot.pauseRecording(!rec.paused))}
            disabled={busy}
          >
            {rec.paused ? (
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><path d="M5 3.5v9l7-4.5z" /></svg>
            ) : (
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><path d="M4.5 3h2.5v10H4.5zM9 3h2.5v10H9z" /></svg>
            )}
          </Btn>
          <Btn
            title="Re-snip: throw this recording away and pick the area again (the same area is selected, to move or resize it)"
            onClick={() => void run(() => lastshot.resnipRecording())}
            disabled={busy}
          >
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5" strokeLinecap="round">
              <path d="M2 5V3a1 1 0 0 1 1-1h2M11 2h2a1 1 0 0 1 1 1v2M14 11v2a1 1 0 0 1-1 1h-2M5 14H3a1 1 0 0 1-1-1v-2" />
              <path d="M10.5 6.5A3 3 0 1 0 11 9M10.8 4.6v2h-2" />
            </svg>
          </Btn>
          {state?.areaMovable && (
            <Btn
              title={state.areaLocked ? "Unlock the frame: drag it (or its grip) to move the recorded area" : "Lock the frame: it cannot be moved and clicks go through it"}
              tone={state.areaLocked ? "on" : "plain"}
              onClick={() => void run(() => lastshot.setAreaLocked(!state.areaLocked))}
              disabled={busy}
            >
              <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5" strokeLinecap="round">
                <rect x="3.5" y="7" width="9" height="6.5" rx="1.2" />
                <path d={state.areaLocked ? "M5.5 7V5a2.5 2.5 0 0 1 5 0v2" : "M5.5 7V5a2.5 2.5 0 0 1 4.9-.7"} />
              </svg>
            </Btn>
          )}
          <span className="mx-0.5 h-5 w-px shrink-0 bg-white/15" />
          {state?.micOn && (
            <Btn
              title={withKey(state.micMuted ? "Unmute mic in clips" : "Mute mic in clips", state.hotkeyRecMic)}
              tone={state.micMuted ? "on" : "plain"}
              onClick={() => void run(() => lastshot.setMicMuted(!state.micMuted))}
            >
              <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
                <rect x="5.5" y="2" width="5" height="8" rx="2.5" />
                <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5" strokeLinecap="round" />
                {state.micMuted && <path d="M2.5 2.5l11 11" strokeLinecap="round" className="stroke-red-400" />}
              </svg>
            </Btn>
          )}
          <Btn
            title={drawing ? "Stop drawing (Esc in it does too; the recording goes on)" : "Draw on the screen: pen, arrows, boxes, text (the drawings are in the recording)"}
            tone={drawing ? "on" : "plain"}
            onClick={toggleDrawing}
            disabled={busy}
          >
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <path d="M10.5 2.5l3 3L6 13H3v-3z M9 4l3 3" strokeLinejoin="round" />
            </svg>
          </Btn>
          <Btn title="Screenshot of the area as it is now (saved and copied; the recording goes on)" onClick={snap} disabled={busy}>
            {flashShot ?? (
              <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
                <path d="M2 5h3l1.5-2h3L11 5h3v8H2z" strokeLinejoin="round" />
                <circle cx="8" cy="9" r="2.5" />
              </svg>
            )}
          </Btn>
          <Btn title={withKey("Mark this moment (right-click takes back the last mark)", state?.hotkeyMark)} onClick={mark} onContextMenu={unmark} disabled={busy}>
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <path d="M4 14V2.5M4 3h8l-2 3 2 3H4" strokeLinejoin="round" />
            </svg>
            {flash ?? (state?.markers ? state.markers : null)}
          </Btn>
          <Btn
            title={armed ? "Click again to delete this recording" : "Stop and delete: click twice"}
            tone={armed ? "red" : "plain"}
            onClick={() => (armed ? void run(() => lastshot.discardRecording()) : setArmed(true))}
            disabled={busy}
          >
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            {armed && "Delete?"}
          </Btn>
        </>
      ) : rec ? (
        <>
          <span data-tauri-drag-region role="timer" className="flex min-w-[78px] items-center gap-1.5 font-mono text-[13px] tabular-nums">
            <span className={`h-2.5 w-2.5 rounded-full ${rec.paused ? "bg-amber-400" : "animate-pulse bg-red-500"}`} />
            {clockTime(seconds)}
          </span>
          <span data-tauri-drag-region className="flex min-w-0 max-w-[118px] flex-col leading-tight text-[10px] text-white/50">
            {rec.notice && rec.notice !== noticeShut ? (
              <span data-tauri-drag-region className="flex items-center gap-0.5 font-medium text-amber-300" title={rec.notice} role="status">
                <span className="truncate">⚠ {rec.notice}</span>
                <CloseX onClick={() => setNoticeShut(rec.notice ?? null)} className="h-4 w-4 text-amber-300" />
              </span>
            ) : (
              <span data-tauri-drag-region className="truncate" title={state?.area ? "Recording only this area" : "Recording the whole screen"}>
                {state?.area ?? "Full screen"}
              </span>
            )}
            <span
              data-tauri-drag-region
              className={`truncate ${secondsLeft != null && secondsLeft < 60 ? "text-amber-300" : ""}`}
              title={`File size so far: ${sizeText(rec.bytes ?? state?.bytes ?? 0)}${secondsLeft != null ? `. Stops by itself in about ${timeLeftText(secondsLeft).replace(/ left$/, "")}.` : ""}`}
            >
              {secondsLeft != null ? timeLeftText(secondsLeft) : sizeText(rec.bytes ?? state?.bytes ?? 0)}
            </span>
          </span>
          <Btn
            title={withKey(rec.paused ? "Resume" : "Pause", state?.hotkeyPause)}
            onClick={() => void run(() => lastshot.pauseRecording(!rec.paused))}
            disabled={busy}
          >
            {rec.paused ? (
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><path d="M5 3.5v9l7-4.5z" /></svg>
            ) : (
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><path d="M4.5 3h2.5v10H4.5zM9 3h2.5v10H9z" /></svg>
            )}
          </Btn>
          <Btn title={withKey("Mark this moment (right-click takes back the last mark)", state?.hotkeyMark)} onClick={mark} onContextMenu={unmark} disabled={busy}>
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <path d="M4 14V2.5M4 3h8l-2 3 2 3H4" strokeLinejoin="round" />
            </svg>
            {flash ?? (state?.markers ? state.markers : null)}
          </Btn>
          <Btn
            title={drawing ? "Close Draw on screen (Esc in it does too)" : "Draw on screen: pen, shapes, text, the same shortcuts as in the capture hub (the drawings are in the recording)"}
            tone={drawing ? "on" : "plain"}
            onClick={toggleDrawing}
            disabled={busy}
          >
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <path d="M10.5 2.5l3 3L6 13H3v-3z M9 4l3 3" strokeLinejoin="round" />
            </svg>
          </Btn>
          <Btn
            title={withKey("Stop and save", state?.hotkeyRecord)}
            tone="red"
            onClick={() => void run(() => lastshot.stopRecording())}
            disabled={busy}
          >
            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-current"><rect x="3" y="3" width="10" height="10" rx="1.5" /></svg>
            Stop
          </Btn>
          <Btn
            title={armed ? "Click again to delete this recording" : "Stop and delete: click twice"}
            tone={armed ? "red" : "plain"}
            onClick={() => (armed ? void run(() => lastshot.discardRecording()) : setArmed(true))}
            disabled={busy}
          >
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            {armed && "Delete?"}
          </Btn>
        </>
      ) : (
        <>
          <Btn
            title={withKey("Record the screen", state?.hotkeyRecord)}
            onClick={() => void run(() => lastshot.startRecording())}
            disabled={busy}
          >
            <span className="h-2.5 w-2.5 rounded-full bg-red-500" />
            Record
          </Btn>
          <Btn title="Pick an area or window, then record only that" onClick={() => void run(() => lastshot.startSnip("rec"))} disabled={busy}>
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <path d="M2 5V3a1 1 0 0 1 1-1h2M11 2h2a1 1 0 0 1 1 1v2M14 11v2a1 1 0 0 1-1 1h-2M5 14H3a1 1 0 0 1-1-1v-2" strokeLinecap="round" />
              <circle cx="8" cy="8" r="2.2" className="fill-red-500 stroke-none" />
            </svg>
            Area
          </Btn>
          <Btn
            title={withKey("Save the last moments", state?.hotkeySave)}
            onClick={() => void run(() => lastshot.saveInstantReplay(undefined, "bar"))}
            disabled={busy || !state?.replayOn}
          >
            Save replay
          </Btn>
        </>
      )}

      {!saved && <span data-tauri-drag-region className="flex-1 self-stretch" />}

      {!saved && capBtn}
      {!saved && lockBtn}
      {!saved && miniBtn}
      {atArea && !saved && (
        <Btn title="Make the bar small (timer only)" onClick={() => toggleCompact(true)}>
          <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
            <path d="M4 8h8" strokeLinecap="round" />
          </svg>
        </Btn>
      )}
      {!atArea && !saved && state?.micOn && (
        <Btn
          title={withKey(state.micMuted ? "Unmute mic in clips" : "Mute mic in clips", state.hotkeyRecMic)}
          tone={state.micMuted ? "on" : "plain"}
          onClick={() => void run(() => lastshot.setMicMuted(!state.micMuted))}
        >
          <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
            <rect x="5.5" y="2" width="5" height="8" rx="2.5" />
            <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5" strokeLinecap="round" />
            {state.micMuted && <path d="M2.5 2.5l11 11" strokeLinecap="round" className="stroke-red-400" />}
          </svg>
        </Btn>
      )}
      {!atArea && !saved && (
        <>
          <Btn title={withKey("Screenshot", state?.hotkeySnip)} onClick={() => void run(() => lastshot.startSnip())}>
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <path d="M2 5V3a1 1 0 0 1 1-1h2M11 2h2a1 1 0 0 1 1 1v2M14 11v2a1 1 0 0 1-1 1h-2M5 14H3a1 1 0 0 1-1-1v-2" strokeLinecap="round" />
            </svg>
          </Btn>
          <Btn title="Open Lastshot" onClick={() => void lastshot.showMainWindow()}>
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <rect x="2" y="3" width="12" height="10" rx="1.5" />
              <path d="M2 6h12" />
            </svg>
          </Btn>
          <Btn title="Make the bar small (timer only)" onClick={() => toggleCompact(true)}>
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <path d="M4 8h8" strokeLinecap="round" />
            </svg>
          </Btn>
          <Btn title="Hide the bar (bring it back from Home or the tray)" onClick={() => void lastshot.hideBar()}>
            <svg viewBox="0 0 16 16" className={ICON} strokeWidth="1.5">
              <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
            </svg>
          </Btn>
        </>
      )}
    </div>
  );
}
