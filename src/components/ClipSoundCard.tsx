import type { AppAudio } from "../lib/types";
import { appAudioLabel, normalizeAppAudio } from "../lib/recordSources";
import { useStreamLevels } from "./MicSources";
import { Mini } from "./RecordSources";
import { useEffect, useState } from "react";
import { lastshot } from "../lib/bridge";
import { clipSound, type Tone } from "../lib/clipSound";
import { useTabActive } from "../lib/tabActive";
import type { EngineStats } from "../lib/types";
import { cn } from "../utils/cn";

/** Live levels: PC sound, mic, and the mix the clip gets (after the limiter). */
export function useSoundLevels(active: boolean) {
  const [lv, setLv] = useState({ gameDb: -100, micDb: -100, clipDb: -100, limitDb: 0 });
  const on = useTabActive();
  useEffect(() => {
    if (!on || !active) return;
    let alive = true;
    const shown = { gameDb: -100, micDb: -100, clipDb: -100, limitDb: 0 };
    let held = 0;
    const t = window.setInterval(() => {
      void lastshot
        .getAudioLevels()
        .then((l) => {
          if (!alive) return;
          // Rise at once, fall smoothly.
          shown.gameDb = Math.max(l.gameDb, shown.gameDb - 3);
          shown.micDb = Math.max(l.micDb, shown.micDb - 3);
          shown.clipDb = Math.max(l.clipDb ?? -100, shown.clipDb - 3);
          // The limiter's work stays on screen for a second, so it can be read.
          const lim = l.limitDb ?? 0;
          if (lim < shown.limitDb || held <= 0) {
            shown.limitDb = lim;
            held = lim < -0.1 ? 10 : 0;
          } else held--;
          setLv({ ...shown });
        })
        .catch(() => undefined);
    }, 100);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [on, active]);
  return lv;
}

export function MeterBar({ label, db, id }: { label: string; db: number; id: string }) {
  const pct = Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
  return (
    <div className="flex items-center gap-2" data-testid={id} data-db={Math.round(db)} title={db <= -99 ? "Silent" : `${Math.round(db)} dB`}>
      <span className="w-20 shrink-0 text-[11px] text-ink-3">{label}</span>
      <div className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-surface-4">
        <div className={cn("absolute inset-y-0 left-0 rounded-full", db > -3 ? "bg-danger" : db > -12 ? "bg-warn" : "bg-accent")} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

const DOT: Record<Tone, string> = { ok: "bg-emerald-400", warn: "bg-amber-400", err: "bg-red-400", off: "bg-ink-4" };

/**
 * Settings › Sound, at the top: what the next clip gets, source by source
 * (device, what of it, clip volume, or why it is missing), with live meters
 * including the mix the clip really holds.
 */
export default function ClipSoundCard({
  stats,
  gameVolume,
  micVolume,
  appAudio,
  onAppAudio,
}: {
  stats: EngineStats;
  gameVolume: number;
  micVolume: number;
  /** What PC sound records (undefined: PC sound off). */
  appAudio?: AppAudio;
  onAppAudio?: (v: AppAudio) => void;
}) {
  const lines = clipSound(stats, gameVolume, micVolume);
  const running = !!lines;
  const lv = useSoundLevels(running);
  const streams = useStreamLevels(running);
  const elsewhere = stats.audio_sources?.pc.elsewhere ?? null;
  const mode = normalizeAppAudio(appAudio);
  // Whole outputs are recorded (chosen, the default one, or every-output on a Windows that can't split apps).
  const outputKeys = (stats.audio_sources?.sources ?? []).filter((s) => s.key.startsWith("d:")).map((s) => s.key.slice(2));
  const byOutput = mode.kind === "outputs" || mode.kind === "defaultOutput" || (mode.kind !== "apps" && mode.kind !== "allExcept" && outputKeys.length > 0);
  if (!lines) {
    return (
      <div className="rounded-lg border border-line bg-surface-2 px-3 py-2 text-[11px] text-ink-3" data-testid="clip-sound">
        Turn on instant replay or start a recording to see what your clips will hear.
      </div>
    );
  }
  const anyOn = lines.some((l) => l.tone !== "off");
  return (
    <div className="space-y-2 rounded-lg border border-line bg-surface-2 px-3 py-2.5" data-testid="clip-sound">
      <div className="text-[11px] font-medium text-ink-2">The next clip gets</div>
      <ul className="space-y-1.5">
        {lines.map((l) => (
          <li key={l.label} className="flex items-start gap-2 text-[11px]" data-tone={l.tone}>
            <span className={cn("mt-1 h-2 w-2 shrink-0 rounded-full", DOT[l.tone])} aria-hidden />
            <span className="min-w-0">
              <span className="text-ink">{l.label}</span>
              <span className="text-ink-3"> · {l.text}</span>
              {l.note && <span className={cn("block", l.tone === "err" ? "text-danger" : "text-warn")}>{l.note}</span>}
              {l.label === "PC sound" && l.note && (elsewhere || /isn't recorded/.test(l.note)) && onAppAudio && (
                <span className="mt-1 flex flex-wrap gap-1.5">
                  {elsewhere?.deviceId && byOutput && (
                    <button
                      type="button"
                      data-testid="record-output-too"
                      onClick={() => {
                        const base = mode.kind === "outputs" ? mode.ids : outputKeys;
                        onAppAudio({ kind: "outputs", ids: [...new Set([...base, elsewhere.deviceId])] });
                      }}
                      className="rounded border border-line bg-surface px-2 py-0.5 font-semibold text-ink-2 hover:text-ink"
                    >
                      Record {elsewhere.device} too
                    </button>
                  )}
                  {mode.kind !== "all" && (
                    <button type="button" data-testid="record-every-output" onClick={() => onAppAudio({ kind: "all" })} className="rounded border border-line bg-surface px-2 py-0.5 font-semibold text-ink-2 hover:text-ink">
                      Record every output
                    </button>
                  )}
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
      {appAudio && (
        <div className="flex items-center gap-2 text-[11px] text-ink-3" data-testid="records-what">
          <span>PC sound records: <span className="text-ink-2">{stats.audio_sources?.pc.device || appAudioLabel(appAudio)}</span></span>
          <button
            type="button"
            className="rounded border border-line bg-surface px-2 py-0.5 font-semibold text-ink-3 hover:text-ink"
            onClick={() => {
              const el = document.querySelector<HTMLInputElement>('[data-testid="record-sources"] input[type="radio"]:checked');
              el?.scrollIntoView({ block: "center" });
              el?.focus();
            }}
          >
            Change
          </button>
        </div>
      )}
      {streams.length > 1 && (
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-ink-3" data-testid="recorded-streams" title="Each stream the clip records now, with its level">
          <span className="text-ink-4">Recording now:</span>
          {streams.map((s) => (
            <span key={s.key} className="inline-flex items-center gap-1">
              {s.label}
              <Mini db={s.db} className="w-10" />
            </span>
          ))}
        </div>
      )}
      {anyOn && (
        <div className="space-y-1 pt-1">
          {lines[0].tone !== "off" && <MeterBar label="PC sound" db={lv.gameDb} id="meter-game" />}
          {lines[1].tone !== "off" && <MeterBar label="Microphone" db={lv.micDb} id="meter-mic" />}
          <MeterBar label="In the clip" db={lv.clipDb} id="meter-clip" />
          <div className="text-[10px] text-ink-4">
            {lv.limitDb < -0.1
              ? `Loud moment: turned down ${Math.abs(lv.limitDb).toFixed(1)} dB so it doesn't distort (only the peak, not the whole clip).`
              : "Your volumes as set. Only when game and mic together would distort is the peak turned down, smoothly."}
          </div>
        </div>
      )}
    </div>
  );
}
