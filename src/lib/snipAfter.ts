/**
 * What happens to a screenshot when it is taken, per capture key, plus the
 * two small output rules that go with it (window shadow, resize on save).
 * Pure: the capture layer reads these from Settings.
 */

/** The capture keys that have their own "after". */
export type AfterKey = "area" | "last" | "window";
export type AfterAct = "copy" | "save" | "pin" | "markup" | "ask";

export const AFTER_KEYS: { key: AfterKey; label: string; hint: string }[] = [
  { key: "area", label: "Screenshot key", hint: "The main screenshot key (after you drag a box or click a window)." },
  { key: "last", label: "Last area key", hint: "The area you snipped last, captured again at once." },
  { key: "window", label: "Window key", hint: "The window in front, captured at once." },
];

export const AFTER_ACTS: { value: AfterAct; label: string }[] = [
  { value: "copy", label: "Copy" },
  { value: "save", label: "Save" },
  { value: "pin", label: "Pin" },
  { value: "markup", label: "Mark up" },
  { value: "ask", label: "Ask me" },
];

/** What each key does when nothing is chosen: the area key waits for you, the two quick keys copy. */
export const AFTER_DEFAULT: Record<AfterKey, AfterAct> = { area: "ask", last: "copy", window: "copy" };

const ACTS = new Set<string>(AFTER_ACTS.map((a) => a.value));

/** The choice for a key from the settings fields (empty or unknown = the default). */
export function afterChoice(s: { snipAfterArea?: string; snipAfterLast?: string; snipAfterWindow?: string } | null | undefined, key: AfterKey): AfterAct {
  const raw = key === "area" ? s?.snipAfterArea : key === "last" ? s?.snipAfterLast : s?.snipAfterWindow;
  return raw && ACTS.has(raw) ? (raw as AfterAct) : AFTER_DEFAULT[key];
}

/** Which key a capture's start mode belongs to (the hub, text and colour modes have none). */
export function afterKeyOf(startMode: string | undefined): AfterKey | null {
  return startMode === "shot" ? "area" : startMode === "last" ? "last" : startMode === "window" ? "window" : null;
}

/**
 * A window capture with a real drop shadow: the window picture on a bigger transparent canvas, a soft shadow
 * of its shape round it (PNG alpha, clear outside), rounded corners when the window has them (Windows 11).
 * One canvas blur through the shadow settings: no extra pixels read, nothing but the window's own pixels kept.
 */
export function withDropShadow(src: HTMLCanvasElement, scale: number, round: boolean, maximised = false): HTMLCanvasElement {
  if (maximised) return src;
  const k = Math.max(1, scale);
  const side = Math.round(36 * k);
  const top = Math.round(28 * k);
  const bottom = Math.round(46 * k);
  const out = document.createElement("canvas");
  out.width = src.width + 2 * side;
  out.height = src.height + top + bottom;
  const g = out.getContext("2d")!;
  const r = round ? Math.round(8 * k) : 0;
  const path = () => {
    g.beginPath();
    if (r && g.roundRect) g.roundRect(side, top, src.width, src.height, r);
    else g.rect(side, top, src.width, src.height);
  };
  g.save();
  g.shadowColor = "rgba(0,0,0,0.42)";
  g.shadowBlur = Math.round(26 * k);
  g.shadowOffsetY = Math.round(10 * k);
  g.fillStyle = "#000";
  path();
  g.fill();
  g.restore();
  // The window itself, its corners cut where the window is round.
  g.save();
  path();
  g.clip();
  g.clearRect(side, top, src.width, src.height);
  g.drawImage(src, side, top);
  g.restore();
  return out;
}

/** A window's box widened by the shadow margin, kept inside the picture (`w` x `h`). */
export function withShadow(r: { x: number; y: number; w: number; h: number }, margin: number, w: number, h: number) {
  const x0 = Math.max(0, r.x - margin);
  const y0 = Math.max(0, r.y - margin);
  const x1 = Math.min(w, r.x + r.w + margin);
  const y1 = Math.min(h, r.y + r.h + margin);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** The size a picture is saved at for a "resize on save" setting ("", "50%", "1280w"); null = as it is. Never bigger than the original, never under 1 px. */
export function resizeTarget(spec: string | undefined, w: number, h: number): { w: number; h: number } | null {
  if (!spec || w < 1 || h < 1) return null;
  let f = 1;
  const pct = /^(\d{1,3})%$/.exec(spec);
  const wid = /^(\d{2,5})w$/.exec(spec);
  if (pct) f = Number(pct[1]) / 100;
  else if (wid) f = Number(wid[1]) / w;
  else return null;
  if (!(f > 0) || f >= 1) return null;
  return { w: Math.max(1, Math.round(w * f)), h: Math.max(1, Math.round(h * f)) };
}

/** A picture scaled down in halving steps (sharp, no aliasing), as a new canvas. */
export function scaledCanvas(src: HTMLCanvasElement, to: { w: number; h: number }): HTMLCanvasElement {
  let cur = src;
  while (cur.width / 2 > to.w && cur.height / 2 > to.h) {
    const half = document.createElement("canvas");
    half.width = Math.max(1, Math.round(cur.width / 2));
    half.height = Math.max(1, Math.round(cur.height / 2));
    const g = half.getContext("2d")!;
    g.imageSmoothingQuality = "high";
    g.drawImage(cur, 0, 0, half.width, half.height);
    cur = half;
  }
  const out = document.createElement("canvas");
  out.width = to.w;
  out.height = to.h;
  const g = out.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(cur, 0, 0, to.w, to.h);
  return out;
}
