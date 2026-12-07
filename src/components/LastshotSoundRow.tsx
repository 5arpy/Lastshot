import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "../utils/cn";
import { Knob } from "./ValueControl";
import { useFoldEsc } from "./ui";
import {
  WINDOW_KINDS,
  forgetWindows,
  kindName,
  pickLabel,
  refreshOutputs,
  refreshWinOutputs,
  setLastshotOutput,
  setWindowOutput,
  setWindowVolume,
  sinkChoices,
  thisKind,
  useSink,
  lastshotGone,
  type SinkChoice,
} from "../lib/sink";
import { getOwnSound, getSelfReport, onOwnSound, resetStaleRoutes, setOwnSound, type OwnSound, type SelfReport } from "../lib/ownSound";
import { errText } from "../lib/errors";

type Toast = (tone: "ok" | "err" | "warn" | "info", title: string, body?: string) => void;

/** Keeps Windows' list of outputs fresh while a picker is on screen. */
export function useOutputLists(): void {
  useEffect(() => {
    void refreshWinOutputs();
    void refreshOutputs();
    const t = window.setInterval(() => void refreshWinOutputs(), 4000);
    return () => window.clearInterval(t);
  }, []);
}

/** The lines of a "Sound plays on" picker for Lastshot (kind null) or a kind of window, live. */
export function useSinkChoices(kind: string | null): SinkChoice[] {
  const s = useSink();
  return sinkChoices(s.state, kind, s.win, s.outputs);
}

/** Picks a line of a picker. */
export function pickChoice(kind: string | null, c: SinkChoice): void {
  if (kind === null) {
    if (c.pick !== "same") setLastshotOutput(c.pick);
  } else setWindowOutput(kind, c.pick);
}

/**
 * "Sound plays on" for Lastshot or one kind of window: a plain select (keyboard, wheel, screen readers).
 * `dark` for the viewer's and pop-out's dark panels.
 */
export function SinkSelect({ kind, dark, className, testid, label, onPicked }: { kind: string | null; dark?: boolean; className?: string; testid?: string; label?: string; onPicked?: (c: SinkChoice) => void }) {
  useOutputLists();
  const list = useSinkChoices(kind);
  const cur = list.find((c) => c.on) ?? list[0];
  return (
    <select
      aria-label={label ?? (kind === null ? "Lastshot plays on" : `${kindName(kind)} play on`)}
      data-testid={testid}
      value={cur?.key ?? ""}
      title={cur?.label}
      onChange={(e) => {
        const c = list.find((x) => x.key === e.target.value);
        if (c) {
          pickChoice(kind, c);
          onPicked?.(c);
        }
      }}
      className={cn(
        "min-w-0 max-w-[260px] truncate rounded-md px-2 py-0.5 text-[12px]",
        dark ? "border border-white/15 bg-white/10 text-white [&>option]:bg-[#1c1e25]" : "border border-line bg-surface-2 text-ink",
        cur?.gone && (dark ? "text-amber-300" : "text-warn"),
        className,
      )}
    >
      {list.map((c) => (
        <option key={c.key} value={c.key}>
          {c.label}
        </option>
      ))}
    </select>
  );
}

/** Lastshot's own volume and mute (the one "Lastshot" row in Windows' mixer), live both ways. */
function useOwnSound(): [OwnSound | null, (p: Partial<OwnSound>) => void] {
  const [own, setOwn] = useState<OwnSound | null>(null);
  const timer = useRef(0);
  useEffect(() => {
    let alive = true;
    void getOwnSound().then((s) => alive && s && setOwn(s));
    const off = onOwnSound((s) => setOwn(s));
    return () => {
      alive = false;
      off();
      window.clearTimeout(timer.current);
    };
  }, []);
  const set = (p: Partial<OwnSound>) => {
    setOwn((o) => (o ? { ...o, ...p } : o));
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void setOwnSound(p).then((s) => s && setOwn(s)), p.volume !== undefined ? 120 : 0);
  };
  return [own, set];
}

/**
 * The first row of "Apps and volume": Lastshot itself. Its volume and mute are the "Lastshot" row of Windows'
 * mixer; its output is chosen here (Windows' own per-app output cannot reach Lastshot's windows), and each kind
 * of window can play somewhere else ("Windows" opens that list). An old Windows setting that still pins
 * Lastshot's sound to a device is said here, with one Reset.
 */
export default function LastshotSoundRow({ onToast, clipChip }: { onToast: Toast; /** Whether clips hear Lastshot itself (the Audio page's "in clips" chip). */ clipChip?: ReactNode }) {
  useOutputLists();
  const s = useSink();
  const [own, setOwn] = useOwnSound();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  useFoldEsc(open, () => setOpen(false), root);
  const [rep, setRep] = useState<SelfReport | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    const read = () => void getSelfReport().then((r) => alive && setRep(r));
    read();
    const t = window.setInterval(read, 10000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, []);

  const custom = WINDOW_KINDS.filter((k) => {
    const w = s.state.wins[k.kind];
    return w && (w.out !== "same" || w.vol !== 1);
  });
  const gone = lastshotGone(s.state, s.win, s.outputs);
  const stale = (rep?.routes ?? []).filter((r) => r.output || r.mic);
  const reset = async () => {
    setBusy(true);
    try {
      const r = await resetStaleRoutes();
      if (r.failed.length) onToast("err", "Windows kept part of the old setting", r.failed.join(" "));
      else onToast("ok", "Lastshot's sound follows your choice again", "The old Windows setting is cleared.");
    } catch (e) {
      onToast("err", "Not reset", errText(e));
    } finally {
      setBusy(false);
      void getSelfReport().then(setRep);
    }
  };
  const vol = own ? Math.round(own.volume * 100) : 100;

  return (
    <div ref={root} className="py-2.5" data-testid="app-lastshot">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        <div className="flex w-[196px] min-w-0 items-center gap-2">
          <span title="Lastshot: every Lastshot window, and its own sounds" className="h-2 w-2 shrink-0 rounded-[3px] bg-accent" />
          <span className="truncate text-[13px] font-semibold text-ink" title="Lastshot: one row in Windows' volume mixer too">
            Lastshot
          </span>
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
            title={custom.length ? custom.map((k) => k.name).join(", ") + " play somewhere else or at their own volume" : "Where each kind of Lastshot window plays, and its volume"}
            className="ml-auto shrink-0 rounded-md border border-line bg-surface-2 px-2 py-0.5 text-[11px] text-ink-3 hover:text-ink"
            data-testid="lastshot-windows-toggle"
          >
            {open ? "Less" : custom.length ? `Each window (${custom.length})` : "Each window"}
          </button>
        </div>
        <span className="w-20" aria-hidden />
        <span className={cn("flex items-center gap-1.5", !own && "opacity-50")}>
          <Knob
            min={0}
            max={100}
            unit="%"
            size={26}
            readout="side"
            value={vol}
            defaultValue={100}
            aria-label="Lastshot volume"
            loudness="percent"
            disabled={!own}
            onChange={(n) => setOwn({ volume: n / 100 })}
            title={own ? "Lastshot's volume: the same as its slider in Windows' volume mixer. Drag up or down (Shift: fine), double-click for 100%, right-click to type." : "Only the Lastshot app has this"}
          />
        </span>
        <button
          type="button"
          aria-pressed={!!own?.mute}
          disabled={!own}
          onClick={() => own && setOwn({ mute: !own.mute })}
          className={cn("rounded-md px-2 py-0.5 text-[11px] font-semibold disabled:opacity-50", own?.mute ? "bg-red-600 text-white" : "border border-line bg-surface-2 text-ink-3 hover:text-ink")}
          data-testid="lastshot-mute"
        >
          {own?.mute ? "Muted" : "Mute"}
        </button>
        <label className="flex min-w-0 items-center gap-1.5 text-[12px] text-ink-3" title="Where Lastshot plays: every window that follows Lastshot, and the save sound. Remembered.">
          Plays on
          <SinkSelect kind={null} testid="lastshot-output" onPicked={(c) => onToast("ok", `Lastshot now plays on ${c.label}`, c.pick === "default" ? "It follows Windows when the default changes." : undefined)} />
        </label>
        {clipChip}
      </div>
      {gone && s.state.out !== "default" && (
        <p className="mt-1 pl-[18px] text-[11px] text-warn" data-testid="lastshot-output-gone">
          {s.state.out.name} is not connected: Lastshot plays on Windows' default until it is back.
        </p>
      )}
      {stale.map((r) => (
        <div key={r.exe} className="mt-1.5 flex flex-wrap items-center gap-2 pl-[18px] text-[11px] text-warn" data-testid="lastshot-stale-route">
          <span className="min-w-0 max-w-[640px]">
            Windows still sends Lastshot's sound to {r.output ? (r.outputName || "another output").split(" (")[0] : "a microphone"} (an old setting in Windows' App volume and device preferences), so{" "}
            {s.state.out === "default" ? "a new default does not reach it" : "it lands there whenever it plays on Windows' default"}.
            {r.sharedWith.length > 0 && ` Reset also puts ${r.sharedWith.join(", ")} back on Windows' default (they share that setting).`}
          </span>
          <button type="button" disabled={busy} onClick={() => void reset()} className="rounded border border-line bg-surface-2 px-2 py-0.5 font-semibold text-ink-3 hover:text-ink disabled:opacity-50" data-testid="lastshot-reset-routes">
            {busy ? "Resetting…" : "Reset"}
          </button>
        </div>
      ))}
      {open && (
        <div className="mt-2 space-y-1.5 pl-[18px]" data-testid="lastshot-windows">
          {WINDOW_KINDS.map((k) => {
            const w = s.state.wins[k.kind] ?? { out: "same", vol: 1 };
            const here = thisKind() === k.kind;
            return (
              <div key={k.kind} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]" data-testid={`lastshot-window-${k.kind}`}>
                <span className="w-[150px] shrink-0 truncate text-ink-2" title={here ? `${k.name} (this window)` : k.name}>
                  {k.name}
                  {here && <span className="ml-1 text-[10px] text-ink-4">(this)</span>}
                </span>
                <SinkSelect kind={k.kind} label={`${k.name}: plays on`} testid={`lastshot-window-${k.kind}-output`} />
                <Knob
                  min={0}
                  max={100}
                  unit="%"
                  size={22}
                  readout="side"
                  value={Math.round(w.vol * 100)}
                  defaultValue={100}
                  aria-label={`${k.name} volume`}
                  loudness="percent"
                  onChange={(n) => setWindowVolume(k.kind, n / 100)}
                  title="This kind of window's own volume, on top of Lastshot's. Double-click for 100%."
                />
              </div>
            );
          })}
          <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px] text-ink-4">
            <span>Each window plays where Lastshot plays unless it is set here (or in the viewer's Sound panel). Now: {pickLabel(s.state.out, s.win)}.</span>
            {custom.length > 0 && (
              <button type="button" onClick={forgetWindows} className="rounded border border-line bg-surface-2 px-2 py-0.5 text-ink-3 hover:text-ink" data-testid="lastshot-windows-reset">
                All the same as Lastshot
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Under Windows' default output: where Lastshot itself plays, when that is somewhere else (so a default change is not a surprise). */
export function LastshotPlaysOn({ defaultName }: { defaultName?: string }) {
  const s = useSink();
  if (s.state.out === "default") return null;
  const gone = lastshotGone(s.state, s.win, s.outputs);
  const name = s.state.out.name;
  if (defaultName && name === defaultName) return null;
  return (
    <p className="mt-1.5 text-[11px] text-ink-4" data-testid="quick-lastshot-on">
      Lastshot itself plays on {gone ? `Windows' default (${name} is not connected)` : name.split(" (")[0]}: change it on its row in Apps and volume.
    </p>
  );
}
