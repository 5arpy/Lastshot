import { useEffect, useId, useRef, useState } from "react";
import { lastshot } from "../lib/bridge";
import { prettyAppName } from "../lib/audio";
import { MODES, normalizeAppAudio, preview, shortDevice, toggleApp, toggleOutput } from "../lib/recordSources";
import { useTabActive } from "../lib/tabActive";
import type { AppAudio, SourcesView } from "../lib/types";
import { cn } from "../utils/cn";

/** What clips can record now, read while shown (levels move, apps come and go). */
export function useSourcesView(active: boolean, ms = 400): SourcesView | null {
  const [v, setV] = useState<SourcesView | null>(null);
  const on = useTabActive();
  useEffect(() => {
    if (!active || !on) return;
    let alive = true;
    let busy = false;
    const read = () => {
      if (busy) return;
      busy = true;
      void lastshot
        .recordSourcesView()
        .then((x) => alive && setV(x))
        .catch(() => undefined)
        .finally(() => (busy = false));
    };
    read();
    const t = window.setInterval(read, ms);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [active, on, ms]);
  return v;
}

/** The outputs and mics by name, read once (and again when `key` changes): for lines that name a choice (Home, the quick menu). */
export function useSourceNames(key: string): Pick<SourcesView, "outputs" | "mics"> {
  const [v, setV] = useState<Pick<SourcesView, "outputs" | "mics">>({ outputs: [], mics: [] });
  useEffect(() => {
    let alive = true;
    void lastshot
      .recordSourcesView()
      .then((x) => alive && setV({ outputs: x.outputs, mics: x.mics }))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [key]);
  return v;
}

/** A small level bar (dBFS, -60..0). */
export function Mini({ db, className }: { db: number; className?: string }) {
  const pct = Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
  return (
    <span className={cn("relative inline-block h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-surface-4 align-middle", className)} title={db <= -99 ? "Silent" : `${Math.round(db)} dB`} aria-hidden>
      <span className={cn("absolute inset-y-0 left-0 rounded-full transition-[width] duration-100", db > -3 ? "bg-danger" : db > -12 ? "bg-warn" : "bg-accent")} style={{ width: `${pct}%` }} />
    </span>
  );
}

type Kind = (typeof MODES)[number]["kind"];

/** The picker's kind for a saved choice (the old one-app choices read as the lists). */
function kindOf(v: AppAudio | undefined): Kind {
  if (!v) return "all";
  if (v.kind === "only") return "apps";
  if (v.kind === "except") return "allExcept";
  return v.kind;
}

/**
 * What PC sound puts into clips, as a choice anyone can read: every output
 * (default), chosen outputs (one or several, each with its level and the apps
 * on it), only these apps, every app except, or Windows' default output.
 * Below it, every app with sound now and whether the next clip hears it, so
 * a game on VB3 while Windows uses VB1 is never a surprise.
 */
export default function RecordSources({
  value,
  onChange,
  ownSound,
  onOwnSound,
  disabled,
  windowExe,
}: {
  value: AppAudio | undefined;
  onChange: (v: AppAudio) => void;
  ownSound: boolean;
  onOwnSound: (on: boolean) => void;
  disabled?: boolean;
  /** The app being recorded (a window capture): offered first for "Only these apps". */
  windowExe?: string;
}) {
  const view = useSourcesView(!disabled);
  const name = useId();
  // "Only these apps" with nothing to pick yet: shown, saved once an app is added.
  const [pending, setPending] = useState<Kind | null>(null);
  const saved = kindOf(value);
  const kind = pending ?? saved;
  const cur = normalizeAppAudio(value);
  const rawExes = value && (value.kind === "apps" || value.kind === "allExcept") ? value.exes : value && (value.kind === "only" || value.kind === "except") ? [value.exe] : [];
  const ids = cur.kind === "outputs" ? cur.ids : [];
  const def = view?.outputs.find((o) => o.isDefault);
  const p = view ? preview(pending ? cur : value, view, ownSound) : null;
  // Per-app sound refused by this Windows: these choices record the default output instead.
  const noSplit = (k: Kind) => !!view && !view.perApp && (k === "all" || k === "apps" || k === "allExcept");

  useEffect(() => {
    if (pending && pending === saved) setPending(null);
  }, [pending, saved]);
  // Each kind's last list, so flipping to another kind and back keeps what was picked.
  const lists = useRef<{ outputs?: string[]; apps?: string[]; allExcept?: string[] }>({});
  useEffect(() => {
    if (cur.kind === "outputs" && cur.ids.length) lists.current.outputs = cur.ids;
    if ((cur.kind === "apps" || cur.kind === "allExcept") && cur.exes.length) lists.current[cur.kind] = cur.exes;
  }, [cur]);

  const pick = (k: Kind) => {
    setPending(null);
    if (k === saved && !pending) return;
    if (k === "all" || k === "defaultOutput") return onChange({ kind: k });
    const before = lists.current[k];
    if (before?.length) return onChange(k === "outputs" ? { kind: "outputs", ids: before } : { kind: k, exes: before });
    if (k === "outputs") {
      // Start from where sound is now: the default output.
      return onChange({ kind: "outputs", ids: def ? [def.id] : view?.outputs[0] ? [view.outputs[0].id] : [] });
    }
    if (k === "allExcept") {
      const guess = view?.apps.find((a) => /discord|teamspeak|ts3client|mumble|teams/i.test(a.exe))?.exe;
      return guess ? onChange({ kind: "allExcept", exes: [guess] }) : onChange({ kind: "allExcept", exes: [] });
    }
    // Only these apps: the recorded window's app, else the loudest app now.
    const loud = [...(view?.apps ?? [])].sort((a, b) => b.db - a.db)[0]?.exe;
    const guess = windowExe || loud;
    if (guess) onChange({ kind: "apps", exes: [guess] });
    else setPending("apps");
  };

  return (
    <div className="space-y-1.5 text-[12px]" data-testid="record-sources">
      <div role="radiogroup" aria-label="Whose sound" className="space-y-0.5">
        {MODES.map((m) => {
          const sel = kind === m.kind;
          return (
            <div key={m.kind} className={cn("rounded-lg border px-2.5 py-1.5", sel ? "border-accent/60 bg-accent/5" : "border-transparent")}>
              <label className={cn("flex cursor-pointer items-baseline gap-2", disabled && "cursor-default opacity-60")}>
                <input type="radio" name={name} value={m.kind} checked={sel} disabled={disabled} onChange={() => pick(m.kind)} className="translate-y-[1px]" data-testid={`rs-mode-${m.kind}`} />
                <span className={cn("font-medium", sel ? "text-ink" : "text-ink-2")}>{m.label}</span>
                <span className={cn("min-w-0 text-[11px]", noSplit(m.kind) ? "text-warn" : "text-ink-4")}>
                  {m.kind === "defaultOutput" && def ? `Now ${shortDevice(def.name)}. ` : ""}
                  {noSplit(m.kind)
                    ? `Not on this Windows (it needs Windows 10 2004 or Windows 11): only the default output${def ? ` (${shortDevice(def.name)})` : ""} is recorded.`
                    : m.hint}
                </span>
              </label>
              {sel && view && m.kind === "outputs" && <Outputs view={view} ids={ids} disabled={disabled} onToggle={(id, on) => onChange(toggleOutput(value, id, on, view.outputs))} />}
              {sel && view && (m.kind === "apps" || m.kind === "allExcept") && (
                <AppList
                  view={view}
                  kind={m.kind}
                  exes={pending ? [] : rawExes}
                  disabled={disabled}
                  onChange={(exes) => {
                    setPending(null);
                    onChange({ kind: m.kind as "apps" | "allExcept", exes });
                  }}
                />
              )}
            </div>
          );
        })}
      </div>

      {p && view && (
        <div className="rounded-lg border border-line bg-surface-2 px-2.5 py-2" data-testid="rs-preview">
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <span className="text-[11px] font-semibold text-ink-2">Apps with sound now</span>
            <span className="text-[10px] text-ink-4">✓ = in the next clip</span>
          </div>
          {p.apps.length === 0 && <div className="text-[11px] text-ink-4">No app has sound open right now. Start your game or music and it shows up here.</div>}
          <ul className="space-y-0.5">
            {p.apps.map((a) => {
              const byOutput = cur.kind === "outputs" || cur.kind === "defaultOutput" || !view.perApp;
              // An app that is in because of its output can't be taken out here (untick the output, or use "Every app except").
              const locked = disabled || (byOutput && a.inClip) || (!view.perApp && !a.inClip);
              const lastApp = cur.kind === "apps" && a.inClip && cur.exes.length <= 1;
              return (
                <li key={a.exe} className="flex items-center gap-2" data-testid={`rs-app-${a.exe}`} data-in={a.inClip ? "1" : "0"}>
                  <input
                    type="checkbox"
                    checked={a.inClip}
                    disabled={locked || lastApp}
                    aria-label={`${a.name} in clips`}
                    title={
                      lastApp
                        ? "The only app you record: pick another first, or choose Every output"
                        : byOutput && a.inClip
                          ? `In because it plays on ${a.on.join(" and ")}. To leave it out, untick that output or choose "Every app except".`
                          : !view.perApp && !a.inClip
                            ? "This Windows records whole outputs only"
                            : a.inClip
                              ? "Leave it out of clips"
                              : byOutput
                                ? `Record ${a.on.join(" and ")} too`
                                : "Put it in clips"
                    }
                    onChange={(e) => onChange(toggleApp(value, a.exe, e.target.checked, view))}
                  />
                  <span className={cn("w-32 truncate", a.inClip ? "text-ink" : "text-ink-3")} title={a.exe}>
                    {a.name}
                  </span>
                  <Mini db={a.db} />
                  <span className="min-w-0 truncate text-[11px] text-ink-4">
                    {a.on.length ? `on ${a.on.join(" and ")}` : ""}
                    {!a.inClip && a.why && !a.why.startsWith("plays on") && <span className="text-ink-3"> · {a.why}</span>}
                    {!a.inClip && a.why.startsWith("plays on") && <span className="text-warn"> · not recorded</span>}
                  </span>
                </li>
              );
            })}
          </ul>
          {p.waiting.length > 0 && <div className="mt-1 text-[11px] text-ink-4">Not running now: {p.waiting.join(", ")}. Recorded as soon as {p.waiting.length > 1 ? "they play" : "it plays"}.</div>}
          {p.missing.length > 0 && <div className="mt-1 text-[11px] text-warn">An output you ticked is not connected now. It is recorded again when it's back.</div>}
          {p.notes.map((n) => (
            <div key={n} className={cn("mt-1 text-[11px]", /twice|can't/.test(n) ? "text-warn" : "text-ink-4")} data-testid="rs-note">
              {n}
            </div>
          ))}
        </div>
      )}

      <label className={cn("flex cursor-pointer items-center gap-2 px-1 text-[11px] text-ink-3", disabled && "opacity-60")}>
        <input type="checkbox" checked={ownSound} disabled={disabled} onChange={(e) => onOwnSound(e.target.checked)} data-testid="rs-own" />
        Lastshot's own sound too (the viewer, previews, the save ding)
      </label>
    </div>
  );
}

function Outputs({ view, ids, disabled, onToggle }: { view: SourcesView; ids: string[]; disabled?: boolean; onToggle: (id: string, on: boolean) => void }) {
  if (view.outputs.length === 0) return <div className="mt-1 pl-6 text-[11px] text-ink-4">No output is connected.</div>;
  return (
    <ul className="mt-1 space-y-0.5 pl-6" data-testid="rs-outputs">
      {view.outputs.map((o) => {
        const on = ids.includes(o.id);
        const last = on && ids.length <= 1;
        const apps = view.apps.filter((a) => (a.outputs.length ? a.outputs.includes(o.id) : o.isDefault)).map((a) => a.name || prettyAppName(a.exe));
        return (
          <li key={o.id} className="flex items-center gap-2" data-testid={`rs-out-${o.id}`}>
            <input
              type="checkbox"
              checked={on}
              disabled={disabled || last}
              aria-label={`Record ${o.name}`}
              title={last ? "At least one output. For no PC sound, turn PC sound off above." : undefined}
              onChange={(e) => onToggle(o.id, e.target.checked)}
            />
            <span className={cn("w-44 truncate", on ? "text-ink" : "text-ink-2")} title={o.name}>
              {shortDevice(o.name)}
            </span>
            <Mini db={o.db} />
            <span className="min-w-0 truncate text-[11px] text-ink-4">
              {o.isDefault && <span className="mr-1 rounded bg-surface-3 px-1 text-[10px] text-ink-3">Windows default</span>}
              {o.routerInput && view.router && <span className="mr-1 rounded bg-surface-3 px-1 text-[10px] text-ink-3" title={`${view.router} reads this output and plays it again on your speakers`}>into {view.router}</span>}
              {apps.length ? apps.join(", ") : view.router && view.routerOutputs?.includes(o.id) ? `${view.router} plays your apps here` : "nothing plays here now"}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function AppList({ view, kind, exes, disabled, onChange }: { view: SourcesView; kind: "apps" | "allExcept"; exes: string[]; disabled?: boolean; onChange: (exes: string[]) => void }) {
  const [typed, setTyped] = useState("");
  const [windows, setWindows] = useState<string[]>([]);
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    void lastshot
      .listWindows()
      .then((ws) => setWindows([...new Set(ws.map((w) => w.exe).filter(Boolean))]))
      .catch(() => setWindows([]));
  }, []);
  const has = (e: string) => exes.some((x) => x.toLowerCase() === e.toLowerCase());
  const add = (raw: string) => {
    const t = raw.trim().replace(/^"|"$/g, "");
    if (!t) return;
    const exe = /\.exe$/i.test(t) ? t : `${t}.exe`;
    // A typed name that matches a known app takes its real spelling.
    const known = [...view.apps.map((a) => a.exe), ...windows].find((x) => x.toLowerCase() === exe.toLowerCase() || prettyAppName(x).toLowerCase() === t.toLowerCase());
    const pick = known ?? exe;
    if (!has(pick)) onChange([...exes, pick]);
    setTyped("");
  };
  const offers = [...new Set([...view.apps.map((a) => a.exe), ...windows])].filter((e) => !has(e));
  return (
    <div className="mt-1 space-y-1 pl-6" data-testid={`rs-${kind}`}>
      {exes.length === 0 && <div className="text-[11px] text-warn">{kind === "apps" ? "Add the app (or apps) to record:" : "Add the apps to leave out:"}</div>}
      {exes.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {exes.map((e) => {
            const running = view.apps.some((a) => a.exe.toLowerCase() === e.toLowerCase());
            const last = kind === "apps" && exes.length <= 1;
            return (
              <span key={e} className="inline-flex items-center gap-1 rounded-full border border-line bg-surface-2 py-0.5 pl-2 pr-1 text-[11px] text-ink" title={e}>
                {prettyAppName(e)}
                {!running && <span className="text-ink-4">(not running)</span>}
                <button
                  type="button"
                  disabled={disabled || last}
                  aria-label={`Remove ${prettyAppName(e)}`}
                  title={last ? "The only app you record: add another first, or choose Every output" : "Remove"}
                  className="rounded-full px-1 text-ink-4 hover:text-ink disabled:opacity-40"
                  onClick={() => onChange(exes.filter((x) => x !== e))}
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        {offers.slice(0, 6).map((e) => (
          <button key={e} type="button" disabled={disabled} onClick={() => add(e)} className="rounded border border-line bg-surface px-1.5 py-0.5 text-[11px] text-ink-3 hover:text-ink" title={`Add ${e}`}>
            + {prettyAppName(e)}
          </button>
        ))}
        <input
          ref={input}
          list={listId}
          value={typed}
          disabled={disabled}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add(typed);
            }
          }}
          placeholder="Other app (name or .exe)"
          aria-label={kind === "apps" ? "Add an app to record" : "Add an app to leave out"}
          className="w-44 rounded border border-line bg-surface-2 px-1.5 py-0.5 text-[11px] text-ink placeholder:text-ink-4"
        />
        <datalist id={listId}>
          {offers.map((e) => (
            <option key={e} value={e}>
              {prettyAppName(e)}
            </option>
          ))}
        </datalist>
        {typed.trim() && (
          <button type="button" onClick={() => add(typed)} className="rounded border border-line bg-surface px-1.5 py-0.5 text-[11px] font-semibold text-ink-2 hover:text-ink">
            Add
          </button>
        )}
      </div>
    </div>
  );
}
