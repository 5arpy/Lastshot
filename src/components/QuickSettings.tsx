import { useEffect, useRef, useState } from "react";
import { useFitInWindow } from "../lib/popupDismiss";
import { lastshot } from "../lib/bridge";
import { QUALITIES, bitrateText, lengthText, matchQuality, qualityBitrate, sizePerMinuteText } from "../lib/quality";
import type { AppSettings, AudioDevice, MonitorInfo, WindowInfo } from "../lib/types";
import { sourceLabel } from "./SourcePicker";
import { cn } from "../utils/cn";

/**
 * The settings people change most, one click away: quality, frames a
 * second, how much the instant replay keeps, which sounds are recorded and
 * which screen. Each is a small chip that opens a short list (typed values
 * too) with an "Advanced…" link to its place in Settings. The same settings
 * as in Settings, only closer: on Home next to the status, and in the
 * Alt+S hub.
 */

export type QuickKind = "quality" | "fps" | "keep" | "sound" | "screen" | "countdown";

interface Props {
  settings: AppSettings;
  /** The picture the engine encodes now (for what a quality means in Mbit/s). */
  picture?: { width: number; height: number };
  onPatch: (patch: Partial<AppSettings>) => void | Promise<unknown>;
  /** Opens Settings at a section ("recording", "sound", ...). */
  onAdvanced: (section: string) => void;
  /** "app": the main window's theme. "overlay": dark glass over the screen. */
  tone?: "app" | "overlay";
  which?: QuickKind[];
  /** Which way the lists open ("up" when the chips sit at the bottom of a panel). */
  drop?: "down" | "up";
  className?: string;
}

const FPS = [30, 60, 120];
const COUNTDOWNS = [0, 3, 5, 10];
const KEEP = [15, 30, 60, 120, 300, 600];

const TONES = {
  app: {
    chip: "border-line bg-surface-2 text-ink-2 hover:border-accent/60 hover:text-ink",
    chipOpen: "border-accent/70 text-ink",
    dim: "text-ink-3",
    pop: "border-line bg-surface text-ink shadow-xl",
    item: "hover:bg-surface-2",
    itemOn: "bg-accent/15 text-accent-fg",
    field: "border-line bg-surface-2 text-ink",
    rule: "bg-line",
    link: "text-accent-fg hover:underline",
  },
  overlay: {
    chip: "border-white/12 bg-white/[0.06] text-white/85 hover:border-white/30 hover:bg-white/10",
    chipOpen: "border-[#5d72db] bg-white/10 text-white",
    dim: "text-white/50",
    pop: "border-white/10 bg-[#1c1e25] text-white shadow-2xl",
    item: "hover:bg-white/10",
    itemOn: "bg-[#5d72db]/25 text-white",
    field: "border-white/15 bg-black/30 text-white",
    rule: "bg-white/10",
    link: "text-[#9fb0ff] hover:underline",
  },
} as const;

/** A chip's list: kept fully inside the window (a chip near an edge would clip it). */
function QuickPop({ className, children }: { className: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useFitInWindow(ref, true);
  return (
    <div ref={ref} className={className} data-testid="quick-pop">
      {children}
    </div>
  );
}

export default function QuickSettings({ settings, picture, onPatch, onAdvanced, tone = "app", which, drop = "down", className }: Props) {
  const t = TONES[tone];
  const [open, setOpen] = useState<QuickKind | null>(null);
  const [monitors, setMonitors] = useState<MonitorInfo[] | null>(null);
  const [mics, setMics] = useState<AudioDevice[] | null>(null);
  const [monApply, setMonApply] = useState(false);
  const [windows, setWindows] = useState<WindowInfo[] | null>(null);
  const root = useRef<HTMLDivElement | null>(null);
  const kinds: QuickKind[] = which ?? ["quality", "fps", "keep", "sound", "screen"];

  // A click anywhere else, or Escape, closes the open list.
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(null);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(null);
      }
    };
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [open]);

  // Lists that come from the PC are read when their chip first opens.
  useEffect(() => {
    if (open === "screen" && !monitors) void lastshot.getMonitors().then(setMonitors).catch(() => setMonitors([]));
    if (open !== "screen") setMonApply(false);
    if (open === "screen") void lastshot.listWindows().then(setWindows).catch(() => setWindows([]));
    if (open === "sound" && !mics) void lastshot.getAudioInputDevices().then(setMics).catch(() => setMics([]));
  }, [open, monitors, mics]);

  const w = picture?.width ?? 0;
  const h = picture?.height ?? 0;
  const fps = settings.targetFps;
  const quality = settings.rateControl === "cqp" ? "custom" : matchQuality(settings.bitrateKbps, w, h, fps);
  const patch = (p: Partial<AppSettings>, close = true) => {
    void onPatch(p);
    if (close) setOpen(null);
  };
  const advanced = (section: string) => {
    setOpen(null);
    onAdvanced(section);
  };

  const chip = (kind: QuickKind, label: React.ReactNode, title: string) => (
    <button
      type="button"
      title={title}
      aria-expanded={open === kind}
      data-testid={`quick-${kind}`}
      onClick={() => setOpen(open === kind ? null : kind)}
      className={cn(
        "flex h-7 items-center gap-1 whitespace-nowrap rounded-md border px-2 text-[12px] transition-colors",
        t.chip,
        open === kind && t.chipOpen,
      )}
    >
      {label}
      <span className={cn("text-[9px]", t.dim)}>▾</span>
    </button>
  );
  const pop = (children: React.ReactNode, width = "w-64") => (
    <QuickPop className={cn("absolute left-0 z-40 rounded-lg border p-1 text-[12px]", drop === "up" ? "bottom-full mb-1" : "top-full mt-1", width, t.pop)}>{children}</QuickPop>
  );
  const item = (on: boolean, label: React.ReactNode, run: () => void, sub?: React.ReactNode, key?: string) => (
    <button
      key={key}
      type="button"
      onClick={run}
      className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left", on ? t.itemOn : t.item)}
    >
      <span className="w-3 shrink-0 text-center text-[10px]">{on ? "●" : ""}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate">{label}</span>
        {sub && <span className={cn("block text-[11px] leading-snug", on ? "opacity-80" : t.dim)}>{sub}</span>}
      </span>
    </button>
  );
  const more = (section: string) => (
    <>
      <div className={cn("my-1 h-px", t.rule)} />
      <button type="button" onClick={() => advanced(section)} className={cn("w-full rounded-md px-2 py-1.5 text-left", t.link)}>
        Advanced…
      </button>
    </>
  );
  /** A typed value under a list: Enter or leaving the field sets it. */
  const typed = (label: string, value: number, unit: string, min: number, max: number, commit: (v: number) => void, step = 1) => (
    <label className={cn("flex items-center gap-2 px-2 py-1.5", t.dim)}>
      <span className="flex-1">{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        defaultValue={value}
        key={value}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
        onBlur={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v) && v !== value) commit(Math.min(max, Math.max(min, v)));
        }}
        className={cn("h-7 w-20 rounded-md border px-1.5 text-right outline-none", t.field)}
      />
      <span className="w-12">{unit}</span>
    </label>
  );

  const sound =
    settings.captureSystemAudio && settings.captureMicrophone
      ? "PC + mic"
      : settings.captureSystemAudio
        ? "PC sound"
        : settings.captureMicrophone
          ? "Mic only"
          : "No sound";

  return (
    <div ref={root} className={cn("flex flex-wrap items-center gap-1.5", className)} data-testid="quick-settings">
      {kinds.includes("quality") && (
        <div className="relative">
          {chip(
            "quality",
            <>
              <span className={t.dim}>Quality</span>
              {quality === "custom" ? (settings.rateControl === "cqp" ? `CQ ${settings.cqpLevel}` : bitrateText(settings.bitrateKbps)) : QUALITIES.find((q) => q.id === quality)!.label}
            </>,
            "Picture quality of replays and recordings",
          )}
          {open === "quality" &&
            pop(
              <>
                {QUALITIES.map((q) => {
                  const kbps = qualityBitrate(q.id, w, h, fps);
                  return item(
                    quality === q.id,
                    q.label,
                    () => patch({ bitrateKbps: kbps, ...(settings.rateControl === "cqp" ? { rateControl: "vbr" as const } : {}) }),
                    `${q.what}. ${bitrateText(kbps)}, ${sizePerMinuteText(kbps)}.`,
                    q.id,
                  );
                })}
                {typed("Or type it", Math.round(settings.bitrateKbps / 100) / 10, "Mbit/s", 1, 150, (v) => patch({ bitrateKbps: Math.round(v * 1000) }), 0.5)}
                {more("recording")}
              </>,
              "w-80",
            )}
        </div>
      )}

      {kinds.includes("fps") && (
        <div className="relative">
          {chip("fps", `${fps} fps`, "Frames a second of replays and recordings")}
          {open === "fps" &&
            pop(
              <>
                {FPS.map((f) => item(fps === f, `${f} fps`, () => patch({ targetFps: f }), f === 30 ? "Lightest on the PC" : f === 60 ? "Smooth: the usual choice" : "For slow motion and fast games", String(f)))}
                {typed("Or type it", fps, "fps", 1, 240, (v) => patch({ targetFps: Math.round(v) }))}
                {more("recording")}
              </>,
              "w-60",
            )}
        </div>
      )}

      {kinds.includes("keep") && (
        <div className="relative">
          {chip(
            "keep",
            <>
              <span className={t.dim}>Keeps</span>
              {lengthText(settings.bufferSeconds)}
            </>,
            "How much the instant replay keeps (what a save gives you)",
          )}
          {open === "keep" &&
            pop(
              <>
                <div className="grid grid-cols-3 gap-1 p-1">
                  {KEEP.map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => patch({ bufferSeconds: s })}
                      className={cn("rounded-md px-2 py-1.5 text-center", settings.bufferSeconds === s ? t.itemOn : t.item)}
                    >
                      {lengthText(s)}
                    </button>
                  ))}
                </div>
                {typed("Or type it", Math.round(settings.bufferSeconds / 6) / 10, "minutes", 0.1, 60, (v) => patch({ bufferSeconds: Math.round(v * 60) }), 0.5)}
                {more("recording")}
              </>,
              "w-60",
            )}
        </div>
      )}

      {kinds.includes("sound") && (
        <div className="relative">
          {chip(
            "sound",
            <>
              <span className={t.dim}>Audio</span>
              {sound}
            </>,
            "Which sounds go into replays and recordings",
          )}
          {open === "sound" &&
            pop(
              <>
                {item(settings.captureSystemAudio, "PC sound", () => patch({ captureSystemAudio: !settings.captureSystemAudio }, false), "Everything your PC plays: the game, voice chat, music")}
                {item(settings.captureMicrophone, "Microphone", () => patch({ captureMicrophone: !settings.captureMicrophone }, false), "Your voice")}
                {settings.captureMicrophone && (
                  <label className={cn("flex items-center gap-2 px-2 py-1.5", t.dim)}>
                    <span>Mic</span>
                    <select
                      value={settings.micDeviceId ?? ""}
                      onChange={(e) => patch({ micDeviceId: e.target.value || null }, false)}
                      className={cn("h-7 min-w-0 flex-1 rounded-md border px-1 outline-none", t.field)}
                    >
                      <option value="">Windows default</option>
                      {(mics ?? []).map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <div className={cn("mx-2 mt-1 border-t px-0 pt-1.5 text-[11px]", t.dim)}>When a clip is saved</div>
                {item(settings.playSaveSound, "Play a chime", () => patch({ playSaveSound: !settings.playSaveSound }, false), `The short ding after ${settings.hotkeySave}`)}
                {more("audio")}
              </>,
              "w-72",
            )}
        </div>
      )}

      {kinds.includes("countdown") && (
        <div className="relative">
          {chip(
            "countdown",
            settings.recordCountdown > 0 ? (
              <>
                <span className={t.dim}>Starts in</span>
                {settings.recordCountdown} s
              </>
            ) : (
              "Starts at once"
            ),
            "A countdown before a recording starts (time to switch to what you record)",
          )}
          {open === "countdown" &&
            pop(
              <>
                {COUNTDOWNS.map((c) => item(settings.recordCountdown === c, c ? `After ${c} seconds` : "At once", () => patch({ recordCountdown: c }), undefined, String(c)))}
                {typed("Or type it", settings.recordCountdown, "seconds", 0, 60, (v) => patch({ recordCountdown: Math.round(v) }))}
                {more("screen")}
              </>,
              "w-56",
            )}
        </div>
      )}

      {kinds.includes("screen") && (
        <div className="relative">
          {chip(
            "screen",
            <>
              <span className={t.dim}>Captures</span>
              {settings.captureSource?.kind === "window" ? sourceLabel(settings.captureSource) : monitors && monitors.length === 1 ? "Screen" : `Screen ${settings.monitorIndex + 1}`}
            </>,
            "What the instant replay and full-screen recordings capture: a whole screen, or one window or app (an area can be recorded on any screen)",
          )}
          {open === "screen" &&
            pop(
              <>
                {(monitors ?? []).map((m) =>
                  item(
                    settings.captureSource?.kind !== "window" && settings.monitorIndex === m.index,
                    `Screen ${m.index + 1}${m.primary ? " (main)" : ""}`,
                    () => {
                      // A window -> screen change restarts the replay at once (its history is saved as a clip); another screen of the same kind waits for Apply, which empties the replay.
                      const sameKind = settings.captureSource?.kind !== "window";
                      const moved = sameKind && settings.monitorIndex !== m.index;
                      patch({ monitorIndex: m.index, captureSource: { kind: "display" } }, !moved);
                      setMonApply(moved);
                    },
                    `${m.width}×${m.height}${m.refresh_hz ? ` · ${m.refresh_hz} Hz` : ""}`,
                    String(m.index),
                  ),
                )}
                {monitors && monitors.length === 0 && <div className={cn("px-2 py-1.5", t.dim)}>No screens found</div>}
                {monApply && (
                  <div className={cn("mx-1 my-1 rounded-md border px-2 py-1.5 text-[11px]", t.rule === "bg-line" ? "border-line" : "border-white/15")}>
                    Another screen is used after instant replay restarts. What it holds now is dropped.
                    <button
                      type="button"
                      className={cn("mt-1 block rounded px-1.5 py-0.5 font-medium", t.link)}
                      onClick={() => void lastshot.restartBuffer(settings.bufferSeconds, settings.targetFps).catch(() => undefined).finally(() => (setMonApply(false), setOpen(null)))}
                      data-testid="quick-monitor-apply"
                    >
                      Apply now
                    </button>
                  </div>
                )}
                {windows && windows.length > 0 && <div className={cn("px-2 pb-0.5 pt-1.5 text-[11px]", t.dim)}>One window or app</div>}
                {(windows ?? []).slice(0, 8).map((w) =>
                  item(
                    settings.captureSource?.kind === "window" && settings.captureSource.hwnd === w.hwnd,
                    w.title.length > 34 ? `${w.title.slice(0, 33)}…` : w.title,
                    () => patch({ captureSource: { kind: "window", hwnd: w.hwnd, exe: w.exe, title: w.title } }),
                    w.exe,
                    `w${w.hwnd}`,
                  ),
                )}
                {more("recording")}
              </>,
              "w-64",
            )}
        </div>
      )}
    </div>
  );
}
