import { useCallback, useEffect, useRef, useState } from "react";
import { audio, isVoicemeeterDevice, type AppOutputRule } from "../lib/audio";
import { lastshot } from "../lib/bridge";
import { deviceName, guard, type AppView, type Endpoint, type GuardSettings, type GuardView, type Policy, type RuleStatus } from "../lib/devices";
import { cn } from "../utils/cn";
import { errText } from "../lib/errors";

type Toast = (tone: "ok" | "err" | "warn" | "info", title: string, body?: string) => void;

/**
 * Every app that makes sound, in one list (the Windows mixer / EarTrumpet
 * way): its level, volume, mute and the output it plays on, in one row. The
 * rarer options (microphone, what to do when Windows moves it, solo, "use my
 * volume keys on this one") are behind "More". Volume, mute and output are
 * remembered per app and set again when it starts.
 */
export default function AppsList({
  view,
  apps,
  onView,
  onToast,
  live,
  onSave,
}: {
  view: GuardView;
  apps: AppView[];
  onView: (v: GuardView) => void;
  onToast: Toast;
  live: boolean;
  onSave: (s: Partial<GuardSettings>, ok?: string) => Promise<void>;
}) {
  const [vol, setVol] = useState<Record<string, number>>({});
  const [more, setMore] = useState<Record<string, boolean>>({});
  const timers = useRef<Record<string, number>>({});
  const anySolo = apps.some((a) => a.solo);
  const err = (title: string) => (e: unknown) => onToast("err", title, errText(e));

  // Remembered "this app on that output" rules and how each stands: every 5 s while shown.
  const [rules, setRules] = useState<AppOutputRule[]>([]);
  const [ruleState, setRuleState] = useState<RuleStatus[]>([]);
  const readRules = useCallback(async () => {
    try {
      const [s, st] = await Promise.all([lastshot.getSettings(), guard.ruleStatus().catch(() => [] as RuleStatus[])]);
      setRuleState(st);
      setRules((((s as unknown as { appOutputs?: AppOutputRule[] }).appOutputs ?? []) as AppOutputRule[]) ?? []);
    } catch {
      /* the lists stay as they were */
    }
  }, []);
  useEffect(() => {
    if (!live) return;
    void readRules();
    const t = window.setInterval(() => void readRules(), 5000);
    return () => window.clearInterval(t);
  }, [live, readRules]);

  const sendApp = async (a: AppView, id: string | null) => {
    try {
      await audio.setAppOutput(a.exe, id);
      const name = id ? view.render.find((d) => d.id === id)?.name ?? "that output" : "Windows' default output";
      onToast("ok", `${a.exe.replace(/\.exe$/i, "")} now plays on ${name}`);
      void readRules();
    } catch (e) {
      onToast("err", "Could not change the app's output", errText(e));
    }
  };
  const forget = async (exe: string) => {
    try {
      await audio.setAppOutput(exe, null);
      void readRules();
    } catch (e) {
      err("Could not forget it")(e);
    }
  };

  const defOut = view.defaults.find((d) => d.flow === 0 && d.role === 0);
  const notRunning = rules.filter((r) => !apps.some((a) => a.exe.toLowerCase() === r.exe.toLowerCase()));

  if (apps.length === 0 && notRunning.length === 0) {
    return <p className="py-3 text-[12px] text-ink-4">No app has sound open right now. Apps show up here once they play or record.</p>;
  }
  return (
    <div data-testid="apps-list">
      <div className="divide-y divide-line">
        {apps.map((a) => {
          const v = vol[a.exe] ?? a.volume;
          const name = a.exe.replace(/\.exe$/i, "");
          const policy = a.pref?.policy ?? "";
          const open = !!more[a.exe];
          const keysTarget = view.settings.volTarget.toLowerCase() === a.exe.toLowerCase();
          const st = ruleState.find((r) => r.exe.toLowerCase() === a.exe.toLowerCase());
          return (
            <div key={a.exe} className="py-2.5" data-testid={`app-${a.exe}`}>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                <div className="flex w-[170px] min-w-0 items-center gap-2">
                  <span
                    title={a.playing || a.recording ? "Making sound now" : "Quiet"}
                    className={cn("h-2 w-2 shrink-0 rounded-full", a.playing || a.recording ? "bg-emerald-400" : "bg-ink-5/50")}
                  />
                  <span className="truncate text-[13px] font-medium text-ink" title={a.exe}>
                    {name}
                  </span>
                  {a.pids.length > 1 && <span className="font-mono text-[10px] text-ink-4">×{a.pids.length}</span>}
                  {keysTarget && (
                    <span title="The volume keys change this app" className="shrink-0 rounded bg-accent/20 px-1 text-[10px] font-semibold text-accent">
                      keys
                    </span>
                  )}
                </div>
                <Bar level={a.mute ? 0 : a.peak} />
                <span className="flex items-center gap-1.5">
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={Math.round(v * 100)}
                    aria-label={`${name} volume`}
                    onChange={(e) => {
                      const x = Number(e.target.value) / 100;
                      setVol((m) => ({ ...m, [a.exe]: x }));
                      window.clearTimeout(timers.current[a.exe]);
                      timers.current[a.exe] = window.setTimeout(() => {
                        guard.setAppVolume(a.exe, x, null, true).catch(err("Volume not changed"));
                        setVol((m) => {
                          const { [a.exe]: _drop, ...rest } = m;
                          return rest;
                        });
                      }, 120);
                    }}
                    onDoubleClick={() => {
                      window.clearTimeout(timers.current[a.exe]);
                      setVol((m) => {
                        const { [a.exe]: _drop, ...rest } = m;
                        return rest;
                      });
                      guard.setAppVolume(a.exe, 1, null, true).catch(err("Volume not changed"));
                    }}
                    className="w-[110px]"
                    title="Remembered for next time. Double-click for 100%."
                  />
                  <span className="w-[34px] font-mono text-[11px] text-ink-3">{Math.round(v * 100)}%</span>
                </span>
                <button
                  type="button"
                  aria-pressed={a.mute}
                  onClick={() => guard.setAppVolume(a.exe, null, !a.mute, true).catch(err("Mute not changed"))}
                  className={cn("rounded-md px-2 py-0.5 text-[11px] font-semibold", a.mute ? "bg-red-600 text-white" : "border border-line bg-surface-2 text-ink-3 hover:text-ink")}
                >
                  {a.mute ? "Muted" : "Mute"}
                </button>
                <label className="flex items-center gap-1.5 text-[12px] text-ink-3" title="Where this app plays. Remembered, and set again whenever the app starts.">
                  Plays on
                  <OutputSelect list={view.render} cableIds={new Set(view.cableIds)} value={a.output?.id ?? null} defName={defOut?.name} onChange={(id) => void sendApp(a, id)} />
                </label>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setMore((m) => ({ ...m, [a.exe]: !open }))}
                  className="ml-auto rounded-md border border-line bg-surface-2 px-2 py-0.5 text-[11px] text-ink-3 hover:text-ink"
                >
                  {open ? "Less" : "More"}
                </button>
              </div>
              <RuleLine st={st} />
              {open && (
                <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 pl-[18px] text-[12px] text-ink-3" data-testid={`more-${a.exe}`}>
                  <button
                    type="button"
                    aria-pressed={a.solo}
                    title="Hear only this app; click again to undo"
                    onClick={() => guard.solo(a.solo ? null : a.exe).catch(err("Solo didn't work"))}
                    className={cn(
                      "rounded-md px-2 py-0.5 text-[11px] font-semibold",
                      a.solo ? "bg-amber-500 text-white" : "border border-line bg-surface-2 text-ink-3 hover:text-ink",
                      anySolo && !a.solo && "opacity-60",
                    )}
                  >
                    Solo
                  </button>
                  <button
                    type="button"
                    aria-pressed={keysTarget}
                    title="Always use the volume keys on this app, even when another app is in front"
                    onClick={() => void onSave({ volTarget: keysTarget ? "" : a.exe }, keysTarget ? "Volume keys follow the app in front" : `Volume keys now change ${name}`)}
                    className={cn("rounded-md px-2 py-0.5 text-[11px] font-semibold", keysTarget ? "bg-accent text-white" : "border border-line bg-surface-2 text-ink-3 hover:text-ink")}
                  >
                    {keysTarget ? "Volume keys: this app" : "Use volume keys on this app"}
                  </button>
                  <label className="flex items-center gap-1.5" title="Which microphone this app records">
                    Mic
                    <select
                      value={a.input?.id ?? ""}
                      onChange={(e) => {
                        const d = view.capture.find((x) => x.id === e.target.value);
                        guard
                          .setAppInput(a.exe, d ? { id: d.id, name: d.name } : null)
                          .then(() => onToast("ok", `${name} now records ${d?.name ?? "Windows' default microphone"}`))
                          .catch(err("Could not change the app's microphone"));
                      }}
                      className="max-w-[200px] rounded-md border border-line bg-surface-2 px-1.5 py-0.5 text-[12px] text-ink"
                    >
                      <option value="">Default</option>
                      {view.capture.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <select
                    value={policy}
                    title="When Windows moves this app"
                    onChange={(e) =>
                      guard
                        .setAppOptions(a.exe, (e.target.value || null) as Policy | null, a.pref?.noDuck ?? false)
                        .then(onView)
                        .catch(err("Not saved"))
                    }
                    className="rounded border border-line bg-surface-2 px-1.5 py-0.5 text-[11px] text-ink-3"
                  >
                    <option value="">If moved: as set above</option>
                    <option value="ask">If moved: ask me</option>
                    <option value="restore">If moved: move it back</option>
                    <option value="accept">If moved: let it be</option>
                  </select>
                  {view.settings.duck.enabled && (
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={a.pref?.noDuck ?? false}
                        onChange={(e) =>
                          guard
                            .setAppOptions(a.exe, a.pref?.policy ?? null, e.target.checked)
                            .then(onView)
                            .catch(err("Not saved"))
                        }
                      />
                      Never lower
                    </label>
                  )}
                  <span className="text-[11px] text-ink-4">
                    {a.outputNow && <>plays on {deviceName(a.outputNow, view.render)}</>}
                    {a.outputNow && a.inputNow && " · "}
                    {a.inputNow && <>records {deviceName(a.inputNow, view.capture)}</>}
                  </span>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {notRunning.length > 0 && (
        <div className="mt-3 border-t border-line pt-3">
          <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-ink-4">Remembered, not running now</div>
          {notRunning.map((r) => (
            <div key={r.exe} className="flex items-center justify-between gap-3 py-1 text-[12px]">
              <span className="min-w-0 text-ink-2">
                {r.exe.replace(/\.exe$/i, "")} → <span className="text-ink-3">{r.deviceName || "an output"}</span>
                <RuleLine st={ruleState.find((x) => x.exe.toLowerCase() === r.exe.toLowerCase())} />
              </span>
              <button type="button" onClick={() => void forget(r.exe)} className="rounded border border-line bg-surface-2 px-2 py-0.5 text-[11px] text-ink-3 hover:text-ink">
                Forget
              </button>
            </div>
          ))}
        </div>
      )}
      <p className="pt-2 text-[11px] text-ink-4">
        Apps that choose their device in their own settings (Discord's device list, OBS sources) ignore "Plays on": set
        those to "Default" there. Volume, mute and output are remembered by the app's .exe name.
      </p>
    </div>
  );
}

function Bar({ level }: { level: number }) {
  const pct = Math.min(100, Math.round(Math.sqrt(Math.max(0, level)) * 100));
  return (
    <span className="h-1.5 w-20 overflow-hidden rounded-full bg-surface-2" aria-hidden>
      <span className="block h-full rounded-full bg-emerald-400 transition-[width] duration-100" style={{ width: `${pct}%` }} />
    </span>
  );
}

/** Where a remembered rule stands, when it is not simply "playing there". */
function RuleLine({ st }: { st: RuleStatus | undefined }) {
  if (!st || st.state === "ok") return null;
  return (
    <span
      data-testid="rule-status"
      data-state={st.state}
      className={cn("block max-w-[480px] pl-[18px] text-[11px]", st.state === "failed" ? "text-danger" : st.state === "notRunning" ? "text-ink-4" : "text-warn")}
    >
      {st.text}
    </span>
  );
}

function OutputSelect({
  list,
  cableIds,
  value,
  defName,
  onChange,
}: {
  list: Endpoint[];
  /** Render endpoints that are Lastshot cables. */
  cableIds: Set<string>;
  value: string | null;
  defName?: string;
  onChange: (id: string | null) => void;
}) {
  const vm = list.filter((d) => isVoicemeeterDevice(d.name));
  const cab = list.filter((d) => cableIds.has(d.id));
  const other = list.filter((d) => !isVoicemeeterDevice(d.name) && !cableIds.has(d.id));
  const missing = value && !list.some((d) => d.id === value);
  const group = (label: string, l: Endpoint[]) =>
    l.length > 0 && (
      <optgroup label={label}>
        {l.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
          </option>
        ))}
      </optgroup>
    );
  return (
    <select
      value={value ?? ""}
      onChange={(e) => onChange(e.target.value || null)}
      className="max-w-[260px] rounded-md border border-line bg-surface-2 px-2 py-0.5 text-[12px] text-ink"
    >
      <option value="">{defName ? `Windows default (${defName})` : "Default (Windows' output)"}</option>
      {missing && <option value={value}>A device that is not connected</option>}
      {group("Voicemeeter", vm)}
      {group("Lastshot cables", cab)}
      {group("Other outputs", other)}
    </select>
  );
}
