/**
 * A sound wave drawn as bars (2 px bar, 1 px gap), mirrored around the
 * middle. The seek bar draws it twice: grey for the whole file and, clipped
 * to the played part, in the accent colour, so the playhead moves without a
 * redraw.
 */
import { useEffect, useRef, useState } from "react";
import { waveColumns, type Wave } from "./wave";

export const WAVE_STEP = 3;

/** `color`: a CSS colour or a theme variable name ("--color-accent"). */
export default function WaveCanvas(props: { wave: Wave; dur: number; color: string; width?: number; className?: string; testId?: string }) {
  const { wave, dur, color, width } = props;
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
    const cols = waveColumns(wave, 0, dur, Math.floor(size.w / WAVE_STEP));
    const mid = size.h / 2;
    for (let i = 0; i < cols.length; i++) {
      const h = Math.max(1, cols[i] * size.h);
      ctx.fillRect(i * WAVE_STEP, mid - h / 2, WAVE_STEP - 1, h);
    }
  }, [wave, dur, color, size, look]);
  return <canvas ref={ref} className={props.className} style={width ? { width } : undefined} aria-hidden="true" data-testid={props.testId} />;
}
