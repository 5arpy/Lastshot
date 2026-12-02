/**
 * Names for saved frames and screenshots from a template: `{name}_{f}_{stamp}`.
 * The default gives what the viewer always named them (clip name, frame, date and time).
 */

export const DEFAULT_SHOT_NAME = "{name}_{f}_{stamp}";

export const SHOT_TOKENS: { token: string; what: string }[] = [
  { token: "{name}", what: "the file's name" },
  { token: "{f}", what: "f123: the frame number (nothing on a picture)" },
  { token: "{frame}", what: "the frame number alone" },
  { token: "{time}", what: "the position in the clip: 00-01-23" },
  { token: "{ms}", what: "the position with milliseconds: 00-01-23.456" },
  { token: "{date}", what: "2026-11-30" },
  { token: "{clock}", what: "14-05-33" },
  { token: "{stamp}", what: "date and time: 2026-11-30_14-05-33" },
  { token: "{w}", what: "the picture's width" },
  { token: "{h}", what: "the picture's height" },
  { token: "{n}", what: "a running number (001, 002...)" },
];

export interface ShotCtx {
  name: string;
  /** Frame number and position when a clip is on show. */
  frame?: number;
  timeS?: number;
  w?: number;
  h?: number;
  now?: Date;
  /** The number `{n}` stands for. */
  n?: number;
}

const pad = (n: number, l = 2) => String(Math.max(0, Math.trunc(n))).padStart(l, "0");

/** h-mm-ss from seconds ("00-01-23"); with milliseconds when asked. */
export function timeToken(s: number, ms = false): string {
  const t = Math.max(0, Number.isFinite(s) ? s : 0);
  const whole = Math.floor(t);
  const base = `${pad(whole / 3600)}-${pad((whole % 3600) / 60)}-${pad(whole % 60)}`;
  return ms ? `${base}.${pad(Math.round((t - whole) * 1000), 3).slice(0, 3)}` : base;
}

/** A file name that Windows accepts: no reserved characters or names, no trailing dots, a sane length. */
export function safeFileName(s: string, fallback = "Lastshot"): string {
  // eslint-disable-next-line no-control-regex
  let out = s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/\s+/g, " ").trim();
  out = out.replace(/_{2,}/g, "_").replace(/^[_\s.]+|[_\s.]+$/g, "");
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(out)) out = `_${out}`;
  if (out.length > 150) out = out.slice(0, 150).replace(/[_\s.]+$/, "");
  return out || fallback;
}

/** Fills the template. A token this does not know stays in the name as typed, so a typo is seen. */
export function renderShotName(template: string, ctx: ShotCtx): string {
  const d = ctx.now ?? new Date();
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const clock = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  const base = ctx.name.replace(/\.[a-z0-9]{2,4}$/i, "");
  const hasFrame = typeof ctx.frame === "number";
  const hasTime = typeof ctx.timeS === "number";
  const vals: Record<string, string> = {
    name: base,
    f: hasFrame ? `f${ctx.frame}` : "",
    frame: hasFrame ? String(ctx.frame) : "",
    time: hasTime ? timeToken(ctx.timeS as number) : "",
    ms: hasTime ? timeToken(ctx.timeS as number, true) : "",
    date,
    clock,
    stamp: `${date}_${clock}`,
    w: ctx.w ? String(ctx.w) : "",
    h: ctx.h ? String(ctx.h) : "",
    n: pad(ctx.n ?? 1, 3),
  };
  const filled = (template.trim() || DEFAULT_SHOT_NAME).replace(/\{([a-z]+)\}/gi, (m, k: string) => {
    const v = vals[k.toLowerCase()];
    return v === undefined ? m : v;
  });
  return safeFileName(filled);
}

/** Does the template use a running number? */
export const usesCounter = (template: string): boolean => /\{n\}/i.test(template);

const KEY = "lastshot.viewer.shotCounter";
/** The next running number (kept across sessions). */
export function nextShotNumber(store: Pick<Storage, "getItem" | "setItem"> | null = (() => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
})()): number {
  let n = 1;
  try {
    n = Math.max(0, parseInt(store?.getItem(KEY) ?? "0", 10) || 0) + 1;
    store?.setItem(KEY, String(n));
  } catch {
    /* a convenience */
  }
  return n;
}

/** What the template gives for an example, for Settings. */
export function previewShotName(template: string): string {
  return `${renderShotName(template, { name: "Clutch round", frame: 1234, timeS: 83.456, w: 1920, h: 1080, now: new Date(2026, 10, 30, 14, 5, 33), n: 7 })}.png`;
}
