import { useEffect, useRef, useState } from "react";
import { guard, type Endpoint, type GuardView } from "../lib/devices";
import { cycleList, nextInList, setKeys } from "../lib/soundKeys";
import { cn } from "../utils/cn";
import { errText } from "../lib/errors";
import { Slider } from "./ValueControl";
import { LastshotPlaysOn } from "./LastshotSoundRow";

type Toast = (tone: "ok" | "err" | "warn" | "info", title: string, body?: string) => void;

/**
 * The first thing on the Audio page: where sound plays and which microphone
 * is used, each with a one-click "Next" (the quick switch), a level, and the
 * microphone's mute. The same list the "next device" keys go through, so the
 * button says what the key will do.
 */
export default function QuickSound({
  view,
  levels,
  onView,
  onToast,
  onKeys,
}: {
  view: GuardView;
  levels: { output: number; mic: number };
  onView: (v: GuardView) => void;
  onToast: Toast;
  onKeys: () => void;
}) {
  const keys = setKeys(view.settings);
  return (
    <div className="mb-4 space-y-2.5" data-testid="quick-sound">
      <div className="grid gap-2.5 md:grid-cols-2">
        <Card
          flow={0}
          title="Sound plays on"
          list={view.render}
          view={view}
          level={levels.output}
          onView={onView}
          onToast={onToast}
        />
        <Card
          flow={1}
          title="Microphone"
          list={view.capture}
          view={view}
          level={view.micMuted ? 0 : levels.mic}
          onView={onView}
          onToast={onToast}
          mute
        />
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-4" data-testid="quick-keys">
        {keys.length === 0 ? (
          <span>Switch with a key, and change an app's volume without leaving your game.</span>
        ) : (
          keys.map(([label, k]) => (
            <span key={label}>
              {label} <kbd className="rounded border border-line bg-surface-2 px-1 font-mono text-[10px] text-ink-3">{k}</kbd>
            </span>
          ))
        )}
        <button type="button" onClick={onKeys} className="font-semibold text-accent hover:text-accent-fg" data-testid="open-keys">
          {keys.length === 0 ? "Set keys" : "Change keys"}
        </button>
        <label className="ml-auto flex cursor-pointer items-center gap-1.5" title="When you switch the sound output or microphone here or with a key, also set the device Windows uses for calls (Discord, Teams)">
          <input
            type="checkbox"
            checked={view.settings.switchComms}
            onChange={(e) => void guard.patchSettings({ switchComms: e.target.checked }).then(onView).catch((er) => onToast("err", "Could not save the change", errText(er)))}
            className="accent-[var(--color-accent,#6366f1)]"
          />
          Also set the calls device
        </label>
      </div>
    </div>
  );
}

function Card({
  flow,
  title,
  list,
  view,
  level,
  onView,
  onToast,
  mute,
}: {
  flow: 0 | 1;
  title: string;
  list: Endpoint[];
  view: GuardView;
  level: number;
  onView: (v: GuardView) => void;
  onToast: Toast;
  mute?: boolean;
}) {
  const cur = view.defaults.find((d) => d.flow === flow && d.role === 0) ?? null;
  const cables = new Set(view.cableIds);
  const order = view.settings.defaults.find((d) => d.flow === flow && !d.comm)?.order.map((o) => o.id) ?? [];
  const next = nextInList(cycleList(order, list, cables), cur?.id ?? null);
  const set = (id: string) =>
    guard
      .setDefault(flow, false, id)
      .then(onView)
      .catch((e) => onToast("err", flow === 0 ? "Could not change the output" : "Could not change the microphone", errText(e)));
  return (
    <div className="rounded-lg border border-line bg-surface-3 p-3" data-testid={flow === 0 ? "quick-out" : "quick-in"}>
      <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-ink-4">
        <span>{title}</span>
        {mute && view.micMuted !== null && (
          <button
            type="button"
            aria-pressed={view.micMuted}
            onClick={() =>
              guard
                .micMute(!view.micMuted)
                .then(() => guard.status().then(onView))
                .catch((e) => onToast("err", "Could not change the mic", errText(e)))
            }
            title="Mutes your Windows microphone for every app (Discord too)"
            className={cn(
              "rounded-md px-2 py-0.5 text-[11px] font-semibold normal-case tracking-normal",
              view.micMuted ? "bg-red-600 text-white" : "border border-line bg-surface-2 text-ink-3 hover:text-ink",
            )}
          >
            {view.micMuted ? "Muted: click to unmute" : "Mute"}
          </button>
        )}
      </div>
      <div className="flex items-center gap-2">
        <select
          value={cur?.id ?? ""}
          onChange={(e) => e.target.value && void set(e.target.value)}
          aria-label={title}
          className="min-w-0 flex-1 rounded-md border border-line bg-surface-2 px-2 py-1.5 text-[12px] text-ink"
        >
          {!cur && <option value="">None</option>}
          {list.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
              {cables.has(d.id) ? " (Lastshot cable)" : ""}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={!next}
          onClick={() => next && void set(next.id)}
          title={next ? `Switch to ${next.name}` : "There is no other device to switch to"}
          data-testid="quick-next"
          className="shrink-0 rounded-md border border-line bg-surface-2 px-2.5 py-1.5 text-[12px] font-semibold text-ink-2 hover:text-ink disabled:opacity-40"
        >
          Next ›
        </button>
      </div>
      <Master flow={flow} deviceId={cur?.id ?? ""} />
      {flow === 0 && <LastshotPlaysOn defaultName={cur?.name} />}
      <div className="mt-2 flex items-center gap-2 text-[11px] text-ink-4">
        <LevelBar level={level} />
        <span className="min-w-0 truncate" title={next?.name}>
          {next ? `Next: ${next.name}` : "Only one device"}
        </span>
      </div>
    </div>
  );
}

/** Windows' own volume (and mute) of the device that is the default now: the slider of the tray's speaker. */
function Master({ flow, deviceId }: { flow: 0 | 1; deviceId: string }) {
  const [state, setState] = useState<[number, boolean] | null>(null);
  const timer = useRef(0);
  const render = flow === 0;
  useEffect(() => {
    let alive = true;
    setState(null);
    guard.master(render).then((s) => alive && setState(s)).catch(() => alive && setState(null));
    return () => {
      alive = false;
      window.clearTimeout(timer.current);
    };
  }, [render, deviceId]);
  if (!state) return null;
  const label = render ? "Output volume" : "Microphone volume";
  return (
    <div className="mt-2 flex items-center gap-2 text-[11px] text-ink-4">
      {!render ? (
        <span className="w-12 shrink-0 text-center font-semibold text-ink-3">{Math.round(state[0] * 100)}%</span>
      ) : (
      <button
        type="button"
        aria-pressed={state[1]}
        title={state[1] ? "Unmute" : "Mute"}
        onClick={() => void guard.master(render, undefined, !state[1]).then(setState).catch(() => undefined)}
        className={cn("w-12 shrink-0 rounded px-1 py-0.5 text-center font-semibold", state[1] ? "bg-red-600 text-white" : "border border-line bg-surface-2 text-ink-3 hover:text-ink")}
      >
        {state[1] ? "Muted" : `${Math.round(state[0] * 100)}%`}
      </button>
      )}
      <Slider
        min={0}
        max={100}
        unit="%"
        readout="none"
        value={Math.round(state[0] * 100)}
        defaultValue={100}
        aria-label={label}
        loudness="percent"
        title={`${label} (Windows' own). Drag, Shift: fine, double-click: 100%, right-click: type a value.`}
        onChange={(n) => {
          const v = n / 100;
          setState([v, state[1]]);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => void guard.master(render, v).then(setState).catch(() => undefined), 50);
        }}
        className="min-w-0 flex-1"
      />
    </div>
  );
}

function LevelBar({ level }: { level: number }) {
  const pct = Math.min(100, Math.round(Math.sqrt(Math.max(0, level)) * 100));
  return (
    <span className="h-1.5 w-24 shrink-0 overflow-hidden rounded-full bg-surface-2" aria-hidden>
      <span className="block h-full rounded-full bg-emerald-400 transition-[width] duration-100" style={{ width: `${pct}%` }} />
    </span>
  );
}
