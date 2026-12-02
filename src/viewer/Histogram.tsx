/**
 * The tone histogram of what is on show: luminance and R, G, B, linear or log, with the share of crushed
 * blacks and blown whites. It reads a small copy of the picture (at most 192 px), so it is cheap: once on
 * a still, and about four times a second while a video or animation plays.
 */
import { useEffect, useRef, useState } from "react";
import { barHeights, clipText, histogramOf, sampleSize, type Hist } from "./toneHist";

export default function Histogram({
  source,
  filter,
  playing,
  version = 0,
}: {
  source: CanvasImageSource | null | (() => CanvasImageSource | null);
  /** A CSS filter to apply while reading (the colour adjustments), so the graph shows what is on screen. */
  filter?: string;
  playing?: boolean;
  /** Changes when the picture changed (a new frame while paused). */
  version?: number | string;
}) {
  const cv = useRef<HTMLCanvasElement | null>(null);
  const small = useRef<HTMLCanvasElement | null>(null);
  const [log, setLog] = useState(() => {
    try {
      return localStorage.getItem("lastshot.viewer.histLog") === "1";
    } catch {
      return false;
    }
  });
  const [chan, setChan] = useState<"l" | "rgb">("l");
  const [hist, setHist] = useState<Hist | null>(null);
  const [err, setErr] = useState(false);
  const srcRef = useRef(source);
  srcRef.current = source;
  const filterRef = useRef(filter);
  filterRef.current = filter;

  useEffect(() => {
    let alive = true;
    const read = () => {
      const s = typeof srcRef.current === "function" ? srcRef.current() : srcRef.current;
      if (!s) return setHist(null);
      const nat = s as { videoWidth?: number; naturalWidth?: number; width?: number; videoHeight?: number; naturalHeight?: number; height?: number; displayWidth?: number };
      const w = nat.videoWidth || nat.naturalWidth || nat.width || 0;
      const h = nat.videoHeight || nat.naturalHeight || nat.height || 0;
      const z = sampleSize(w, h);
      if (!z.w) return setHist(null);
      const c = (small.current ??= document.createElement("canvas"));
      if (c.width !== z.w || c.height !== z.h) {
        c.width = z.w;
        c.height = z.h;
      }
      const g = c.getContext("2d", { willReadFrequently: true });
      if (!g) return;
      try {
        g.clearRect(0, 0, z.w, z.h);
        // The SVG parts of the filter (gamma, sharpness) are left out: the canvas cannot take them.
        const f = (filterRef.current ?? "").replace(/url\([^)]*\)/g, "").trim();
        g.filter = f && f !== "none" ? f : "none";
        g.drawImage(s, 0, 0, z.w, z.h);
        g.filter = "none";
        const px = g.getImageData(0, 0, z.w, z.h).data;
        if (alive) {
          setHist(histogramOf(px));
          setErr(false);
        }
      } catch {
        // A picture the page may not read (another origin): say so instead of drawing nothing.
        if (alive) setErr(true);
      }
    };
    read();
    if (!playing) return () => void (alive = false);
    const iv = window.setInterval(read, 250);
    return () => {
      alive = false;
      window.clearInterval(iv);
    };
  }, [playing, version, filter]);

  useEffect(() => {
    const c = cv.current;
    if (!c) return;
    const g = c.getContext("2d");
    if (!g) return;
    const W = c.width;
    const H = c.height;
    g.clearRect(0, 0, W, H);
    g.fillStyle = "rgba(255,255,255,0.06)";
    g.fillRect(0, 0, W, H);
    g.strokeStyle = "rgba(255,255,255,0.12)";
    g.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      g.beginPath();
      g.moveTo((W / 4) * i + 0.5, 0);
      g.lineTo((W / 4) * i + 0.5, H);
      g.stroke();
    }
    if (!hist || !hist.pixels) return;
    const draw = (counts: Uint32Array, color: string) => {
      const bars = barHeights(counts, log);
      g.fillStyle = color;
      for (let i = 0; i < 256; i++) {
        const h = bars[i] * (H - 2);
        if (h > 0) g.fillRect((i / 256) * W, H - h, Math.max(1, W / 256), h);
      }
    };
    if (chan === "l") draw(hist.l, "rgba(235,235,235,0.85)");
    else {
      g.globalCompositeOperation = "lighter";
      draw(hist.r, "rgba(255,70,70,0.8)");
      draw(hist.g, "rgba(70,230,90,0.8)");
      draw(hist.b, "rgba(80,120,255,0.8)");
      g.globalCompositeOperation = "source-over";
    }
  }, [hist, log, chan]);

  return (
    <div className="mt-2" data-testid="viewer-histogram" data-clipping={hist ? clipText(hist) : ""}>
      <div className="mb-1 flex items-center gap-1 text-white/60">
        <span className="mr-auto">Histogram</span>
        <button type="button" className={`rounded px-1.5 py-0.5 ${chan === "l" ? "bg-white/20 text-white" : "hover:bg-white/10"}`} onClick={() => setChan("l")} title="Brightness" data-testid="viewer-hist-luma">
          Y
        </button>
        <button type="button" className={`rounded px-1.5 py-0.5 ${chan === "rgb" ? "bg-white/20 text-white" : "hover:bg-white/10"}`} onClick={() => setChan("rgb")} title="Red, green and blue" data-testid="viewer-hist-rgb">
          RGB
        </button>
        <button
          type="button"
          className={`rounded px-1.5 py-0.5 ${log ? "bg-white/20 text-white" : "hover:bg-white/10"}`}
          onClick={() => {
            setLog((v) => {
              try {
                localStorage.setItem("lastshot.viewer.histLog", v ? "0" : "1");
              } catch {
                /* a convenience */
              }
              return !v;
            });
          }}
          title="Log scale: small amounts stay visible"
          data-testid="viewer-hist-log"
        >
          log
        </button>
      </div>
      <canvas ref={cv} width={256} height={72} className="block h-[72px] w-full rounded" aria-label="Tone histogram" data-testid="viewer-hist-canvas" />
      <div className="mt-1 flex justify-between text-[10px] text-white/45">
        <span>{err ? "This picture cannot be read" : hist ? clipText(hist) : "Nothing to read yet"}</span>
        {hist && <span>mean {Math.round(hist.mean)}</span>}
      </div>
    </div>
  );
}
