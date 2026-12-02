/**
 * How plain subtitles (.srt / .vtt, or any file when "Use my style" is on) look:
 * font, colour, background box, edge, and where the text box sits on the picture.
 * Styled files (.ass) keep their own look unless `override` is on. Kept across files.
 */
export type SubEdge = "none" | "outline" | "shadow" | "glow";

/** The text box on the picture, as fractions of the picture: centre x, bottom edge y, width. */
export interface SubBox {
  x: number;
  y: number;
  w: number;
}

export interface SubStyle {
  /** "" is the app's own font. */
  font: string;
  color: string;
  bold: boolean;
  italic: boolean;
  edge: SubEdge;
  /** Edge width in px on a 1080-high picture. */
  edgeW: number;
  edgeColor: string;
  bg: boolean;
  bgColor: string;
  /** 0-100. */
  bgOpacity: number;
  /** px on a 1080-high picture. */
  bgPad: number;
  bgRadius: number;
  /** null: the usual place (bottom centre, 90 % wide). */
  box: SubBox | null;
  /** Show a styled file's lines with this style instead of the file's own. */
  override: boolean;
}

export const SUB_COLORS: { id: string; label: string; css: string }[] = [
  { id: "white", label: "White", css: "#ffffff" },
  { id: "yellow", label: "Yellow", css: "#ffe14d" },
  { id: "cyan", label: "Cyan", css: "#7defff" },
  { id: "green", label: "Green", css: "#8dff8d" },
];

export const DEFAULT_BOX: SubBox = { x: 0.5, y: 0.95, w: 0.9 };
export const SUB_FONTS = ["Segoe UI", "Arial", "Verdana", "Tahoma", "Trebuchet MS", "Georgia", "Times New Roman", "Courier New", "Consolas", "Comic Sans MS", "Impact", "Microsoft YaHei", "Malgun Gothic", "Yu Gothic"];

export const DEFAULT_SUB_STYLE: SubStyle = {
  font: "",
  color: "#ffffff",
  bold: true,
  italic: false,
  edge: "outline",
  edgeW: 2.5,
  edgeColor: "#000000",
  bg: false,
  bgColor: "#000000",
  bgOpacity: 70,
  bgPad: 8,
  bgRadius: 6,
  box: null,
  override: false,
};

export interface SubPreset {
  id: string;
  label: string;
  /** What it sets; the place on the picture and the override switch stay as they are. */
  patch: Partial<SubStyle>;
  /** Size in percent, when the preset sets it. */
  size?: number;
}
export const SUB_PRESETS: SubPreset[] = [
  { id: "default", label: "Default", patch: { ...DEFAULT_SUB_STYLE, box: undefined, override: undefined } as Partial<SubStyle>, size: 100 },
  { id: "large", label: "Large", patch: { color: "#ffffff", bold: true, edge: "outline", edgeW: 3.5, bg: false }, size: 150 },
  { id: "yellow", label: "Yellow classic", patch: { color: "#ffe14d", bold: false, italic: false, edge: "outline", edgeW: 2.5, edgeColor: "#000000", bg: false }, size: 110 },
  { id: "boxed", label: "Boxed", patch: { color: "#ffffff", bold: false, edge: "none", bg: true, bgColor: "#000000", bgOpacity: 75, bgPad: 10, bgRadius: 6 }, size: 100 },
];
/** A preset applied to a style (the place and the override switch are kept). */
export function applyPreset(s: SubStyle, p: SubPreset): SubStyle {
  const patch = Object.fromEntries(Object.entries(p.patch).filter(([, v]) => v !== undefined));
  return { ...s, ...patch, box: s.box, override: s.override };
}

const KEY = "lastshot.viewer.substyle";
const hex = (v: unknown, d: string) => (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v : d);
const nr = (v: unknown, d: number, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d);

export function cleanBox(b: unknown): SubBox | null {
  if (!b || typeof b !== "object") return null;
  const o = b as Record<string, unknown>;
  if (typeof o.x !== "number" || typeof o.y !== "number" || typeof o.w !== "number") return null;
  return { x: nr(o.x, 0.5, 0, 1), y: nr(o.y, 0.95, 0.02, 1.2), w: nr(o.w, 0.9, 0.1, 1) };
}

/** Reads what was saved, including the older shape (box: "outline" | "box" | "plain", lift). */
export function cleanSubStyle(o: unknown): SubStyle {
  const d = DEFAULT_SUB_STYLE;
  if (!o || typeof o !== "object") return d;
  const r = o as Record<string, unknown>;
  const legacy = typeof r.box === "string";
  const edge: SubEdge = r.edge === "none" || r.edge === "outline" || r.edge === "shadow" || r.edge === "glow" ? r.edge : legacy && r.box !== "outline" ? "none" : d.edge;
  return {
    font: typeof r.font === "string" ? r.font.slice(0, 80) : d.font,
    color: hex(r.color, d.color),
    bold: r.bold !== false,
    italic: r.italic === true,
    edge,
    edgeW: nr(r.edgeW, d.edgeW, 0, 12),
    edgeColor: hex(r.edgeColor, d.edgeColor),
    bg: typeof r.bg === "boolean" ? r.bg : legacy && r.box === "box",
    bgColor: hex(r.bgColor, d.bgColor),
    bgOpacity: nr(r.bgOpacity, d.bgOpacity, 0, 100),
    bgPad: nr(r.bgPad, d.bgPad, 0, 40),
    bgRadius: nr(r.bgRadius, d.bgRadius, 0, 40),
    box: legacy ? null : cleanBox(r.box),
    override: r.override === true,
  };
}

export function readSubStyle(): SubStyle {
  try {
    return cleanSubStyle(JSON.parse(localStorage.getItem(KEY) ?? "null"));
  } catch {
    return DEFAULT_SUB_STYLE;
  }
}
const bus = new EventTarget();
/** Called when the style or the text prefs were changed from anywhere (the viewer, the settings). Returns the unsubscribe. */
export function onSubStyleChange(cb: () => void): () => void {
  bus.addEventListener("change", cb);
  return () => bus.removeEventListener("change", cb);
}
export function writeSubStyle(s: SubStyle): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* private mode */
  }
  bus.dispatchEvent(new Event("change"));
}

const PREFS_KEY = "lastshot.viewer.subs";
/** Text size in percent, and whether subtitles show at once when a video has them. */
export function readSubPrefs(): { size: number; on: boolean } {
  try {
    const o = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "null");
    if (o) return { size: typeof o.size === "number" ? o.size : 100, on: o.show !== false };
  } catch {
    /* none */
  }
  return { size: 100, on: true };
}
export function writeSubPrefs(p: { size: number; on: boolean }): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ size: p.size, show: p.on }));
  } catch {
    /* none */
  }
  bus.dispatchEvent(new Event("change"));
}
export function nextColor(css: string): string {
  const i = SUB_COLORS.findIndex((c) => c.css === css);
  return SUB_COLORS[(i + 1) % SUB_COLORS.length].css;
}

/** CSS colour with an opacity from a #rrggbb. */
export function hexA(c: string, pct: number): string {
  const n = parseInt(c.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${Math.max(0, Math.min(1, pct / 100))})`;
}

/** The edge as a text-shadow, sized for a picture `h` px high. */
export function edgeCss(s: SubStyle, h: number): string {
  const k = h / 1080;
  const w = s.edgeW * k;
  if (s.edge === "none" || w <= 0) return "none";
  if (s.edge === "shadow") return `${w.toFixed(1)}px ${w.toFixed(1)}px ${(w * 0.8).toFixed(1)}px ${s.edgeColor}`;
  if (s.edge === "glow") return `0 0 ${(w * 1.2).toFixed(1)}px ${s.edgeColor}, 0 0 ${(w * 2.4).toFixed(1)}px ${s.edgeColor}, 0 0 ${(w * 0.5).toFixed(1)}px ${s.edgeColor}`;
  const n = Math.max(8, Math.min(24, Math.ceil(w * 4)));
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    out.push(`${(Math.cos(a) * w).toFixed(2)}px ${(Math.sin(a) * w).toFixed(2)}px 0 ${s.edgeColor}`);
  }
  return out.join(",");
}

/** The picture's rectangle inside a pane (letterboxed, "contain"). */
export function pictureRect(paneW: number, paneH: number, vw: number, vh: number): { x: number; y: number; w: number; h: number } {
  if (!vw || !vh || !paneW || !paneH) return { x: 0, y: 0, w: paneW, h: paneH };
  const k = Math.min(paneW / vw, paneH / vh);
  const w = vw * k;
  const h = vh * k;
  return { x: (paneW - w) / 2, y: (paneH - h) / 2, w, h };
}
