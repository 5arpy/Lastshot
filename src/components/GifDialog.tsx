import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog } from "./Popup";
import NumberField from "./NumberField";
import { Seg } from "../editor/ui";
import { assetUrl, lastshot } from "../lib/bridge";
import { errText } from "../lib/errors";
import { GifStopped, makeGif } from "../lib/gifExport";
import { GIF_FPS, GIF_MAX_SECONDS, GIF_WIDTHS, fitGif, gifLine, planGif } from "../lib/gifPlan";
import { JobCancelled, runJob } from "../lib/jobs";
import type { GifAsk } from "../lib/shareUi";
import { MB, mbText } from "../lib/share";
import { cn } from "../utils/cn";

type Toast = (tone: "ok" | "warn" | "err" | "info", title: string, body?: string, action?: { label: string; run: () => void }, more?: { label: string; run: () => void }[], file?: string) => void;

const base = (p: string) => p.split(/[\\/]/).pop() ?? p;
const FIELD = "w-16 rounded border border-line bg-surface-2 px-1.5 py-0.5 text-right font-mono text-[11px] text-ink focus:border-accent focus:outline-none";

/**
 * Range to GIF: the part, the size to aim for, the width and rate (or Auto: the
 * widest that fits the size), the line that says what comes out, then one
 * button. The GIF is made in the background (the jobs list, Cancel), lands on
 * the clipboard ready to paste, and is saved in Clips when asked.
 */
export default function GifDialog({ ask, onClose, onToast }: { ask: GifAsk; onClose: () => void; onToast: Toast }) {
  const [start, setStart] = useState(Math.max(0, Math.min(ask.start, Math.max(0, ask.duration - 0.5))));
  const [seconds, setSeconds] = useState(Math.min(GIF_MAX_SECONDS, ask.seconds));
  const [fit, setFit] = useState(true);
  const [limit, setLimit] = useState(ask.limitMb);
  const [width, setWidth] = useState<"auto" | number>("auto");
  const [fps, setFps] = useState<"auto" | number>("auto");
  const [keep, setKeep] = useState(false);
  const [busy, setBusy] = useState<{ p: number; note?: string } | null>(null);
  const stop = useRef(false);
  const video = useRef<HTMLVideoElement | null>(null);

  const len = Math.max(0.2, Math.min(seconds, ask.duration - start));
  const auto = useMemo(() => fitGif({ seconds: len, srcW: ask.width || 1920, srcH: ask.height || 1080 }, limit * MB), [len, ask.width, ask.height, limit]);
  const spec = useMemo(() => {
    const w = width === "auto" ? (fit ? auto.spec.width : 480) : width;
    const f = fps === "auto" ? (fit ? auto.spec.fps : 15) : fps;
    return { seconds: len, srcW: ask.width || 1920, srcH: ask.height || 1080, width: w, fps: f };
  }, [width, fps, fit, auto, len, ask.width, ask.height]);
  const plan = planGif(spec);
  const tooBig = fit && plan.bytes > limit * MB;

  // The preview loops the part.
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    const loop = () => {
      if (v.currentTime >= start + len - 0.03 || v.currentTime < start - 0.1) v.currentTime = start;
    };
    v.addEventListener("timeupdate", loop);
    return () => v.removeEventListener("timeupdate", loop);
  }, [start, len]);
  useEffect(() => {
    const v = video.current;
    if (v && Math.abs(v.currentTime - start) > 0.3) v.currentTime = start;
  }, [start]);

  const go = async () => {
    if (busy) return;
    stop.current = false;
    setBusy({ p: 0 });
    try {
      const res = await runJob({ label: "Making a GIF", detail: ask.title, cancel: () => void (stop.current = true) }, async (j) => {
        const r = await makeGif(
          { url: assetUrl(ask.path), start, seconds: len, srcW: ask.width || 1920, srcH: ask.height || 1080, width: spec.width, fps: spec.fps, maxBytes: fit ? limit * MB : 0 },
          {
            stopped: () => stop.current || j.cancelled,
            progress: (p, note) => {
              j.progress(p);
              setBusy({ p, note });
            },
          },
        );
        const saved = await lastshot.saveGif({ data: r.base64, source: ask.path, stem: ask.title.replace(/\.[a-z0-9]{2,4}$/i, ""), keep, copy: true });
        return { r, saved };
      });
      const { r, saved } = res;
      const how = `${r.width}×${r.height} · ${r.fps} fps · ${mbText(saved.size_bytes)}${r.steps ? " (made smaller to fit)" : ""}`;
      if (r.over) onToast("warn", "The GIF is over the limit", `${saved.file_name} · ${how}. Shorten the part to fit ${limit} MB.`, undefined, undefined, saved.path);
      else if (saved.copy_warning) onToast("warn", "Made, but not copied", `${saved.copy_warning} ${saved.path}`, undefined, undefined, saved.path);
      else onToast("ok", "GIF ready to paste", `${saved.file_name} · ${how}. Press Ctrl+V in Discord.`, undefined, undefined, saved.path);
      onClose();
    } catch (e) {
      if (e instanceof GifStopped || e instanceof JobCancelled || /stopped|cancel/i.test(String(e))) onToast("info", "GIF stopped", "Nothing was saved.");
      else onToast("err", "Could not make the GIF", errText(e));
      setBusy(null);
    }
  };

  return (
    <Dialog title="Make a GIF" onClose={() => (busy ? undefined : onClose())} testid="gif-dialog" className="max-w-[520px]" backdropClose={!busy}>
      <div className="mt-3 space-y-3 text-[12px]">
        <div className="relative overflow-hidden rounded-lg border border-line bg-black">
          <video ref={video} src={assetUrl(ask.path)} muted autoPlay playsInline className="mx-auto block max-h-[180px] w-full object-contain" data-testid="gif-preview" onLoadedMetadata={(e) => (e.currentTarget.currentTime = start)} />
          <div className="absolute bottom-1 left-2 rounded bg-black/60 px-1.5 py-0.5 font-mono text-[10px] text-white/80">{base(ask.path)}</div>
        </div>
        <div className="grid grid-cols-[84px_1fr] items-center gap-2">
          <div className="text-[11px] text-ink-3">Part</div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-3">
            from
            <NumberField value={Math.round(start * 10) / 10} min={0} max={Math.max(0, ask.duration - 0.5)} step={0.5} digits={1} onChange={setStart} aria-label="Start, seconds" defaultValue={0} testid="gif-start" className={FIELD} />
            s, for
            <NumberField value={Math.round(seconds * 10) / 10} min={0.5} max={GIF_MAX_SECONDS} step={0.5} digits={1} onChange={setSeconds} aria-label="Length, seconds" defaultValue={Math.min(GIF_MAX_SECONDS, ask.seconds)} testid="gif-seconds" className={FIELD} />
            s<span className="text-ink-4">of {ask.duration.toFixed(1)} s</span>
          </div>
          <div className="text-[11px] text-ink-3">Size</div>
          <div className="flex flex-wrap items-center gap-2">
            <Seg value={fit ? "fit" : "free"} onChange={(v) => setFit(v === "fit")} options={[{ v: "fit", label: "Fit under…", title: "The widest, smoothest GIF that stays under the size" }, { v: "free", label: "No limit" }]} />
            {fit && (
              <label className="flex items-center gap-1 text-[11px] text-ink-3">
                <NumberField value={limit} min={1} max={2000} step={1} digits={0} onChange={setLimit} aria-label="Largest file size in MB" defaultValue={ask.limitMb} testid="gif-limit" className={FIELD} />
                MB
              </label>
            )}
          </div>
          <div className="text-[11px] text-ink-3">Width</div>
          <Seg value={width} onChange={setWidth} options={[{ v: "auto", label: "Auto" }, ...GIF_WIDTHS.map((w) => ({ v: w as "auto" | number, label: `${w}` }))]} />
          <div className="text-[11px] text-ink-3">Frame rate</div>
          <Seg value={fps} onChange={setFps} options={[{ v: "auto", label: "Auto" }, ...GIF_FPS.map((f) => ({ v: f as "auto" | number, label: `${f}` }))]} />
        </div>
        <div className="rounded-lg border border-line bg-surface-2 px-3 py-2" data-testid="gif-summary">
          <div className="font-mono text-[11.5px] text-ink">{gifLine(plan)}</div>
          {plan.problem && <div className="mt-0.5 text-[11px] text-amber-300">{plan.problem}</div>}
          {!plan.problem && fit && !auto.fits && width === "auto" && fps === "auto" && (
            <div className="mt-0.5 text-[11px] text-amber-300">Too long for {limit} MB even at the smallest size: shorten it to about {auto.fitSeconds} s or raise the limit.</div>
          )}
          {!plan.problem && tooBig && (width !== "auto" || fps !== "auto") && <div className="mt-0.5 text-[11px] text-amber-300">This will probably be over {limit} MB; it is made smaller if it is.</div>}
          <div className="mt-0.5 text-[10.5px] text-ink-4">Looks best short (3 to 8 s). It is made here, in the background, and lands on the clipboard ready to paste.</div>
        </div>
        <label className="flex items-center gap-2 text-[11px] text-ink-3">
          <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} data-testid="gif-keep" />
          Also save it next to the clip (otherwise it is a temporary file, kept for a day)
        </label>
        {busy && (
          <div className="space-y-1" data-testid="gif-progress">
            <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
              <div className="h-full bg-accent transition-[width]" style={{ width: `${Math.round(busy.p * 100)}%` }} />
            </div>
            <div className="text-[10.5px] text-ink-3">{busy.note ?? "Starting…"}</div>
          </div>
        )}
        <div className="flex items-center justify-end gap-2 pt-1">
          <button type="button" onClick={() => (busy ? (stop.current = true) : onClose())} className="rounded-md border border-line bg-surface-2 px-3 py-1.5 text-[12px] text-ink-2 hover:text-ink" data-testid="gif-cancel">
            {busy ? "Stop" : "Cancel"}
          </button>
          <button type="button" data-autofocus="" disabled={!!busy || !!plan.problem} onClick={() => void go()} data-testid="gif-go" className={cn("rounded-md bg-accent px-3 py-1.5 text-[12px] font-medium text-white hover:opacity-90", (busy || plan.problem) && "opacity-60")}>
            Make GIF
          </button>
        </div>
      </div>
    </Dialog>
  );
}
