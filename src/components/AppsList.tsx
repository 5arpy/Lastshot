import { useCallback, useEffect, useRef, useState } from "react";
import pro from "lastshot-pro";
import { audio, isVoicemeeterDevice, prettyAppName, type AppOutputRule } from "../lib/audio";
import { lastshot } from "../lib/bridge";
import { appPlace, justMoved, noteMove, ownPickHelp, shortDev, WHY_WORDS } from "../lib/appPlace";
import { deviceName, guard, type AppView, type Endpoint, type GuardSettings, type GuardView, type Policy, type RuleStatus } from "../lib/devices";
import { cn } from "../utils/cn";
import { errText } from "../lib/errors";
import { Knob } from "./ValueControl";
import { useFoldEsc } from "./ui";
import LastshotSoundRow from "./LastshotSoundRow";
import { openPage } from "../lib/shell";
import { appAudioLabel, preview, toggleApp } from "../lib/recordSources";
import type { AppAudio, SourcesView } from "../lib/types";

/** A sound router's own row (its copy of every app's sound is never recorded twice). */
const isRouterExe = (exe: string) => /^(voicemeeter|audiorepeater|steelseriessonar)/i.test(exe);

/** What clips record, as the Audio page reads it from the settings. */
type ClipChoice = { on: boolean; choice: AppAudio; own: boolean };

/** The app row's More / Less: an open row is a layer on the Esc stack (card T38). */
function MoreButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const root = useRef<HTMLElement | null>(null);
  useFoldEsc(open, onToggle, root);
  return (
    <button
      type="button"
      ref={(el) => {
        root.current = el ? ((el.closest("[data-testid^='app-']") as HTMLElement | null) ?? el.parentElement) : null;
      }}
      aria-expanded={open}
      onClick={onToggle}
      className="ml-auto shrink-0 rounded-md border border-line bg-surface-2 px-2 py-0.5 text-[11px] text-ink-3 hover:text-ink"
    >
      {open ? "Less" : "More"}
    </button>
  );
}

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
  const [clip, setClip] = useState<ClipChoice | null>(null);
  const readRules = useCallback(async () => {
    try {
      const [s, st] = await Promise.all([lastshot.getSettings(), guard.ruleStatus().catch(() => [] as RuleStatus[])]);
      setRuleState(st);
      setClip({ on: !!s.captureSystemAudio, choice: s.appAudio ?? { kind: "all" }, own: !!s.recordOwnSound });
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
      noteMove(a.exe);
      await audio.setAppOutput(a.exe, id);
      const name = id ? view.render.find((d) => d.id === id)?.name ?? "that output" : "Windows' default output";
      onToast("ok", `${prettyAppName(a.exe)} now plays on ${name}`);
      void readRules();
    } catch (e) {
      onToast("err", "Could not change the app's output", errText(e));
    }
  };
  const retry = async (exe: string) => {
    try {
      await guard.retryRule(exe);
      void readRules();
    } catch (e) {
      err("Could not try again")(e);
    }
  };
  // Old rules that were moved aside (a shared runtime hit unrelated apps): said once.
  const [moved, setMoved] = useState<string[]>([]);
  useEffect(() => {
    if (!live) return;
    void guard.ruleNotice().then(setMoved).catch(() => undefined);
  }, [live]);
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

  // Who the next clip hears, by the same rule as Settings' picker (where each app plays now).
  const router = apps.find((a) => isRouterExe(a.exe));
  const clipView: SourcesView = {
    outputs: view.render.map((d) => ({ id: d.id, name: d.name, isDefault: d.id === defOut?.id, db: -100, routerInput: isVoicemeeterDevice(d.name) || /vb-audio|virtual cable|sonar/i.test(d.name) })),
    apps: apps
      .filter((a) => !isRouterExe(a.exe))
      .map((a) => ({ exe: a.exe, name: prettyAppName(a.exe), db: -100, outputs: (a.outputsNow?.length ? a.outputsNow : a.outputNow ? [a.outputNow] : []).filter((id) => view.render.some((d) => d.id === id)) })),
    mics: [],
    perApp: true,
    router: router ? prettyAppName(router.exe) : null,
  };
  const inClips = clip?.on ? preview(clip.choice, clipView, clip.own) : null;
  const choiceLabel = clip ? appAudioLabel(clip.choice, view.render) : "";
  const setClipApp = async (exe: string, include: boolean) => {
    if (!clip) return;
    const next = toggleApp(clip.choice, exe, include, clipView);
    try {
      const s = await lastshot.updateSettings({ appAudio: next });
      setClip({ on: !!s.captureSystemAudio, choice: s.appAudio ?? next, own: !!s.recordOwnSound });
      onToast("ok", include ? `${prettyAppName(exe)} is in clips now` : `${prettyAppName(exe)} is left out of clips`, `PC sound records: ${appAudioLabel(next, view.render)}`);
    } catch (e) {
      onToast("err", "Could not change what clips record", errText(e));
    }
  };
  const clipLine = clip && (
    <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-ink-3" data-testid="clips-record">
      <span>
        Clips record: <span className="font-medium text-ink-2">{clip.on ? choiceLabel : "no PC sound (off)"}</span>
        {clip.on && clip.own ? <span className="text-ink-4">, Lastshot's own sound too</span> : null}
      </span>
      <button type="button" data-open="lastshot://settings/audio" onClick={() => void openPage("lastshot://settings/audio")} className="rounded border border-line bg-surface-2 px-2 py-0.5 text-[11px] font-semibold text-ink-3 hover:text-ink">
        Change
      </button>
      <span className="text-[11px] text-ink-4">Separate from where each app plays: "Plays on" moves the sound you hear, not what clips record.</span>
    </div>
  );
  const setOwnInClips = async (on: boolean) => {
    try {
      const s = await lastshot.updateSettings({ recordOwnSound: on });
      setClip({ on: !!s.captureSystemAudio, choice: s.appAudio ?? { kind: "all" }, own: !!s.recordOwnSound });
      onToast("ok", on ? "Lastshot's own sound is in clips now" : "Lastshot's own sound is left out of clips", on ? "The viewer, previews and the save ding go into the next clip." : undefined);
    } catch (e) {
      onToast("err", "Could not change what clips record", errText(e));
    }
  };
  const ownChip = clip?.on ? (
    <button
      type="button"
      data-testid="lastshot-in-clips"
      data-in={clip.own ? "1" : "0"}
      aria-pressed={clip.own}
      onClick={() => void setOwnInClips(!clip.own)}
      title={clip.own ? "Lastshot's own sound (viewer, previews, the save ding) goes into clips. Click to leave it out." : "Lastshot's own sound is left out of clips, so watching a clip never ends up in the next one. Click to put it in."}
      className={cn("rounded-full px-2 py-0.5 text-[10px] font-semibold", clip.own ? "bg-accent/15 text-accent-fg" : "border border-dashed border-line text-ink-4 hover:text-ink")}
    >
      {clip.own ? "in clips" : "not in clips"}
    </button>
  ) : null;
  const clipChip = (exe: string) => {
    if (!inClips || !clip) return null;
    if (isRouterExe(exe)) {
      return (
        <span data-testid="in-clips" data-in="router" className="text-[11px] text-ink-4" title="Its copy of your apps' sound is left out of clips, so nothing is in them twice">
          its copy left out of clips
        </span>
      );
    }
    const x = inClips.apps.find((p) => p.exe === exe);
    if (!x) return null;
    const m = clip.choice.kind;
    const byOutput = m === "outputs" || m === "defaultOutput";
    const locked = byOutput && x.inClip;
    return (
      <button
        type="button"
        data-testid="in-clips"
        data-in={x.inClip ? "1" : "0"}
        aria-pressed={x.inClip}
        disabled={locked}
        onClick={() => void setClipApp(exe, !x.inClip)}
        title={
          locked
            ? `In clips because it plays on ${x.on.join(" and ")}, an output clips record. Change it in Settings, Audio.`
            : x.inClip
              ? "In the next clip. Click to leave it out."
              : `Not in clips (${x.why}). Click to put it in.`
        }
        className={cn(
          "rounded-full px-2 py-0.5 text-[10px] font-semibold",
          x.inClip ? "bg-accent/15 text-accent-fg" : "border border-dashed border-line text-ink-4 hover:text-ink",
          locked && "cursor-default",
        )}
      >
        {x.inClip ? "in clips" : "not in clips"}
      </button>
    );
  };

  if (apps.length === 0 && notRunning.length === 0) {
    return (
      <div data-testid="apps-list">
        {clipLine}
        <LastshotSoundRow onToast={onToast} clipChip={ownChip} />
        <p className="border-t border-line py-3 text-[12px] text-ink-4">No other app has sound open right now. Apps show up here once they play or record.</p>
      </div>
    );
  }
  return (
    <div data-testid="apps-list">
      {moved.length > 0 && (
        <div data-testid="rule-moved-notice" className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-surface-2 px-3 py-2 text-[12px] text-ink-2">
          <span>
            Your old output rule for <b>{moved.join(", ")}</b> was switched off: that name is shared by many apps, so it moved all of them. Pick an output again on the app you meant, and Lastshot now names each app by its own name.
          </span>
          <button
            type="button"
            className="rounded border border-line px-2 py-0.5 font-semibold text-ink-3 hover:text-ink"
            onClick={() => {
              setMoved([]);
              void guard.dismissRuleNotice().catch(() => undefined);
            }}
          >
            Got it
          </button>
        </div>
      )}
      {clipLine}
      <div className="divide-y divide-line">
        <LastshotSoundRow onToast={onToast} clipChip={ownChip} />
        {apps.map((a) => {
          const v = vol[a.exe] ?? a.volume;
          const name = prettyAppName(a.exe);
          const policy = a.pref?.policy ?? "";
          const open = !!more[a.exe];
          const keysTarget = view.settings.volTarget.toLowerCase() === a.exe.toLowerCase();
          const st = ruleState.find((r) => r.exe.toLowerCase() === a.exe.toLowerCase());
          // A move Windows refused: the box shows where it really plays, not what was asked.
          const failedMove = st?.state === "failed";
          // Where it really plays right now, when that differs from the rule: the box and the question must say the same fact.
          const playing = (a.outputsNow?.length ? a.outputsNow : a.outputNow ? [a.outputNow] : []).filter((id) => view.render.some((d) => d.id === id));
          // The box shows the ROUTE (Windows' own setting, else the rule just set), not whichever session is open.
          const place = appPlace(a, view.render.map((d) => d.id), defOut?.id, failedMove, justMoved(a.exe));
          const devName = (id: string) => shortDev(deviceName(id, view.render));
          const help = place.own.length > 0 ? ownPickHelp(a.exe, name) : null;
          return (
            <div key={a.exe} className="py-2.5" data-testid={`app-${a.exe}`}>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                <div className="flex w-[196px] min-w-0 items-center gap-2">
                  <span
                    title={a.playing || a.recording ? "Making sound now" : "Quiet"}
                    className={cn("h-2 w-2 shrink-0 rounded-full", a.playing || a.recording ? "bg-emerald-400" : "bg-ink-5/50")}
                  />
                  <span className="truncate text-[13px] font-medium text-ink" title={name}>
                    {name}
                  </span>
                  {a.pids.length > 1 && <span className="font-mono text-[10px] text-ink-4">×{a.pids.length}</span>}
                  {keysTarget && (
                    <span title="The volume keys change this app" className="shrink-0 rounded bg-accent/20 px-1 text-[10px] font-semibold text-accent">
                      keys
                    </span>
                  )}
                  <MoreButton open={open} onToggle={() => setMore((m) => ({ ...m, [a.exe]: !open }))} />
                </div>
                <Bar level={a.mute ? 0 : a.peak} />
                <span className="flex items-center gap-1.5">
                  <Knob
                    min={0}
                    max={100}
                    unit="%"
                    size={26}
                    readout="side"
                    value={Math.round(v * 100)}
                    defaultValue={100}
                    aria-label={`${name} volume`}
                    loudness="percent"
                    onChange={(n) => {
                      const x = n / 100;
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
                    title="Remembered for next time. Drag up or down (Shift: fine), double-click for 100%, right-click to type."
                  />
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
                  <OutputSelect list={view.render} cableIds={new Set(view.cableIds)} value={place.value} defName={defOut?.name} goneName={a.output && a.output.id === place.value ? shortDev(a.output.name) : undefined} onChange={(id) => void sendApp(a, id)} />
                  {failedMove && a.output && (
                    <span data-testid="not-applied" className="text-[11px] text-danger" title="Windows would not move it, so this is where it really plays">
                      {`wanted ${shortDev(a.output.name)}, not applied`}
                    </span>
                  )}
                  <span data-testid="plays-why" className="text-[11px] text-ink-4" title={place.routeIgnored ? `Windows' setting for this app says ${devName(place.routeIgnored)}, but its sound is here: the app picked this output itself.` : "Where its sound is right now, read from Windows' live sessions"}>
                    {place.routeIgnored ? `${WHY_WORDS[place.why]} (Windows says ${devName(place.routeIgnored)})` : WHY_WORDS[place.why]}
                  </span>
                  {clipChip(a.exe)}
                  {place.ruleDiffers && a.output && (
                    <span data-testid="rule-note" className="text-[11px] text-ink-4" title="What you set for this app; Windows' own setting says something else now">
                      {`Set to ${shortDev(a.output.name)}`}
                    </span>
                  )}
                </label>
              </div>
              {help && (
                <div data-testid="plays-own" className="mt-1 flex max-w-[640px] flex-wrap items-center gap-x-2 gap-y-1 pl-[18px] text-[11px] text-warn" title={help.how}>
                  <span>
                    {help.who} sends part of its sound to {place.own.map(devName).join(" and ")}: Windows' choice cannot move that.
                  </span>
                  <button type="button" onClick={() => void sendApp(a, place.own[0])} className="rounded border border-line bg-surface-2 px-2 py-0.5 font-semibold text-ink-3 hover:text-ink" data-testid="plays-own-use">
                    Use {devName(place.own[0])} for all of {name}
                  </button>
                  <span className="basis-full text-ink-4">{help.how}</span>
                </div>
              )}
              {!help && place.lagging.length > 0 && (
                <p data-testid="plays-lagging" className="mt-1 pl-[18px] text-[11px] text-ink-4">
                  Its sound is still on {place.lagging.map(devName).join(" and ")}: {name} moves at its next sound.
                </p>
              )}
              {place.value && a.output && a.output.id === place.value && !view.render.some((d) => d.id === place.value) && (
                <p data-testid="plays-gone" className="mt-1 pl-[18px] text-[11px] text-warn">
                  {shortDev(a.output.name)} is not connected: {name} plays on the Windows default until it is back.
                </p>
              )}
              <RuleLine st={st} onRetry={() => void retry(a.exe)} />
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
                  {pro.autoDuck && view.settings.duck.enabled && (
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
                    {playing.length > 0 && <>plays on {playing.map((id) => deviceName(id, view.render)).join(" and ")}</>}
                    {playing.length > 0 && a.inputNow && " · "}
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
                {prettyAppName(r.exe)} → <span className="text-ink-3">{r.deviceName || "an output"}</span>
                <RuleLine st={ruleState.find((x) => x.exe.toLowerCase() === r.exe.toLowerCase())} onRetry={() => void retry(r.exe)} />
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
function RuleLine({ st, onRetry }: { st: RuleStatus | undefined; onRetry?: () => void }) {
  if (!st || st.state === "ok") return null;
  return (
    <span
      data-testid="rule-status"
      data-state={st.state}
      className={cn("block max-w-[560px] pl-[18px] text-[11px]", st.state === "failed" ? "text-danger" : st.state === "notRunning" ? "text-ink-4" : "text-warn")}
    >
      {st.text}
      {st.state === "failed" && onRetry && (
        <button type="button" onClick={onRetry} className="ml-2 rounded border border-line bg-surface-2 px-2 py-0.5 font-semibold text-ink-3 hover:text-ink">
          Try again
        </button>
      )}
    </span>
  );
}

function OutputSelect({
  list,
  cableIds,
  value,
  defName,
  goneName,
  onChange,
}: {
  list: Endpoint[];
  /** Render endpoints that are Lastshot cables. */
  cableIds: Set<string>;
  value: string | null;
  defName?: string;
  /** The picked device's own name, for the box when it is unplugged. */
  goneName?: string;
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
      <option value="">{defName ? `Windows default (${defName.replace(/\s*\(.*\)\s*$/, "") || defName})` : "Default (Windows' output)"}</option>
      {missing && <option value={value}>{goneName ? `${goneName} (not connected)` : "A device that is not connected"}</option>}
      {group("Voicemeeter", vm)}
      {group("Lastshot cables", cab)}
      {group("Other outputs", other)}
    </select>
  );
}
