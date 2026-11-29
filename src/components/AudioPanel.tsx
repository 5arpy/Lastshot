/// <reference types="vite/client" />
import { Banner } from "./Popup";
import { useCallback, useEffect, useRef, useState, type ComponentType, type KeyboardEvent, type PointerEvent } from "react";
import CablesModule from "lastshot-cables";
import pro from "lastshot-pro";
import { audio, dbToPos, toDb, type VmLevels, type VmStatus } from "../lib/audio";
import DevicesSection from "./DevicesSection";
import { AdvancedButton, useAdvanced } from "./ui";
import { cn } from "../utils/cn";
import { errText } from "../lib/errors";

/**
 * Audio: where your sound plays and what your microphone is (a quick switch), every app's volume and output, keys for both, and the guard that keeps Windows from moving them. Voicemeeter, for people who run it, is a simple remote (faders, mutes, meters, which
 * outputs each input goes to) and "send this app to that output".
 * Voicemeeter does the mixing; Lastshot only reads and sets its controls.
 */

type Toast = (tone: "ok" | "err" | "warn" | "info", title: string, body?: string, action?: { label: string; run: () => void }) => void;

/**
 * Lastshot Pro: the Cables section, when this build has it (the
 * `lastshot-cables` alias, VITE_PRO_CABLES=1). The free build gets null.
 */
type CablesSlot = ComponentType<{ live: boolean; onToast: Toast; onCableIds?: (ids: Set<string>) => void }>;
const CablesSection = CablesModule as CablesSlot | null;
const NO_CABLES = new Set<string>();

const GAIN_MIN = -60;
const GAIN_MAX = 12;

/** True while this window is shown (not hidden to the tray, not minimised). */
function useWindowShown(): boolean {
  const [shown, setShown] = useState(true);
  useEffect(() => {
    let alive = true;
    const check = async () => {
      if (document.visibilityState !== "visible") return alive && setShown(false);
      const w = window.__TAURI__?.window?.getCurrentWindow() as
        | { isVisible?: () => Promise<boolean>; isMinimized?: () => Promise<boolean> }
        | undefined;
      try {
        const vis = w?.isVisible ? await w.isVisible() : true;
        const min = w?.isMinimized ? await w.isMinimized() : false;
        if (alive) setShown(vis && !min);
      } catch {
        if (alive) setShown(true);
      }
    };
    void check();
    const t = window.setInterval(() => void check(), 1000);
    document.addEventListener("visibilitychange", check);
    return () => {
      alive = false;
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", check);
    };
  }, []);
  return shown;
}

/** Sends at most one value per parameter every 50 ms; the last one always goes. */
function useThrottledSet(onError: (e: unknown) => void) {
  const pending = useRef(new Map<string, number | boolean | string>());
  const timer = useRef<number | null>(null);
  const flush = useCallback(() => {
    timer.current = null;
    const batch = [...pending.current.entries()];
    pending.current.clear();
    for (const [p, v] of batch) audio.vmSet(p, v).catch(onError);
  }, [onError]);
  return useCallback(
    (param: string, value: number | boolean | string) => {
      pending.current.set(param, value);
      if (timer.current == null) timer.current = window.setTimeout(flush, 50);
    },
    [flush],
  );
}

export default function AudioPanel({ active = true, onToast }: { active?: boolean; onToast: Toast }) {
  const [status, setStatus] = useState<VmStatus | null>(null);
  const [levels, setLevels] = useState<VmLevels | null>(null);
  const [starting, setStarting] = useState(false);
  /** Outputs that are Lastshot cables (Pro): the cables section reports them; the apps list reads them from the guard. */
  const [, setCableIds] = useState<Set<string>>(NO_CABLES);
  const [vmOpen, toggleVm] = useAdvanced("audio-voicemeeter");
  const shown = useWindowShown();
  const live = active && shown;
  /** No status refresh over a control that is being moved. */
  const editingUntil = useRef(0);

  const onError = useCallback((e: unknown) => onToast("err", "Voicemeeter did not take the change", errText(e)), [onToast]);
  const send = useThrottledSet(onError);

  const refreshStatus = useCallback(async () => {
    if (Date.now() < editingUntil.current) return;
    try {
      setStatus(await audio.vmStatus());
    } catch (e) {
      setStatus({ installed: false, running: false, kind: 0, edition: "", error: errText(e), strips: [], buses: [] });
    }
  }, []);


  // Status: on show, then (with the Voicemeeter remote open) every 2 s while it is not running (to see
  // it start); while running, only when Voicemeeter says something changed.
  useEffect(() => {
    if (!live) return;
    void refreshStatus();
    if (!vmOpen || status?.running) return;
    const t = window.setInterval(() => void refreshStatus(), 2000);
    return () => window.clearInterval(t);
  }, [live, vmOpen, status?.running, refreshStatus]);

  // Meters: about 20 times a second, only while this tab is on screen.
  useEffect(() => {
    if (!live || !vmOpen || !status?.running) {
      setLevels(null);
      return;
    }
    let busy = false;
    const t = window.setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const l = await audio.vmLevels();
        setLevels(l);
        if (!l.running || l.dirty) void refreshStatus();
      } catch {
        /* next tick */
      } finally {
        busy = false;
      }
    }, 50);
    return () => window.clearInterval(t);
  }, [live, vmOpen, status?.running, refreshStatus]);

  const change = (param: string, value: number | boolean | string, patch: (s: VmStatus) => VmStatus) => {
    editingUntil.current = Date.now() + 600;
    setStatus((s) => (s ? patch(s) : s));
    send(param, value);
  };

  const setStrip = (i: number, p: Partial<VmStatus["strips"][number]>) => (s: VmStatus) => ({
    ...s,
    strips: s.strips.map((x) => (x.index === i ? { ...x, ...p } : x)),
  });
  const setBus = (i: number, p: Partial<VmStatus["buses"][number]>) => (s: VmStatus) => ({
    ...s,
    buses: s.buses.map((x) => (x.index === i ? { ...x, ...p } : x)),
  });

  const start = async () => {
    setStarting(true);
    try {
      await audio.vmLaunch();
      onToast("info", "Starting Voicemeeter…");
      window.setTimeout(() => void refreshStatus(), 2500);
    } catch (e) {
      onToast("err", "Could not start Voicemeeter", errText(e));
    } finally {
      window.setTimeout(() => setStarting(false), 2500);
    }
  };

  const busTitle = (name: string) => {
    const b = status?.buses.find((x) => x.name === name);
    if (!b) return name;
    const what = b.virtual ? `${b.role}: apps can record it (e.g. as Discord's mic)` : b.device || "a speaker or headset";
    return `${name}${b.label ? ` (${b.label})` : ""}: ${what}`;
  };

  const running = !!status?.running;

  return (
    <div className="space-y-5">
      <DevicesSection live={live} onToast={onToast} />

      {CablesSection && <CablesSection live={live} onToast={onToast} onCableIds={setCableIds} />}

      {/* Extra sections from an extension module (none in the free build). */}
      {pro.audioSections.map((Section, i) => (
        <Section key={i} live={live} onToast={onToast} />
      ))}

      {/* Voicemeeter: for people who run it; out of the way for everyone else. */}
      <section className="panel rounded-xl p-5" data-testid="voicemeeter">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-[14px] font-semibold text-ink">Voicemeeter</h3>
            <p className="mt-0.5 max-w-[760px] text-[12px] leading-relaxed text-ink-3">
              A simple remote for VB-Audio's Voicemeeter, if you use it: faders, mutes and meters for its inputs and outputs, and which outputs each
              input goes to. You do not need it for anything above.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {running && (
              <span className="flex items-center gap-1.5 rounded-md border border-line bg-surface-2 px-2.5 py-1 text-[11px] text-ink-3">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                {status?.edition} is running
              </span>
            )}
            <AdvancedButton open={vmOpen} onClick={toggleVm} label="Voicemeeter remote" />
          </div>
        </div>
        {vmOpen && (
          <>
            {status && !running && (
              <Banner className="mt-4"><div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 py-3 pl-4 pr-10">
                {status.installed ? (
                  <>
                    <div className="text-[13px] text-ink">
                      <b>Voicemeeter isn't running.</b>{" "}
                      <span className="text-ink-3">Its virtual inputs and outputs only work while it runs.</span>
                    </div>
                    <button
                      type="button"
                      disabled={starting}
                      onClick={() => void start()}
                      className="rounded-md bg-accent px-3.5 py-1.5 text-[12px] font-semibold text-white hover:bg-accent-hover disabled:opacity-60"
                    >
                      {starting ? "Starting…" : "Start it"}
                    </button>
                  </>
                ) : (
                  <div className="text-[13px] text-ink">
                    <b>Voicemeeter isn't installed.</b>{" "}
                    <span className="text-ink-3">
                      This remote controls Voicemeeter, VB-Audio's virtual mixer (free from vb-audio.com).
                      Everything above, including Lastshot's own cables, works without it.
                    </span>
                    <span className="mt-2 block">
                      <button
                        type="button"
                        data-testid="get-voicemeeter"
                        // Opens VB-Audio's page in the browser; Lastshot downloads and installs nothing.
                        onClick={() => void window.__TAURI__?.core.invoke("plugin:opener|open_url", { url: "https://vb-audio.com/Voicemeeter/" }).catch(() => undefined)}
                        className="rounded-md border border-line-3 bg-surface px-2.5 py-1 text-[12px] font-medium text-ink-2 hover:border-accent hover:text-ink"
                      >
                        Get Voicemeeter (vb-audio.com)
                      </button>
                    </span>
                  </div>
                )}
              </div></Banner>
            )}
          </>
        )}
      </section>

      {vmOpen && running && status && (
        <>
          {/* Inputs */}
          <section className="panel rounded-xl p-5">
            <SectionHead title="Inputs" hint="Drag a fader, or double-click it for 0 dB. Light up A/B to send that input there." />
            <div className="flex gap-2.5 overflow-x-auto pb-1">
              {status.strips.map((s) => (
                <Channel
                  key={s.index}
                  title={s.label || s.role.replace("Hardware input", "Input")}
                  subtitle={s.label ? s.role : s.virtual ? "Virtual input" : "Hardware input"}
                  gain={s.gain}
                  mute={s.mute}
                  level={levels?.strips[s.index] ?? 0}
                  onRename={(v) => change(`Strip[${s.index}].Label`, v, setStrip(s.index, { label: v }))}
                  onGain={(g) => change(`Strip[${s.index}].Gain`, g, setStrip(s.index, { gain: g }))}
                  onMute={() => change(`Strip[${s.index}].Mute`, !s.mute, setStrip(s.index, { mute: !s.mute }))}
                >
                  {(["A", "B"] as const).map((bank) => (
                    <div key={bank} className="flex gap-1">
                      {s.routes.filter((r) => r.name.startsWith(bank)).map((r) => (
                        <button
                          key={r.name}
                          type="button"
                          title={`Send to ${busTitle(r.name)}`}
                          aria-pressed={r.on}
                          onClick={() =>
                            change(
                              `Strip[${s.index}].${r.name}`,
                              !r.on,
                              setStrip(s.index, {
                                routes: s.routes.map((x) => (x.name === r.name ? { ...x, on: !r.on } : x)),
                              }),
                            )
                          }
                          className={cn(
                            "min-w-0 flex-1 rounded py-0.5 font-mono text-[10px] font-semibold transition-colors",
                            r.on
                              ? r.name.startsWith("A")
                                ? "bg-accent text-white"
                                : "bg-emerald-600 text-white"
                              : "border border-line bg-surface-2 text-ink-4 hover:text-ink",
                          )}
                        >
                          {r.name}
                        </button>
                      ))}
                    </div>
                  ))}
                </Channel>
              ))}
            </div>
          </section>

          {/* Outputs */}
          <section className="panel rounded-xl p-5">
            <SectionHead title="Outputs" hint="A = speakers and headsets. B = virtual outputs that apps like Discord or OBS record." />
            <div className="flex gap-2.5 overflow-x-auto pb-1">
              {status.buses.map((b) => (
                <Channel
                  key={b.index}
                  badge={b.name}
                  title={b.label || b.name}
                  subtitle={b.virtual ? b.role : b.device || "No device chosen"}
                  gain={b.gain}
                  mute={b.mute}
                  level={levels?.buses[b.index] ?? 0}
                  onRename={(v) => change(`Bus[${b.index}].Label`, v, setBus(b.index, { label: v }))}
                  onGain={(g) => change(`Bus[${b.index}].Gain`, g, setBus(b.index, { gain: g }))}
                  onMute={() => change(`Bus[${b.index}].Mute`, !b.mute, setBus(b.index, { mute: !b.mute }))}
                />
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function SectionHead({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="mb-3 border-b border-line pb-3">
      <h3 className="text-[14px] font-semibold text-ink">{title}</h3>
      <p className="mt-0.5 text-[12px] text-ink-3">{hint}</p>
    </div>
  );
}

/** One channel strip: name, meter + fader, mute, and optional extras. */
function Channel({
  title,
  subtitle,
  badge,
  gain,
  mute,
  level,
  onGain,
  onMute,
  onRename,
  children,
}: {
  title: string;
  subtitle: string;
  badge?: string;
  gain: number;
  mute: boolean;
  level: number;
  onGain: (g: number) => void;
  onMute: () => void;
  onRename: (name: string) => void;
  children?: React.ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  return (
    <div className="flex w-[112px] shrink-0 flex-col gap-2 rounded-lg border border-line bg-surface-3 p-2">
      <div className="min-h-[34px]">
        {editing ? (
          <input
            autoFocus
            defaultValue={title}
            maxLength={64}
            onBlur={(e) => {
              setEditing(false);
              if (e.target.value.trim() !== title) onRename(e.target.value.trim());
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              if (e.key === "Escape") setEditing(false);
            }}
            className="w-full rounded border border-accent bg-surface px-1 py-0.5 text-[12px] text-ink"
          />
        ) : (
          <button
            type="button"
            title="Rename"
            onClick={() => setEditing(true)}
            className="flex w-full items-center gap-1 text-left"
          >
            {badge && <span className="rounded bg-surface-4 px-1 font-mono text-[10px] font-semibold text-ink-3">{badge}</span>}
            <span className="truncate text-[12px] font-semibold text-ink">{title}</span>
          </button>
        )}
        <div className="truncate text-[10px] text-ink-4" title={subtitle}>
          {subtitle}
        </div>
      </div>
      <div className="flex h-[170px] items-stretch justify-center gap-2">
        <Meter level={level} muted={mute} />
        <Fader value={gain} onChange={onGain} />
      </div>
      <div className="text-center font-mono text-[11px] text-ink-3">
        {gain > 0 ? "+" : ""}
        {gain.toFixed(1)} dB
      </div>
      <button
        type="button"
        aria-pressed={mute}
        onClick={onMute}
        className={cn(
          "rounded-md py-1 text-[11px] font-semibold transition-colors",
          mute ? "bg-red-600 text-white" : "border border-line bg-surface-2 text-ink-3 hover:text-ink",
        )}
      >
        {mute ? "Muted" : "Mute"}
      </button>
      {children}
    </div>
  );
}

function Meter({ level, muted }: { level: number; muted: boolean }) {
  const pos = dbToPos(toDb(level));
  return (
    <div className="relative w-2 overflow-hidden rounded-full bg-surface-4" aria-hidden="true">
      <div
        className={cn("absolute inset-x-0 bottom-0 rounded-full", muted && "opacity-30")}
        style={{
          height: `${pos * 100}%`,
          background: "linear-gradient(to top, #10b981 0%, #10b981 70%, #f59e0b 83%, #ef4444 100%)",
          backgroundSize: `100% ${pos > 0 ? 100 / pos : 100}%`,
          backgroundPosition: "bottom",
          transition: "height 60ms linear",
        }}
      />
      {/* 0 dB mark */}
      <div className="absolute inset-x-0 h-px bg-ink-5/60" style={{ bottom: `${dbToPos(0) * 100}%` }} />
    </div>
  );
}

/** Vertical fader, -60..+12 dB. Arrow keys ±0.5 dB, Page keys ±3 dB, double-click = 0 dB. */
function Fader({ value, onChange }: { value: number; onChange: (db: number) => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const drag = useRef(false);
  const fromY = (clientY: number) => {
    const r = ref.current!.getBoundingClientRect();
    const t = 1 - (clientY - r.top) / r.height;
    const db = GAIN_MIN + Math.min(1, Math.max(0, t)) * (GAIN_MAX - GAIN_MIN);
    return Math.round(db * 2) / 2;
  };
  const set = (db: number) => onChange(Math.min(GAIN_MAX, Math.max(GAIN_MIN, Math.round(db * 10) / 10)));
  const down = (e: PointerEvent<HTMLDivElement>) => {
    drag.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    set(fromY(e.clientY));
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current) set(fromY(e.clientY));
  };
  const up = () => {
    drag.current = false;
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowUp: 0.5, ArrowRight: 0.5, ArrowDown: -0.5, ArrowLeft: -0.5, PageUp: 3, PageDown: -3 }[e.key];
    if (step) {
      e.preventDefault();
      set(value + step);
    } else if (e.key === "Home") set(GAIN_MAX);
    else if (e.key === "End") set(GAIN_MIN);
  };
  const pos = dbToPos(value);
  return (
    <div
      ref={ref}
      role="slider"
      tabIndex={0}
      aria-orientation="vertical"
      aria-valuemin={GAIN_MIN}
      aria-valuemax={GAIN_MAX}
      aria-valuenow={value}
      aria-valuetext={`${value.toFixed(1)} dB`}
      title="Drag, or double-click for 0 dB"
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onDoubleClick={() => set(0)}
      onKeyDown={key}
      className="relative w-7 cursor-ns-resize touch-none rounded-md outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      <div className="absolute inset-y-0 left-1/2 w-1.5 -translate-x-1/2 rounded-full bg-surface-4" />
      <div
        className="absolute bottom-0 left-1/2 w-1.5 -translate-x-1/2 rounded-full bg-accent/70"
        style={{ height: `${pos * 100}%` }}
      />
      <div className="absolute inset-x-1 h-px bg-ink-5/60" style={{ bottom: `${dbToPos(0) * 100}%` }} />
      <div
        className="absolute left-1/2 h-3.5 w-6 -translate-x-1/2 translate-y-1/2 rounded-md border border-line-3 bg-surface shadow"
        style={{ bottom: `${pos * 100}%` }}
      />
    </div>
  );
}
