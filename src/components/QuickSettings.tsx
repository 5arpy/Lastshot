import { useEffect, useRef, useState } from "react";
import { lastshot } from "../lib/bridge";
import { bitrateText, lengthText, sizePerMinuteText } from "../lib/quality";
import { QUALITY_LEVELS, qualityPatch } from "../lib/recordOptions";
import { LENGTH_CHOICES, fpsChoices, fpsNow, fpsPatch, keepQuality, qualityContext, qualityNow, qualityWords, refreshNote } from "../lib/replayTruth";
import type { AppSettings, AudioDevice, MonitorInfo, WindowInfo } from "../lib/types";
import { sourceLabel } from "./SourcePicker";
import { micPatch, micSet, micWhat, pcSoundWhat } from "../lib/recordSources";
import { cn } from "../utils/cn";
import NumberField from "./NumberField";
import FloatPop from "./FloatPop";

/**
 * The settings people change most, one click away: quality, frames a
 * second, how much the instant replay keeps, which sounds are recorded and
 * which screen. Each is a small chip that opens a short list (typed values
 * too) with an "Advanced…" link to its place in Settings. The same settings
 * as in Settings, only closer: on Home next to the status, and in the
 * Alt+S hub.
 *
 * Every chip says what the next clip really gets (replayTruth.ts): the frame rate after Light recording's cap, the
 * quality level the user picked (kept when the frame rate changes), and a change applies at once (the engine restarts
 * and keeps what it holds). The lists are menus: arrows move, Enter picks, Esc goes back to the chip.
 */

export type QuickKind = "quality" | "fps" | "keep" | "sound" | "screen" | "countdown";

interface Props {
  settings: AppSettings;
  /** The picture the engine encodes now, and whether it runs on a graphics chip inside the CPU (Light recording caps it at 30 fps there). */
  picture?: { width: number; height: number; integrated?: boolean };
  onPatch: (patch: Partial<AppSettings>) => void | Promise<unknown>;
  /** Opens Settings at a section ("recording", "sound", ...). */
  onAdvanced: (section: string) => void;
  /** "app": the main window's theme. "overlay": dark glass over the screen. */
  tone?: "app" | "overlay";
  which?: QuickKind[];
  /** Kept for callers: the list now opens where there is room (below the chip, else above), whatever this says. */
  drop?: "down" | "up";
  className?: string;
}

const COUNTDOWNS = [0, 3, 5, 10];

const TONES = {
  app: {
    chip: "border-line bg-surface-2 text-ink-2 hover:border-accent/60 hover:text-ink",
    chipOpen: "border-accent/70 text-ink",
    dim: "text-ink-3",
    pop: "border-line bg-surface text-ink shadow-xl",
    item: "hover:bg-surface-2 focus-visible:bg-surface-2",
    itemOn: "bg-accent/15 text-accent-fg",
    field: "border-line bg-surface-2 text-ink",
    rule: "bg-line",
    link: "text-accent-fg hover:underline",
    warn: "text-warn",
    note: "border-amber-500/30 bg-amber-500/10 text-warn",
  },
  overlay: {
    chip: "border-white/12 bg-white/[0.06] text-white/85 hover:border-white/30 hover:bg-white/10",
    chipOpen: "border-[#5d72db] bg-white/10 text-white",
    dim: "text-white/50",
    pop: "border-white/10 bg-[#1c1e25] text-white shadow-2xl",
    item: "hover:bg-white/10 focus-visible:bg-white/10",
    itemOn: "bg-[#5d72db]/25 text-white",
    field: "border-white/15 bg-black/30 text-white",
    rule: "bg-white/10",
    link: "text-[#9fb0ff] hover:underline",
    warn: "text-amber-300",
    note: "border-amber-300/30 bg-amber-300/10 text-amber-200",
  },
} as const;

/**
 * A chip's list, drawn at the top of the page (FloatPop: a portal) so no card or bar beside the chip can cover it, and kept fully inside the window
 * (it opens below the chip, or above it where the window ends). The marker is the chip's own box: what the list hangs from.
 * A menu on the one Esc stack: the arrows walk its rows (the first one steps in from the chip), Enter picks, Esc closes and the focus goes back to the chip.
 */
function QuickPop({ className, px, label, onClose, children }: { className: string; px: number; label: string; onClose: () => void; children: React.ReactNode }) {
  const marker = useRef<HTMLSpanElement | null>(null);
  return (
    <>
      <span ref={marker} aria-hidden="true" className="pointer-events-none absolute inset-0" />
      <FloatPop anchor={marker} width={px} className={className} testid="quick-pop" role="menu" label={label} onClose={onClose}>
        {children}
      </FloatPop>
    </>
  );
}

export default function QuickSettings({ settings, picture, onPatch, onAdvanced, tone = "app", which, className }: Props) {
  const t = TONES[tone];
  const [open, setOpen] = useState<QuickKind | null>(null);
  const [monitors, setMonitors] = useState<MonitorInfo[] | null>(null);
  const [mics, setMics] = useState<AudioDevice[] | null>(null);
  const [outputs, setOutputs] = useState<{ id: string; name: string }[]>([]);
  const [windows, setWindows] = useState<WindowInfo[] | null>(null);
  const root = useRef<HTMLDivElement | null>(null);
  const kinds: QuickKind[] = which ?? ["quality", "fps", "keep", "sound", "screen"];

  // A click anywhere else closes the open list (Esc: the menu's own layer, QuickPop).
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (root.current && !root.current.contains(t) && !t?.closest?.('[data-testid="quick-pop"]')) setOpen(null);
    };
    window.addEventListener("pointerdown", away, true);
    return () => window.removeEventListener("pointerdown", away, true);
  }, [open]);

  // The screens are read once at the start: the Captures chip names the screen the same way before and after its list
  // opens (2026-12-07: "Screen 1" became "Screen"), the fps list knows the screen's refresh rate, and a quality level
  // is sized for the screen's own picture.
  useEffect(() => {
    if (!kinds.some((k) => k === "screen" || k === "fps" || k === "quality")) return;
    let alive = true;
    void lastshot
      .getMonitors()
      .then((m) => alive && setMonitors(m))
      .catch(() => alive && setMonitors([]));
    return () => {
      alive = false;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Lists that come from the PC and change while it runs are read when their chip opens.
  useEffect(() => {
    if (open === "screen") {
      void lastshot.getMonitors().then(setMonitors).catch(() => undefined);
      void lastshot.listWindows().then(setWindows).catch(() => setWindows([]));
    }
    if (open === "sound" && !mics) void lastshot.getAudioInputDevices().then(setMics).catch(() => setMics([]));
    // The outputs by name, so a choice reads "VB3 and VB1", not "2 chosen outputs".
    if (open === "sound") void lastshot.recordSourcesView().then((v) => setOutputs(v.outputs)).catch(() => undefined);
  }, [open, mics]);

  const integrated = !!picture?.integrated;
  const mon = monitors?.find((m) => m.index === settings.monitorIndex) ?? monitors?.find((m) => m.primary) ?? null;
  const live = picture && picture.width > 0 ? { width: picture.width, height: picture.height, integrated_gpu: integrated, state: "buffering" as const } : null;
  const ctxFor = (s: AppSettings) => qualityContext(s, { monitors, stats: live });
  const ctx = ctxFor(settings);
  const quality = qualityNow(settings, ctx);
  const f = fpsNow(settings, integrated);

  /** Every change goes through here: a picked quality level stays that level when the frame rate or screen changes. */
  const patch = (p: Partial<AppSettings>, close = true) => {
    void onPatch(keepQuality(p, settings, ctxFor));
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
      aria-haspopup="menu"
      data-testid={`quick-${kind}`}
      onClick={() => setOpen(open === kind ? null : kind)}
      onKeyDown={(e) => {
        // ArrowDown on a closed chip opens its list, as a menu button does.
        // The focus goes straight to the current pick (or the first row), so one more arrow already moves.
        if (e.key === "ArrowDown" && open !== kind && !e.altKey && !e.ctrlKey) {
          e.preventDefault();
          setOpen(kind);
          const into = (n: number) =>
            requestAnimationFrame(() => {
              const pop = [...document.querySelectorAll<HTMLElement>('[data-testid="quick-pop"]')].pop();
              const rows = pop ? [...pop.querySelectorAll<HTMLElement>('[role^="menuitem"]')] : [];
              const to = rows.find((r) => r.getAttribute("aria-checked") === "true") ?? rows[0];
              if (to) to.focus();
              else if (n > 0) into(n - 1);
            });
          into(5);
        }
      }}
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
  const pop = (label: string, children: React.ReactNode, width = "w-64") => (
    <QuickPop px={(Number(/w-(\d+)/.exec(width)?.[1]) || 64) * 4} label={label} onClose={() => setOpen(null)} className={cn("rounded-lg border p-1 text-[12px]", t.pop)}>
      {children}
    </QuickPop>
  );
  const item = (on: boolean, label: React.ReactNode, run: () => void, sub?: React.ReactNode, key?: string, kind: "radio" | "check" = "radio") => (
    <button
      key={key}
      type="button"
      role={kind === "radio" ? "menuitemradio" : "menuitemcheckbox"}
      aria-checked={on}
      onClick={run}
      className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none", on ? t.itemOn : t.item)}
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
      <button type="button" role="menuitem" onClick={() => advanced(section)} className={cn("w-full rounded-md px-2 py-1.5 text-left outline-none focus-visible:underline", t.link)}>
        Advanced…
      </button>
    </>
  );
  /** A typed value under a list: Enter or leaving the field sets it. */
  const typed = (label: string, value: number, unit: string, min: number, max: number, commit: (v: number) => void, step = 1, def?: number) => (
    <label className={cn("flex items-center gap-2 px-2 py-1.5", t.dim)}>
      <span className="flex-1">{label}</span>
      <span onKeyDown={(e) => e.stopPropagation()}>
      <NumberField
        value={value}
        min={min}
        max={max}
        step={step}
        digits={step < 1 ? 2 : 0}
        aria-label={label}
        defaultValue={def}
        onChange={commit}
        className={cn("h-7 w-20 rounded-md border px-1.5 text-right outline-none", t.field)}
      />
      </span>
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
  const fpsList = fpsChoices(mon?.refresh_hz);
  const hzNote = refreshNote(f.fps, mon?.refresh_hz);
  const screenName = (index: number) => (monitors && monitors.length === 1 ? "Screen" : `Screen ${index + 1}`);

  return (
    <div ref={root} className={cn("flex flex-wrap items-center gap-1.5", className)} data-testid="quick-settings">
      {kinds.includes("quality") && (
        <div className="relative">
          {chip(
            "quality",
            <>
              <span className={t.dim}>Quality</span>
              {qualityWords(settings, ctx)}
            </>,
            `Picture quality of replays and recordings: ${qualityWords(settings, ctx)}, ${bitrateText(settings.bitrateKbps)}`,
          )}
          {open === "quality" &&
            pop(
              "Quality",
              <>
                {QUALITY_LEVELS.map((q) => {
                  const p = qualityPatch(q.value, ctx, settings.rateControl);
                  return item(
                    quality === q.value,
                    q.label,
                    () => patch({ ...p, recordQuality: q.value }),
                    `${q.hint}. ${bitrateText(p.bitrateKbps)}, ${sizePerMinuteText(p.bitrateKbps)}.`,
                    q.value,
                  );
                })}
                {quality === "custom" && (
                  <div className={cn("px-2 py-1 text-[11px]", t.dim)}>
                    Now your own: {settings.rateControl === "cqp" ? `constant quality ${settings.cqpLevel}` : `${bitrateText(settings.bitrateKbps)}, ${sizePerMinuteText(settings.bitrateKbps)}`}.
                  </div>
                )}
                {typed("Or type it", Math.round(settings.bitrateKbps / 100) / 10, "Mbit/s", 1, 150, (v) => patch({ bitrateKbps: Math.round(v * 1000), recordQuality: "custom", ...(settings.rateControl === "cqp" ? { rateControl: "vbr" as const } : {}) }), 0.5, 12)}
                {more("recording")}
              </>,
              "w-80",
            )}
        </div>
      )}

      {kinds.includes("fps") && (
        <div className="relative">
          {chip(
            "fps",
            <>
              {`${f.fps} fps`}
              {f.capped && <span className={cn("text-[10px]", t.warn)}>· Light</span>}
            </>,
            f.capped
              ? `Replays and recordings run at ${f.fps} fps: Light recording for games holds them there (you picked ${settings.targetFps}). Open to change.`
              : "Frames a second of replays and recordings",
          )}
          {open === "fps" &&
            pop(
              "Frame rate",
              <>
                {settings.performanceMode && (
                  <div className={cn("mx-1 mb-1 rounded-md border px-2 py-1.5 text-[11px] leading-snug", t.note)} data-testid="quick-fps-cap">
                    Light recording for games holds replays at {f.cap} fps{integrated ? " and 720p" : " and 1080p"}, so your game keeps its frames.
                    <button type="button" role="menuitem" onClick={() => patch({ performanceMode: false })} className={cn("ml-1 font-semibold underline-offset-2 hover:underline", t.link)}>
                      Turn it off
                    </button>
                  </div>
                )}
                {fpsList.map((v) =>
                  item(
                    settings.targetFps === v,
                    `${v} fps${mon?.refresh_hz && Math.round(mon.refresh_hz) === v ? " (your screen)" : ""}`,
                    () => patch(fpsPatch(settings, v, integrated)),
                    f.cap && v > f.cap
                      ? `Turns off Light recording (it holds replays at ${f.cap} fps)`
                      : v <= 30
                        ? "Lightest on the PC"
                        : v === 60
                          ? "Smooth: the usual choice"
                          : mon?.refresh_hz && v > Math.round(mon.refresh_hz)
                            ? `Above your screen's ${Math.round(mon.refresh_hz)} Hz: repeats frames`
                            : "For slow motion and fast games",
                    String(v),
                  ),
                )}
                {typed("Or type it", settings.targetFps, "fps", 24, 240, (v) => patch(fpsPatch(settings, Math.round(v), integrated)), 1, 60)}
                {hzNote && <div className={cn("px-2 pb-1 text-[11px] leading-snug", t.warn)}>{hzNote}</div>}
                {more("recording")}
              </>,
              "w-72",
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
              "Length",
              <>
                <div className="grid grid-cols-3 gap-1 p-1">
                  {LENGTH_CHOICES.map((s) => (
                    <button
                      key={s}
                      type="button"
                      role="menuitemradio"
                      aria-checked={settings.bufferSeconds === s}
                      onClick={() => patch({ bufferSeconds: s })}
                      className={cn("rounded-md px-2 py-1.5 text-center outline-none", settings.bufferSeconds === s ? t.itemOn : t.item)}
                    >
                      {lengthText(s)}
                    </button>
                  ))}
                </div>
                {typed("Or type it", Math.round(settings.bufferSeconds / 6) / 10, "minutes", 0.1, 60, (v) => patch({ bufferSeconds: Math.max(5, Math.round(v * 60)) }), 0.5, 1)}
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
              "Audio",
              <>
                {item(settings.captureSystemAudio, "PC sound", () => patch({ captureSystemAudio: !settings.captureSystemAudio }, false), pcSoundWhat(settings.appAudio, outputs), undefined, "check")}
                {settings.captureSystemAudio && (
                  <button type="button" role="menuitem" data-testid="qs-choose-sources" onClick={() => advanced("audio")} className={cn("w-full rounded-md px-2 py-1 pl-4 text-left text-[11px] outline-none focus-visible:underline", t.link)}>
                    Choose outputs or apps…
                  </button>
                )}
                {item(settings.captureMicrophone, "Microphone", () => patch({ captureMicrophone: !settings.captureMicrophone }, false), micWhat(micSet(settings), mics ?? []), undefined, "check")}
                {settings.captureMicrophone && micSet(settings).length > 1 && (
                  <div className={cn("px-2 py-1.5 text-[11px]", t.dim)}>Mics: {micWhat(micSet(settings), mics ?? [])}. Pick them in Settings, Audio.</div>
                )}
                {settings.captureMicrophone && micSet(settings).length <= 1 && (
                  <label className={cn("flex items-center gap-2 px-2 py-1.5", t.dim)}>
                    <span>Mic</span>
                    <select
                      value={settings.micDeviceId ?? ""}
                      onChange={(e) => patch(micPatch([e.target.value || "default"]), false)}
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
                {item(settings.playSaveSound, "Play a chime", () => patch({ playSaveSound: !settings.playSaveSound }, false), `The short ding after ${settings.hotkeySave}`, undefined, "check")}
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
              "Countdown",
              <>
                {COUNTDOWNS.map((c) => item(settings.recordCountdown === c, c ? `After ${c} seconds` : "At once", () => patch({ recordCountdown: c }), undefined, String(c)))}
                {typed("Or type it", settings.recordCountdown, "seconds", 0, 60, (v) => patch({ recordCountdown: Math.round(v) }), 1, 0)}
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
              {settings.captureSource?.kind === "window" ? sourceLabel(settings.captureSource) : screenName(settings.monitorIndex)}
            </>,
            "What the instant replay and full-screen recordings capture: a whole screen, or one window or app (an area can be recorded on any screen)",
          )}
          {open === "screen" &&
            pop(
              "Captures",
              <>
                {(monitors ?? []).map((m) =>
                  item(
                    settings.captureSource?.kind !== "window" && settings.monitorIndex === m.index,
                    `${screenName(m.index)}${m.primary && monitors && monitors.length > 1 ? " (main)" : ""}`,
                    // Another screen or a window applies at once: the replay restarts with it and keeps what it holds.
                    () => patch({ monitorIndex: m.index, captureSource: { kind: "display" } }),
                    `${m.width}×${m.height}${m.refresh_hz ? ` · ${m.refresh_hz} Hz` : ""}`,
                    String(m.index),
                  ),
                )}
                {monitors && monitors.length === 0 && <div className={cn("px-2 py-1.5", t.dim)}>No screens found</div>}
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
