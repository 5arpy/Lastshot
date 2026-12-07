/**
 * The viewer's equalizer (the Sound tab of the media panel, and the bar's EQ button opens it):
 * one click on a preset (Footsteps first: it is a gamer's player), the ten bands always on
 * show (drag one and the equalizer is on), a pre-amp, your own presets saved by name, and how
 * loud the volume control may go (200, 400 or 800 %, behind a limiter that holds -1 dBFS).
 *
 * Everything is live on the playing sound (Web Audio, a few ms), the clip's separate sound
 * tracks included: they join the route before the effects (useAudioFx).
 */
import { useState } from "react";
import { Slider as ValueSlider } from "../components/ValueControl";
import { cn } from "../utils/cn";
import { EQ_LABELS, EQ_MAX, EQ_MIN, EQ_PRESETS, VOLUME_MAXES, deleteMyPreset, presetOf, readMyPresets, saveMyPreset, type AudioFx, type EqPreset } from "./audioFx";
import { Chip, Slider } from "./ui";

const chip = (on: boolean) => cn("shrink-0 whitespace-nowrap rounded px-2 py-0.5 text-[11px] transition-colors", on ? "bg-[#5d72db] text-white" : "bg-white/8 text-white/75 hover:bg-white/15");

export default function SoundEq({ fx, setFx, volMax, setVolMax }: { fx: AudioFx; setFx: (p: Partial<AudioFx>) => void; volMax: number; setVolMax: (m: 200 | 400 | 800) => void }) {
  const [hover, setHover] = useState<number | null>(null);
  const [mine, setMine] = useState<EqPreset[]>(() => readMyPresets());
  const [naming, setNaming] = useState<string | null>(null);
  const current = fx.eqOn ? presetOf(fx, mine) : null;
  const pick = (p: EqPreset) => setFx({ eqOn: true, bands: [...p.bands], preamp: p.preamp ?? 0 });
  const finishName = () => {
    if (naming?.trim()) {
      const list = saveMyPreset(naming, fx);
      setMine(list);
      const saved = list.find((x) => x.label.toLowerCase() === naming.trim().toLowerCase());
      if (saved) pick(saved);
    }
    setNaming(null);
  };

  return (
    <div data-testid="viewer-eq-section">
      <div className="mt-1 flex flex-wrap items-center gap-1" data-testid="viewer-vol-max">
        <span className="w-[74px] shrink-0 text-white/65" title="How loud the bar's volume control may go. 100 % stays in the middle of its travel; above it the limiter keeps peaks under -1 dBFS, so nothing clips">
          Loudest
        </span>
        {VOLUME_MAXES.map((m) => (
          <Chip key={m} on={volMax === m} onClick={() => setVolMax(m)} title={`The volume control goes up to ${m} %${m > 200 ? " (quiet clips and voice chat you could not hear)" : ""}`}>
            {m} %
          </Chip>
        ))}
      </div>

      <div className="mt-2.5 flex items-center gap-1">
        <button type="button" role="switch" aria-checked={fx.eqOn} className={chip(fx.eqOn)} onClick={() => setFx({ eqOn: !fx.eqOn })} title="Equalizer on / off (the bands stay as they are)" data-testid="viewer-eq-toggle">
          Equalizer {fx.eqOn ? "on" : "off"}
        </button>
        <span className="ml-auto truncate font-mono text-[10.5px] text-white/55" data-testid="viewer-eq-readout">
          {hover !== null ? `${EQ_LABELS[hover]} Hz: ${fx.bands[hover] > 0 ? "+" : ""}${fx.bands[hover]} dB` : fx.eqOn ? ([...EQ_PRESETS, ...mine].find((x) => x.id === current)?.label ?? "Custom") : "Drag a band to start"}
        </span>
      </div>
      <div className="mt-1.5 flex flex-wrap gap-1" role="group" aria-label="Equalizer presets" data-testid="viewer-eq-presets">
        {EQ_PRESETS.map((p) => (
          <button key={p.id} type="button" className={chip(current === p.id)} onClick={() => (p.id === "flat" ? setFx({ eqOn: false, bands: [...p.bands], preamp: 0 }) : pick(p))} title={p.id === "flat" ? "Every band back to 0 dB (the equalizer off)" : `${p.label}: one click, live`} data-testid={`viewer-eq-preset-${p.id}`}>
            {p.label}
          </button>
        ))}
        {mine.map((p) => (
          <span key={p.id} className="group/mine relative inline-flex">
            <button type="button" className={cn(chip(current === p.id), "pr-5")} onClick={() => pick(p)} title={`Your preset "${p.label}"`} data-testid="viewer-eq-mine">
              {p.label}
            </button>
            <button type="button" className="absolute right-0.5 top-1/2 -translate-y-1/2 rounded px-1 text-[10px] text-white/50 hover:bg-white/20 hover:text-white" onClick={() => setMine(deleteMyPreset(p.id))} title={`Delete your preset "${p.label}"`} aria-label={`Delete ${p.label}`}>
              ×
            </button>
          </span>
        ))}
        {naming === null ? (
          <button type="button" className="shrink-0 rounded border border-dashed border-white/25 px-2 py-0.5 text-[11px] text-white/70 hover:bg-white/10" onClick={() => setNaming(current && !current.startsWith("mine:") ? "" : (mine.find((x) => x.id === current)?.label ?? ""))} title="Keep these bands as your own preset, by name" data-testid="viewer-eq-save">
            + Save as mine
          </button>
        ) : (
          <input
            autoFocus
            className="w-32 rounded bg-white/10 px-1.5 py-0.5 text-[11px] text-white outline-none ring-1 ring-[#7d8ff0]"
            placeholder="Name, then Enter"
            value={naming}
            maxLength={40}
            onChange={(e) => setNaming(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") finishName();
              if (e.key === "Escape") setNaming(null);
            }}
            onBlur={finishName}
            aria-label="Preset name"
            data-testid="viewer-eq-name"
          />
        )}
      </div>

      <div className={cn("mt-1.5 transition-opacity", !fx.eqOn && "opacity-55")} data-testid="viewer-eq">
        <div className="flex items-stretch gap-0.5">
          <div className="flex w-5 shrink-0 flex-col justify-between pb-[18px] pt-[6px] text-right font-mono text-[9px] leading-none text-white/45" aria-hidden>
            <span>+{EQ_MAX}</span>
            <span className="text-white/80">0</span>
            <span>{EQ_MIN}</span>
          </div>
          <div className="relative flex min-w-0 flex-1 items-end justify-between" data-testid="viewer-eq-bands">
            <div className="pointer-events-none absolute inset-x-0 top-[calc(50%-9px)] h-px bg-white/25" aria-hidden />
            {fx.bands.map((b, i) => (
              <div key={i} className="flex flex-col items-center gap-0.5 text-[10px] text-white/70" onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(null)}>
                <ValueSlider
                  vertical
                  onDark
                  readout="none"
                  bubble={false}
                  min={EQ_MIN}
                  max={EQ_MAX}
                  step={0.5}
                  value={b}
                  defaultValue={0}
                  origin={0}
                  unit=" dB"
                  title={`${EQ_LABELS[i]} Hz: ${b > 0 ? "+" : ""}${b} dB. Drag (Shift: fine), double-click: 0, right-click: type`}
                  id={`viewer-eq-${EQ_LABELS[i]}`}
                  aria-label={`${EQ_LABELS[i]} Hz`}
                  onChange={(v) => setFx({ eqOn: true, bands: fx.bands.map((x, j) => (j === i ? v : x)) })}
                  className="h-20 w-[22px]"
                />
                {EQ_LABELS[i]}
              </div>
            ))}
          </div>
        </div>
        <Slider label="Pre-amp" value={fx.preamp} min={-12} max={12} step={0.5} reset={0} unit=" dB" fmt={(v) => `${v > 0 ? "+" : ""}${v} dB`} title="Lowers (or raises) everything before the bands: room for raised bands. The limiter catches the rest" onChange={(v) => setFx({ eqOn: true, preamp: v })} />
      </div>
    </div>
  );
}
