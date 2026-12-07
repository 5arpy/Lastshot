/** Settings row "Mouse wheel over a value" (A20): the one rule for the wheel on knobs, sliders and number fields. */
import { cn } from "../utils/cn";
import type { WheelPolicy } from "../lib/valueControl";
import { Row } from "./ui";
import { sayValues } from "../lib/history/ops";

const CHOICES: { id: WheelPolicy; label: string; title: string }[] = [
  { id: "volume", label: "Only the volume", title: "The wheel changes the volume under the pointer; every other value needs focus or Alt" },
  { id: "all", label: "Every value", title: "The wheel changes any knob, slider or number under the pointer" },
  { id: "never", label: "Never", title: "The wheel changes a value only while it has focus, or with Alt held" },
];
// A step says the choice in these words: "Mouse wheel only the volume -> every value" (C3).
sayValues("wheelPolicy", Object.fromEntries(CHOICES.map((c) => [c.id, c.label])));

export default function WheelPolicyRow({ value: p, onChange, rowProps }: { value: WheelPolicy; onChange: (p: WheelPolicy) => void; rowProps?: object }) {
  return (
    <Row {...rowProps} label="Mouse wheel over a value" hint="What the scroll wheel does over a knob, slider or number: only the volume (the default), every value under the pointer, or never without focus. A scroll through a page never changes a value either way; Alt always works. Same rule for fine (Shift) and coarse (Ctrl).">
      <div role="radiogroup" aria-label="Mouse wheel over a value" className="flex rounded-lg border border-line bg-surface-2 p-0.5">
        {CHOICES.map((c) => (
          <button
            key={c.id}
            type="button"
            role="radio"
            aria-checked={p === c.id}
            title={c.title}
            onClick={() => onChange(c.id)}
            className={cn("rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors", p === c.id ? "bg-accent text-white shadow-sm" : "text-ink-3 hover:bg-surface-4 hover:text-ink")}
          >
            {c.label}
          </button>
        ))}
      </div>
    </Row>
  );
}
