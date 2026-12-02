import { useState } from "react";
import { cn } from "../utils/cn";
import { EMOJIS, FONTS, IS_LINE, PALETTE, type Shape, type Style, type StepFmt, type Tool, stepLabel } from "./shapes";
import { Slider } from "../components/ValueControl";

/**
 * Style and arrange controls for annotation objects: colour, fill, width,
 * opacity, text settings, and flip / turn / order / duplicate / lock /
 * delete. With nothing selected they set the style new objects get.
 * Shared by the video editor's inspector and the screenshot window.
 */

/** The drawing tools (their keys come from each window's shortcut registry). */
export const TOOLS: { id: Tool; label: string; icon: string }[] = [
  { id: "select", label: "Select and move", icon: "M3 2l9 5-4 1.5L6.5 13z" },
  { id: "text", label: "Text", icon: "M3 3h10M8 3v10M6 13h4" },
  { id: "rect", label: "Rectangle", icon: "M2.5 4h11v8h-11z" },
  { id: "ellipse", label: "Ellipse", icon: "M8 3.5c3.3 0 6 2 6 4.5s-2.7 4.5-6 4.5S2 10.5 2 8s2.7-4.5 6-4.5z" },
  { id: "diamond", label: "Diamond", icon: "M8 2l6 6-6 6-6-6z" },
  { id: "arrow", label: "Arrow", icon: "M3 13L13 3M7 3h6v6" },
  { id: "line", label: "Line", icon: "M3 13L13 3" },
  { id: "pen", label: "Pen", icon: "M3 13c2-1 3-5 5-6s3 2 5 0" },
  { id: "highlight", label: "Highlighter", icon: "M3 11l6-6 3 3-6 6H3zM9 5l2-2 3 3-2 2" },
  { id: "callout", label: "Speech bubble (callout with a tail)", icon: "M2.5 3h11v7h-6l-3 3v-3h-2z" },
  { id: "emoji", label: "Emoji sticker", icon: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM5.8 6.5v1M10.2 6.5v1M5.5 9.8c1.5 1.6 3.5 1.6 5 0" },
  { id: "step", label: "Number step", icon: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM7 6l1.5-1v6" },
  { id: "pixelate", label: "Pixelate (hide names, chat)", icon: "M3 3h3v3H3zM8 3h3v3H8zM5.5 7.5h3v3h-3zM3 10h3v3H3zM10 10h3v3h-3z" },
  { id: "blur", label: "Blur", icon: "M8 2c2.5 3 4 5 4 7a4 4 0 0 1-8 0c0-2 1.5-4 4-7z" },
  { id: "redact", label: "Black box (redact)", icon: "M2.5 5h11v6h-11z" },
  { id: "spotlight", label: "Spotlight (dim the rest)", icon: "M1.5 2.5h13v11h-13zM5 6h6v4H5z" },
  { id: "magnifier", label: "Magnifier (enlarge a part)", icon: "M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM10.3 10.3L14 14M5.5 7h3M7 5.5v3" },
  { id: "eraser", label: "Eraser: drag over objects", icon: "M6 13.5h8M2.5 9.5l6-6 5 5-4 4H6.5z" },
  { id: "eyedropper", label: "Colour picker: click the picture", icon: "M10 2.5l3.5 3.5M11.5 4.5L5 11l-2.5.5.5-2.5L9.5 2.5" },
];

/** Tools that draw nothing themselves (they act on what is there). */
export const ACTION_TOOLS: ReadonlySet<Tool> = new Set(["select", "eraser", "eyedropper"]);

const WIDTHS = [2, 4, 6, 10, 16];
const SIZES = [24, 36, 48, 64, 96, 140];

export interface ArrangeActions {
  flip: (axis: "x" | "y") => void;
  rotate: (deg: number) => void;
  duplicate: () => void;
  remove: () => void;
  order: (dir: number) => void;
  lock: () => void;
  align?: (how: "left" | "centre" | "right" | "top" | "middle" | "bottom") => void;
  /** Equal gaps between 3+ objects. */
  distribute?: (axis: "x" | "y") => void;
  group?: () => void;
  ungroup?: () => void;
}

function Chip({ on, onClick, title, children }: { on?: boolean; onClick: () => void; title: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={cn(
        "grid h-7 min-w-7 place-items-center rounded-md border px-1.5 text-[11px]",
        on ? "border-accent bg-accent/15 text-accent-fg" : "border-line bg-surface-2 text-ink-2 hover:text-ink",
      )}
    >
      {children}
    </button>
  );
}

const svg = (d: string) => (
  <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d={d} />
  </svg>
);

export default function StyleControls({
  selected,
  style,
  onStyle,
  onPatch,
  arrange,
  tool,
  keyFor,
}: {
  selected: Shape[];
  style: Style;
  onStyle: (p: Partial<Style>) => void;
  /** Changes every selected object; `commit` false while a slider moves. */
  onPatch: (p: (s: Shape) => Partial<Shape>, commit: boolean, label: string) => void;
  arrange: ArrangeActions;
  tool: Tool;
  /** The key in effect for an action label ("Flip horizontally"), from the window's shortcut registry. */
  keyFor?: (label: string) => string;
}) {
  const first = selected[0];
  /** "Flip horizontally (Shift+H)", with the user's keys. */
  const t = (label: string, text?: string) => {
    const k = keyFor?.(label) ?? "";
    return `${text ?? label}${k ? ` (${k})` : ""}`;
  };
  const isTextKind = (s: Shape) => s.kind === "text" || s.kind === "callout";
  const hasText = first ? selected.some(isTextKind) : tool === "text" || tool === "callout";
  const hasFont = first ? selected.some((s) => isTextKind(s) && s.font !== "emoji") : tool === "text" || tool === "callout";
  const hasEmoji = first ? selected.some((s) => s.kind === "text" && s.font === "emoji") : tool === "emoji";
  const hasStep = first ? selected.some((s) => s.kind === "step") : tool === "step";
  const hasArrow = first ? selected.some((s) => s.kind === "arrow") : tool === "arrow";
  const hasStroke = first ? selected.some((s) => !["text", "image", "blur", "pixelate", "redact", "step"].includes(s.kind)) : !["text", "select", "blur", "pixelate", "redact", "step", "emoji", "eraser", "eyedropper"].includes(tool);
  const hasFill = first ? selected.some((s) => s.kind === "rect" || s.kind === "ellipse" || s.kind === "diamond" || s.kind === "text" || s.kind === "callout") : ["rect", "ellipse", "diamond", "text", "callout"].includes(tool);
  /** Kinds that can be drawn by hand (sketchy). */
  const SKETCHY = ["rect", "ellipse", "diamond", "line", "arrow"];
  const hasSketch = first ? selected.some((s) => SKETCHY.includes(s.kind)) : SKETCHY.includes(tool);
  const hasLine = first ? selected.some((s) => IS_LINE(s.kind)) : tool === "line" || tool === "arrow";
  const hasCorner = first ? selected.some((s) => s.kind === "rect" || s.kind === "spotlight") : tool === "rect" || tool === "spotlight";
  const lens = first?.kind === "magnifier" ? first : null;
  const sketch = !!(first ? first.sketch : style.sketch);
  const dot = !!(first ? first.dot : style.dot);
  const dash = !dot && !!(first ? first.dash : style.dash);
  const lineKind = first && IS_LINE(first.kind) ? (first.elbow ? "elbow" : first.curve ? "curved" : "straight") : style.line;
  const radius = first ? first.radius ?? 0 : style.radius;
  const censor = first ? selected.some((s) => s.kind === "blur" || s.kind === "pixelate") : tool === "blur" || tool === "pixelate";
  const color = first?.color ?? style.color;
  const fill = first ? first.fill ?? null : style.fill;
  const width = first?.width ?? style.width;
  const opacity = first?.opacity ?? style.opacity;
  const size = first?.size ?? style.size;
  const [custom, setCustom] = useState(false);

  /** Sets a value on the selection, and as the default for new objects. */
  const set = (p: Partial<Style> & Partial<Shape>, label: string, commit = true) => {
    const styleKeys = ["color", "fill", "width", "opacity", "size", "bold", "italic", "align", "outline", "shadow", "dash", "font", "stepFmt", "head", "double", "emoji", "dot", "sketch", "hatch", "radius"] as const;
    const sp: Partial<Style> = {};
    for (const k of styleKeys) if (k in p) (sp as Record<string, unknown>)[k] = (p as Record<string, unknown>)[k];
    if (Object.keys(sp).length) onStyle(sp);
    if (selected.length) onPatch(() => p as Partial<Shape>, commit, label);
  };

  return (
    <div className="space-y-2.5 text-[11px] text-ink-3">
      {!censor && !(hasEmoji && !hasText) && (
        <div>
          <div className="mb-1">Colour</div>
          <div className="flex flex-wrap items-center gap-1">
            {PALETTE.map((c) => (
              <button
                key={c}
                type="button"
                title={c}
                onClick={() => set({ color: c }, "Colour")}
                className={cn("h-6 w-6 rounded-full border-2", color.toLowerCase() === c ? "border-accent" : "border-line")}
                style={{ background: c }}
              />
            ))}
            <label className="relative h-6 w-6 cursor-pointer overflow-hidden rounded-full border-2 border-dashed border-line" title="Any colour">
              <input type="color" aria-label="Any colour" value={/^#[0-9a-f]{6}$/i.test(color) ? color : "#ffffff"} onChange={(e) => set({ color: e.target.value }, "Colour", false)} onBlur={(e) => set({ color: e.target.value }, "Colour")} className="absolute inset-0 h-full w-full cursor-pointer opacity-0" />
              <span className="pointer-events-none grid h-full place-items-center text-[11px] text-ink-3">+</span>
            </label>
            {"EyeDropper" in window && (
              <button
                type="button"
                title="Pick a colour from the screen"
                onClick={() => {
                  const ED = (window as unknown as { EyeDropper: new () => { open: () => Promise<{ sRGBHex: string }> } }).EyeDropper;
                  void new ED()
                    .open()
                    .then((r) => set({ color: r.sRGBHex }, "Colour"))
                    .catch(() => undefined);
                }}
                className="grid h-6 w-6 place-items-center rounded-full border-2 border-line text-ink-3 hover:text-ink"
              >
                <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M10 2.5l3.5 3.5M11.5 4.5L5 11l-2.5.5.5-2.5L9.5 2.5" />
                </svg>
              </button>
            )}
            <HexField value={color} onCommit={(c) => set({ color: c }, "Colour")} />
          </div>
        </div>
      )}
      {hasFill && (
        <div className="flex items-center gap-1.5">
          <span className="w-14">{hasText && !hasStroke ? "Label" : "Fill"}</span>
          <Chip on={!fill} onClick={() => set({ fill: null }, "Fill")} title="No fill">
            None
          </Chip>
          {["#000000b0", "#ffffff", "#ff4d4f", "#ffc53d", "#4096ff"].map((c) => (
            <button key={c} type="button" title={c} onClick={() => set({ fill: c }, "Fill")} className={cn("h-6 w-6 rounded border-2", fill === c ? "border-accent" : "border-line")} style={{ background: c }} />
          ))}
        </div>
      )}
      {hasStroke && (
        <div className="flex items-center gap-1.5">
          <span className="w-14">Width</span>
          {WIDTHS.map((w) => (
            <Chip key={w} on={Math.round(width) === w} onClick={() => set({ width: w }, "Width")} title={`${w} px`}>
              <span className="rounded-full bg-current" style={{ width: Math.min(14, w + 2), height: Math.min(14, w + 2) }} />
            </Chip>
          ))}
        </div>
      )}
      {hasStroke && (
        <div className="flex flex-wrap items-center gap-1">
          <span className="w-14">Line</span>
          <Chip on={!dash && !dot} onClick={() => set({ dash: false, dot: false }, "Line style")} title="Solid line">
            {svg("M2 8h12")}
          </Chip>
          <Chip on={dash} onClick={() => set({ dash: true, dot: false }, "Line style")} title="Dashed line">
            {svg("M2 8h3M7 8h3M12 8h2")}
          </Chip>
          <Chip on={dot} onClick={() => set({ dot: true, dash: false }, "Line style")} title="Dotted line">
            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-current">
              <circle cx="3" cy="8" r="1.2" />
              <circle cx="8" cy="8" r="1.2" />
              <circle cx="13" cy="8" r="1.2" />
            </svg>
          </Chip>
          {hasSketch && (
            <>
              <Chip on={!sketch} onClick={() => set({ sketch: false }, "Clean look")} title="Clean lines">
                {svg("M2.5 4h11v8h-11z")}
              </Chip>
              <Chip on={sketch} onClick={() => set({ sketch: true }, "Hand-drawn look")} title="Hand-drawn look (like Excalidraw)">
                {svg("M2.5 4.3c3.5-.5 7.5.3 11-.2M13.4 4c.2 2.7-.1 5.3.2 8M13.5 11.8c-3.6.4-7.4-.3-11 .2M2.6 12c-.3-2.6.2-5.3-.1-7.9")}
              </Chip>
              {sketch && hasFill && (
                <Chip on={(first ? first.hatch : style.hatch) !== false} onClick={() => set({ hatch: !((first ? first.hatch : style.hatch) !== false) }, "Hatched fill")} title="Hatched fill (else solid)">
                  {svg("M3 13L13 3M3 8l5-5M8 13l5-5")}
                </Chip>
              )}
            </>
          )}
        </div>
      )}
      {hasCorner && (
        <div className="flex items-center gap-1.5">
          <span className="w-14">Corners</span>
          {[0, 8, 24].map((r) => (
            <Chip key={r} on={Math.round(radius) === r} onClick={() => set({ radius: r }, "Corners")} title={r ? `Rounded ${r} px` : "Square corners"}>
              {svg(r === 0 ? "M3 13V3h10" : r === 8 ? "M3 13V7a4 4 0 0 1 4-4h6" : "M3 13a10 10 0 0 1 10-10")}
            </Chip>
          ))}
        </div>
      )}
      {hasLine && (
        <div className="flex items-center gap-1.5">
          <span className="w-14">Path</span>
          {(
            [
              ["straight", "Straight", "M3 13L13 3"],
              ["curved", "Curved (drag the middle dot to bend)", "M3 13C4 6 9 3 13 3"],
              ["elbow", "Elbow (right angles)", "M3 13V8h10V3"],
            ] as const
          ).map(([k, t, d]) => (
            <Chip
              key={k}
              on={lineKind === k}
              onClick={() => {
                onStyle({ line: k });
                if (selected.length)
                  onPatch(
                    (x) => {
                      if (!IS_LINE(x.kind) || !x.pts) return {};
                      const len = Math.hypot(x.pts[1][0] - x.pts[0][0], x.pts[1][1] - x.pts[0][1]);
                      return k === "elbow" ? { elbow: true, curve: undefined } : k === "curved" ? { elbow: undefined, curve: x.curve || Math.round(len * 0.25) || 20 } : { elbow: undefined, curve: undefined };
                    },
                    true,
                    "Line path",
                  );
              }}
              title={t}
            >
              {svg(d)}
            </Chip>
          ))}
        </div>
      )}
      {lens && (
        <div className="flex items-center gap-1.5">
          <span className="w-14">Zoom</span>
          {[1.5, 2, 3, 4].map((z) => (
            <Chip key={z} on={(lens.zoom ?? 2) === z} onClick={() => onPatch((x) => (x.kind === "magnifier" ? { zoom: z } : {}), true, "Zoom")} title={`${z}×`}>
              {z}×
            </Chip>
          ))}
        </div>
      )}
      {hasArrow && (
        <div className="flex flex-wrap items-center gap-1">
          <span className="w-14">Head</span>
          {(
            [
              ["filled", "Filled head", "M3 13L13 3M7 3h6v6"],
              ["open", "Open head", "M3 13L13 3M6 3h7v7"],
              ["dot", "Round end", "M3 13L11 5"],
            ] as const
          ).map(([k, t, d]) => (
            <Chip key={k} on={(first && first.kind === "arrow" ? first.head ?? "filled" : style.head) === k} onClick={() => set({ head: k }, "Arrow head")} title={t}>
              {k === "dot" ? (
                <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-current stroke-current" strokeWidth="1.5" strokeLinecap="round">
                  <path d={d} fill="none" />
                  <circle cx="13" cy="3" r="2" />
                </svg>
              ) : (
                svg(d)
              )}
            </Chip>
          ))}
          <Chip on={!!(first && first.kind === "arrow" ? first.double : style.double)} onClick={() => set({ double: !(first && first.kind === "arrow" ? first.double : style.double) }, "Both ends")} title="Heads at both ends">
            ⇄
          </Chip>
        </div>
      )}
      {hasStep && (
        <div className="flex flex-wrap items-center gap-1">
          <span className="w-14">Count</span>
          {(["1", "A", "i"] as StepFmt[]).map((k) => (
            <Chip
              key={k}
              on={(first && first.kind === "step" ? first.fmt ?? "1" : style.stepFmt) === k}
              onClick={() => {
                onStyle({ stepFmt: k });
                if (selected.length) onPatch((x) => (x.kind === "step" ? { fmt: k } : {}), true, "Step style");
              }}
              title={k === "1" ? "1, 2, 3" : k === "A" ? "A, B, C" : "i, ii, iii"}
            >
              {stepLabel(1, k)}-{stepLabel(3, k)}
            </Chip>
          ))}
          {first && first.kind === "step" && (
            <label className="ml-1 flex items-center gap-1" title="This badge's number (the next one counts on from the highest)">
              no.
              <StepNo
                n={first.n ?? 1}
                onCommit={(n) => onPatch((x) => (x.kind === "step" ? { n } : {}), true, "Step number")}
              />
            </label>
          )}
        </div>
      )}
      {hasEmoji && (
        <div>
          <div className="mb-1">Sticker (click one, then click the picture)</div>
          <div className="grid grid-cols-10 gap-0.5">
            {EMOJIS.map((e) => (
              <button
                key={e}
                type="button"
                onClick={() => onStyle({ emoji: e })}
                className={cn("grid h-6 w-6 place-items-center rounded text-[15px] leading-none", style.emoji === e ? "bg-accent/25" : "hover:bg-surface-2")}
                style={{ fontFamily: '"Segoe UI Emoji", "Apple Color Emoji", sans-serif' }}
              >
                {e}
              </button>
            ))}
          </div>
        </div>
      )}
      {hasFont && (
        <div className="flex items-center gap-1.5">
          <span className="w-14">Font</span>
          <select
            value={first && selected.some((s) => s.kind === "text" || s.kind === "callout") ? first.font ?? "" : style.font}
            onChange={(e) => set({ font: e.target.value }, "Font")}
            className="min-w-0 flex-1 rounded-md border border-line bg-surface-2 px-1.5 py-1 text-ink"
            style={{ fontFamily: (first?.font ?? style.font) || undefined }}
          >
            {FONTS.map((f) => (
              <option key={f} value={f} style={{ fontFamily: f || undefined }}>
                {f || "Segoe UI (default)"}
              </option>
            ))}
          </select>
        </div>
      )}
      {hasText && (
        <>
          <div className="flex flex-wrap items-center gap-1">
            <span className="w-14">Size</span>
            {SIZES.map((s) => (
              <Chip key={s} on={Math.round(size) === s} onClick={() => set({ size: s }, "Text size")} title={`${s} px`}>
                {s}
              </Chip>
            ))}
            {custom ? (
              <input
                autoFocus
                defaultValue={Math.round(size)}
                onBlur={(e) => {
                  const n = Number(e.target.value);
                  if (n >= 6 && n <= 800) set({ size: n }, "Text size");
                  setCustom(false);
                }}
                onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
                className="w-12 rounded border border-accent bg-surface px-1 py-0.5 text-ink"
              />
            ) : (
              <Chip onClick={() => setCustom(true)} title="Type a size">
                …
              </Chip>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <span className="w-14">Text</span>
            <Chip on={(first?.bold ?? style.bold) !== false} onClick={() => set({ bold: !((first?.bold ?? style.bold) !== false) }, "Bold")} title="Bold">
              <b>B</b>
            </Chip>
            <Chip on={!!(first?.italic ?? style.italic)} onClick={() => set({ italic: !(first?.italic ?? style.italic) }, "Italic")} title="Italic">
              <i>I</i>
            </Chip>
            {(["left", "center", "right"] as const).map((a) => (
              <Chip key={a} on={(first?.align ?? style.align) === a} onClick={() => set({ align: a }, "Align")} title={`Align ${a}`}>
                {svg(a === "left" ? "M2 4h12M2 8h8M2 12h10" : a === "center" ? "M2 4h12M4 8h8M3 12h10" : "M2 4h12M6 8h8M4 12h10")}
              </Chip>
            ))}
            <Chip on={!!(first ? first.outline : style.outline)} onClick={() => set({ outline: (first ? first.outline : style.outline) ? null : "#000000" }, "Outline")} title="Outline around the letters">
              <span style={{ WebkitTextStroke: "1px currentColor", color: "transparent", fontWeight: 800 }}>O</span>
            </Chip>
            <Chip on={!!(first?.shadow ?? style.shadow)} onClick={() => set({ shadow: !(first?.shadow ?? style.shadow) }, "Shadow")} title="Shadow">
              <span style={{ textShadow: "1px 1px 1px currentColor" }}>S</span>
            </Chip>
          </div>
        </>
      )}
      {censor && first && (
        <label className="block">
          <span className="flex justify-between">
            Strength <span className="font-mono">{Math.round(first.strength ?? 16)}</span>
          </span>
          <Slider min={4} max={60} readout="none" value={first.strength ?? 16} defaultValue={16} aria-label="Strength" onChange={(v) => onPatch(() => ({ strength: v }), false, "Strength")} onCommit={(v) => onPatch(() => ({ strength: v }), true, "Strength")} className="w-full" />
        </label>
      )}
      {!censor && (
        <label className="block">
          <span className="flex justify-between">
            Opacity <span className="font-mono">{Math.round(opacity * 100)} %</span>
          </span>
          <Slider
            min={5}
            max={100}
            unit=" %"
            readout="none"
            value={Math.round(opacity * 100)}
            defaultValue={100}
            aria-label="Opacity"
            onChange={(v) => set({ opacity: v / 100 }, "Opacity", false)}
            onCommit={(v) => set({ opacity: v / 100 }, "Opacity")}
            className="w-full"
          />
        </label>
      )}
      {first && (
        <div className="flex flex-wrap gap-1 pt-1">
          <Chip onClick={() => arrange.flip("x")} title={t("Flip horizontally")}>
            {svg("M8 2v12M6 4L2 12h4zM10 4l4 8h-4z")}
          </Chip>
          <Chip onClick={() => arrange.flip("y")} title={t("Flip vertically")}>
            {svg("M2 8h12M4 6L12 2v4zM4 10l8 4v-4z")}
          </Chip>
          <Chip onClick={() => arrange.rotate(-90)} title={t("Turn 90° left")}>
            {svg("M3 8a5 5 0 1 0 1.5-3.5M3 2v3h3")}
          </Chip>
          <Chip onClick={() => arrange.rotate(90)} title={t("Turn 90° right")}>
            {svg("M13 8a5 5 0 1 1-1.5-3.5M13 2v3h-3")}
          </Chip>
          <Chip onClick={() => arrange.order(Infinity)} title={t("Bring to front")}>
            {svg("M2 2h8v8H2zM6 6h8v8H6z")}
          </Chip>
          <Chip onClick={() => arrange.order(-Infinity)} title={t("Send to back")}>
            {svg("M6 6h8v8H6zM2 2h8v8H2z")}
          </Chip>
          <Chip onClick={() => arrange.order(1)} title={t("Bring forward")}>
            {svg("M2 2h8v8H2zM8 8h6v6H8zM12 5V2.5M10.5 4L12 2.5 13.5 4")}
          </Chip>
          <Chip onClick={() => arrange.order(-1)} title={t("Send backward")}>
            {svg("M2 2h8v8H2zM8 8h6v6H8zM12 11v2.5M10.5 12L12 13.5 13.5 12")}
          </Chip>
          <Chip onClick={arrange.duplicate} title={t("Duplicate")}>
            {svg("M5 5h8v9H5zM3 11V2h8")}
          </Chip>
          <Chip on={!!first.locked} onClick={arrange.lock} title={t("Lock / unlock")}>
            {svg(first.locked ? "M4 7h8v7H4zM5.5 7V5a2.5 2.5 0 0 1 5 0v2" : "M4 7h8v7H4zM5.5 7V5a2.5 2.5 0 0 1 5-.5")}
          </Chip>
          <Chip onClick={arrange.remove} title={t("Delete")}>
            {svg("M3 4h10M6 4V2.5h4V4M4.5 4l.7 9.5h5.6l.7-9.5")}
          </Chip>
          {arrange.group && selected.length > 1 && !selected.every((s) => s.group && s.group === first.group) && (
            <Chip onClick={arrange.group} title={t("Group")}>
              {svg("M2 2h5v5H2zM9 9h5v5H9zM1 1h14v14H1z")}
            </Chip>
          )}
          {arrange.ungroup && selected.some((s) => s.group) && (
            <Chip onClick={arrange.ungroup} title={t("Ungroup")}>
              {svg("M2 2h5v5H2zM9 9h5v5H9z")}
            </Chip>
          )}
          {arrange.distribute && selected.length > 2 && (
            <>
              <Chip onClick={() => arrange.distribute!("x")} title={t("Distribute horizontally", "Equal gaps across")}>
                {svg("M2 2v12M14 2v12M6 5h4v6H6z")}
              </Chip>
              <Chip onClick={() => arrange.distribute!("y")} title={t("Distribute vertically", "Equal gaps down")}>
                {svg("M2 2h12M2 14h12M5 6h6v4H5z")}
              </Chip>
            </>
          )}
          {arrange.align && selected.length > 0 && (
            <>
              {(
                [
                  ["left", "M2 2v12M5 4h8v3H5zM5 9h5v3H5z", "Align left"],
                  ["centre", "M8 2v12M3 4h10v3H3zM5 9h6v3H5z", "Centre horizontally"],
                  ["right", "M14 2v12M3 4h8v3H3zM6 9h5v3H6z", "Align right"],
                  ["top", "M2 2h12M4 5v8h3V5zM9 5v5h3V5z", "Align top"],
                  ["middle", "M2 8h12M4 3v10h3V3zM9 5v6h3V5z", "Centre vertically"],
                  ["bottom", "M2 14h12M4 3v8h3V3zM9 6v5h3V6z", "Align bottom"],
                ] as const
              ).map(([k, d, t]) => (
                <Chip key={k} onClick={() => arrange.align!(k)} title={`${t} (${selected.length > 1 ? "to each other" : "to the frame"})`}>
                  {svg(d)}
                </Chip>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Colour as text (#rrggbb or #rgb); Enter or leaving the field applies it. */
function HexField({ value, onCommit }: { value: string; onCommit: (c: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const v = draft.trim().replace(/^#?/, "#");
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v);
    if (m) onCommit(m[1].length === 3 ? `#${[...m[1]].map((c) => c + c).join("")}`.toLowerCase() : v.toLowerCase());
    setDraft(null);
  };
  return (
    <input
      value={draft ?? value}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") commit();
        if (e.key === "Escape") setDraft(null);
      }}
      title="Colour code (#rrggbb)"
      spellCheck={false}
      className="h-6 w-[72px] rounded border border-line bg-surface-2 px-1.5 font-mono text-[11px] text-ink focus:border-accent focus:outline-none"
    />
  );
}

/** The step badge's number: emptying the box to type a new one does not turn it into 1 on every key. */
function StepNo({ n, onCommit }: { n: number; onCommit: (n: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      type="number"
      min={1}
      max={999}
      value={draft ?? n}
      onChange={(e) => {
        setDraft(e.target.value);
        const v = Number(e.target.value);
        if (e.target.value.trim() !== "" && Number.isFinite(v)) onCommit(Math.max(1, Math.min(999, Math.round(v))));
      }}
      onBlur={() => setDraft(null)}
      onKeyDown={(e) => e.stopPropagation()}
      className="w-12 rounded border border-line bg-surface-2 px-1 py-0.5 text-ink"
    />
  );
}
