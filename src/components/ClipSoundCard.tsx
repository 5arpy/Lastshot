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
}: {
  stats: EngineStats;
  gameVolume: number;
  micVolume: number;
}) {
  const lines = clipSound(stats, gameVolume, micVolume);
  const running = !!lines;
  const lv = useSoundLevels(running);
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
            </span>
          </li>
        ))}
      </ul>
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
