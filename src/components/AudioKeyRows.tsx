import { useEffect, useState } from "react";
import { guard, type GuardSettings } from "../lib/devices";
import { SOUND_KEYS } from "../lib/soundKeys";
import { Keys } from "./ShortcutsOverlay";

/**
 * The sound keys (app volume, next output / microphone, mic mute) as rows of
 * Settings › Shortcuts, so every Windows-wide key can be found in one place.
 * They are set on the Audio page's Keys tab, next to the devices they act on.
 */
export default function AudioKeyRows({ query }: { query: string }) {
  const [g, setG] = useState<GuardSettings | null>(null);
  useEffect(() => {
    let alive = true;
    guard.status().then((v) => alive && setG(v.settings)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  if (!g) return null;
  const q = query.trim().toLowerCase();
  const rows = SOUND_KEYS.filter((k) => !q || k.label.toLowerCase().includes(q) || (g[k.field] || "").toLowerCase().includes(q));
  if (rows.length === 0) return null;
  return (
    <div data-testid="audio-key-rows">
      <div className="pt-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-ink-4">Sound keys · work in games too · set on the Audio page</div>
      {rows.map((k) => (
        <div key={k.field} className="flex items-center justify-between gap-3 py-1.5 text-[12px]" title={k.hint}>
          <span className="min-w-0 text-ink">{k.label}</span>
          <Keys keys={g[k.field] || ""} />
        </div>
      ))}
    </div>
  );
}
