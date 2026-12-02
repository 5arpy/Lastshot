/**
 * The subtitles over the picture. Styled files (.ass, or MKV ASS tracks) are
 * drawn the way the file says (position, alignment, margins, colours, outline,
 * animation) at the picture's size; plain lines (.srt / .vtt, or "use my style")
 * sit in a text box the user can move and resize, with their own font, colour,
 * background and edge. Loaded on demand: files without subtitles never pay for it.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { cn } from "../utils/cn";
import { DEFAULT_BOX, edgeCss, hexA, type SubBox, type SubStyle } from "./subStyle";
import { cellOf, css, edgeShadow, parseAssHeader, resolveEvent, type AssItem, type AssRun } from "./assRender";
import type { Cue } from "./subs";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where the picture really is in the pane (zoom, pan and turn included): subtitles are typeset onto it and move with it. */
export interface SubGeo {
  rect: Rect;
  /** Degrees clockwise. */
  rot: number;
}
export interface SubGeoSource {
  get: () => SubGeo | null;
  subscribe: (cb: () => void) => () => void;
}

export interface SubOverlayProps {
  /** The picture inside the pane when it is fitted (used until the viewer reports its view). */
  rect: Rect;
  geo?: SubGeoSource;
  lines: Cue[];
  /** The ASS script header of the shown track; absent for plain tracks. */
  header?: string;
  style: SubStyle;
  /** Text size, percent (the size keys). */
  size: number;
  time: number;
  delay: number;
  /** The default place keeps this many px clear of the pane bottom (floating bars). */
  clearBottom: number;
  paneH: number;
  editing: boolean;
  onBox: (b: SubBox | null) => void;
  onExit: () => void;
}

export default function SubOverlay(p0: SubOverlayProps) {
  const [, tick] = useState(0);
  useEffect(() => p0.geo?.subscribe(() => tick((n) => n + 1)), [p0.geo]);
  const g = p0.geo?.get();
  const p: SubOverlayProps = g ? { ...p0, rect: g.rect } : p0;
  const rot = g?.rot ?? 0;
  const doc = useMemo(() => (p.header ? parseAssHeader(p.header) : null), [p.header]);
  const styled = !!doc && !p.style.override && p.lines.some((c) => c.ass);
  if (p.rect.w < 8 || p.rect.h < 8) return null;
  return (
    <div className="pointer-events-none absolute inset-0 z-10 overflow-hidden" data-testid="viewer-subtitle-clip">
      <div className="pointer-events-none absolute" style={{ left: p.rect.x, top: p.rect.y, width: p.rect.w, height: p.rect.h, ...(rot ? { transform: `rotate(${rot}deg)` } : {}) }} data-testid="viewer-subtitle-layer">
        {styled && doc ? <AssLayer doc={doc} lines={p.lines} time={p.time} delay={p.delay} rect={p.rect} /> : <PlainBox {...p} />}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------- styled

function AssLayer({ doc, lines, time, delay, rect }: { doc: ReturnType<typeof parseAssHeader>; lines: Cue[]; time: number; delay: number; rect: Rect }) {
  const s = rect.h / doc.resY;
  const sx = rect.w / doc.resX;
  const items = lines
    .map((c, i) => (c.ass ? resolveEvent(doc, c.ass, time - delay - c.start, c.end - c.start, `${c.start}-${i}`, i) : null))
    .filter((x): x is AssItem => !!x)
    .sort((a, b) => a.layer - b.layer || a.order - b.order);
  const flow = new Map<number, AssItem[]>();
  for (const it of items) if (!it.pos) flow.set(it.an, [...(flow.get(it.an) ?? []), it]);
  return (
    <div className="absolute inset-0 overflow-hidden" data-testid="viewer-subtitle-ass">
      {[...flow.entries()].map(([an, list]) => {
        const row = an <= 3 ? "bottom" : an <= 6 ? "mid" : "top";
        const col = ((an - 1) % 3) + 1;
        const first = list[0];
        const st: CSSProperties = {
          position: "absolute",
          left: 0,
          right: 0,
          display: "flex",
          flexDirection: row === "bottom" ? "column-reverse" : "column",
          alignItems: col === 1 ? "flex-start" : col === 2 ? "center" : "flex-end",
          justifyContent: row === "mid" ? "center" : "flex-start",
          zIndex: list[0].layer,
          ...(row === "bottom" ? { bottom: first.mV * s } : row === "top" ? { top: first.mV * s } : { top: 0, bottom: 0 }),
        };
        return (
          <div key={an} style={st}>
            {list.map((it) => (
              <ItemView key={it.key} it={it} s={s} sx={sx} resX={doc.resX} />
            ))}
          </div>
        );
      })}
      {items
        .filter((it) => it.pos)
        .map((it) => {
          const wrap = it.clip ? clipOf(it, sx, s, rect) : undefined;
          return (
            <div key={it.key} className="absolute inset-0" style={{ zIndex: it.layer, ...(wrap ? { clipPath: wrap } : {}) }}>
              <ItemView it={it} s={s} sx={sx} resX={doc.resX} />
            </div>
          );
        })}
    </div>
  );
}

function clipOf(it: AssItem, sx: number, s: number, rect: Rect): string {
  const c = it.clip!;
  const [x1, y1, x2, y2] = [c.x1 * sx, c.y1 * s, c.x2 * sx, c.y2 * s];
  if (!c.inverse) return `inset(${y1}px ${rect.w - x2}px ${rect.h - y2}px ${x1}px)`;
  return `path(evenodd, "M0 0H${rect.w}V${rect.h}H0Z M${x1} ${y1}H${x2}V${y2}H${x1}Z")`;
}

function runStyle(r: AssRun, s: number, bs: number): CSSProperties {
  const cell = cellOf(r.fn, r.b);
  const px = (r.fs * s) / cell;
  const scaled = Math.abs(r.scx - 100) > 0.5 || Math.abs(r.scy - 100) > 0.5;
  const deco = [r.u ? "underline" : "", r.s ? "line-through" : ""].filter(Boolean).join(" ");
  const st: CSSProperties = {
    fontFamily: `"${r.fn.replace(/"/g, "")}", "Segoe UI", sans-serif`,
    fontSize: px,
    lineHeight: `${r.fs * s}px`,
    fontWeight: r.b ? 700 : 400,
    fontStyle: r.i ? "italic" : "normal",
    textDecoration: deco || "none",
    color: css(r.fill),
    letterSpacing: r.sp ? r.sp * s : undefined,
    whiteSpace: "pre-wrap",
    ...(scaled ? { display: "inline-block", transform: `scale(${r.scx / 100},${r.scy / 100})`, transformOrigin: "center bottom" } : {}),
  };
  if (bs === 3) {
    st.background = css(r.outline);
    st.padding = `0 ${r.bord * s}px`;
    st.boxDecorationBreak = "clone";
    (st as Record<string, unknown>).WebkitBoxDecorationBreak = "clone";
    if (r.shad > 0) st.boxShadow = `${r.shad * s}px ${r.shad * s}px 0 ${css(r.back)}`;
  } else st.textShadow = edgeShadow(r.outline, r.bord * s, r.back, r.shad * s, r.fill.a < 1 ? r.fill.a : 1);
  return st;
}

/** One run of text; a \kf syllable gets a left-to-right sweep of its highlight colour. */
function RunView({ r, s, bs }: { r: AssRun; s: number; bs: number }) {
  if (r.sweep === undefined || !r.sweepFill) return <span style={runStyle(r, s, bs)}>{r.text}</span>;
  const over: CSSProperties = { ...runStyle({ ...r, fill: r.sweepFill, bord: 0, shad: 0 }, s, 1), position: "absolute", left: 0, top: 0, textShadow: "none", clipPath: `inset(0 ${((1 - r.sweep) * 100).toFixed(1)}% 0 0)`, background: undefined, boxShadow: undefined };
  return (
    <span style={{ position: "relative" }}>
      <span style={runStyle(r, s, bs)}>{r.text}</span>
      <span aria-hidden="true" style={over}>
        {r.text}
      </span>
    </span>
  );
}

function ItemView({ it, s, sx, resX }: { it: AssItem; s: number; sx: number; resX: number }) {
  const col = ((it.an - 1) % 3) + 1;
  const row = it.an <= 3 ? 2 : it.an <= 6 ? 1 : 0;
  const textAlign = col === 1 ? "left" : col === 2 ? "center" : "right";
  const blur = Math.max(0, ...it.runs.map((r) => r.blur));
  const common: CSSProperties = {
    textAlign,
    width: "max-content",
    maxWidth: it.pos ? (resX - it.mL - it.mR) * sx : `calc(100% - ${(it.mL + it.mR) * sx}px)`,
    marginLeft: it.pos ? undefined : it.mL * sx,
    marginRight: it.pos ? undefined : it.mR * sx,
    opacity: it.opacity,
    filter: blur > 0 ? `blur(${(blur * s * 0.6).toFixed(2)}px)` : undefined,
    whiteSpace: it.wrap === 2 ? "pre" : "pre-wrap",
    textWrap: it.wrap === 2 || it.wrap === 1 ? undefined : "balance",
    wordBreak: "normal",
    overflowWrap: "break-word",
    pointerEvents: "none",
  } as CSSProperties;
  if (it.pos) {
    const ax = col === 1 ? 0 : col === 2 ? 50 : 100;
    const ay = row === 0 ? 0 : row === 1 ? 50 : 100;
    return (
      <div
        style={{
          ...common,
          position: "absolute",
          left: it.pos[0] * sx,
          top: it.pos[1] * s,
          transform: `translate(-${ax}%, -${ay}%)${it.rot ? ` rotate(${-it.rot}deg)` : ""}`,
          transformOrigin: `${ax}% ${ay}%`,
          transition: "left 120ms linear, top 120ms linear, opacity 120ms linear",
        }}
        data-testid="viewer-subtitle-ass-line"
      >
        {it.runs.map((r, i) => (
          <RunView key={i} r={r} s={s} bs={it.bs} />
        ))}
      </div>
    );
  }
  return (
    <div style={{ ...common, ...(it.rot ? { transform: `rotate(${-it.rot}deg)` } : {}) }} data-testid="viewer-subtitle-ass-line">
      {it.runs.map((r, i) => (
        <RunView key={i} r={r} s={s} bs={it.bs} />
      ))}
    </div>
  );
}

// -------------------------------------------------------------------- plain

const SAMPLE: Cue = { start: 0, end: 1, text: "Subtitles show here.\nDrag to move, drag the edges to resize.", italic: false };

function PlainBox(p: SubOverlayProps) {
  const { rect, style, editing } = p;
  const [draft, setDraftState] = useState<SubBox | null>(null);
  const draftRef = useRef<SubBox | null>(null);
  const setDraft = (b: SubBox | null) => {
    draftRef.current = b;
    setDraftState(b);
  };
  const box = draft ?? style.box ?? DEFAULT_BOX;
  const boxRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ kind: "move" | "l" | "r"; px: number; py: number; b: SubBox } | null>(null);
  const live = useRef({ rect, onBox: p.onBox, editing, style });
  live.current = { rect, onBox: p.onBox, editing, style };

  const clampBox = (b: SubBox): SubBox => ({ x: Math.max(0, Math.min(1, b.x)), y: Math.max(0.06, Math.min(1.15, b.y)), w: Math.max(0.12, Math.min(1, b.w)) });
  const begin = (kind: "move" | "l" | "r", e: { clientX: number; clientY: number }) => {
    dragRef.current = { kind, px: e.clientX, py: e.clientY, b: live.current.style.box ?? DEFAULT_BOX };
    const move = (ev: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const r = live.current.rect;
      const dx = (ev.clientX - d.px) / r.w;
      const dy = (ev.clientY - d.py) / r.h;
      if (d.kind === "move") setDraft(clampBox({ ...d.b, x: d.b.x + dx, y: d.b.y + dy }));
      else {
        const left = d.b.x - d.b.w / 2;
        const right = d.b.x + d.b.w / 2;
        const nl = d.kind === "l" ? Math.min(left + dx, right - 0.12) : left;
        const nr = d.kind === "r" ? Math.max(right + dx, left + 0.12) : right;
        setDraft(clampBox({ ...d.b, x: (nl + nr) / 2, w: nr - nl }));
      }
    };
    const up = () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      const was = dragRef.current;
      dragRef.current = null;
      const d = draftRef.current;
      if (d && was) live.current.onBox(d);
      setDraft(null);
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
  };

  // Alt + drag on the text moves it without the edit mode; Esc / Enter end the edit mode.
  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (!e.altKey || e.button !== 0 || live.current.editing) return;
      const el = boxRef.current;
      if (!el) return;
      const b = el.getBoundingClientRect();
      if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) return;
      e.preventDefault();
      e.stopPropagation();
      begin("move", e);
    };
    window.addEventListener("pointerdown", down, true);
    return () => window.removeEventListener("pointerdown", down, true);
  }, []);
  useEffect(() => {
    if (!editing) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        p.onExit();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [editing, p.onExit]);

  const tops = !style.box && !editing;
  const lines = p.lines.length ? p.lines : editing ? [SAMPLE] : [];
  if (!lines.length) return null;
  const k = rect.h / 1080;
  const fontPx = Math.max(12, Math.min(120, rect.h * 0.05)) * (p.size / 100);
  const groups: { row: "bottom" | "mid" | "top"; cues: Cue[] }[] = [];
  const rowOf = (c: Cue) => (!tops || !c.an ? "bottom" : c.an >= 7 ? "top" : c.an >= 4 ? "mid" : "bottom");
  for (const c of lines) {
    const row = rowOf(c);
    const g = groups.find((x) => x.row === row);
    if (g) g.cues.push(c);
    else groups.push({ row, cues: [c] });
  }
  const clearance = !style.box && !draft ? Math.max(0, p.clearBottom - (p.paneH - (rect.y + rect.h))) : 0;
  return (
    <>
      {groups.map((g) => {
        const left = (box.x - box.w / 2) * 100;
        const pos: CSSProperties =
          g.row === "bottom"
            ? { bottom: Math.max((1 - box.y) * rect.h, clearance) }
            : g.row === "top"
              ? { top: (1 - box.y) * rect.h }
              : { top: "50%", transform: "translateY(-50%)" };
        const inner = (
          <>
            {g.cues.map((c, i) => (
              <div key={i}>
                <span
                  style={{
                    color: style.color,
                    textShadow: edgeCss(style, rect.h),
                    fontFamily: style.font ? `"${style.font.replace(/"/g, "")}", "Segoe UI", sans-serif` : undefined,
                    fontWeight: style.bold ? 600 : 400,
                    fontStyle: style.italic || c.italic ? "italic" : "normal",
                    whiteSpace: "pre-wrap",
                    ...(style.bg
                      ? { background: hexA(style.bgColor, style.bgOpacity), padding: `${(style.bgPad * k * 0.45).toFixed(1)}px ${(style.bgPad * k).toFixed(1)}px`, borderRadius: style.bgRadius * k, boxDecorationBreak: "clone" as const, WebkitBoxDecorationBreak: "clone" as const }
                      : {}),
                  }}
                >
                  {c.text}
                </span>
              </div>
            ))}
          </>
        );
        return (
          <div
            key={g.row}
            ref={g.row === "bottom" ? boxRef : undefined}
            className={cn("absolute text-center", editing ? "pointer-events-auto cursor-move rounded outline-dashed outline-2 outline-offset-4 outline-accent" : "")}
            style={{ left: `${left}%`, width: `${box.w * 100}%`, fontSize: fontPx, lineHeight: 1.3, textWrap: "balance", overflowWrap: "break-word", ...pos }}
            onPointerDown={editing ? (e) => { e.preventDefault(); e.stopPropagation(); begin("move", e); } : undefined}
            onDoubleClick={editing ? (e) => { e.stopPropagation(); setDraft(null); p.onBox(null); } : undefined}
            onClick={editing ? (e) => e.stopPropagation() : undefined}
            data-testid="viewer-subtitle"
          >
            {inner}
            {editing && g.row === "bottom" && (
              <>
                {(["l", "r"] as const).map((side) => (
                  <div
                    key={side}
                    className="absolute top-0 h-full w-3 cursor-ew-resize"
                    style={{ [side === "l" ? "left" : "right"]: -14 } as CSSProperties}
                    onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); begin(side, e); }}
                    data-testid={`viewer-subtitle-edge-${side}`}
                  >
                    <div className="mx-auto h-full w-1 rounded bg-accent" />
                  </div>
                ))}
                <div
                  className="pointer-events-auto absolute -top-9 left-1/2 flex -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-md bg-black/85 px-2 py-1 text-[11px] font-normal text-white shadow"
                  style={{ fontFamily: "system-ui, sans-serif", fontSize: 11, lineHeight: 1.2, textShadow: "none" }}
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  Drag to move, edges to resize, double-click to reset
                  <button type="button" className="rounded bg-accent px-1.5 py-0.5 font-semibold" onClick={p.onExit} data-testid="viewer-subtitle-done">
                    Done
                  </button>
                </div>
              </>
            )}
          </div>
        );
      })}
    </>
  );
}
