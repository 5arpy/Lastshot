import { useEffect, useMemo, useState } from "react";
import { lineText, runIn, snapLine, spacingText, type Spacing } from "./snipMeasure";

/**
 * The ruler over the frozen picture (pick tool "ruler", G): lines from the
 * pixel under the mouse to the nearest edge left, right, up and down, with
 * the distances; a drag measures a straight line (length, width x height,
 * angle). A click copies what is shown. Drawn in CSS px (picture px /
 * `scale`); never in the saved picture.
 */
export default function SnipRuler({
  img,
  px,
  py,
  scale,
  tol,
  line,
  snap,
  onText,
}: {
  img: HTMLImageElement;
  px: number;
  py: number;
  scale: number;
  tol: number;
  /** A drag in progress: from (x1, y1) to the mouse, picture px. */
  line: { x1: number; y1: number } | null;
  /** Shift: the line snaps to straight or 45 degrees. */
  snap: boolean;
  /** What a click copies now (the label's text). */
  onText: (text: string) => void;
}) {
  // Only the row and the column under the mouse are read (small canvases,
  // drawn from the decoded picture on each move).
  const lines = useMemo(() => {
    const mk = () => {
      const c = document.createElement("canvas");
      return { c, g: c.getContext("2d", { willReadFrequently: true }) };
    };
    return { row: mk(), col: mk() };
  }, []);
  const [s, setS] = useState<Spacing | null>(null);
  useEffect(() => {
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    const x = Math.floor(px);
    const y = Math.floor(py);
    const { row, col } = lines;
    if (!row.g || !col.g || x < 0 || y < 0 || x >= w || y >= h) return setS(null);
    if (row.c.width !== w) {
      row.c.width = w;
      row.c.height = 1;
    }
    if (col.c.height !== h) {
      col.c.width = 1;
      col.c.height = h;
    }
    row.g.drawImage(img, 0, y, w, 1, 0, 0, w, 1);
    col.g.drawImage(img, x, 0, 1, h, 0, 0, 1, h);
    const across = runIn(row.g.getImageData(0, 0, w, 1).data, w, x, tol);
    const down = runIn(col.g.getImageData(0, 0, 1, h).data, h, y, tol);
    setS(across && down ? { left: across[0], right: across[1], top: down[0], bottom: down[1] } : null);
  }, [img, lines, px, py, tol]);
  const css = (v: number) => v / scale;
  const end = line ? (snap ? snapLine(Math.floor(line.x1), Math.floor(line.y1), Math.floor(px), Math.floor(py)) : [Math.floor(px), Math.floor(py)]) : null;
  const text = line && end ? lineText(Math.floor(line.x1), Math.floor(line.y1), end[0], end[1]) : s ? spacingText(s) : "";
  useEffect(() => onText(text), [text, onText]);
  const label = "pointer-events-none absolute whitespace-nowrap rounded bg-black/80 px-1.5 py-0.5 font-mono text-[11px] text-white";
  if (line && end) {
    const [x2, y2] = end;
    return (
      <div className="pointer-events-none absolute inset-0 z-20" data-testid="snip-ruler">
        <svg className="absolute inset-0 h-full w-full overflow-visible">
          <line x1={css(line.x1)} y1={css(line.y1)} x2={css(x2)} y2={css(y2)} stroke="#000" strokeWidth={3} />
          <line x1={css(line.x1)} y1={css(line.y1)} x2={css(x2)} y2={css(y2)} stroke="#ffd34d" strokeWidth={1.5} />
        </svg>
        <div className={label} style={{ left: css(x2) + 12, top: css(y2) + 12 }}>
          {text}
        </div>
      </div>
    );
  }
  if (!s) return null;
  const cx = css(Math.floor(px) + 0.5);
  const cy = css(Math.floor(py) + 0.5);
  return (
    <div className="pointer-events-none absolute inset-0 z-20" data-testid="snip-ruler">
      <svg className="absolute inset-0 h-full w-full overflow-visible">
        {[
          [css(s.left), cy, css(s.right + 1), cy],
          [cx, css(s.top), cx, css(s.bottom + 1)],
        ].map(([x1, y1, x2, y2], i) => (
          <g key={i}>
            <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="#000" strokeWidth={3} />
            <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="#ffd34d" strokeWidth={1.5} />
          </g>
        ))}
        {/* End ticks: where each edge is. */}
        {[
          [css(s.left), cy - 5, css(s.left), cy + 5],
          [css(s.right + 1), cy - 5, css(s.right + 1), cy + 5],
          [cx - 5, css(s.top), cx + 5, css(s.top)],
          [cx - 5, css(s.bottom + 1), cx + 5, css(s.bottom + 1)],
        ].map(([x1, y1, x2, y2], i) => (
          <line key={`t${i}`} x1={x1} y1={y1} x2={x2} y2={y2} stroke="#ffd34d" strokeWidth={1.5} />
        ))}
      </svg>
      <div className={label} style={{ left: cx + 12, top: cy + 12 }} data-testid="snip-ruler-label">
        {text}
      </div>
    </div>
  );
}
