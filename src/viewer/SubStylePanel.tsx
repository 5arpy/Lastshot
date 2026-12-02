/** The subtitle style panel: presets, font, colour, edge, background, position. A small panel over the picture: drag its title to move it, the arrow collapses it. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import NumberField from "../components/NumberField";
import { CloseX } from "../components/Popup";
import { cn } from "../utils/cn";
import { DEFAULT_SUB_STYLE, SUB_COLORS, SUB_FONTS, SUB_PRESETS, applyPreset, type SubEdge, type SubStyle } from "./subStyle";

export interface SubStylePanelProps {
  style: SubStyle;
  /** What the shown styled track really uses (its Default style): shown in place of the saved style while the file's own look is on. */
  trackLook?: Partial<SubStyle> | null;
  size: number;
  delay: number;
  /** The shown track has its own styling (an .ass file). */
  styledTrack: boolean;
  onStyle: (p: Partial<SubStyle>) => void;
  onSize: (n: number) => void;
  onDelay: (n: number) => void;
  onEdit: () => void;
  onClose: () => void;
}

const EDGES: { id: SubEdge; label: string }[] = [
  { id: "none", label: "None" },
  { id: "outline", label: "Outline" },
  { id: "shadow", label: "Shadow" },
  { id: "glow", label: "Glow" },
];

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2 py-[3px]">
      <span className="w-[54px] shrink-0 text-[11px] text-white/60">{label}</span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">{children}</div>
    </div>
  );
}

function Color({ value, onChange, label }: { value: string; onChange: (c: string) => void; label: string }) {
  return <input type="color" aria-label={label} title={label} value={value} onChange={(e) => onChange(e.target.value)} className="h-6 w-8 cursor-pointer rounded border border-white/20 bg-transparent p-0" />;
}

function Num({ label, value, min, max, step = 1, unit, onChange, def }: { label: string; value: number; min: number; max: number; step?: number; unit?: string; onChange: (n: number) => void; def?: number }) {
  return <NumberField aria-label={label} title={label} value={value} min={min} max={max} step={step} unit={unit} digits={step < 1 ? 1 : 0} defaultValue={def} onChange={onChange} className="h-6 w-14 rounded border border-white/20 bg-white/5 px-1 text-[12px] text-white" />;
}

const LOCKED_WHY = "This file has its own look: these show what it uses. Tick \"Use my style instead\" to change them.";
const POS_KEY = "lastshot.viewer.substyle.panel";

export default function SubStylePanel(p: SubStylePanelProps) {
  const { style: s } = p;
  /** A styled file shown as written: my style does not apply, so the controls are off and show what the file really uses. */
  const locked = p.styledTrack && !s.override;
  const view: SubStyle = locked && p.trackLook ? { ...s, ...p.trackLook } : s;
  const [folded, setFolded] = useState(false);
  const [off, setOff] = useState<{ x: number; y: number }>(() => {
    try {
      const o = JSON.parse(localStorage.getItem(POS_KEY) ?? "null");
      if (o && Number.isFinite(o.x) && Number.isFinite(o.y)) return { x: o.x, y: o.y };
    } catch {
      /* none */
    }
    return { x: 0, y: 0 };
  });
  const ref = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ px: number; py: number; o: { x: number; y: number } } | null>(null);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const t = e.target as HTMLElement | null;
      if (t && ref.current?.contains(t) && (t.tagName === "INPUT" && (t as HTMLInputElement).type === "text")) return;
      p.onClose();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [p.onClose]);
  const saveOff = (o: { x: number; y: number }) => {
    try {
      localStorage.setItem(POS_KEY, JSON.stringify(o));
    } catch {
      /* none */
    }
  };
  const down = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    drag.current = { px: e.clientX, py: e.clientY, o: off };
    const move = (ev: PointerEvent) => {
      const d = drag.current;
      if (d) setOff({ x: d.o.x + ev.clientX - d.px, y: d.o.y + ev.clientY - d.py });
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      const d = drag.current;
      drag.current = null;
      if (d) saveOff({ x: d.o.x + ev.clientX - d.px, y: d.o.y + ev.clientY - d.py });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const btn = (on: boolean) => cn("h-6 rounded px-1.5 text-[11px]", on ? "bg-accent font-semibold text-white" : "bg-white/10 text-white/85 hover:bg-white/20");
  return (
    <div
      ref={ref}
      className="pointer-events-auto absolute right-3 top-12 z-30 w-[290px] max-w-[calc(100%-24px)] rounded-lg border border-line-3 bg-black/85 text-[12px] text-white shadow-xl backdrop-blur"
      style={{ transform: `translate(${off.x}px, ${off.y}px)` }}
      role="dialog"
      aria-label="Subtitle style"
      data-testid="viewer-substyle-panel"
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
    >
      <div className="flex cursor-move select-none items-center gap-1 border-b border-white/10 px-2 py-1.5" onPointerDown={down} onDoubleClick={() => { setOff({ x: 0, y: 0 }); saveOff({ x: 0, y: 0 }); }} title="Drag to move this panel (double-click: back to its place)">
        <button type="button" className="grid h-5 w-5 place-items-center rounded text-white/70 hover:bg-white/15" aria-label={folded ? "Show the style controls" : "Hide the style controls"} aria-expanded={!folded} onClick={() => setFolded((f) => !f)}>
          {folded ? "▸" : "▾"}
        </button>
        <span className="flex-1 text-[12px] font-semibold">Subtitle style</span>
        <CloseX onClick={p.onClose} testid="viewer-substyle-close" />
      </div>
      {!folded && (
        <div className="max-h-[min(70vh,520px)] overflow-y-auto px-2.5 py-2" data-testid="viewer-substyle-body">
          <div className={cn("mb-1.5 flex flex-wrap gap-1", locked && "opacity-60")} {...(locked ? { inert: true } : {})}>
            {SUB_PRESETS.map((pr) => (
              <button
                key={pr.id}
                type="button"
                className={btn(false)}
                onClick={() => {
                  p.onStyle(applyPreset(s, pr));
                  if (pr.size) p.onSize(pr.size);
                }}
              >
                {pr.label}
              </button>
            ))}
          </div>
          {p.styledTrack && (
            <label className="mb-1.5 flex cursor-pointer items-start gap-2 rounded bg-white/5 px-2 py-1.5 text-[11px] leading-snug">
              <input type="checkbox" className="mt-0.5" checked={s.override} onChange={(e) => p.onStyle({ override: e.target.checked })} data-testid="viewer-substyle-override" />
              <span>
                <b className="font-semibold">Use my style instead</b>
                <br />
                <span className="text-white/60">{s.override ? "This file's own fonts, colours and positions are ignored." : "This file has its own look and position; it is shown as written."}</span>
              </span>
            </label>
          )}
          <div className={cn(locked && "opacity-60")} title={locked ? LOCKED_WHY : undefined} {...(locked ? { inert: true } : {})} data-testid="viewer-substyle-controls" data-locked={locked ? "1" : undefined}>
            <Row label="Font">
              <input
                list="lastshot-sub-fonts"
                value={view.font}
                placeholder="App font"
                aria-label="Font"
                onChange={(e) => p.onStyle({ font: e.target.value })}
                className="h-6 w-full min-w-0 rounded border border-white/20 bg-white/5 px-1.5 text-[12px] text-white placeholder:text-white/40"
              />
              <datalist id="lastshot-sub-fonts">
                {SUB_FONTS.map((f) => (
                  <option key={f} value={f} />
                ))}
              </datalist>
            </Row>
            <Row label="Size">
              <Num label="Text size (%)" value={p.size} min={30} max={400} step={5} unit="%" def={100} onChange={p.onSize} />
              <span className="text-[11px] text-white/50">%</span>
              <button type="button" className={btn(view.bold)} aria-pressed={view.bold} onClick={() => p.onStyle({ bold: !view.bold })}>
                <b>B</b>
              </button>
              <button type="button" className={btn(view.italic)} aria-pressed={view.italic} onClick={() => p.onStyle({ italic: !view.italic })}>
                <i>I</i>
              </button>
            </Row>
            <Row label="Colour">
              {SUB_COLORS.map((c) => (
                <button key={c.id} type="button" title={c.label} aria-label={c.label} onClick={() => p.onStyle({ color: c.css })} className={cn("h-5 w-5 rounded-full border", view.color === c.css ? "border-white ring-2 ring-accent" : "border-white/30")} style={{ background: c.css }} />
              ))}
              <Color label="Any text colour" value={view.color} onChange={(c) => p.onStyle({ color: c })} />
            </Row>
            <Row label="Edge">
              {EDGES.map((e) => (
                <button key={e.id} type="button" className={btn(view.edge === e.id)} aria-pressed={view.edge === e.id} onClick={() => p.onStyle({ edge: e.id })}>
                  {e.label}
                </button>
              ))}
            </Row>
            {view.edge !== "none" && (
              <Row label="Width">
                <Num label="Edge width" value={view.edgeW} min={0} max={12} step={0.5} def={DEFAULT_SUB_STYLE.edgeW} onChange={(n) => p.onStyle({ edgeW: n })} />
                <span className="text-[11px] text-white/50">px</span>
                <Color label="Edge colour" value={view.edgeColor} onChange={(c) => p.onStyle({ edgeColor: c })} />
              </Row>
            )}
            <Row label="Background">
              <button type="button" className={btn(view.bg)} aria-pressed={view.bg} onClick={() => p.onStyle({ bg: !view.bg })}>
                {view.bg ? "Box on" : "Box off"}
              </button>
              {view.bg && <Color label="Box colour" value={view.bgColor} onChange={(c) => p.onStyle({ bgColor: c })} />}
            </Row>
            {view.bg && (
              <>
                <Row label="Opacity">
                  <Num label="Box opacity (%)" value={view.bgOpacity} min={0} max={100} step={5} def={DEFAULT_SUB_STYLE.bgOpacity} onChange={(n) => p.onStyle({ bgOpacity: n })} />
                  <span className="text-[11px] text-white/50">%</span>
                </Row>
                <Row label="Padding">
                  <Num label="Box padding" value={view.bgPad} min={0} max={40} step={1} def={DEFAULT_SUB_STYLE.bgPad} onChange={(n) => p.onStyle({ bgPad: n })} />
                  <span className="text-[11px] text-white/50">Round</span>
                  <Num label="Box rounding" value={view.bgRadius} min={0} max={40} step={1} def={DEFAULT_SUB_STYLE.bgRadius} onChange={(n) => p.onStyle({ bgRadius: n })} />
                </Row>
              </>
            )}
          </div>
          <Row label="Place">
            <button type="button" className={btn(false)} onClick={p.onEdit} disabled={p.styledTrack && !s.override} data-testid="viewer-substyle-move" title={p.styledTrack && !s.override ? "This file places its own lines: tick \"Use my style instead\" to move them" : "Drag the text on the picture, drag its edges to resize; Alt+drag moves it any time"}>
              Move and resize
            </button>
            <button type="button" className={btn(false)} onClick={() => p.onStyle({ box: null })} disabled={!s.box}>
              Reset place
            </button>
          </Row>
          <Row label="Delay">
            <Num label="Subtitle delay (s)" value={p.delay} min={-600} max={600} step={0.1} def={0} onChange={p.onDelay} />
            <span className="text-[11px] text-white/50">s (+ later)</span>
          </Row>
          <div className="mt-1.5 flex justify-end">
            <button type="button" disabled={locked} className={btn(false)} onClick={() => { p.onStyle({ ...DEFAULT_SUB_STYLE, box: s.box, override: s.override }); p.onSize(100); }}>
              Reset style
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
