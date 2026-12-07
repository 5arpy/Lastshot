/** Settings row "Volume in the viewer": a knob (like the audio module) or the long slider. */
import { useEffect, useState } from "react";
import { cn } from "../utils/cn";
import { setVolumeStyle, volumeStyle, type VolumeStyle } from "../lib/valueControl";
import { recordPref } from "../lib/history/ops";
import { Row } from "./ui";

const CHOICES: { id: VolumeStyle; label: string; title: string }[] = [
  { id: "knob", label: "Knob", title: "A round knob, the same as the audio module" },
  { id: "slider", label: "Slider", title: "A long slider (a narrow bar still falls back to the knob)" },
];

export default function VolumeStyleRow() {
  const [p, setP] = useState<VolumeStyle>(() => volumeStyle());
  // Import, Restore defaults and an undo change it from elsewhere: the row follows the store's event, so the step it
  // binds holds no row state and replays the same with the row gone (R5).
  useEffect(() => {
    const f = () => setP(volumeStyle());
    window.addEventListener("lastshot-volstyle", f);
    return () => window.removeEventListener("lastshot-volstyle", f);
  }, []);
  return (
    <Row label="Volume in the viewer" hint="The viewer's volume control: a knob (the default, like the audio module) or a long slider. Both type a value, reset on double-click and take the wheel.">
      <div role="radiogroup" aria-label="Volume in the viewer" className="flex rounded-lg border border-line bg-surface-2 p-0.5">
        {CHOICES.map((c) => (
          <button
            key={c.id}
            type="button"
            role="radio"
            aria-checked={p === c.id}
            title={c.title}
            onClick={() => recordPref<VolumeStyle>({ key: "volumeStyle", label: "Volume in the viewer", from: p, to: c.id, apply: (v) => setVolumeStyle(v), show: String })}
            className={cn("rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors", p === c.id ? "bg-accent text-white shadow-sm" : "text-ink-3 hover:bg-surface-4 hover:text-ink")}
          >
            {c.label}
          </button>
        ))}
      </div>
    </Row>
  );
}
