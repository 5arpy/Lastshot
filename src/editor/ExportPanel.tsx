import { useMemo, useState } from "react";
import { Dialog } from "../components/Popup";
import NumberField from "../components/NumberField";
import { MB, formatBytes } from "../lib/format";
import { cn } from "../utils/cn";
import type { EdProject } from "./project";
import { outputFps, outputSize } from "./project";
import {
  type ExportSettings,
  type PresetId,
  applyPreset,
  clean,
  clock,
  decide,
  estimateBytes,
  howText,
  matchPreset,
  presets,
  warnings,
} from "./exportSettings";
import { Seg } from "./ui";
import { type EndCard, cleanEndCard, loadEndCard, saveEndCard } from "./endCard";

/**
 * Export…: a target in one click (the best export is picked already), what
 * it will make before it starts (size, rate, about how big, cut or
 * re-encode and why), and every value still changeable.
 */
export default function ExportPanel({
  p,
  seconds,
  sound,
  sourceBytes,
  shareMb,
  initial,
  onClose,
  onExport,
  onMakeVertical,
}: {
  p: EdProject;
  /** Length of what is exported (the in → out range or the whole edit). */
  seconds: number;
  sound: boolean;
  /** About how big the plain cut is (the source's own bitrate), 0 when unknown. */
  sourceBytes: number;
  shareMb: number;
  initial: ExportSettings;
  onClose: () => void;
  onExport: (s: ExportSettings) => void;
  onMakeVertical: () => void;
}) {
  const list = useMemo(() => presets(shareMb), [shareMb]);
  // The end card is its own saved choice (it applies to every export from the editor while it is on).
  const [card, setCardState] = useState<EndCard>(loadEndCard);
  const setCard = (c: EndCard, draft = false) => {
    if (draft) return setCardState(c);
    const k = cleanEndCard(c);
    setCardState(k);
    saveEndCard(k);
  };
  const [s, setS] = useState<ExportSettings>(() => {
    const c = clean(initial);
    return { ...c, preset: matchPreset(c, list) };
  });
  const set = (patch: Partial<ExportSettings>) =>
    setS((cur) => {
      const next = clean({ ...cur, ...patch });
      return { ...next, preset: matchPreset(next, list) };
    });
  const pick = (id: PresetId) => setS(applyPreset(s, list.find((x) => x.id === id)!));
  const edit = outputSize(p);
  const d = decide(p, s);
  const preset = list.find((x) => x.id === s.preset);
  const bytes = d.kind === "copy" ? (s.targetMb ? Math.min(sourceBytes || Infinity, s.targetMb * MB) : sourceBytes) : estimateBytes(seconds, d.size.w, d.size.h, d.fps, s, sound);
  const warn = warnings({ seconds, size: d.size, edit, preset, targetMb: s.targetMb });
  const wideToTall = d.size.h > d.size.w && edit.w > edit.h;
  const editFps = outputFps(p);
  const go = () => onExport(s);

  return (
    <Dialog title="Export" onClose={onClose} testid="export-panel" className="max-w-[560px]">
      <div
        className="mt-3 space-y-3 text-[12px]"
        onKeyDown={(e) => {
          // Enter on the panel itself exports; buttons and fields keep their own Enter (Cancel cancels).
          const own = e.target instanceof HTMLInputElement || e.target instanceof HTMLButtonElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement;
          if (e.key === "Enter" && !own) {
            e.preventDefault();
            go();
          }
        }}
      >
        <div className="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="Export target">
          {list.map((x) => (
            <button
              key={x.id}
              type="button"
              role="radio"
              aria-checked={s.preset === x.id}
              data-testid={`export-preset-${x.id}`}
              onClick={() => pick(x.id)}
              className={cn(
                "rounded-lg border px-2.5 py-1.5 text-left",
                s.preset === x.id ? "border-accent bg-accent/12 text-ink" : "border-line bg-surface-2 text-ink-2 hover:border-ink-4 hover:text-ink",
              )}
            >
              <div className="text-[12px] font-semibold">{x.label}</div>
              <div className="text-[10.5px] leading-snug text-ink-4">{x.hint}</div>
            </button>
          ))}
        </div>

        <Row label="Size">
          {s.frame ? (
            <div className="flex items-center gap-2 text-[11px] text-ink-2">
              <span className="font-mono">
                {s.frame.w}×{s.frame.h}
              </span>
              <button type="button" className="text-ink-4 underline-offset-2 hover:text-ink hover:underline" onClick={() => set({ frame: undefined, res: "project" })}>
                Use the edit's shape
              </button>
            </div>
          ) : (
            <Seg
              value={s.res}
              onChange={(v) => set({ res: v })}
              options={[
                { v: "project", label: `Same (${edit.w}×${edit.h})`, title: "The edit's own size" },
                { v: 2160, label: "4K" },
                { v: 1440, label: "1440p" },
                { v: 1080, label: "1080p" },
                { v: 720, label: "720p" },
                { v: 480, label: "480p" },
              ]}
            />
          )}
        </Row>
        <Row label="Frame rate">
          <Seg
            value={s.fps}
            onChange={(v) => set({ fps: v })}
            options={[
              { v: "project", label: `Same (${editFps})` },
              { v: 24, label: "24" },
              { v: 30, label: "30" },
              { v: 60, label: "60" },
            ]}
          />
        </Row>
        <Row label="Quality">
          <div className="flex flex-wrap items-center gap-2">
            <Seg
              value={s.targetMb ? "size" : s.quality}
              onChange={(v) => (v === "size" ? set({ targetMb: s.targetMb ?? shareMb }) : set({ quality: v, targetMb: null }))}
              options={[
                { v: "high", label: "High", title: "Clean, like the source (about 0.09 bits per px)" },
                { v: "balanced", label: "Balanced", title: "About 60 % of High: smaller, still clean for most games" },
                { v: "small", label: "Small", title: "About a third of High: for chats and slow uploads" },
                { v: "size", label: "Size limit…", title: "Stay under a file size (MB): made smaller as needed" },
              ]}
            />
            {s.targetMb !== null && (
              <label className="flex items-center gap-1 text-[11px] text-ink-3">
                at most
                <NumberField
                  value={s.targetMb}
                  min={1}
                  max={4000}
                  step={1}
                  digits={0}
                  onChange={(v) => set({ targetMb: v })}
                  aria-label="Largest file size in MB" title="Default 20 MB (the free Discord limit)" defaultValue={20} unit=" MB"
                  testid="export-target-mb"
                  className="w-16 rounded border border-line bg-surface-2 px-1.5 py-0.5 text-right font-mono text-[11px] text-ink focus:border-accent focus:outline-none"
                />
                MB
              </label>
            )}
          </div>
        </Row>
        <Row label="Where">
          <Seg
            value={s.dest}
            onChange={(v) => set({ dest: v })}
            options={[
              { v: "clips", label: "Save to Clips", title: "A new clip in your library, next to the source" },
              { v: "file", label: "A file…", title: "You pick the folder and the name" },
              { v: "copy", label: "Copy to paste", title: "On the clipboard, ready to paste in Discord, a browser or Explorer" },
            ]}
          />
        </Row>

        <Row label="End card">
          <div className="flex flex-wrap items-center gap-2">
            <Seg value={card.on ? "on" : "off"} onChange={(v) => setCard({ ...card, on: v === "on" })} options={[{ v: "off", label: "Off" }, { v: "on", label: "On", title: "A second or two of text after the last picture" }]} />
            {card.on && (
              <>
                <input
                  value={card.text}
                  maxLength={80}
                  onChange={(e) => setCard({ ...card, text: e.target.value }, true)}
                  onBlur={() => setCard(card)}
                  aria-label="End card text"
                  data-testid="endcard-text"
                  className="w-44 rounded border border-line bg-surface-2 px-1.5 py-0.5 text-[11px] text-ink focus:border-accent focus:outline-none"
                />
                <NumberField value={card.seconds} min={0.5} max={6} step={0.5} digits={1} onChange={(v) => setCard({ ...card, seconds: v })} aria-label="End card seconds" defaultValue={2} unit="s" testid="endcard-seconds" className="w-14 rounded border border-line bg-surface-2 px-1.5 py-0.5 text-right font-mono text-[11px] text-ink focus:border-accent focus:outline-none" />
                s
              </>
            )}
            {!card.on && <span className="text-[10.5px] text-ink-4">Off: nothing is added to your video.</span>}
          </div>
        </Row>

        <div className="rounded-lg border border-line bg-surface-2 px-3 py-2" data-testid="export-summary">
          <div className="flex flex-wrap items-baseline gap-x-2 font-mono text-[11.5px] text-ink">
            <span>
              {d.size.w}×{d.size.h}
            </span>
            <span>· {d.fps} fps</span>
            <span>· {clock(seconds)}</span>
            {bytes > 0 && Number.isFinite(bytes) && <span>· {s.targetMb ? "≤ " : "~"}{formatBytes(bytes)}</span>}
          </div>
          <div className={cn("mt-0.5 text-[11px]", d.kind === "copy" ? "text-emerald-300" : "text-ink-3")}>{howText(d, s.targetMb)}</div>
          {d.bg && <div className="mt-0.5 text-[11px] text-ink-3">The wide picture is fitted with a blurred background.</div>}
          {s.targetMb && d.kind !== "copy" && <div className="mt-0.5 text-[11px] text-ink-3">To stay under {s.targetMb} MB it may come out softer; checked after, and made smaller once more if it is over.</div>}
          {s.targetMb && d.kind === "copy" && <div className="mt-0.5 text-[11px] text-ink-3">If the cut is bigger, it is made smaller to fit, at a smaller size if it must; the result says which.</div>}
          {s.dest === "copy" && (
            <div className="mt-0.5 text-[11px] text-ink-3">{s.targetMb ? "Copied from a temporary folder (kept for a day), not saved in Clips." : "Also saved in Clips."}</div>
          )}
          {warn.map((w) => (
            <div key={w} className="mt-0.5 text-[11px] text-amber-300">
              {w}
            </div>
          ))}
          {wideToTall && (
            <button type="button" onClick={onMakeVertical} className="mt-1 text-[11px] text-accent-fg underline-offset-2 hover:underline" title="Turns the edit itself 9:16, so you can place the picture and see it in the preview">
              Make the edit vertical to frame it yourself
            </button>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <span className="mr-auto text-[10.5px] text-ink-4">The export runs in the background; stop it from the bar or the jobs list.</span>
          <button type="button" onClick={onClose} className="rounded-md border border-line bg-surface-2 px-3 py-1.5 text-[12px] text-ink-2 hover:text-ink">
            Cancel
          </button>
          <button type="button" data-autofocus="" data-testid="export-go" onClick={go} className="rounded-md bg-accent px-3 py-1.5 text-[12px] font-medium text-white hover:opacity-90">
            {s.dest === "file" ? "Export…" : s.dest === "copy" ? "Export and copy" : "Export"}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[84px_1fr] items-start gap-2">
      <div className="pt-1 text-[11px] text-ink-3">{label}</div>
      <div>{children}</div>
    </div>
  );
}
