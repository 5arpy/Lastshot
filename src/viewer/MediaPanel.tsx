/**
 * The viewer's media panel: sound effects, picture adjustments, sound track, chapters and file info.
 * It floats over the picture: drag its header to move it, the dash collapses it to a small chip,
 * and it remembers where it was. Plain sliders for now (the shared value control replaces `Slider`).
 */
import { useEffect, useRef, useState } from "react";
import { Chip, Slider } from "./ui";
import { Slider as ValueSlider } from "../components/ValueControl";
import { cn } from "../utils/cn";
import { EQ_LABELS, EQ_MAX, EQ_MIN, EQ_PRESETS, MAX_DELAY_MS, presetOf, type AudioFx } from "./audioFx";
import { NO_ADJUST, type Adjust } from "./math";
import { ASPECTS, audioLabel, audioTracks, chapterAt } from "./mediaFacts";
import type { FileMediaInfo, FileTrack } from "../lib/types";
import Histogram from "./Histogram";
import { cssFilter } from "./render";
import type { ViewerPrefs } from "./prefs";

export type PanelTab = "sound" | "picture" | "speed" | "tracks" | "chapters" | "info";

const POS_KEY = "lastshot.viewer.mediaPanel";
const W_KEY = "lastshot.viewer.mediaPanelW";
const readW = (): number => {
  try {
    const n = Number(localStorage.getItem(W_KEY));
    return Number.isFinite(n) && n >= 260 && n <= 700 ? n : 300;
  } catch {
    return 300;
  }
};
const readPos = (): { right: number; top: number; collapsed: boolean } => {
  try {
    const o = JSON.parse(localStorage.getItem(POS_KEY) ?? "null");
    if (o && typeof o.right === "number" && typeof o.top === "number") return { right: o.right, top: o.top, collapsed: !!o.collapsed };
  } catch {
    /* none */
  }
  return { right: 12, top: 52, collapsed: false };
};

export interface MediaPanelProps {
  tab: PanelTab;
  onTab: (t: PanelTab) => void;
  onClose: () => void;
  keyHint: string;
  fx: AudioFx;
  setFx: (p: Partial<AudioFx>) => void;
  resetFx: () => void;
  adjust: Adjust;
  setAdjust: (a: Adjust) => void;
  aspect: number | null;
  setAspect: (r: number | null) => void;
  perFile: boolean;
  setPerFile: (on: boolean) => void;
  info: FileMediaInfo | null;
  time: number;
  seek: (t: number) => void;
  /** The sound track chosen with the switch (null: the file's own choice). */
  audioPick: number | null;
  audioBusy: boolean;
  onPickAudio: (t: FileTrack | null) => void;
  rows: [string, string][];
  clock: (s: number) => string;
  video: HTMLVideoElement | null;
  speed: number;
  setSpeed: (s: number) => void;
  keepPitch: boolean;
  setKeepPitch: (on: boolean) => void;
  /** Minutes left on the sleep timer (0 = off). */
  sleepLeft: number;
  setSleep: (min: number) => void;
  /** The viewer's own settings (fades, crossfade, ReplayGain) and the way to change them. */
  prefs: ViewerPrefs;
  setPrefs: (p: Partial<ViewerPrefs>) => void;
  /** ReplayGain for the file on show: its level in dB, and whether it carries the tag (null: not read or off). */
  rg: { db: number; tagged: boolean | null };
  playing: boolean;
}

/** Decoded and dropped frames of the playing video, refreshed once a second. */
function Stats({ video }: { video: HTMLVideoElement | null }) {
  const [q, setQ] = useState<{ total: number; dropped: number } | null>(null);
  useEffect(() => {
    if (!video) return;
    const tick = () => {
      const g = video.getVideoPlaybackQuality?.();
      if (g) setQ({ total: g.totalVideoFrames, dropped: g.droppedVideoFrames });
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [video]);
  if (!q) return null;
  return (
    <div className="mt-2 rounded bg-white/8 px-2 py-1 font-mono text-[10.5px] text-white/75" data-testid="viewer-stats">
      frames shown {q.total} · dropped {q.dropped}
      {video ? ` · picture ${video.videoWidth}×${video.videoHeight}` : ""}
    </div>
  );
}

const SLEEP = [0, 15, 30, 45, 60, 90];

export default function MediaPanel(p: MediaPanelProps & { docked?: boolean }) {
  const [eqHover, setEqHover] = useState<number | null>(null);
  const [pos, setPos] = useState(readPos);
  const [width, setWidth] = useState(readW);
  const drag = useRef<{ x: number; y: number; right: number; top: number } | null>(null);
  const save = (n: typeof pos) => {
    setPos(n);
    try {
      localStorage.setItem(POS_KEY, JSON.stringify(n));
    } catch {
      /* private mode */
    }
  };
  const audio = audioTracks(p.info);
  const chapters = p.info?.chapters ?? [];
  const tabs: [PanelTab, string][] = [
    ["sound", "Sound"],
    ["picture", "Picture"],
    ["speed", p.speed !== 1 ? `Speed ${p.speed}×` : "Speed"],
    ["tracks", audio.length > 1 ? `Tracks (${audio.length})` : "Tracks"],
    ["chapters", chapters.length ? `Chapters (${chapters.length})` : "Chapters"],
    ["info", "Info"],
  ];
  const fx = p.fx;
  const pc = (v: number) => `${Math.round(v * 100)}%`;
  const setAdj = (x: Partial<Adjust>) => p.setAdjust({ ...p.adjust, ...x });
  const cur = chapterAt(chapters, p.time);

  if (pos.collapsed && !p.docked)
    return (
      <button
        type="button"
        className="absolute z-30 rounded-md border border-line-3 bg-black/80 px-2 py-1 text-[11px] text-white/85 hover:bg-black"
        style={{ right: pos.right, top: pos.top }}
        title={`Open the media panel: sound, picture, tracks, chapters, info (${p.keyHint})`}
        onClick={() => save({ ...pos, collapsed: false })}
        data-testid="viewer-media-chip"
      >
        Media
      </button>
    );

  return (
    <div
      className={
        p.docked
          ? "relative z-10 order-last flex min-h-0 shrink-0 flex-col overflow-hidden border-l border-line-3 bg-[#0e1015] text-[11.5px] text-white"
          : "absolute z-30 flex max-h-[calc(100%-70px)] w-[300px] max-w-[calc(100%-16px)] flex-col overflow-hidden rounded-lg border border-line-3 bg-[#0e1015] text-[11.5px] text-white shadow-xl"
      }
      style={p.docked ? { width, maxWidth: "min(60%, calc(100% - 240px))", animation: "dock-in 140ms ease-out" } : { right: pos.right, top: pos.top }}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      data-testid="viewer-media-panel"
    >
      {p.docked && (
        <div
          role="separator"
          aria-orientation="vertical"
          title="Drag to resize (double-click: 300 px)"
          className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize hover:bg-[#7d8ff0]/50"
          onDoubleClick={() => {
            setWidth(300);
            try {
              localStorage.setItem(W_KEY, "300");
            } catch {
              /* a convenience */
            }
          }}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            const x0 = e.clientX;
            const w0 = width;
            let last = w0;
            const move = (ev: PointerEvent) => {
              last = Math.max(260, Math.min(700, w0 - (ev.clientX - x0)));
              setWidth(last);
            };
            const up = () => {
              window.removeEventListener("pointermove", move);
              window.removeEventListener("pointerup", up);
              try {
                localStorage.setItem(W_KEY, String(Math.round(last)));
              } catch {
                /* a convenience */
              }
            };
            window.addEventListener("pointermove", move);
            window.addEventListener("pointerup", up);
          }}
        />
      )}
      <div
        className={cn("flex select-none items-center gap-1 border-b border-white/10 px-2 py-1", !p.docked && "cursor-move")}
        title={p.docked ? undefined : "Drag to move the panel"}
        onPointerDown={(e) => {
          if (p.docked || (e.target as HTMLElement).closest("button")) return;
          drag.current = { x: e.clientX, y: e.clientY, right: pos.right, top: pos.top };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          setPos((o) => ({ ...o, right: Math.max(0, d.right - (e.clientX - d.x)), top: Math.max(0, d.top + (e.clientY - d.y)) }));
        }}
        onPointerUp={() => {
          if (drag.current) save(pos);
          drag.current = null;
        }}
      >
        <span className="font-semibold text-white/90">Media</span>
        <span className="ml-auto text-[10px] text-white/45">{p.keyHint}</span>
        {!p.docked && (
          <button type="button" className="rounded px-1.5 text-white/70 hover:bg-white/15" title="Collapse to a small chip" aria-label="Collapse" onClick={() => save({ ...pos, collapsed: true })}>
            –
          </button>
        )}
        <button type="button" className="rounded px-1.5 text-white/70 hover:bg-white/15" title="Close" aria-label="Close" onClick={p.onClose}>
          ×
        </button>
      </div>
      <div className="flex flex-nowrap gap-0.5 overflow-x-auto border-b border-white/10 p-1.5 [scrollbar-width:none]" role="tablist" data-testid="viewer-media-tabs">
        {tabs.map(([id, label]) => (
          <Chip key={id} compact={p.docked && width < 340} on={p.tab === id} onClick={() => p.onTab(id)}>
            {label}
          </Chip>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {p.tab === "sound" && (
          <div data-testid="viewer-panel-sound">
            <div className="mb-1 text-[10.5px] text-white/50">Volume and boost (up to 200 %) are on the bar's volume control.</div>
            <Slider label="Balance" value={fx.balance} min={-1} max={1} step={0.05} reset={0} fmt={(v) => (v === 0 ? "centre" : v < 0 ? `L ${Math.round(-v * 100)}%` : `R ${Math.round(v * 100)}%`)} onChange={(v) => p.setFx({ balance: v })} />
            <Slider label="Audio delay" value={fx.delayMs} min={0} max={MAX_DELAY_MS} step={10} reset={0} fmt={(v) => `${v} ms`} title="Sound later than the picture, when a file is out of sync (double-click: 0)" onChange={(v) => p.setFx({ delayMs: v })} />
            <div className="mt-1.5 flex flex-wrap gap-1">
              <Chip on={fx.normalize} onClick={() => p.setFx({ normalize: !fx.normalize, night: false })} title="Evens out loud and quiet parts a little">
                Normalise
              </Chip>
              <Chip on={fx.night} onClick={() => p.setFx({ night: !fx.night, normalize: false })} title="Quiet parts louder, loud parts softer: for late evenings">
                Night mode
              </Chip>
              <Chip on={fx.mono} onClick={() => p.setFx({ mono: !fx.mono })} title="Both ears hear the same">
                Mono
              </Chip>
            </div>
            <label className="mt-2 flex items-center gap-2">
              <span className="w-[74px] shrink-0 text-white/65">Equalizer</span>
              <select
                className="min-w-0 flex-1 rounded bg-white/10 px-1 py-0.5 text-white"
                value={fx.eqOn ? (presetOf(fx) ?? "custom") : "off"}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === "off") return p.setFx({ eqOn: false });
                  const pr = EQ_PRESETS.find((x) => x.id === v);
                  if (pr) p.setFx({ eqOn: true, bands: pr.bands, preamp: pr.preamp ?? 0 });
                }}
              >
                <option value="off">Off</option>
                {EQ_PRESETS.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.label}
                  </option>
                ))}
                {fx.eqOn && !presetOf(fx) && <option value="custom">Custom</option>}
              </select>
            </label>
            {fx.eqOn && (
              <div data-testid="viewer-eq">
                <div className="mt-1.5 flex items-center justify-between text-[10.5px] text-white/60">
                  <span data-testid="viewer-eq-readout" className="font-mono">
                    {eqHover !== null ? `${EQ_LABELS[eqHover]} Hz: ${fx.bands[eqHover] > 0 ? "+" : ""}${fx.bands[eqHover]} dB` : "Drag a band, double-click resets it"}
                  </span>
                  <button type="button" className="rounded bg-white/10 px-1.5 py-0.5 text-white/80 hover:bg-white/20" onClick={() => p.setFx({ bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], preamp: 0 })} title="Every band back to 0 dB" data-testid="viewer-eq-flat">
                    Flat
                  </button>
                </div>
                <div className="mt-1 flex items-stretch gap-0.5">
                  <div className="flex w-5 shrink-0 flex-col justify-between pb-[18px] pt-[6px] text-right font-mono text-[9px] leading-none text-white/45" aria-hidden>
                    <span>+{EQ_MAX}</span>
                    <span className="text-white/80">0</span>
                    <span>{EQ_MIN}</span>
                  </div>
                  <div className="relative flex min-w-0 flex-1 items-end justify-between" data-testid="viewer-eq-bands">
                    <div className="pointer-events-none absolute inset-x-0 top-[calc(50%-9px)] h-px bg-white/25" aria-hidden />
                    {fx.bands.map((b, i) => (
                      <div key={i} className="flex flex-col items-center gap-0.5 text-[10px] text-white/70" onPointerEnter={() => setEqHover(i)} onPointerLeave={() => setEqHover(null)}>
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
                          unit=" dB"
                          title={`${EQ_LABELS[i]} Hz: ${b > 0 ? "+" : ""}${b} dB. Drag (Shift: fine), double-click: 0, right-click: type`}
                          aria-label={`${EQ_LABELS[i]} Hz`}
                          onChange={(v) => p.setFx({ bands: fx.bands.map((x, j) => (j === i ? v : x)) })}
                          className="h-20 w-[22px]"
                        />
                        {EQ_LABELS[i]}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
            <div className="mb-1 mt-3 text-white/60">Between songs</div>
            <Slider label="Fade" value={p.prefs.fadeMs} min={0} max={5000} step={100} reset={0} fmt={(v) => (v === 0 ? "off" : `${(v / 1000).toFixed(1)} s`)} title="Sound fades in at the start (and after a pause) and out at the end of a track" onChange={(v) => p.setPrefs({ fadeMs: v })} />
            <Slider label="Crossfade" value={p.prefs.crossfadeMs} min={0} max={12000} step={500} reset={0} fmt={(v) => (v === 0 ? "off" : `${(v / 1000).toFixed(1)} s`)} title="The next song starts this long before the end of this one and fades in while this one fades out (songs only)" onChange={(v) => p.setPrefs({ crossfadeMs: v })} />
            <div className="mt-1 flex flex-wrap items-center gap-1">
              <span className="w-[74px] shrink-0 text-white/65">ReplayGain</span>
              {(["off", "track", "album"] as const).map((m) => (
                <Chip key={m} on={p.prefs.replayGain === m} onClick={() => p.setPrefs({ replayGain: m })} title={m === "off" ? "Play files as they are" : m === "track" ? "Even loudness from song to song, from the file's tags" : "Keeps an album's own balance, from the file's tags"}>
                  {m === "off" ? "Off" : m === "track" ? "Track" : "Album"}
                </Chip>
              ))}
            </div>
            {p.prefs.replayGain !== "off" && (
              <>
                <Slider label="Pre-amp" value={p.prefs.rgPreamp} min={-15} max={15} step={0.5} reset={0} fmt={(v) => `${v > 0 ? "+" : ""}${v} dB`} title="Added to the ReplayGain level" onChange={(v) => p.setPrefs({ rgPreamp: v })} />
                <div className="text-[10.5px] text-white/50" data-testid="viewer-rg-note">
                  {p.rg.tagged === null ? "Reading the tags…" : p.rg.tagged ? `This file: ${p.rg.db > 0 ? "+" : ""}${Math.round(p.rg.db * 10) / 10} dB` : "This file has no ReplayGain tag: played as it is."}
                </div>
              </>
            )}
            <button type="button" className="mt-2 rounded bg-white/10 px-2 py-0.5 hover:bg-white/20" onClick={p.resetFx}>
              Reset sound
            </button>
          </div>
        )}
        {p.tab === "picture" && (
          <div data-testid="viewer-panel-picture">
            <Slider label="Brightness" value={p.adjust.brightness} min={0} max={3} step={0.01} reset={1} fmt={pc} onChange={(v) => setAdj({ brightness: v })} />
            <Slider label="Contrast" value={p.adjust.contrast} min={0} max={3} step={0.01} reset={1} fmt={pc} onChange={(v) => setAdj({ contrast: v })} />
            <Slider label="Saturation" value={p.adjust.saturation} min={0} max={3} step={0.01} reset={1} fmt={pc} onChange={(v) => setAdj({ saturation: v })} />
            <Slider label="Gamma" value={p.adjust.gamma} min={0.3} max={3} step={0.01} reset={1} fmt={(v) => v.toFixed(2)} title="Mid-tones: above 1 lifts dark scenes" onChange={(v) => setAdj({ gamma: v })} />
            <Slider label="Hue" value={p.adjust.hue} min={-180} max={180} step={1} reset={0} fmt={(v) => `${v}°`} onChange={(v) => setAdj({ hue: v })} />
            <Slider label="Sharpness" value={p.adjust.sharpness} min={0} max={1} step={0.01} reset={0} fmt={pc} title="Sharpens on the graphics card; very large pictures may need a strong one" onChange={(v) => setAdj({ sharpness: v })} />
            <Histogram source={p.video} filter={cssFilter({ adjust: p.adjust, mono: false })} playing={p.playing} version={p.playing ? 0 : p.time} />
            <div className="mb-1 mt-2 text-white/60">Shape (aspect ratio)</div>
            <div className="flex flex-wrap gap-1">
              {ASPECTS.map((a) => (
                <Chip key={a.id} on={a.ratio === null ? p.aspect === null : p.aspect !== null && Math.abs(p.aspect - a.ratio) < 1e-6} onClick={() => p.setAspect(a.ratio)}>
                  {a.label}
                </Chip>
              ))}
            </div>
            <label className="mt-2 flex items-center gap-2 text-white/75" title="On: these settings belong to this file and come back with it. Off: they follow you from file to file.">
              <input type="checkbox" checked={p.perFile} onChange={(e) => p.setPerFile(e.target.checked)} />
              Only for this file
            </label>
            <button type="button" className="mt-2 rounded bg-white/10 px-2 py-0.5 hover:bg-white/20" onClick={() => (p.setAdjust(NO_ADJUST), p.setAspect(null))}>
              Reset picture
            </button>
          </div>
        )}
        {p.tab === "speed" && (
          <div data-testid="viewer-panel-speed">
            <Slider label="Speed" value={p.speed} min={0.25} max={4} step={0.05} curve={2.3} reset={1} fmt={(v) => `${(Math.round(v * 100) / 100).toString()}×`} title="0.25× to 4× (double-click: normal 1×). Pitch follows the setting below." onChange={p.setSpeed} />
            <div className="mt-1.5 flex flex-wrap gap-1">
              {[0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4].map((s) => (
                <Chip key={s} on={p.speed === s} onClick={() => p.setSpeed(s)}>
                  {s}×
                </Chip>
              ))}
            </div>
            <label className="mt-2 flex items-center gap-2 text-white/75" title="On: voices keep their pitch at any speed. Off: faster is higher, like a tape.">
              <input type="checkbox" checked={p.keepPitch} onChange={(e) => p.setKeepPitch(e.target.checked)} />
              Keep the pitch when the speed changes
            </label>
            <div className="mb-1 mt-2 text-white/60">Sleep timer{p.sleepLeft > 0 ? `: ${p.sleepLeft} min left` : ""}</div>
            <div className="flex flex-wrap gap-1">
              {SLEEP.map((m) => (
                <Chip key={m} on={m === 0 ? p.sleepLeft === 0 : false} onClick={() => p.setSleep(m)} title={m ? `Pause in ${m} minutes` : "No timer"}>
                  {m === 0 ? "Off" : `${m} min`}
                </Chip>
              ))}
            </div>
            <Stats video={p.video} />
          </div>
        )}
        {p.tab === "tracks" && (
          <div data-testid="viewer-panel-tracks">
            {audio.length === 0 && <div className="text-white/60">{p.info ? "This file has one sound track or none Lastshot can list." : "No track information for this file."}</div>}
            {audio.length > 0 && (
              <>
                <div className="mb-1 text-white/60">Sound track{audio.length > 1 ? "s" : ""}</div>
                {audio.length > 1 && (
                  <button
                    type="button"
                    className={cn("mb-0.5 flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left hover:bg-white/10", p.audioPick === null && "bg-white/15")}
                    onClick={() => p.onPickAudio(null)}
                  >
                    <span className="w-3">{p.audioPick === null ? "●" : ""}</span>
                    The file's own choice
                  </button>
                )}
                {audio.map((t) => {
                  const can = t.remuxIndex !== null;
                  const on = p.audioPick !== null && t.remuxIndex === p.audioPick;
                  return (
                    <button
                      key={t.index}
                      type="button"
                      disabled={!can || p.audioBusy || audio.length < 2}
                      title={can ? "Play this sound track (the file is copied without re-encoding to a temporary file)" : `${t.codec} cannot be switched to here yet`}
                      className={cn("mb-0.5 flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left hover:bg-white/10 disabled:opacity-60", on && "bg-white/15")}
                      onClick={() => p.onPickAudio(t)}
                    >
                      <span className="w-3">{on ? "●" : ""}</span>
                      <span className="min-w-0 flex-1 truncate">{audioLabel(t)}</span>
                      {t.default && <span className="text-[10px] text-white/45">default</span>}
                    </button>
                  );
                })}
                {p.audioBusy && <div className="mt-1 text-amber-300/90">Preparing the sound track…</div>}
                {audio.length > 1 && audio.some((t) => t.remuxIndex === null) && <div className="mt-1.5 text-white/50">Tracks in other formats (AC-3, DTS…) are listed but cannot be switched to yet.</div>}
              </>
            )}
          </div>
        )}
        {p.tab === "chapters" && (
          <div data-testid="viewer-panel-chapters">
            {chapters.length === 0 && <div className="text-white/60">This file has no chapters.</div>}
            {chapters.map((c, i) => (
              <button key={i} type="button" className={cn("flex w-full items-baseline gap-2 rounded px-1.5 py-1 text-left hover:bg-white/10", i === cur && "bg-white/15")} onClick={() => p.seek(c.start)}>
                <span className="w-14 shrink-0 font-mono text-[10.5px] text-white/55">{p.clock(c.start)}</span>
                <span className="min-w-0 flex-1 truncate">{c.title}</span>
              </button>
            ))}
          </div>
        )}
        {p.tab === "info" && (
          <dl className="grid grid-cols-[88px_1fr] gap-x-2 gap-y-1" data-testid="viewer-panel-info">
            {p.rows.map(([k, v], i) => (
              <div key={i} className="contents">
                <dt className="text-white/55">{k}</dt>
                <dd className="min-w-0 break-words text-white/90">{v}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </div>
  );
}
