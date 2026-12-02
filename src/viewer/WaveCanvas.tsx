/**
 * A sound wave drawn as bars (2 px bar, 1 px gap), mirrored around the
 * middle. The seek bar draws it twice: grey for the whole file and, clipped
 * to the played part, in the accent colour, so the playhead moves without a
 * redraw.
 */
import { useEffect, useRef, useState } from "react";
import { useViewerPrefs } from "./prefs";
import { waveBars, type Wave } from "./wave";

export const WAVE_STEP = 3;
/** The peak layer behind the body: faint, and only where it clearly sticks out (share of the bar height). */
export const OUTLINE_ALPHA = 0.1;
export const OUTLINE_MIN = 0.1;

/** `color`: a CSS colour or a theme variable name ("--color-accent"). */
export default function WaveCanvas(props: { wave: Wave; dur: number; color: string; width?: number; className?: string; testId?: string }) {
  const { wave, dur, color, width } = props;
  const [prefs] = useViewerPrefs();
  const outline = prefs.waveOutline;
  const ref = useRef<HTMLCanvasElement | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  // A theme or accent change repaints (theme colours are read when drawing).
  const [look, setLook] = useState(0);
  useEffect(() => {
    if (!color.startsWith("--")) return;
    const mo = new MutationObserver(() => setLook((n) => n + 1));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style", "class"] });
    return () => mo.disconnect();
  }, [color]);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const read = () => setSize((o) => (o.w === c.clientWidth && o.h === c.clientHeight ? o : { w: c.clientWidth, h: c.clientHeight }));
    read();
    const ro = new ResizeObserver(read);
    ro.observe(c);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const c = ref.current;
    if (!c || !size.w || !size.h || !(dur > 0)) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(size.w * dpr);
    c.height = Math.round(size.h * dpr);
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.w, size.h);
    // A theme colour ("--color-accent") is read from the page when drawing.
    ctx.fillStyle = color.startsWith("--") ? getComputedStyle(c).getPropertyValue(color).trim() || "#888" : color;
    const { body, peak, pending } = waveBars(wave, 0, dur, Math.floor(size.w / WAVE_STEP));
    const mid = size.h / 2;
    // The solid body of the loudness; behind it only a hint of the loudest peaks, and only where a peak
    // clearly sticks out of the body (so the two layers never read as a double wave).
    ctx.globalAlpha = OUTLINE_ALPHA;
    for (let i = 0; i < peak.length; i++) {
      if (!outline || peak[i] - body[i] < OUTLINE_MIN) continue;
      const h = Math.max(1, peak[i] * size.h);
      ctx.fillRect(i * WAVE_STEP, mid - h / 2, WAVE_STEP - 1, h);
    }
    ctx.globalAlpha = 1;
    for (let i = 0; i < body.length; i++) {
      if (pending[i]) continue;
      const h = Math.max(1, body[i] * size.h);
      ctx.fillRect(i * WAVE_STEP, mid - h / 2, WAVE_STEP - 1, h);
    }
    // Not read yet: the lane is there, as a dashed line, with a soft glow where the read has got to.
    ctx.globalAlpha = 0.45;
    for (let i = 0; i < pending.length; i++) if (pending[i] && i % 2 === 0) ctx.fillRect(i * WAVE_STEP, mid - 0.5, WAVE_STEP * 2 - 1, 1);
    for (let i = 1; i < pending.length; i++) {
      if (!pending[i] || pending[i - 1]) continue;
      for (let k = 0; k < 6 && i + k < pending.length; k++) {
        ctx.globalAlpha = 0.28 * (1 - k / 6);
        ctx.fillRect((i + k) * WAVE_STEP, size.h * 0.15, WAVE_STEP - 1, size.h * 0.7);
      }
    }
    ctx.globalAlpha = 1;
  }, [wave, dur, color, size, look, outline]);
  return <canvas ref={ref} className={props.className} style={width ? { width } : undefined} aria-hidden="true" data-testid={props.testId} />;
}
