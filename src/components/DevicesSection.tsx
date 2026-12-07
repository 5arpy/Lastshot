import { Suspense, useCallback, useEffect, useState } from "react";
import pro from "lastshot-pro";
import {
  DEFAULT_ROWS,
  EVT_GUARD,
  currentDefault,
  guard,
  move,
  pickConnected,
  policyLabel,
  preferredOrder,
  timeLabel,
  withOrder,
  type AppView,
  type Change,
  type GuardSettings,
  type GuardView,
  type Policy,
  type AutoChange,
} from "../lib/devices";
import { cn } from "../utils/cn";
import LoadState from "./LoadState";
import QuickSound from "./QuickSound";
import AppsList from "./AppsList";
import GuardQuestion from "./GuardQuestion";
import SoundKeysTab from "./SoundKeysTab";
import { errSentence, errText } from "../lib/errors";
import { applySound, PUTBACK_EVENT, putBackData, putBackLabel } from "../lib/history/ops";
import { scopeHere } from "../lib/history/scope";

/**
 * Audio → Devices: Lastshot in place of Windows' sound settings. Default
 * devices with a fallback order, per-app microphones / volume / mute / solo,
 * the Audio guard (ask, restore or accept when Windows changes something),
 * auto-duck, a mic shortcut, snapshots ("scenes") and a history.
 */

type Toast = (tone: "ok" | "err" | "warn" | "info", title: string, body?: string, action?: { label: string; run: () => void }) => void;

export default function DevicesSection({ live, onToast }: { live: boolean; onToast: Toast }) {
  const [view, setView] = useState<GuardView | null>(null);
  const [apps, setApps] = useState<AppView[]>([]);
  // "Always do this" per open question.
  const [levels, setLevels] = useState({ output: 0, mic: 0 });
  // The Pro build adds tabs (History, Snapshots) through `pro.guardTabs`.
  const [tab, setTab] = useState<string>("apps");

  // Consecutive failed reads of the guard: the last good reading stays on screen,
  // but from the second failure on the page says so (and with no reading yet,
  // says it instead of an endless Loading).
  const [fails, setFails] = useState(0);
  const refresh = useCallback(async () => {
    try {
      setView(await guard.status());
      setFails(0);
    } catch {
      setFails((n) => n + 1);
    }
  }, []);

  useEffect(() => {
    if (!live) return;
    void refresh();
    const t = window.setInterval(() => void refresh(), 3000);
    let un: (() => void) | undefined;
    window.__TAURI__?.event
      ?.listen(EVT_GUARD, () => void refresh())
      .then((u: () => void) => (un = u))
      .catch(() => undefined);
    return () => {
      window.clearInterval(t);
      un?.();
    };
  }, [live, refresh]);

  // Meters and app strips: ~10 times a second, only while on screen.
  useEffect(() => {
    if (!live) return;
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        const [l, a] = await Promise.all([guard.levels(), tab === "apps" ? guard.apps() : Promise.resolve(null)]);
        setLevels(l);
        if (a) setApps(a);
      } catch {
        /* next tick */
      } finally {
        busy = false;
      }
    };
    void tick();
    const t = window.setInterval(() => void tick(), 100);
    return () => window.clearInterval(t);
  }, [live, tab]);

  const saveSettings = async (s: Partial<GuardSettings>, ok?: string) => {
    try {
      setView(await guard.patchSettings(s));
      if (ok) onToast("ok", ok);
    } catch (e) {
      onToast("err", "Could not save the change", errText(e));
      void refresh();
    }
  };

  if (!view) {
    return (
      <section className="panel rounded-xl p-5">
        <Head />
        <LoadState className="items-start !py-2 text-left" failed={fails > 0 ? "Could not read your devices." : undefined} onRetry={() => void refresh()} />
      </section>
    );
  }

  return (
    <section className="panel rounded-xl p-5" data-testid="devices">
      <Head />
      <QuickSound view={view} levels={levels} onView={setView} onToast={onToast} onKeys={() => setTab("keys")} />
      {fails >= 2 && (
        <p role="status" className="mb-2 text-[12px] text-warn" data-testid="devices-stale">
          Could not refresh your devices. This is the last reading.{" "}
          <button type="button" className="underline hover:text-ink" onClick={() => void refresh()}>
            Try again
          </button>
        </p>
      )}

      {view.pending.length > 0 && (
        <div className="mb-3 space-y-2" data-testid="guard-pending">
          {[...view.pending].sort((a, b) => a.id - b.id).map((p) => (
            <GuardQuestion key={p.id} q={p} onAnswered={() => void refresh()} onError={(t, b) => onToast("err", t, b)} />
          ))}
        </div>
      )}

      <AutoChanges view={view} onView={setView} onToast={onToast} onChanged={refresh} />

      <div className="mb-3 flex gap-1 border-b border-line">
        {(
          [
            ["apps", "Apps and volume"],
            ["devices", "Default devices"],
            ["keys", "Keys"],
            ...pro.guardTabs.map((t) => [t.id, t.label] as const),
          ] as readonly (readonly [string, string])[]
        )
          .map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => setTab(k)}
            className={cn(
              "-mb-px border-b-2 px-3 py-1.5 text-[12px] font-semibold",
              tab === k ? "border-accent text-ink" : "border-transparent text-ink-4 hover:text-ink-2",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "devices" && (
        <>
          <GuardBar view={view} saveSettings={saveSettings} refresh={refresh} onToast={onToast} />
          <DefaultsTab view={view} onView={setView} onSave={saveSettings} onToast={onToast} />
        </>
      )}
      {tab === "keys" && <SoundKeysTab view={view} onSave={saveSettings} apps={apps} />}
      {tab === "apps" && <AppsList view={view} apps={apps} onView={setView} onToast={onToast} live={live} onSave={saveSettings} />}
      {pro.guardTabs.map((t) => (tab === t.id ? <Suspense key={t.id} fallback={null}><t.Panel live={live} onToast={onToast} onChanged={refresh} /></Suspense> : null))}

      {view.routing && !view.routing.available && (
        <p role="status" className="mt-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[12px] text-ink-2" data-testid="routing-off">
          Per-app devices don't work on this PC: {view.routing.reason} Each app follows the Windows default instead.
        </p>
      )}
      <details className="mt-4 border-t border-line pt-3 text-[11px] leading-relaxed text-ink-4">
        <summary className="cursor-pointer select-none font-semibold text-ink-3">How the guard works</summary>
        <p className="mt-1.5">
        Lastshot can change Windows' defaults and each app's devices from outside. Apps that pick a device in their own
        settings (Discord's own device list, OBS sources) can't be changed from outside: set those to "Default" in the app,
        and the guard keeps the default steady so they land on the right device (strict mode mutes them while they play on
        the wrong one). Some older apps only switch when they next start a sound; the guard still fixes their setting at
        once.{" "}
        {view.routing?.available
          ? `Per-app devices work on this PC${view.routing.windowsBuild ? ` (Windows build ${view.routing.windowsBuild})` : ""}.`
          : ""}
      </p>
      </details>
    </section>
  );
}

function Head() {
  return (
    <div className="mb-3 border-b border-line pb-3">
      <h3 className="text-[14px] font-semibold text-ink">Sound</h3>
      <p className="mt-0.5 max-w-[760px] text-[12px] text-ink-3">
        Where your sound plays and what your microphone is, each app's volume and output, keys for both, and a guard that stops Windows from quietly
        changing them when a device is plugged in, after sleep or a driver update.
      </p>
    </div>
  );
}

function Check({ label, on, onChange }: { label: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-1.5">
      <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} className="accent-[var(--color-accent,#6366f1)]" />
      {label}
    </label>
  );
}

// ---------------------------------------------------------------------------
// Default devices
// ---------------------------------------------------------------------------

function DefaultsTab({
  view,
  onView,
  onSave,
  onToast,
}: {
  view: GuardView;
  onView: (v: GuardView) => void;
  onSave: (s: Partial<GuardSettings>, ok?: string) => Promise<void>;
  onToast: Toast;
}) {
  const s = view.settings;
  const cables = new Set(view.cableIds);

  return (
    <div className="space-y-3">
      <p className="text-[11px] text-ink-4">The current device, its volume, the mute for all apps and the keys are at the top of this page. Here: what Windows should fall back to.</p>

      {DEFAULT_ROWS.map((row) => {
        const list = row.flow === 0 ? view.render : view.capture;
        const cur = currentDefault(view, row.flow, row.comm);
        const order = preferredOrder(s, row.flow, row.comm);
        const winner = pickConnected(order, list);
        const setOrder = (o: typeof order) => void onSave({ defaults: withOrder(s, row.flow, row.comm, o).defaults });
        return (
          <div key={`${row.flow}${row.comm}`} className="rounded-lg border border-line bg-surface-3 p-3" data-testid={`default-${row.flow}-${row.comm ? "comm" : "main"}`}>
            <div className="flex flex-wrap items-center gap-3">
              <span className="w-[150px] shrink-0 text-[12px] text-ink-2" title={row.hint}>
                {row.label}
              </span>
              <select
                value={cur?.id ?? ""}
                onChange={(e) =>
                  guard
                    .setDefault(row.flow, row.comm, e.target.value)
                    .then(onView)
                    .catch((err) => onToast("err", "Could not change the default", errText(err)))
                }
                className="max-w-[320px] rounded-md border border-line bg-surface-2 px-2 py-1 text-[12px] text-ink"
              >
                {!cur && <option value="">None</option>}
                {list.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                    {cables.has(d.id) ? " (Lastshot cable)" : ""}
                  </option>
                ))}
              </select>
              {s.enabled && winner && cur && winner.id !== cur.id && (
                <span className="text-[11px] text-amber-400">Your first choice that's plugged in is {winner.name}</span>
              )}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-1.5 pl-[162px] text-[11px]">
              <span className="text-ink-4">{order.length ? "Order:" : "No fallback order yet."}</span>
              {order.map((d, i) => {
                const here = list.some((e) => e.id === d.id || e.name.toLowerCase() === d.name.toLowerCase());
                return (
                  <span key={d.id} className={cn("flex items-center gap-1 rounded border border-line bg-surface-2 px-1.5 py-0.5", !here && "opacity-60")}>
                    <span className="text-ink-4">{i + 1}.</span>
                    <span className="text-ink-2">{d.name || "A device"}</span>
                    {!here && <span className="text-ink-4">(unplugged)</span>}
                    <button type="button" title="Earlier" disabled={i === 0} onClick={() => setOrder(move(order, i, -1))} className="text-ink-4 hover:text-ink disabled:opacity-30">
                      ↑
                    </button>
                    <button type="button" title="Later" disabled={i === order.length - 1} onClick={() => setOrder(move(order, i, 1))} className="text-ink-4 hover:text-ink disabled:opacity-30">
                      ↓
                    </button>
                    <button type="button" title="Take out" onClick={() => setOrder(order.filter((_, j) => j !== i))} className="text-ink-4 hover:text-ink">
                      ✕
                    </button>
                  </span>
                );
              })}
              <select
                value=""
                onChange={(e) => {
                  const d = list.find((x) => x.id === e.target.value);
                  if (d) setOrder([...order, { id: d.id, name: d.name }]);
                }}
                className="rounded border border-line bg-surface-2 px-1.5 py-0.5 text-[11px] text-ink-3"
              >
                <option value="">+ {order.length ? "else…" : "add"}</option>
                {list
                  .filter((d) => !order.some((o) => o.id === d.id))
                  .map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
              </select>
            </div>
          </div>
        );
      })}

      {pro.autoDuck && (
        <Suspense fallback={null}>
          <pro.autoDuck s={s} onSave={onSave} />
        </Suspense>
      )}
    </div>
  );
}

function AutoChanges({
  view,
  onView,
  onToast,
  onChanged,
}: {
  view: GuardView;
  onView: (v: GuardView) => void;
  onToast: Toast;
  onChanged: () => void;
}) {
  const [all, setAll] = useState(false);
  const [back, setBack] = useState<Change[] | null>(null);
  const list: AutoChange[] = view.changes ?? [];
  // A put-back is a step of the Settings history (card T16): Ctrl+Z gives the change back, Ctrl+Y puts it
  // back again. `again` = that step was undone, so the row shows the change and its Undo once more.
  const [again, setAgain] = useState<Record<number, boolean>>({});
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ id: number; back: boolean }>).detail;
      setAgain((a) => ({ ...a, [d.id]: !d.back }));
      void guard.status().then(onView, () => undefined);
    };
    window.addEventListener(PUTBACK_EVENT, on);
    return () => window.removeEventListener(PUTBACK_EVENT, on);
  }, [onView]);
  const snap = view.latestAuto ?? null;
  if (list.length === 0 && !(snap && pro.guardApi)) return null;
  const shown = all ? list : list.slice(0, 3);
  const undo = async (c: AutoChange, at: Element) => {
    if (!c.undo) return;
    // The step goes to the history of the place the button is in (the Sound tab: its Ctrl+Z), taken before the row changes.
    const scope = scopeHere(at);
    const label = putBackLabel(c.undo);
    try {
      const data = await putBackData(c.id, c.undo, view.defaults ?? []);
      if (c.undone && again[c.id] && data) {
        // The guard put it back once already (its own undo runs once): the plain setters do it this time.
        await applySound(data.after);
        void guard.status().then(onView, () => undefined);
      } else onView(await guard.undo(c.id));
      setAgain((a) => ({ ...a, [c.id]: false }));
      if (data) scope.recordCmd(label, { kind: "guard.putBack", data }, { noGroup: true });
      else scope.irreversible(label, "Windows has no way to move an app's sound back without leaving a rule; pick the device in the app's row");
      onToast("ok", `Undone: ${c.text}`, data ? "Ctrl+Z gives the change back" : "");
    } catch (e) {
      onToast("err", "Could not undo it", errSentence(e));
    }
  };
  return (
    <div className="mb-3 rounded-lg border border-line bg-surface-2 px-3 py-2" data-testid="auto-changes">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[12px] font-semibold text-ink-2">
          {list.length > 0 ? "Changed by Lastshot" : "No automatic changes yet"}
          <span className="ml-2 text-[11px] font-normal text-ink-4">every automatic change, with Undo</span>
        </span>
        {snap && pro.guardApi && (
          <button
            type="button"
            data-testid="back-to-before"
            title={`Restore the setup saved ${timeLabel(snap.time)}: ${snap.reason}`}
            onClick={() =>
              back
                ? setBack(null)
                : pro.guardApi
                    ?.preview(snap.id)
                    .then(setBack)
                    .catch((e) => onToast("err", "Could not read it", errSentence(e)))
            }
            className="rounded border border-line bg-surface-3 px-2 py-0.5 text-[11px] text-ink-3 hover:text-ink"
          >
            {back ? "Close" : "Back to how it was…"}
          </button>
        )}
      </div>
      {back && snap && pro.guardApi && (
        <div className="mt-1.5 rounded border border-line bg-surface-3 p-2 text-[11px]">
          <p className="text-ink-3">
            The setup from {timeLabel(snap.time)} ({snap.reason}).
          </p>
          {back.length === 0 ? (
            <p className="text-ink-4">Nothing would change: this is how things are now.</p>
          ) : (
            <>
              <ul className="mt-1 space-y-0.5">
                {back.map((c, i) => (
                  <li key={i} className="text-ink-3">
                    <span className="text-ink-2">{c.what}:</span> {c.from} → <span className="text-ink-2">{c.to}</span>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="mt-2 rounded bg-accent px-2.5 py-0.5 font-semibold text-white"
                onClick={() =>
                  pro.guardApi
                    ?.restore(snap.id)
                    .then((ch) => {
                      onToast("ok", "Back to how it was", `${ch.length} change(s). Today's setup was saved first, so this can be undone in Snapshots.`);
                      setBack(null);
                      onChanged();
                    })
                    .catch((e) => {
                      onToast("warn", "Restored in part", errSentence(e));
                      onChanged();
                    })
                }
              >
                Restore
              </button>
            </>
          )}
        </div>
      )}
      {shown.length > 0 && (
        <ul className="mt-1.5 space-y-1">
          {shown.map((c) => (
            <li key={c.id} className="flex items-center gap-2 text-[11px]">
              <span className="shrink-0 whitespace-nowrap tabular-nums text-ink-4">{timeLabel(c.time)}</span>
              <span className={cn("min-w-0 flex-1", c.undone && !again[c.id] ? "text-ink-4 line-through" : "text-ink-3")}>{c.text}</span>
              {c.undone && !again[c.id] ? (
                <span className="shrink-0 text-ink-4">Undone</span>
              ) : (
                c.undo && (
                  <button
                    type="button"
                    onClick={(e) => void undo(c, e.currentTarget)}
                    className="shrink-0 rounded border border-line bg-surface-3 px-2 py-0.5 font-semibold text-ink-2 hover:text-ink"
                  >
                    Undo
                  </button>
                )
              )}
            </li>
          ))}
        </ul>
      )}
      {list.length > 3 && (
        <button type="button" onClick={() => setAll(!all)} className="mt-1 text-[11px] text-ink-4 underline hover:text-ink">
          {all ? "Show fewer" : `Show all ${list.length}`}
        </button>
      )}
    </div>
  );
}

/** The guard's status, policy and on/off switch (Default devices tab). */
function GuardBar({ view, saveSettings, refresh, onToast }: { view: GuardView; saveSettings: (s: Partial<GuardSettings>, ok?: string) => Promise<void>; refresh: () => Promise<void> | void; onToast: Toast }) {
  const s = view.settings;
  return (
    <>
        {/* Guard bar */}
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2 text-[12px]" data-testid="guard-status">
            <span
              className={cn(
                "h-2 w-2 shrink-0 rounded-full",
                view.status.tone === "ok" && "bg-emerald-400",
                view.status.tone === "warn" && "bg-amber-400",
                view.status.tone === "err" && "bg-red-500",
                view.status.tone === "info" && "bg-ink-5/60",
              )}
            />
            <span className={cn(view.status.tone === "err" ? "text-red-400" : "text-ink-2")}>{view.status.text}</span>
            {view.solo && (
              <button
                type="button"
                data-testid="solo-off"
                onClick={() =>
                  guard
                    .solo(null)
                    .then(() => refresh())
                    .catch((e) => onToast("err", "Could not turn solo off", errSentence(e)))
                }
                className="shrink-0 rounded border border-line bg-surface-2 px-2 py-0.5 text-[11px] font-semibold text-ink-2 hover:text-ink"
              >
                Turn solo off
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={s.policy}
              title="What Lastshot does when Windows or another app changes one of your settings"
              onChange={(e) => void saveSettings({ policy: e.target.value as Policy })}
              className="rounded-md border border-line bg-surface-2 px-2 py-1 text-[12px] text-ink"
            >
              {(["ask", "restore", "accept"] as Policy[]).map((p) => (
                <option key={p} value={p}>
                  {policyLabel(p)}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void saveSettings({ enabled: !s.enabled }, s.enabled ? "Guard off" : "Guard on")}
              className={cn(
                "rounded-md px-3.5 py-1.5 text-[12px] font-semibold",
                s.enabled ? "border border-line bg-surface-2 text-ink-2 hover:text-ink" : "bg-accent text-white hover:bg-accent-hover",
              )}
            >
              {s.enabled ? "Turn guard off" : "Turn guard on"}
            </button>
          </div>
        </div>
        <div className="mb-3 flex flex-wrap gap-4 text-[12px] text-ink-3">
          <Check label="Notify when Lastshot puts something back" on={s.notifyRestores} onChange={(v) => void saveSettings({ notifyRestores: v })} />
          <Check
            label="Strict: mute an app on the wrong device"
            on={s.strict}
            onChange={(v) => void saveSettings({ strict: v })}
          />
        </div>
    </>
  );
}
