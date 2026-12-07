/**
 * The media panel's sound tracks of a clip with several: each track with on/off, Solo, a volume
 * and a meter, like a mixer's channel strip (OBS's audio mixer, a DAW's track headers).
 * A Lastshot clip lists its game, voice chat, other apps and mic (all on = the mix as recorded);
 * any other file lists every track (at first only the one it plays).
 */
import { cn } from "../utils/cn";
import { Slider } from "../components/ValueControl";
import type { SoundTracks } from "./useSoundTracks";

/** The bar's button for a clip with several sound tracks: the track count; lit while some track is off, alone or turned. */
export function SoundTracksButton({ t, open, onClick, className, lit, tip }: { t: SoundTracks; open: boolean; onClick: () => void; className: string; lit: string; tip: (s: string) => string }) {
  if (!t.set.rows.length) return null;
  const changed = !t.plan.own;
  return (
    <button
      data-prio="4"
      type="button"
      className={cn(className, "h-8 gap-1 px-1.5", (changed || open) && lit)}
      onClick={onClick}
      title={tip(`Sound tracks: ${t.set.rows.map((r) => r.name).join(", ")}. Mute, solo or turn one down; ${t.say()}`)}
      aria-label="Sound tracks"
      aria-pressed={changed}
      data-testid="viewer-tracks-toggle"
    >
      <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4">
        <path d="M3 3v10M8 3v10M13 3v10" />
        <path d="M1.5 9h3M6.5 6h3M11.5 10.5h3" strokeWidth="2" />
      </svg>
      <span className="font-mono text-[11px] tabular-nums">{t.set.rows.length}</span>
    </button>
  );
}

export default function SoundTracksList({ t, keyHint }: { t: SoundTracks; keyHint?: string }) {
  const { set, state } = t;
  const changed = !t.plan.own || state.solo !== null;
  return (
    <div data-testid="viewer-sound-tracks" data-hearing={t.hearing} data-copies={t.copies}>
      <div className="mb-1 flex items-center gap-2">
        <span className="text-white/60">{set.mixFirst ? "Tracks of this clip" : "Sound tracks"}</span>
        <span className="min-w-0 flex-1 truncate text-right text-[10.5px] text-white/45" data-testid="viewer-tracks-now">
          {t.say().replace(/^Sound: /, "")}
        </span>
        {changed && (
          <button type="button" className="rounded px-1.5 py-0.5 text-[10.5px] text-white/75 hover:bg-white/10" onClick={t.reset} title={set.mixFirst ? "Every track on: the mix as recorded" : "Back to how the file plays"} data-testid="viewer-tracks-reset">
            {set.mixFirst ? "All on" : "Reset"}
          </button>
        )}
      </div>
      {set.rows.map((r, i) => {
        const on = t.heard(i);
        const solo = state.solo === i;
        const can = r.pick !== null;
        const lvl = Math.min(1, (t.levels[i] ?? 0) * 1.6);
        return (
          <div key={`${r.n}-${r.name}`} className={cn("mb-1 rounded px-1 py-1", on ? "bg-white/8" : "bg-white/[0.03]")} data-testid="viewer-track-row" data-on={on ? "1" : "0"}>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={!can}
                role="switch"
                aria-checked={state.solo === null ? !!state.on[i] : solo}
                aria-label={`${r.name}: ${on ? "on" : "off"}`}
                title={can ? `${on ? "Mute" : "Unmute"} ${r.name}${state.solo !== null && !solo ? " (ends the solo; plays with " + set.rows[state.solo].name + ")" : ""}` : `${r.detail}: cannot be played on its own here yet`}
                onClick={() => t.toggle(i)}
                className={cn("grid h-6 w-6 shrink-0 place-items-center rounded hover:bg-white/15 disabled:opacity-40", on ? "text-white" : "text-white/40")}
                data-testid="viewer-track-on"
              >
                <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4">
                  <path d="M2.5 6h2.5L8.5 3v10L5 10H2.5z" className="fill-current" />
                  {on ? <path d="M11 5.5c1 1.4 1 3.6 0 5M12.8 4c1.8 2.3 1.8 5.7 0 8" /> : <path d="M11 6l3.5 4M14.5 6L11 10" />}
                </svg>
              </button>
              <span className="w-4 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-white/45" title={`Track ${r.n} of the file`}>
                {r.n}
              </span>
              <span className={cn("min-w-0 flex-1 truncate", on ? "text-white" : "text-white/50 line-through decoration-white/30")} title={r.detail}>
                {r.name}
              </span>
              {can && (
                <Slider
                  onDark
                  readout="side"
                  min={0}
                  max={200}
                  step={5}
                  unit="%"
                  hotAbove={100}
                  value={Math.round(state.vol[i] * 100)}
                  defaultValue={100}
                  loudness="percent"
                  title={`${r.name}'s volume ${Math.round(state.vol[i] * 100)}%. Drag (Shift: fine), double-click: 100%, right-click: type`}
                  aria-label={`${r.name} volume`}
                  onChange={(v) => t.setVol(i, v / 100)}
                  className="w-[118px] shrink-0"
                />
              )}
              <button
                type="button"
                disabled={!can}
                aria-pressed={solo}
                title={solo ? `Solo off: back to the tracks that were on` : `Solo: hear only ${r.name}${keyHint ? ` (${keyHint}: each track alone in turn)` : ""}`}
                onClick={() => t.solo(i)}
                className={cn("h-5 shrink-0 rounded px-1.5 text-[10.5px] font-semibold disabled:opacity-40", solo ? "bg-amber-400 text-black" : "bg-white/8 text-white/70 hover:bg-white/15")}
                data-testid="viewer-track-solo"
              >
                S
              </button>
            </div>
            <div className="ml-7 mt-0.5 h-1 overflow-hidden rounded bg-white/10" aria-hidden title="Level">
              <div className="h-full rounded bg-emerald-400/80 transition-[width] duration-75" style={{ width: `${Math.round(lvl * 100)}%` }} data-testid="viewer-track-meter" />
            </div>
          </div>
        );
      })}
      {t.busy && <div className="mt-1 text-amber-300/90">Getting the tracks ready…</div>}
      {t.error && <div className="mt-1 text-red-300/90">The tracks could not be played one by one: {t.error}</div>}
      <div className="mt-1.5 text-[10.5px] leading-snug text-white/50">
        {set.mixFirst
          ? `All on is the mix as recorded. Mute one to watch without it, S to hear one alone${keyHint ? `, ${keyHint} for each in turn` : ""}. Remembered for this clip.`
          : `Turn on more than one to hear them together, S to hear one alone${keyHint ? `, ${keyHint} for each in turn` : ""}. Remembered for this file.`}
      </div>
    </div>
  );
}
