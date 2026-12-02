/**
 * A live picture of the sound: bars, an oscilloscope or a circle, on one canvas.
 * Draws only while the sound plays and the page is visible, at most about 40 times a second.
 */
import { useEffect, useRef } from "react";
import { barLevels, loudest, smooth, type VizStyle } from "./vizMath";

export default function Visualizer({
  style,
  analyser,
  playing,
  className,
}: {
  style: Exclude<VizStyle, "off">;
  /** The analyser to read; null until the audio route exists (the canvas shows a quiet floor meanwhile). */
  analyser: () => AnalyserNode | null;
  playing: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const levels = useRef<number[]>([]);
  const getRef = useRef(analyser);
  getRef.current = analyser;

  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    let raf = 0;
    let last = 0;
    let freq: Uint8Array<ArrayBuffer> | null = null;
    let wave: Uint8Array<ArrayBuffer> | null = null;
    const accent = () => getComputedStyle(cv).getPropertyValue("--color-accent").trim() || "#6366f1";
    let color = accent();
    const fit = () => {
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(1, Math.round(cv.clientWidth * dpr));
      const h = Math.max(1, Math.round(cv.clientHeight * dpr));
      if (cv.width !== w || cv.height !== h) {
        cv.width = w;
        cv.height = h;
      }
    };
    const draw = (now: number) => {
      raf = 0;
      if (!playing && last) return; // paused: the last picture stays
      if (document.hidden) {
        raf = requestAnimationFrame(draw);
        return;
      }
      if (now - last >= 24) {
        last = now;
        fit();
        const g = cv.getContext("2d");
        if (!g) return;
        const an = getRef.current();
        const W = cv.width;
        const H = cv.height;
        g.clearRect(0, 0, W, H);
        if (an) {
          if (!freq || freq.length !== an.frequencyBinCount) {
            freq = new Uint8Array(an.frequencyBinCount);
            wave = new Uint8Array(an.fftSize);
          }
          an.getByteFrequencyData(freq);
          an.getByteTimeDomainData(wave as Uint8Array<ArrayBuffer>);
        }
        g.fillStyle = color;
        g.strokeStyle = color;
        if (style === "bars" || style === "circle") {
          const n = style === "bars" ? Math.max(16, Math.min(72, Math.round(W / 22))) : 64;
          const raw = an && freq ? barLevels(freq, n, an.context.sampleRate, an.fftSize) : new Array(n).fill(0);
          levels.current = smooth(levels.current, raw);
          const lv = levels.current;
          if (style === "bars") {
            const slot = W / n;
            const bw = Math.max(2, slot * 0.7);
            for (let i = 0; i < n; i++) {
              const h = Math.max(2, lv[i] * H * 0.92);
              g.globalAlpha = 0.55 + lv[i] * 0.45;
              g.fillRect(i * slot + (slot - bw) / 2, H - h, bw, h);
            }
          } else {
            const cx = W / 2;
            const cy = H / 2;
            const r0 = Math.min(W, H) * 0.22;
            const rMax = Math.min(W, H) * 0.46 - r0;
            g.lineWidth = Math.max(2, (Math.PI * 2 * r0) / n / 2);
            g.lineCap = "round";
            for (let i = 0; i < n; i++) {
              // Mirrored left and right: the lows meet at the top, so the ring is symmetric.
              const k = i < n / 2 ? i * 2 : (n - 1 - i) * 2;
              const a = (i / n) * Math.PI * 2 - Math.PI / 2;
              const len = 3 + lv[Math.min(n - 1, k)] * rMax;
              g.globalAlpha = 0.5 + lv[Math.min(n - 1, k)] * 0.5;
              g.beginPath();
              g.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
              g.lineTo(cx + Math.cos(a) * (r0 + len), cy + Math.sin(a) * (r0 + len));
              g.stroke();
            }
          }
          if (loudest(lv) < 0.01) {
            g.globalAlpha = 0.25;
            g.fillRect(0, H - 2, W, 2);
          }
        } else {
          g.globalAlpha = 0.9;
          g.lineWidth = Math.max(2, H / 200);
          g.beginPath();
          const pts = wave ? wave.length : 0;
          if (!an || !wave || pts === 0) {
            g.moveTo(0, H / 2);
            g.lineTo(W, H / 2);
          } else {
            const step = Math.max(1, Math.floor(pts / W));
            for (let x = 0, i = 0; i < pts; i += step, x++) {
              const y = H / 2 + ((wave[i] - 128) / 128) * H * 0.42;
              if (x === 0) g.moveTo(0, y);
              else g.lineTo((i / pts) * W, y);
            }
          }
          g.stroke();
        }
        g.globalAlpha = 1;
      }
      raf = requestAnimationFrame(draw);
    };
    color = accent();
    raf = requestAnimationFrame(draw);
    const ro = new ResizeObserver(() => {
      last = 0;
      if (!raf) raf = requestAnimationFrame(draw);
    });
    ro.observe(cv);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [style, playing]);

  return <canvas ref={ref} className={className} data-testid="viewer-visualizer" data-style={style} aria-hidden="true" />;
}
