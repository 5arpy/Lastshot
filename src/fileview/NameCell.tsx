/**
 * A file name in a Files+View list, readable however long it is:
 * - "middle" (default): both ends stay ("Valorant 2026-1…11-28 14-03-22.mp4"),
 * - "start": the end shows, the start is cut ("…2026-11-28 14-03-22.mp4"),
 * - "end": Explorer's cut at the end ("Valorant 2026-11-2…").
 * On hover or keyboard focus a cut name glides to its end and back (the
 * marquee), so any part can be read without widening the column.
 */
import { memo, useLayoutEffect, useRef, useState } from "react";
import { cn } from "../utils/cn";
import type { NameMode } from "./prefs";
import type { SearchQuery } from "../lib/explorer";
import { splitMarks } from "../lib/fileSearch";

/** The name with the searched words marked (works on a cut name too: the visible parts are marked). */
function Marked({ text, marks }: { text: string; marks?: SearchQuery | null }) {
  if (!marks) return <>{text}</>;
  return (
    <>
      {splitMarks(text, marks).map((p, i) =>
        p.hit ? (
          <mark key={i} className="rounded-[2px] bg-amber-300/45 text-inherit" data-hit="">
            {p.t}
          </mark>
        ) : (
          <span key={i}>{p.t}</span>
        ),
      )}
    </>
  );
}

// One ResizeObserver for every name on screen (a column resize re-measures them all).
const listeners = new WeakMap<Element, () => void>();
let ro: ResizeObserver | null = null;
function observe(el: Element, f: () => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => undefined;
  ro ??= new ResizeObserver((entries) => {
    for (const e of entries) listeners.get(e.target)?.();
  });
  listeners.set(el, f);
  ro.observe(el);
  return () => {
    listeners.delete(el);
    ro?.unobserve(el);
  };
}

let canvas: CanvasRenderingContext2D | null = null;
function measurer(font: string): ((s: string) => number) | null {
  if (typeof document === "undefined") return null;
  canvas ??= document.createElement("canvas").getContext("2d");
  if (!canvas) return null;
  canvas.font = font;
  return (s) => canvas!.measureText(s).width;
}

/**
 * The middle cut: the longest "start…end" that fits `width`, keeping more of
 * the end (dates and times live there in clip names). Pure, for tests.
 */
export function middleCut(
  text: string,
  width: number,
  measure: (s: string) => number,
): string {
  if (measure(text) <= width) return text;
  const n = text.length;
  let lo = 0;
  let hi = n;
  let best = "…";
  while (lo <= hi) {
    const k = (lo + hi) >> 1;
    const head = Math.floor(k * 0.42);
    const tail = k - head;
    const s = `${text.slice(0, head)}…${tail ? text.slice(n - tail) : ""}`;
    if (measure(s) <= width) {
      best = s;
      lo = k + 1;
    } else hi = k - 1;
  }
  return best;
}

export interface NameCellProps {
  text: string;
  mode: NameMode;
  /** The row is hovered or focused: a cut name glides to show its end. */
  active?: boolean;
  className?: string;
  title?: string;
  /** A search: its words are marked in the name. */
  marks?: SearchQuery | null;
}

function NameCellImpl({ text, mode, active, className, title, marks }: NameCellProps) {
  const box = useRef<HTMLSpanElement | null>(null);
  const full = useRef<HTMLSpanElement | null>(null);
  const [width, setWidth] = useState(0);
  const [shown, setShown] = useState(text);
  const [shift, setShift] = useState(0);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const read = () => setWidth(el.clientWidth);
    read();
    return observe(el, read);
  }, []);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el || mode !== "middle" || !width) return setShown(text);
    const m = measurer(getComputedStyle(el).font);
    setShown(m ? middleCut(text, width, m) : text);
  }, [text, width, mode]);

  // How far the whole name must move to show its end (only while active).
  useLayoutEffect(() => {
    if (!active || !full.current || !width) return setShift(0);
    setShift(Math.max(0, full.current.scrollWidth - width));
  }, [active, text, width]);

  const gliding = active && shift > 1;
  return (
    <span
      ref={box}
      className={cn(
        "relative block min-w-0 flex-1 overflow-hidden whitespace-nowrap",
        className,
      )}
      title={title ?? text}
      data-name=""
    >
      {gliding ? (
        <span
          ref={full}
          className="fv-marquee inline-block whitespace-nowrap will-change-transform"
          style={{
            ["--fv-shift" as string]: `${-shift}px`,
            ["--fv-dur" as string]: `${Math.max(1.6, Math.min(8, shift / 45))}s`,
          }}
          data-marquee=""
        >
          {text}
        </span>
      ) : mode === "start" ? (
        // The end stays in view: right-to-left box, left-to-right text inside (so dots and brackets stay put).
        <span
          ref={full}
          className="block overflow-hidden text-ellipsis whitespace-nowrap text-left"
          style={{ direction: "rtl" }}
        >
          <bdi dir="ltr">
            <Marked text={text} marks={marks} />
          </bdi>
        </span>
      ) : (
        <span
          ref={full}
          className="block overflow-hidden text-ellipsis whitespace-nowrap"
        >
          <Marked text={mode === "middle" ? shown : text} marks={marks} />
        </span>
      )}
      {/* Measures the full name for the glide even while it is shown cut. */}
      {!gliding && active && (
        <span
          className="pointer-events-none invisible absolute left-0 top-0 whitespace-nowrap"
          aria-hidden="true"
          ref={full}
        >
          {text}
        </span>
      )}
    </span>
  );
}

export const NameCell = memo(NameCellImpl);
