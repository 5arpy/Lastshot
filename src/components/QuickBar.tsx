import { useEffect, useRef, useState } from "react";
import { declareShortcuts, keyHint, withKeys } from "../lib/shortcuts";
import { useShortcuts } from "../lib/useShortcuts";
import { isTauri, lastshot } from "../lib/bridge";
import { lengthText } from "../lib/quality";
import type { AppSettings, BarKeys, EngineStats, SnipOpen } from "../lib/types";
import { cn } from "../utils/cn";
import { errSentence } from "../lib/errors";
import { replayStatus } from "../lib/replayState";

/**
 * The quick bar: what the hub key opens by default. A small bar over the
 * live screen (nothing freezes, nothing covers the game): clip the last
 * 15 s up to all of the buffer, or a typed length, in one key; Snip, Record
 * and the full hub are one key away and open on the picture taken at the
 * press. Esc, a click on the x or the hub key again closes it, and the focus goes
 * back to the game. Drag it anywhere by its empty space; it opens there next
 * time.
 */

export type BarExpand = "shot" | "rec" | "hub" | "text" | "colour" | "free" | "live";

/** Ready lengths (s); the ones shorter than the buffer show, then "All". */
const PRESETS = [15, 30, 60, 120, 300];

type BarKey = "len-1" | "len-2" | "len-3" | "len-4" | "len-5" | "type" | "snip" | "rec" | "hub" | "on" | "close";

/** The bar's keys (rebindable in Settings > Shortcuts, listed in the cheat sheet). */
const BAR_KEYS: { id: BarKey; keys: string; label: string }[] = [
  { id: "len-1", keys: "1", label: "Clip the first length" },
  { id: "len-2", keys: "2", label: "Clip the second length" },
  { id: "len-3", keys: "3", label: "Clip the third length" },
  { id: "len-4", keys: "4", label: "Clip the fourth length" },
  { id: "len-5", keys: "5", label: "Clip the fifth length" },
  { id: "type", keys: "C", label: "Type a length" },
  { id: "snip", keys: "S", label: "Screenshot" },
  { id: "rec", keys: "R", label: "Record" },
  { id: "hub", keys: "H | Tab", label: "The full hub" },
  { id: "on", keys: "Enter", label: "Turn instant replay on" },
  { id: "close", keys: "Escape", label: "Close the quick bar" },
];
declareShortcuts("quickbar", BAR_KEYS.map((b) => ({ ...b, group: "Quick bar" })));

/** Kept from the last open, so the bar paints at once. */
const barCache: { settings?: AppSettings; stats?: EngineStats } = {};

/** "90", "90s", "1.5m", "1:30" → seconds (null: not a length). */
export function parseLength(text: string): number | null {
  const t = text.trim().toLowerCase();
  let m = /^(\d+):(\d{1,2})$/.exec(t);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  m = /^(\d+(?:[.,]\d+)?)\s*m(in)?$/.exec(t);
  if (m) return Math.round(Number(m[1].replace(",", ".")) * 60);
  m = /^(\d+(?:[.,]\d+)?)\s*s?$/.exec(t);
  if (m) return Math.round(Number(m[1].replace(",", ".")));
  return null;
}

/** The lengths the bar offers for a buffer of `buffer` s (the last is "all"). */
export function barLengths(buffer: number): { seconds: number | null; label: string }[] {
  const out: { seconds: number | null; label: string }[] = PRESETS.filter((s) => s < buffer).map((s) => ({ seconds: s, label: s < 60 ? `${s} s` : `${s / 60} min` }));
  out.push({ seconds: null, label: `All ${lengthText(buffer)}` });
  return out.slice(-5);
}

interface Props {
  seq: number;
  /** Instant replay's state, sent with the open. */
  replay?: SnipOpen["replay"];
  /** Snip, Record or Hub: the layer grows over the screen (on the press's picture). */
  onExpand: (mode: BarExpand) => void;
}

export default function QuickBar({ seq, replay, onExpand }: Props) {
  const [settings, setSettings] = useState<AppSettings | undefined>(barCache.settings);
  const [stats, setStats] = useState<EngineStats | undefined>(barCache.stats);
  const [typed, setTyped] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [going, setGoing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const shown = useRef(false);
  const fetched = useRef(false);

  // Paint, then the app shows the window and gives it the focus. With the
  // last open's numbers it paints at once; the fresh ones come right after.
  useEffect(() => {
    let alive = true;
    const show = () => {
      if (shown.current || !alive) return;
      shown.current = true;
      requestAnimationFrame(() => requestAnimationFrame(() => void (isTauri() ? lastshot.snipShown(seq) : Promise.resolve()).catch(() => undefined)));
    };
    const fresh = Promise.all([lastshot.getSettings(), lastshot.getStats()]).then(([s, st]) => {
      barCache.settings = s;
      barCache.stats = st;
      if (!alive) return;
      fetched.current = true;
      setSettings(s);
      setStats(st);
    });
    // The open brings replay's state: paint now. Without it (a browser), the
    // last open's numbers, else the answer.
    if (replay || barCache.stats) show();
    else void fresh.finally(show);
    fresh.catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [seq]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fresh numbers win; until they come, the ones sent with the open, else
  // the last open's.
  const sent = !fetched.current && replay ? replay : null;
  // Clip keys only when a Save writes a clip (the one replay status).
  const replayOn = sent ? sent.on : replayStatus(stats).can_save;
  const buffer = (sent ? sent.buffer_seconds : stats?.buffer_seconds) ?? settings?.bufferSeconds ?? 60;
  const kept = Math.min(buffer, (sent ? sent.buffered_seconds : stats?.buffered_seconds) ?? buffer);
  const lengths = barLengths(buffer);

  const close = () => void lastshot.snipCancel().catch(() => undefined);
  const clip = (seconds: number | null) => {
    if (busy) return;
    if (!replayOn) {
      setNote("Instant replay is off");
      return;
    }
    setBusy(true);
    void lastshot.snipClip(seconds == null ? undefined : Math.min(seconds, buffer)).catch((e) => {
      setBusy(false);
      setNote(errSentence(e));
    });
  };
  const clipTyped = () => {
    const s = parseLength(typed);
    if (s == null || s <= 0) {
      setNote("Type a length: 45, 90s, 2m or 1:30");
      return;
    }
    clip(Math.min(s, buffer));
  };
  const expand = (mode: BarExpand) => {
    if (going) return;
    setGoing(true);
    onExpand(mode);
  };
  const turnOn = () => {
    if (!settings || busy) return;
    setBusy(true);
    void lastshot
      .startBuffer(settings.bufferSeconds, settings.targetFps)
      .then((st) => {
        barCache.stats = st;
        setStats(st);
        setNote(null);
      })
      .catch((e) => setNote(errSentence(e)))
      .finally(() => setBusy(false));
  };

  const inInput = () => document.activeElement === input.current;
  const run: Record<BarKey, () => void> = {
    "len-1": () => clip(lengths[0].seconds),
    "len-2": () => clip(lengths[1].seconds),
    "len-3": () => clip(lengths[2].seconds),
    "len-4": () => clip(lengths[3].seconds),
    "len-5": () => clip(lengths[4].seconds),
    type: () => input.current?.focus(),
    snip: () => expand("shot"),
    rec: () => expand("rec"),
    hub: () => expand("hub"),
    on: turnOn,
    close: () => (inInput() && typed ? setTyped("") : close()),
  };
  const when = (id: BarKey) => {
    if (id === "close") return true;
    if (id === "on") return !replayOn;
    if (inInput()) return false;
    if (id.startsWith("len-")) return replayOn && Number(id.slice(4)) <= lengths.length;
    return id !== "type" || replayOn;
  };
  useShortcuts(
    "quickbar",
    BAR_KEYS.map((b) => ({ ...b, group: "Quick bar", inText: b.id === "close", when: () => when(b.id), run: () => run[b.id]() })),
  );
  const k = (id: string) => keyHint("quickbar", id);

  if (going) return null;
  const btn = "h-8 shrink-0 rounded-md px-2.5 text-[12px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[#8ea0ff]";
  const kbd = "ml-1.5 rounded bg-white/10 px-1 font-mono text-[10px] text-white/55";
  return (
    <div className="fixed inset-0 select-none p-[3px]" onContextMenu={(e) => e.preventDefault()}>
      <div
        data-tauri-drag-region
        role="toolbar"
        aria-label="Quick bar"
        className="flex h-full items-center gap-1 rounded-xl border border-white/15 bg-[#15161c]/95 px-2 text-white shadow-[0_6px_24px_rgba(0,0,0,0.45)]"
      >
        {replayOn ? (
          <>
            <span data-tauri-drag-region className="shrink-0 px-1 text-[11px] text-white/55" title={`Instant replay keeps the last ${lengthText(buffer)}`}>
              Clip last
            </span>
            {lengths.map((l, i) => {
              const short = l.seconds != null && l.seconds > kept + 1;
              return (
                <button
                  key={l.label}
                  type="button"
                  disabled={busy}
                  onClick={() => clip(l.seconds)}
                  title={short ? `Only ${lengthText(kept)} kept so far: the clip is that long` : withKeys(`Save the last ${l.seconds == null ? lengthText(buffer) : l.label}`, "quickbar", `len-${i + 1}`)}
                  className={cn(btn, i === 1 || lengths.length === 1 ? "bg-[#4f5bd5] hover:bg-[#5d69e6]" : "bg-white/[0.07] hover:bg-white/15", short && "text-white/60")}
                >
                  {l.label}
                  {k(`len-${i + 1}`) && <span className={kbd}>{k(`len-${i + 1}`)}</span>}
                </button>
              );
            })}
            <input
              ref={input}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  clipTyped();
                }
              }}
              placeholder="45 s"
              title={withKeys("Type a length (45, 90s, 2m, 1:30), then Enter", "quickbar", "type")}
              aria-label="Clip length"
              className="h-8 w-[58px] shrink-0 rounded-md border border-white/15 bg-black/30 px-2 text-[12px] text-white outline-none placeholder:text-white/35 focus:border-[#8ea0ff]"
            />
          </>
        ) : (
          <>
            <span data-tauri-drag-region className="shrink-0 px-1 text-[12px] text-white/70">
              {note ?? "Instant replay is off"}
            </span>
            <button type="button" disabled={busy || !settings} onClick={turnOn} className={cn(btn, "bg-[#4f5bd5] hover:bg-[#5d69e6]")} title={withKeys(`Keep the last ${lengthText(settings?.bufferSeconds ?? 60)} from now on`, "quickbar", "on")}>
              {busy ? "Turning on…" : "Turn on"}
            </button>
          </>
        )}
        <span role="status" className="sr-only">
          {note}
        </span>
        <div data-tauri-drag-region className="min-w-[8px] flex-1 self-stretch" />
        {replayOn && note && <span aria-hidden="true" className="max-w-[150px] truncate text-[11px] text-amber-200/90" title={note}>{note}</span>}
        <span className="mx-0.5 h-6 w-px shrink-0 bg-white/12" />
        <button type="button" onClick={() => expand("shot")} className={cn(btn, "bg-white/[0.07] hover:bg-white/15")} title={withKeys("Screenshot: drag an area or click a window", "quickbar", "snip")}>
          Snip{k("snip") && <span className={kbd}>{k("snip")}</span>}
        </button>
        <button type="button" onClick={() => expand("rec")} className={cn(btn, "bg-white/[0.07] hover:bg-white/15")} title={withKeys("Record an area or the screen", "quickbar", "rec")}>
          Record{k("rec") && <span className={kbd}>{k("rec")}</span>}
        </button>
        <button type="button" onClick={() => expand("hub")} className={cn(btn, "bg-white/[0.07] hover:bg-white/15")} title={withKeys("The full hub: recent clips, every tool, quick settings", "quickbar", "hub")}>
          Hub{k("hub") && <span className={kbd}>{k("hub")}</span>}
        </button>
        <button type="button" onClick={close} aria-label="Close" title={withKeys("Close", "quickbar", "close")} className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-white/60 outline-none hover:bg-white/10 hover:text-white focus-visible:ring-2 focus-visible:ring-[#8ea0ff]">
          ✕
        </button>
      </div>
    </div>
  );
}

/**
 * The quick bar over a full-screen game: it never takes the focus or the
 * activation (the game would minimise), and clicks pass through it to the
 * game. Its keys are global shortcuts that live only while it is up, all
 * starting with the hub key's modifiers (never a plain key: the game keeps
 * every one). The hub key again closes it; it also goes by itself after a
 * few seconds, or when the game leaves the front.
 */
export function QuietBar({ seq, keys, replay }: { seq: number; keys: BarKeys; replay?: SnipOpen["replay"] }) {
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const off = lastshot.onBarNote((t) => alive && setNote(t));
    requestAnimationFrame(() => requestAnimationFrame(() => void (isTauri() ? lastshot.snipShown(seq) : Promise.resolve()).catch(() => undefined)));
    return () => {
      alive = false;
      void off.then((f) => f());
    };
  }, [seq]);
  const buffer = replay?.buffer_seconds ?? 60;
  const kept = Math.min(buffer, replay?.buffered_seconds ?? buffer);
  const chip = "rounded bg-white/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-white";
  const label = (s: number | null) => (s == null ? `All ${lengthText(buffer)}` : s < 60 ? `${s} s` : `${s / 60} min`);
  return (
    <div className="pointer-events-none fixed inset-0 select-none p-[3px]">
      <div role="group" aria-label="Quick bar" className="flex h-full items-center gap-2 rounded-xl border border-white/15 bg-[#15161c]/90 px-3 text-[12px] text-white shadow-[0_6px_24px_rgba(0,0,0,0.45)]">
        {/* The live region is the message line only (always mounted, so a new message is read). */}
        <span role="status" className="sr-only">
          {note}
        </span>
        {note ? (
          <span aria-hidden="true" className="truncate font-medium">{note}</span>
        ) : (
          <>
            <span className={chip}>{keys.mods} +</span>
            {replay?.on ? (
              keys.lengths.length ? (
                <>
                  <span className="text-white/60">Clip last</span>
                  {keys.lengths.map((l) => (
                    <span key={l.key} className={cn("flex items-center gap-1", l.seconds != null && l.seconds > kept + 1 && "text-white/55")}>
                      <span className={chip}>{l.key}</span>
                      {label(l.seconds)}
                    </span>
                  ))}
                </>
              ) : (
                <span className="text-white/70">The clip keys are taken by another app</span>
              )
            ) : (
              <span className="text-white/70">Instant replay is off</span>
            )}
            {keys.shot && (
              <span className="flex items-center gap-1">
                <span className={chip}>{keys.shot}</span>Screenshot
              </span>
            )}
            {!!keys.missing?.length && (
              <span className="truncate text-amber-300/90">
                Taken: {keys.missing.map((k) => k.split("+").pop()).join(", ")}
              </span>
            )}
            <span className="min-w-[4px] flex-1" />
            {keys.record && (
              <span className="flex items-center gap-1 text-white/70">
                {keys.recording ? "Stop recording" : "Record"} <span className={chip}>{keys.record}</span>
              </span>
            )}
            <span className="flex items-center gap-1 text-white/70">
              Close <span className={chip}>{keys.close}</span>
            </span>
          </>
        )}
      </div>
    </div>
  );
}
