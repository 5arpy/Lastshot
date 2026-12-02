import { useEffect, useLayoutEffect, useState } from "react";
import { isTauri, lastshot } from "../lib/bridge";

export interface ScrollProgress {
  height: number;
  pictures: number;
  manual: boolean;
  note: string;
}

/**
 * The bar of a running scrolling capture (the layer's window, small, beside
 * the area; it never takes the focus when it shows). It says how tall the
 * picture is so far, switches between "scrolls by itself" and "I scroll",
 * and ends it: Stop (or Esc, anywhere) keeps the picture, Cancel drops it.
 */
export default function ScrollCaptureBar({ seq, manual: startManual }: { seq: number; manual: boolean }) {
  const [p, setP] = useState<ScrollProgress>({ height: 0, pictures: 0, manual: startManual, note: "" });
  const [ending, setEnding] = useState<"" | "stop" | "cancel">("");
  useEffect(() => {
    if (!isTauri()) return;
    const off = lastshot.onSnipScroll((x) => setP(x));
    return () => void off.then((f) => f());
  }, []);
  // Painted: the window may show (it was placed and hidden until now).
  useLayoutEffect(() => {
    if (!isTauri()) return;
    requestAnimationFrame(() => void lastshot.snipShown(seq).catch(() => undefined));
  }, [seq]);
  const stop = (keep: boolean) => {
    setEnding(keep ? "stop" : "cancel");
    void lastshot.snipScrollStop(keep).catch(() => undefined);
  };
  const toggle = () => {
    const next = !p.manual;
    setP({ ...p, manual: next, note: "" });
    void lastshot.snipScrollManual(next).catch(() => undefined);
  };
  const btn = "rounded-lg px-2.5 py-1.5 text-[12px] font-medium hover:bg-white/10 disabled:opacity-50";
  return (
    <div className="fixed inset-0 flex items-center gap-2 rounded-xl border border-white/15 bg-[#1c1e25]/95 px-2.5 text-white shadow-2xl" data-testid="scroll-bar">
      <span className="relative flex h-2.5 w-2.5 shrink-0">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#5d72db] opacity-60" />
        <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[#7b8ef0]" />
      </span>
      <div className="min-w-0 flex-1 leading-tight">
        <div className="truncate text-[12px] font-semibold">
          {ending === "stop" ? "Finishing the picture…" : ending === "cancel" ? "Cancelling…" : p.manual ? "Scroll the window yourself" : "Scrolling…"}
          {p.height > 0 && <span className="ml-2 font-mono text-[11px] font-normal text-white/60">{p.height.toLocaleString()} px{p.pictures > 1 ? ` · ${p.pictures} parts` : ""}</span>}
        </div>
        <div className="truncate text-[11px] text-white/55" title={p.note}>
          {p.note || (p.manual ? "Each new part is added as you scroll down. Esc or Stop when done." : "Stops by itself at the end. Esc or Stop to end it here.")}
        </div>
      </div>
      <button type="button" className={btn} onClick={toggle} disabled={!!ending} title={p.manual ? "Let Lastshot scroll the window again" : "Scroll the window yourself (any app, any way of scrolling)"} data-testid="scroll-manual">
        {p.manual ? "Scroll for me" : "I'll scroll"}
      </button>
      <button type="button" className={btn} onClick={() => stop(false)} disabled={!!ending} title="Drop it: nothing is saved" data-testid="scroll-cancel">
        Cancel
      </button>
      <button
        type="button"
        className="rounded-lg bg-[#5d72db] px-3 py-1.5 text-[12px] font-semibold hover:bg-[#6b80e4] disabled:opacity-60"
        onClick={() => stop(true)}
        disabled={!!ending}
        title="Stop here and keep the picture"
        data-testid="scroll-stop"
      >
        Stop
      </button>
    </div>
  );
}
