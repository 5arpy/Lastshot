import { useEffect, useRef, useState, type ReactNode } from "react";
import { Banner, CloseX } from "./Popup";
import { sourceProblem } from "../lib/clipSound";
import { EVT_GUARD, guard, type PendingQuestion } from "../lib/devices";
import GuardQuestion from "./GuardQuestion";
import type { AppSettings, BarState, CaptureSource, DiskInfo, EngineStats } from "../lib/types";
import SourcePicker, { sourceLabel } from "./SourcePicker";
import QuickSettings from "./QuickSettings";
import { clampLength, formatBytes, parseLength } from "../lib/format";
import { cn } from "../utils/cn";
import { ControlRow } from "./ControlRow";
import { LENGTH_CHOICES, replayLimits, replayUseText } from "../lib/replayTruth";
import { lengthText } from "../lib/quality";
import { clockTime } from "./ControlBar";
import { recordLimitText, timeLeftText } from "../lib/recordOptions";
import { useCountdown } from "../lib/useCountdown";
import { ACTIONS } from "../lib/actions";
import { lastshot } from "../lib/bridge";
import { errSentence } from "../lib/errors";
import { replayStatus } from "../lib/replayState";
import pro from "lastshot-pro";
import { appScope } from "../lib/history/ops";
import { homeCan, homeSteps } from "../lib/homeSteps";
import { onScopes } from "../lib/history/scope";
import { stepScope } from "../lib/history/panel";
import { useShortcuts } from "../lib/useShortcuts";
import { useTabActive } from "../lib/tabActive";
import { micSet, micWhat, pcSoundWhat } from "../lib/recordSources";
import { useSourceNames } from "./RecordSources";

interface Props {
  stats: EngineStats;
  settings: AppSettings;
  bar: BarState | null;
  busy?: boolean;
  eco?: { active: boolean; reason: "battery" | "ram" | "off" } | null;
  /** Space on the drive clips are saved to. */
  disk?: DiskInfo | null;
  /** Live seconds of the running recording (ticks locally). */
  recordingSeconds: number;
  onToggleReplay: () => void;
  onSaveReplay: () => void;
  onSelectDuration: (seconds: number) => void;
  /** Changes settings from the quick chips (quality, fps, sound, screen). */
  onPatch: (patch: Partial<AppSettings>) => void;
  onStopRecording: () => void;
  onPauseRecording: (paused: boolean) => void;
  /** Stops the countdown before a recording (the recording does not start). */
  onCancelCountdown: () => void;
  /** Opens the snip bar on Record: pick an area to record. */
  onRecordArea: () => void;
  /** Records the full screen or one window / app. */
  onRecordSource: (src: CaptureSource) => void;
  onMarker: () => void;
  onUndoMarker: () => void;
  onDiscardRecording: () => void;
  /** Opens the control bar again after it was closed. */
  onShowBar: () => void;
  onScreenshot: () => void;
  onOpenSettings: (section: string) => void;
  onControlBar: (mode: AppSettings["controlBar"]) => void;
  onOpenClips: () => void;
  /** Opens Audio (where the guard's questions are answered). */
  onOpenAudio?: () => void;
}

/** The same length choices as the hub and Settings (replayTruth LENGTH_CHOICES), in the same words. */
const DURATIONS = LENGTH_CHOICES;

function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded-md border border-line-3 bg-surface-2 px-2 py-0.5 font-mono text-[12px] font-semibold text-ink shadow-[0_1px_0_var(--color-line-3)]">
      {children}
    </kbd>
  );
}

function ActionCard({
  title,
  hint,
  hotkey,
  children,
  tone = "plain",
}: {
  title: string;
  hint: string;
  hotkey: string;
  children: ReactNode;
  tone?: "plain" | "live";
}) {
  return (
    <div
      className={cn(
        "flex flex-col gap-3 rounded-xl border p-4",
        tone === "live" ? "border-accent/40 bg-accent-subtle" : "border-line bg-surface",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-[14px] font-semibold text-ink">{title}</h3>
          <p className="mt-0.5 text-[12px] leading-snug text-ink-3">{hint}</p>
        </div>
        {hotkey ? <Kbd>{hotkey}</Kbd> : null}
      </div>
      <div className="mt-auto space-y-2.5">{children}</div>
    </div>
  );
}

function SoundPill({
  icon,
  name,
  what,
  on,
  problem,
  onClick,
  address,
}: {
  icon: ReactNode;
  name: string;
  what: string;
  on: boolean;
  problem?: string | null;
  onClick: () => void;
  /** Ctrl+click / middle-click opens this page in a new tab. */
  address?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-open={address}
      title={problem ?? `${name}: ${what}. Click to change.`}
      className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg border border-line bg-surface px-3 py-2 text-left transition-colors hover:border-accent/60"
    >
      <span className="text-ink-2">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
          {name}
          <span
            className={cn(
              "rounded-full px-1.5 py-px text-[10px] font-medium",
              problem
                ? "bg-amber-500/15 text-warn"
                : on
                  ? "bg-emerald-500/15 text-ok"
                  : "bg-surface-3 text-ink-3",
            )}
          >
            {problem ? "Problem" : on ? "On" : "Off"}
          </span>
        </span>
        <span className="block truncate text-[11px] text-ink-3">{problem ?? what}</span>
      </span>
      <span className="text-[11px] text-ink-3">›</span>
    </button>
  );
}

/** "45 s", "4 min 10 s". */
function lengthOf(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
}

/** A short label for what the engine wants the user to know (the full text is the chip's tooltip). */
function noticeLabel(notice: string): string {
  const n = notice.toLowerCase();
  if (n.includes("black")) return "Black picture";
  if (n.includes("lock screen") || n.includes("administrator")) return "Paused: secure screen";
  if (n.includes("driver reset")) return "Driver reset";
  if (n.includes("no picture")) return "No picture";
  if (n.includes("memory is almost full")) return "Paused: memory full";
  if (n.includes("cpu encodes")) return "CPU encoding";
  if (n.includes("other graphics card") || n.includes("encoder")) return "Other encoder";
  if (n.includes("duplication")) return "Capture issue";
  return "Note";
}

/**
 * What the replay costs now: the video it really holds in memory, how long that is, and frames it had to drop. Before
 * anything is held, the one estimate every surface shows (replayMemoryText: the chooser and Settings say the same).
 */
function replayCost(stats: EngineStats, settings: AppSettings): string {
  if (!stats.ring_bytes)
    return replayUseText(
      { ...settings, bufferSeconds: stats.buffer_seconds || settings.bufferSeconds, bitrateKbps: stats.bitrate_kbps || settings.bitrateKbps },
      stats.ring_ceiling_bytes,
    );
  const filling = stats.buffered_seconds + 2 < stats.buffer_seconds;
  const parts = [
    stats.replay_disk_bytes
      ? `${formatBytes(stats.ring_bytes)} in memory, ${formatBytes(stats.replay_disk_bytes)} on disk`
      : `${formatBytes(stats.ring_bytes)} of video in memory`,
    filling ? `${lengthOf(stats.buffered_seconds)} of ${lengthOf(stats.buffer_seconds)} held` : `${lengthOf(stats.buffered_seconds)} held`,
  ];
  if (stats.dropped_frames > 0) parts.push(`${stats.dropped_frames.toLocaleString()} frames dropped`);
  return parts.join(" · ");
}

/**
 * Home: the three things Lastshot does, each with its shortcut in plain
 * sight, plus what sound goes into clips.
 */
export default function HomeDashboard({
  stats,
  settings,
  bar,
  busy,
  eco,
  disk,
  recordingSeconds,
  onToggleReplay,
  onSaveReplay,
  onSelectDuration: onSelectDurationRaw,
  onPatch: onPatchRaw,
  onStopRecording,
  onPauseRecording,
  onCancelCountdown,
  onRecordArea,
  onRecordSource,
  onMarker,
  onUndoMarker,
  onDiscardRecording,
  onShowBar,
  onScreenshot,
  onOpenSettings,
  onControlBar: onControlBarRaw,
  onOpenClips,
  onOpenAudio,
}: Props) {
  const [questions, reloadQuestions] = useGuardQuestions();
  // One truth with the top pill, the tray and the hub (replayStatus): a
  // replay that recovers stays on, the switch can turn it off, Record stays
  // open, and Save still saves what it holds (beta test, 2026-11-30).
  const replay = replayStatus(stats);
  const limits = replayLimits(stats, settings, eco);
  const on = replay.phase === "on" || replay.phase === "paused";
  const recovering = replay.phase === "recovering";
  const starting = replay.phase === "starting" || recovering;
  const justStarting = replay.phase === "starting";
  const failed = replay.phase === "failed";
  const held = replay.held_seconds;
  const rec = bar?.recording ?? null;
  const countdown = useCountdown(rec ? null : bar?.countdown);
  const pauseKey = bar?.hotkeyPause || settings.hotkeyPause;
  // Time left ticks with the recording clock between the backend's updates.
  const secondsLeft =
    rec?.seconds_left != null ? Math.max(0, rec.seconds_left - Math.max(0, recordingSeconds - rec.seconds)) : null;
  // Each source says for itself what the next clip misses (EngineStats.audio_sources);
  // the old one-line audio_error is only the fallback for an engine that doesn't report it.
  const src = stats.audio_sources;
  const names = useSourceNames(JSON.stringify([settings.appAudio, settings.micDeviceIds, settings.micDeviceId]));
  const err = (stats.audio_error ?? "").toLowerCase();
  const micProblem = src ? sourceProblem(src.mic) : stats.audio_mic && /microphone/.test(err) ? errSentence(stats.audio_error) : null;
  const pcProblem = src ? sourceProblem(src.pc) : stats.audio_system && stats.audio_error && !micProblem ? errSentence(stats.audio_error) : null;
  const lowDisk = disk && (disk.freeBytes < 5e9 || disk.freeBytes / disk.totalBytes < 0.05);
  // Delete asks once: the first click arms it for a few seconds.
  const [noticeShut, setNoticeShut] = useState<string | null>(null);
  const [armed, setArmed] = useState(false);
  const [picking, setPicking] = useState(false);
  // Ctrl+Z / Ctrl+Y on Home take back only what Home itself changed (a Length chip, a Quick setting, the control bar): the settings steps
  // made on another surface (a Settings tab) stay for that surface and the History dock. Home marks the step each of its changes records.
  const homeOn = useTabActive();
  const pendingStep = useRef<{ from: number; timer: number } | null>(null);
  useEffect(
    () =>
      onScopes(() => {
        const p = pendingStep.current;
        const id = appScope().tree.cur.id;
        if (!p || id === p.from) return;
        homeSteps.add(id);
        window.clearTimeout(p.timer);
        pendingStep.current = null;
      }),
    [],
  );
  const viaHome =
    <A extends unknown[]>(f: (...a: A) => void) =>
    (...a: A) => {
      if (pendingStep.current) window.clearTimeout(pendingStep.current.timer);
      pendingStep.current = { from: appScope().tree.cur.id, timer: window.setTimeout(() => (pendingStep.current = null), 3000) };
      f(...a);
    };
  const onSelectDuration = viaHome(onSelectDurationRaw);
  const onPatch = viaHome(onPatchRaw);
  const onControlBar = viaHome(onControlBarRaw);
  useShortcuts("home", [
    { keys: "Ctrl+Z", label: "Undo a Home change", group: "Home", run: () => void stepScope(appScope(), "undo"), when: () => !document.querySelector('[data-kind="dialog"]') && homeCan("undo") },
    { keys: "Ctrl+Y | Ctrl+Shift+Z", label: "Redo a Home change", group: "Home", run: () => void stepScope(appScope(), "redo"), when: () => !document.querySelector('[data-kind="dialog"]') && homeCan("redo") },
  ], homeOn);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 3500);
    return () => clearTimeout(t);
  }, [armed]);

  const status = stats.privacy_active
    ? { dot: "bg-amber-400", text: "Instant replay is paused: no game in front (Pause outside games)" }
    : failed
      ? { dot: "bg-red-400", text: `Instant replay stopped: ${errSentence(replay.reason ?? "it could not start")} Turn it on again to retry.` }
      : recovering
        ? {
            dot: "bg-amber-400 animate-rec",
            text: replay.reason
              ? `Capture stopped working, Lastshot keeps trying: ${errSentence(replay.reason)}`
              : "Capture stopped working, Lastshot keeps trying…",
          }
        : starting
        ? { dot: "bg-blue-400 animate-rec", text: "Starting…" }
        : replay.phase === "paused"
          ? { dot: "bg-amber-400", text: `Instant replay is paused: ${replay.reason ?? "it goes on by itself"}` }
          : on
            ? {
                dot: limits.some((l) => l.id !== "cap") ? "bg-amber-400" : "bg-emerald-400",
                text: `Instant replay is on · always keeping the last ${lengthText(stats.buffer_seconds)}`,
              }
            : { dot: "bg-ink-4", text: "Instant replay is off · nothing is being kept" };

  return (
    <section className="space-y-3">
      {/* The Audio guard asked something: nothing changes until it is answered, so say it here too, above everything else while it is open. */}
      {questions.length > 0 && (
        <div className="mb-1" data-testid="home-guard-question">
          {/* One compact card; the rest wait behind a link, so Save replay never moves out of view. */}
          <GuardQuestion
            key={questions[0].id}
            q={questions[0]}
            compact
            extra={questions.length > 1 && onOpenAudio ? { n: questions.length - 1, onOpen: onOpenAudio } : undefined}
            onAnswered={reloadQuestions}
            onError={() => undefined}
          />
        </div>
      )}

      {/* Status line: the switch first, then what it is and its state, then its cost (APP-MODEL 2.13). */}
      <div className="panel flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-3">
        <ControlRow
          on={on || starting}
          disabled={busy || justStarting}
          onToggle={onToggleReplay}
          hint={`${on ? "Turn off" : "Turn on"} instant replay · ${settings.hotkeyToggle}`}
          cost={on ? replayCost(stats, settings) : `Turning it on takes ${replayUseText(settings, stats.ring_ceiling_bytes)}`}
          className="flex-1 py-0.5"
          testid="replay-control"
        >
          <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full", status.dot)} />
          <span className="truncate text-[13px] font-medium text-ink">{status.text}</span>
          {on && stats.width > 0 && (
            <span className="hidden font-mono text-[11px] text-ink-3 lg:inline" title={stats.capture_method ? `Captured with: ${stats.capture_method}` : undefined}>
              {stats.width}×{stats.height}
            </span>
          )}
          {(on || starting) && stats.notice && (
            <span title={stats.notice} className="truncate rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] text-warn">
              {noticeLabel(stats.notice)}
            </span>
          )}
          {/* Whatever makes the replay lower or shorter than set, right now: one chip each, its whole story on hover, and a click
              goes where it is changed (2026-12-07: "Lower the replay when the PC runs short" acted unseen). Light recording's cap
              shows on the fps chip below, where the frame rate is picked. */}
          {(on || starting) &&
            limits
              .filter((l) => l.id !== "cap")
              .map((l) => (
                <button
                  key={l.id}
                  type="button"
                  title={`${l.why}${l.fix ? ` Click: ${l.fix.label.toLowerCase()}.` : ""}`}
                  data-testid={`replay-limit-${l.id}`}
                  // Inside the replay's switch row: the click and its keys are this chip's own, never a flip of the replay.
                  onClick={(e) => {
                    e.stopPropagation();
                    if (l.fix?.patch) onPatch(l.fix.patch);
                    else if (l.fix?.page) onOpenSettings(l.fix.page);
                  }}
                  onKeyDown={(e) => e.stopPropagation()}
                  className="truncate rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] text-warn hover:border-amber-500/60"
                >
                  {l.chip}
                </button>
              ))}
        </ControlRow>
        {/* The settings people change most, right here (the same ones as in Settings). */}
        <QuickSettings
          className="w-full border-t border-line pt-2.5"
          settings={settings}
          picture={{ width: stats.width, height: stats.height, integrated: !!stats.integrated_gpu }}
          onPatch={onPatch}
          onAdvanced={onOpenSettings}
          which={["quality", "fps", "sound", "screen"]}
        />
      </div>

      {/* The three actions */}
      <div className="grid gap-3 md:grid-cols-3">
        <ActionCard
          title="Save replay"
          hint="Something cool just happened? Save the last moments as a clip."
          hotkey={settings.hotkeySave}
        >
          <button
            type="button"
            onClick={onSaveReplay}
            disabled={!(on || replay.can_save) || busy}
            title={!on && replay.can_save ? `The replay is ${recovering ? "recovering" : "stopped"}; this saves the ${lengthOf(held)} it still holds.` : undefined}
            className="w-full rounded-lg bg-accent px-3 py-2.5 text-[13px] font-semibold text-white shadow-sm transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-surface-2 disabled:text-ink-3 disabled:shadow-none"
          >
            {busy
              ? "Saving…"
              : on
                ? // What a press saves now: while the replay is still filling (just turned on, a longer length), what it holds.
                  held > 0 && held + 2 < stats.buffer_seconds
                  ? `Save the last ${lengthOf(Math.floor(held))}`
                  : `Save the last ${lengthText(stats.buffer_seconds)}`
                : replay.can_save
                  ? `Save what it holds (${lengthOf(held)})`
                  : starting
                    ? "Nothing kept yet"
                    : "Turn on instant replay first"}
          </button>
          <LengthChips seconds={settings.bufferSeconds} onSelect={onSelectDuration} />
          {on && (
            <div className="flex items-center gap-2 text-[11px]">
              <button
                type="button"
                onClick={onMarker}
                title={`Mark this moment in the replay; the clip you save has it${settings.hotkeyMark ? ` · Shortcut: ${settings.hotkeyMark}` : ""}`}
                className="flex-1 rounded-md border border-line bg-surface-2 px-2 py-1 font-medium text-ink-2 hover:border-line-3 hover:text-ink"
              >
                ⚑ Mark moment{bar?.replayMarks ? ` (${bar.replayMarks})` : ""}
              </button>
              {!!bar?.replayMarks && (
                <button type="button" onClick={onUndoMarker} title="Take back the last mark" className="rounded-md border border-line bg-surface-2 px-2 py-1 font-medium text-ink-2 hover:border-line-3 hover:text-ink">
                  Undo mark
                </button>
              )}
            </div>
          )}
        </ActionCard>

        <ActionCard
          title="Record screen"
          hint={
            bar?.finishing != null
              ? `Cutting the recording to the area… ${Math.round(bar.finishing * 100)}%`
              : rec
                ? `Recording ${bar?.area ? `an area (${bar.area})` : settings.captureSource?.kind === "window" ? sourceLabel(settings.captureSource) : "the whole screen"} · ${formatBytes(rec.bytes ?? bar?.bytes ?? 0)}. Press the shortcut again to stop.`
                : countdown != null
                  ? "Switch to your game: the recording starts when the count reaches zero."
                  : `Now: ${sourceLabel(settings.captureSource)}. Or one window / app, or an area. ${recordLimitText(settings.recordMaxMinutes, settings.recordMaxGb)}${settings.recordCountdown > 0 ? ` Starts after a ${settings.recordCountdown} s countdown.` : ""}`
          }
          hotkey={settings.hotkeyRecord}
          tone={rec || countdown != null ? "live" : "plain"}
        >
          {countdown != null && !rec ? (
            <div className="flex items-center gap-2" data-testid="record-countdown">
              <span className="flex flex-1 items-center gap-2 text-[15px] font-semibold text-ink" aria-live="polite">
                <span className="h-3 w-3 animate-pulse rounded-full bg-red-500" />
                Recording in <span className="font-mono text-[20px] tabular-nums">{countdown}</span>…
              </span>
              <button
                type="button"
                onClick={onCancelCountdown}
                className="rounded-lg border border-line bg-surface-2 px-3 py-2 text-[12px] font-medium text-ink hover:border-red-500/50 hover:text-danger"
              >
                Cancel
              </button>
            </div>
          ) : rec ? (
            <>
            <div className="flex items-center gap-2">
              <span className="flex flex-1 items-center gap-2 font-mono text-[18px] font-semibold tabular-nums text-ink">
                <span className={cn("h-3 w-3 rounded-full", rec.paused ? "bg-amber-400" : "animate-pulse bg-red-500")} />
                {clockTime(recordingSeconds)}
                {rec.paused && <span className="text-[11px] font-medium text-warn">paused</span>}
                {!rec.paused && secondsLeft != null && (
                  <span
                    className={cn("font-sans text-[11px] font-medium", secondsLeft < 60 ? "text-warn" : "text-ink-3")}
                    title="Then it stops and saves by itself (time or size limit, or a full drive)"
                  >
                    {timeLeftText(secondsLeft)}
                  </span>
                )}
              </span>
              <button
                type="button"
                onClick={() => onPauseRecording(!rec.paused)}
                title={pauseKey ? `Shortcut: ${pauseKey}` : "Set a shortcut in Settings › Shortcuts"}
                className="rounded-lg border border-line bg-surface-2 px-3 py-2 text-[12px] font-medium text-ink hover:border-line-3"
              >
                {rec.paused ? "Resume" : "Pause"}
              </button>
              <button
                type="button"
                onClick={onStopRecording}
                disabled={busy}
                className="rounded-lg bg-accent px-3 py-2 text-[12px] font-semibold text-white hover:bg-accent-hover disabled:opacity-50"
              >
                {busy ? "Saving…" : "Stop & save"}
              </button>
            </div>
            {rec.notice && rec.notice !== noticeShut && (
              <div role="status" className="flex items-start justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 py-1.5 pl-2.5 pr-1.5 text-[11px] text-warn">
                <span className="min-w-0">{rec.notice}</span>
                <CloseX onClick={() => setNoticeShut(rec.notice ?? null)} className="h-5 w-5 text-warn" />
              </div>
            )}
            <div className="flex items-center gap-2 text-[11px]">
              <button
                type="button"
                onClick={onMarker}
                title={`Mark this moment; markers show on the editor timeline${settings.hotkeyMark ? ` · Shortcut: ${settings.hotkeyMark}` : ""}`}
                className="flex-1 rounded-md border border-line bg-surface-2 px-2 py-1 font-medium text-ink-2 hover:border-line-3 hover:text-ink"
              >
                ⚑ Mark moment{bar?.markers ? ` (${bar.markers})` : ""}
              </button>
              {!!bar?.markers && (
                <button type="button" onClick={onUndoMarker} title="Take back the last mark" className="rounded-md border border-line bg-surface-2 px-2 py-1 font-medium text-ink-2 hover:border-line-3 hover:text-ink">
                  Undo mark
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  if (armed) {
                    setArmed(false);
                    onDiscardRecording();
                  } else setArmed(true);
                }}
                disabled={busy}
                title={armed ? "The recording is deleted, not saved" : "Delete this recording instead of saving it"}
                className={cn(
                  "flex-1 rounded-md border px-2 py-1 font-medium",
                  armed
                    ? "border-red-500 bg-red-500 text-white"
                    : "border-line bg-surface-2 text-ink-3 hover:border-red-500/50 hover:text-danger",
                )}
              >
                {armed ? "Click again to delete" : "Delete"}
              </button>
              {!bar?.barOpen && (
                <button
                  type="button"
                  onClick={onShowBar}
                  title="Bring back the control bar"
                  className="flex-1 rounded-md border border-line bg-surface-2 px-2 py-1 font-medium text-ink-2 hover:border-line-3 hover:text-ink"
                >
                  Show the bar
                </button>
              )}
            </div>
            </>
          ) : (
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => onRecordSource({ kind: "display" })}
                disabled={busy || justStarting}
                title="Record the whole screen"
                className="flex flex-1 items-center justify-center gap-2 rounded-lg border border-line-3 bg-surface-2 px-3 py-2.5 text-[13px] font-semibold text-ink transition-colors hover:border-accent/60 hover:bg-accent-subtle disabled:opacity-50"
              >
                <span className="h-2.5 w-2.5 rounded-full bg-red-500" />
                Full screen
              </button>
              <button
                type="button"
                onClick={() => setPicking(true)}
                disabled={busy || justStarting}
                title="Record one window or app (even when covered), or an area"
                className="flex flex-1 items-center justify-center gap-2 rounded-lg border border-line-3 bg-surface-2 px-3 py-2.5 text-[13px] font-semibold text-ink transition-colors hover:border-accent/60 hover:bg-accent-subtle disabled:opacity-50"
              >
                <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.5">
                  <path d="M2 5V3a1 1 0 0 1 1-1h2M11 2h2a1 1 0 0 1 1 1v2M14 11v2a1 1 0 0 1-1 1h-2M5 14H3a1 1 0 0 1-1-1v-2" strokeLinecap="round" />
                  <circle cx="8" cy="8" r="2.2" className="fill-red-500 stroke-none" />
                </svg>
                Window / app
              </button>
            </div>
          )}
          {picking && (
            <SourcePicker
              current={settings.captureSource ?? { kind: "display" }}
              onPick={(src) => {
                setPicking(false);
                onRecordSource(src);
              }}
              onArea={() => {
                setPicking(false);
                onRecordArea();
              }}
              onClose={() => setPicking(false)}
            />
          )}
          <label className="flex items-center justify-between gap-2 text-[11px] text-ink-3" title="The control bar: a timer, pause, stop, mute and screenshot. It never shows up in your recordings.">
            <span>On-screen control bar</span>
            <select
              value={settings.controlBar}
              onChange={(e) => onControlBar(e.target.value as AppSettings["controlBar"])}
              className="rounded-md border border-line bg-surface-2 px-1.5 py-0.5 text-[11px] text-ink outline-none focus:border-accent"
            >
              <option value="recording">While recording</option>
              <option value="always">Always</option>
              <option value="off">Off</option>
            </select>
          </label>
        </ActionCard>

        <ActionCard title={ACTIONS.area.name} hint={`${ACTIONS.area.about} Then draw on it and copy.`} hotkey={settings.snipKeys?.area ?? ""}>
          <button
            type="button"
            onClick={onScreenshot}
            className="w-full rounded-lg border border-line bg-surface-2 px-3 py-2.5 text-[13px] font-semibold text-ink transition-colors hover:border-accent"
          >
            {ACTIONS.area.label}
          </button>
          <button
            type="button"
            onClick={() => void lastshot.startSnip("hub")}
            title={ACTIONS.hub.about}
            data-testid="home-capture-hub"
            className="flex w-full items-center justify-between gap-2 rounded-lg border border-line px-3 py-1.5 text-[12px] text-ink-2 transition-colors hover:border-accent hover:text-ink"
          >
            <span>{ACTIONS.hub.label}</span>
            {settings.hotkeySnip && <kbd className="rounded border border-line-3 bg-surface px-1.5 font-mono text-[10px] text-ink-2">{settings.hotkeySnip}</kbd>}
          </button>
          <button
            type="button"
            data-open="lastshot://settings/snip"
            onClick={() => onOpenSettings("snip")}
            className="w-full text-left text-[11px] text-ink-3 hover:text-ink"
          >
            Screenshots go to the clipboard{settings.snipSaveToFolder ? " and the Screenshots folder" : ""} ›
          </button>
        </ActionCard>
      </div>

      {/* Lastshot Pro's Home sections (none in the free build). */}
      {pro.homeSections?.map((Section, i) => <Section key={i} stats={stats} settings={settings} onOpenSettings={onOpenSettings} />)}

      {/* What sound goes into clips */}
      <div className="flex flex-col gap-2 sm:flex-row">
        <SoundPill
          icon={
            <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.5">
              <path d="M2.5 6.5h2.5l3.5-3.5v10L5 9.5H2.5v-3z" />
              <path d="M11 5.5a3.5 3.5 0 0 1 0 5" strokeLinecap="round" />
            </svg>
          }
          name="PC sound"
          what={stats.state !== "idle" && src?.pc.device && src.pc.wanted ? src.pc.device : pcSoundWhat(settings.appAudio, names.outputs)}
          on={settings.captureSystemAudio}
          problem={pcProblem}
          address="lastshot://settings/audio"
          onClick={() => onOpenSettings("audio")}
        />
        <SoundPill
          icon={
            <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.5">
              <rect x="5.5" y="2" width="5" height="8" rx="2.5" />
              <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5M5.5 14.5h5" strokeLinecap="round" />
            </svg>
          }
          name="Microphone"
          what={bar?.micMuted ? "Muted from the control bar" : stats.state !== "idle" && src?.mic.device && micSet(settings).length > 1 ? src.mic.device : micWhat(micSet(settings), names.mics)}
          on={settings.captureMicrophone && !bar?.micMuted}
          problem={micProblem}
          address="lastshot://settings/audio"
          onClick={() => onOpenSettings("audio")}
        />
      </div>

      {lowDisk && disk && (
        <Banner>
          <button
            type="button"
            data-open="lastshot://clips/all"
            onClick={onOpenClips}
            className="w-full rounded-lg border border-amber-500/40 bg-amber-500/10 py-2 pl-3.5 pr-9 text-left text-[12px] text-warn"
          >
            Only {formatBytes(disk.freeBytes)} free on {disk.root}. Clips may fail to save. See what takes space in Clips ›
          </button>
        </Banner>
      )}
    </section>
  );
}

/** The Audio guard's open questions, kept current by its event. */
function useGuardQuestions() {
  const [q, setQ] = useState<PendingQuestion[]>([]);
  const reload = useRef<() => void>(() => undefined);
  // The same list again changes nothing on screen (no re-render, no flash).
  const sameList = (a: PendingQuestion[], b: PendingQuestion[]) => a.length === b.length && a.every((x, i) => x.id === b[i].id && x.text === b[i].text);
  useEffect(() => {
    let alive = true;
    const load = () =>
      void guard
        .questions()
        .then((x) => {
          const next = [...x].sort((a, b) => a.id - b.id);
          if (alive) setQ((cur) => (sameList(cur, next) ? cur : next));
        })
        .catch(() => undefined);
    reload.current = load;
    load();
    let un: (() => void) | undefined;
    window.__TAURI__?.event
      ?.listen(EVT_GUARD, load)
      .then((u: () => void) => {
        if (alive) un = u;
        else u();
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      un?.();
    };
  }, []);
  return [q, () => reload.current()] as const;
}

/** The Length chips of Save replay: five presets and a last chip that turns into a field to type any length. */
function LengthChips({ seconds, onSelect }: { seconds: number; onSelect: (s: number) => void }) {
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState("");
  const custom = !DURATIONS.includes(seconds);
  const chip = (on: boolean) =>
    cn("flex-1 rounded-md border py-1 font-mono text-[11px] transition-colors", on ? "border-accent bg-accent/15 text-accent-fg" : "border-line bg-surface-2 text-ink-3 hover:text-ink");
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // Escape (or a finished commit) closes the field; the blur that follows must do nothing.
  const closed = useRef(false);
  const close = () => {
    closed.current = true;
    setTyping(false);
  };
  const commit = (fromBlur: boolean) => {
    if (closed.current) return;
    const s = parseLength(draft);
    if (s === null) {
      if (fromBlur) {
        close();
        setProblem(null);
      } else setProblem("Not a length. Try 90, 90 s, 2 min or 1:30.");
      return;
    }
    const c = clampLength(s);
    close();
    setProblem(null);
    setNote(c.note ?? null);
    if (c.note) window.setTimeout(() => setNote(null), 4000);
    if (c.seconds !== seconds) onSelect(c.seconds);
  };
  return (
    <>
    {/* Six lengths in a narrow card (a 900 px window, 150 % scale): "15 s" became "15 / s" on two lines; short words there. */}
    <div className="@container flex items-center gap-1" role="group" aria-label="Length">
      <span className="mr-1 text-[11px] text-ink-3">Length</span>
      {DURATIONS.map((d) => (
        <button key={d} type="button" onClick={() => onSelect(d)} aria-pressed={seconds === d} title={lengthOf(d)} aria-label={lengthOf(d)} className={cn(chip(seconds === d), "whitespace-nowrap")}>
          <span className="@[21rem]:hidden">{d < 60 ? `${d}s` : `${d / 60}m`}</span>
          <span className="hidden @[21rem]:inline">{lengthText(d)}</span>
        </button>
      ))}
      {typing ? (
        <input
          autoFocus
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setProblem(null);
          }}
          onFocus={(e) => e.currentTarget.select()}
          onBlur={() => commit(true)}
          aria-invalid={problem ? true : undefined}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit(false);
            else if (e.key === "Escape") {
              e.stopPropagation();
              setProblem(null);
              close();
            }
          }}
          placeholder="90 s, 2 min"
          aria-label="Length: seconds or minutes, up to 60 min"
          title="Type a length: 90, 90 s, 2 min or 1:30 (5 s to 60 min). Enter to set"
          className="w-20 rounded-md border border-accent bg-surface-2 px-1.5 py-1 text-center font-mono text-[11px] text-ink outline-none"
        />
      ) : (
        <button
          type="button"
          onClick={() => {
            closed.current = false;
            setDraft(String(seconds));
            setProblem(null);
            setTyping(true);
          }}
          aria-pressed={custom}
          title={custom ? `${lengthOf(seconds)}. Click to type another length` : "Type any length, 5 s to 60 min"}
          className={chip(custom)}
        >
          {custom ? lengthText(seconds) : "…"}
        </button>
      )}
    </div>
      {(problem || note) && (
        <p role="status" className={cn("mt-1 text-[11px]", problem ? "text-danger" : "text-ink-3")}>
          {problem ?? note}
        </p>
      )}
    </>
  );
}
