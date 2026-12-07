import { useEffect, useState } from "react";
import { lastshot } from "../lib/bridge";
import { micPatch, shortDevice } from "../lib/recordSources";
import { useTabActive } from "../lib/tabActive";
import type { AppSettings, AudioDevice, StreamLevel } from "../lib/types";
import { cn } from "../utils/cn";
import { Mini } from "./RecordSources";

/** Each recorded stream's level now (empty while nothing runs). */
export function useStreamLevels(active: boolean, ms = 120): StreamLevel[] {
  const [l, setL] = useState<StreamLevel[]>([]);
  const on = useTabActive();
  useEffect(() => {
    if (!active || !on) return;
    let alive = true;
    const shown = new Map<string, number>();
    const t = window.setInterval(() => {
      void lastshot
        .recordStreamLevels()
        .then((x) => {
          if (!alive) return;
          // Rise at once, fall smoothly.
          setL(
            x.map((s) => {
              const db = Math.max(s.db, (shown.get(s.key) ?? -100) - 3);
              shown.set(s.key, db);
              return { ...s, db };
            }),
          );
        })
        .catch(() => undefined);
    }, ms);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [active, on, ms]);
  return l;
}

/**
 * Which microphones go into clips: one or several (a headset and a desk mic,
 * a friend's mic on a second input). Each ticked mic is its own stream,
 * mixed with clean voice applied to the sum; "Windows default" follows
 * Windows' default mic when it changes.
 */
export default function MicSources({
  ids,
  devices,
  onChange,
  scanning,
  onRescan,
  levels,
}: {
  ids: string[];
  devices: AudioDevice[];
  onChange: (p: Pick<AppSettings, "micDeviceId" | "micDeviceIds">) => void;
  scanning?: boolean;
  onRescan?: () => void;
  levels: StreamLevel[];
}) {
  const real = devices.filter((d) => d.id !== "default");
  const def = real.find((d) => d.isDefault);
  const rows: { id: string; name: string; sub?: string }[] = [
    { id: "default", name: "Windows default", sub: def ? shortDevice(def.name) : undefined },
    ...real.map((d) => ({ id: d.id, name: d.name })),
  ];
  // A picked mic that is unplugged now stays listed, so it can be unticked.
  for (const id of ids) if (!rows.some((r) => r.id === id)) rows.push({ id, name: "A microphone that is not connected now" });
  const set = (id: string, on: boolean) => {
    const next = on ? [...ids, id] : ids.filter((x) => x !== id);
    onChange(micPatch(next));
  };
  return (
    <div className="space-y-0.5 text-[12px]" data-testid="mic-sources">
      <ul className="space-y-0.5">
        {rows.map((r) => {
          const on = ids.includes(r.id);
          const last = on && ids.length <= 1;
          const lv = levels.find((s) => s.mic && s.key === `m:${r.id}`);
          // The same mic twice (Windows default and the mic it points at): the engine opens it once.
          const twice = on && r.id !== "default" && ids.includes("default") && def?.id === r.id;
          return (
            <li key={r.id} className="flex items-center gap-2" data-testid={`mic-${r.id}`}>
              <input
                type="checkbox"
                checked={on}
                disabled={last}
                aria-label={`Record ${r.name}`}
                title={last ? "At least one microphone. For no mic, turn Microphone off above." : undefined}
                onChange={(e) => set(r.id, e.target.checked)}
              />
              <span className={cn("min-w-0 max-w-[30rem] truncate", on ? "text-ink" : "text-ink-2")} title={r.name}>
                {r.name}
                {r.sub && <span className="text-ink-4"> ({r.sub})</span>}
              </span>
              {on && lv && <Mini db={lv.db} />}
              {twice && <span className="text-[11px] text-ink-4">same mic as Windows default, recorded once</span>}
            </li>
          );
        })}
      </ul>
      <div className="flex items-center gap-2 pt-0.5 text-[11px] text-ink-4">
        <span>{ids.length > 1 ? `${ids.length} microphones, mixed into one track.` : "Tick more than one to record several mics."}</span>
        {onRescan && (
          <button type="button" onClick={onRescan} disabled={scanning} title="Look for microphones again" className="rounded border border-line bg-surface-2 px-2 py-0.5 text-ink-3 hover:text-ink disabled:opacity-50">
            {scanning ? "Looking…" : "Rescan"}
          </button>
        )}
      </div>
    </div>
  );
}
