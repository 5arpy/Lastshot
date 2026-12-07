/**
 * What an export makes: the target (a preset or your own), its size, frame
 * rate, quality or file-size aim, and where it goes. Pure, so the panel,
 * the Copy menu and the tests agree on every number.
 *
 * The rule: the best export is the default (same size and rate, no
 * re-encode when the edit allows it); a preset is one click; every value
 * can still be typed.
 */
import { MB } from "../lib/format";
import { type Background, type EdProject, type Quality, exportPlan, outputFps, outputSize } from "./project";

export type Res = "project" | 2160 | 1440 | 1080 | 720 | 480;
export type FpsChoice = "project" | 24 | 30 | 60;
export type Dest = "clips" | "file" | "copy";

export interface ExportSettings {
  preset: PresetId;
  res: Res;
  /** A fixed frame (vertical presets); wins over `res`. */
  frame?: { w: number; h: number };
  fps: FpsChoice;
  quality: Quality;
  /** Aim for this size (MB) instead of a quality; null = quality. */
  targetMb: number | null;
  dest: Dest;
}

export type PresetId = "best" | "youtube" | "vertical" | "discord" | "x" | "small" | "custom";

export interface Preset {
  id: PresetId;
  label: string;
  hint: string;
  settings: Omit<ExportSettings, "preset" | "dest"> & { dest?: Dest };
  /** Longest the site takes, seconds (a warning, never a block). */
  maxSeconds?: number;
  maxNote?: string;
}

/** The presets, in the order the panel shows them. `shareMb` is the Discord size from Settings. */
export function presets(shareMb: number): Preset[] {
  return [
    { id: "best", label: "Best quality", hint: "Same size and frame rate; an instant cut when nothing else changed", settings: { res: "project", fps: "project", quality: "high", targetMb: null } },
    { id: "youtube", label: "YouTube", hint: "1080p, high quality", settings: { res: 1080, fps: "project", quality: "high", targetMb: null } },
    {
      id: "vertical",
      label: "Shorts, TikTok, Reels",
      hint: "1080×1920 vertical; a wide edit gets a blurred background",
      settings: { res: "project", frame: { w: 1080, h: 1920 }, fps: "project", quality: "high", targetMb: null },
      maxSeconds: 180,
      maxNote: "Shorts take up to 3 minutes (TikTok up to 10)",
    },
    { id: "discord", label: `Discord (≤ ${shareMb} MB)`, hint: "Fits the upload limit from Settings, copied ready to paste", settings: { res: "project", fps: "project", quality: "high", targetMb: shareMb, dest: "copy" } },
    { id: "x", label: "X (Twitter)", hint: "1080p, balanced; posts take up to 2:20", settings: { res: 1080, fps: 30, quality: "balanced", targetMb: null }, maxSeconds: 140, maxNote: "X takes up to 2:20 on a free account" },
    { id: "small", label: "Small file", hint: "720p, small: for slow uploads and chats", settings: { res: 720, fps: 30, quality: "small", targetMb: null } },
  ];
}

export const DEFAULT_SETTINGS: ExportSettings = { preset: "best", res: "project", fps: "project", quality: "high", targetMb: null, dest: "clips" };

const KEY = "lastshot.editor.export";

/** The last settings used (a broken or old entry gives the defaults). */
export function loadSettings(): ExportSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (raw && typeof raw === "object") return clean({ ...DEFAULT_SETTINGS, ...raw });
  } catch {
    /* no storage */
  }
  return { ...DEFAULT_SETTINGS };
}

export function saveSettings(s: ExportSettings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(clean(s)));
  } catch {
    /* no storage */
  }
}

const RES: Res[] = ["project", 2160, 1440, 1080, 720, 480];
const FPS: FpsChoice[] = ["project", 24, 30, 60];

/** Keeps only values the panel offers (a typed size aim stays within 1..4000 MB). */
export function clean(s: ExportSettings): ExportSettings {
  const frame = s.frame && s.frame.w >= 16 && s.frame.h >= 16 && s.frame.w <= 7680 && s.frame.h <= 7680 ? { w: even(s.frame.w), h: even(s.frame.h) } : undefined;
  return {
    preset: (["best", "youtube", "vertical", "discord", "x", "small", "custom"] as PresetId[]).includes(s.preset) ? s.preset : "custom",
    res: RES.includes(s.res) ? s.res : "project",
    ...(frame ? { frame } : {}),
    fps: FPS.includes(s.fps) ? s.fps : "project",
    quality: s.quality === "balanced" || s.quality === "small" ? s.quality : "high",
    targetMb: typeof s.targetMb === "number" && Number.isFinite(s.targetMb) && s.targetMb > 0 ? Math.min(4000, Math.max(1, s.targetMb)) : null,
    dest: s.dest === "file" || s.dest === "copy" ? s.dest : "clips",
  };
}

/** Applies a preset over the current settings (the place stays unless the preset has one). */
export function applyPreset(cur: ExportSettings, p: Preset): ExportSettings {
  const { frame: _f, ...rest } = cur;
  return clean({ ...rest, ...p.settings, preset: p.id, dest: p.settings.dest ?? (cur.dest === "copy" && cur.preset === "discord" ? "clips" : cur.dest) });
}

/** Which preset these settings are (or "custom" once a value differs). */
export function matchPreset(s: ExportSettings, list: Preset[]): PresetId {
  for (const p of list) {
    const q = p.settings;
    if (q.res === s.res && q.fps === s.fps && q.quality === s.quality && q.targetMb === s.targetMb && (q.frame?.w ?? 0) === (s.frame?.w ?? 0) && (q.frame?.h ?? 0) === (s.frame?.h ?? 0)) return p.id;
  }
  return "custom";
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** The output frame: a fixed frame, the edit's own, or the edit's shape at that height (short side). */
export function exportSize(out: { w: number; h: number }, s: Pick<ExportSettings, "res" | "frame">): { w: number; h: number } {
  if (s.frame) return { w: even(s.frame.w), h: even(s.frame.h) };
  if (s.res === "project") return { w: even(out.w), h: even(out.h) };
  const k = s.res / Math.max(1, Math.min(out.w, out.h));
  return { w: even(out.w * k), h: even(out.h * k) };
}

export function exportFps(projectFps: number, s: Pick<ExportSettings, "fps">): number {
  return s.fps === "project" ? projectFps : s.fps;
}

/** Whether the export can be the plain cut (same frame, rate and quality, no size aim, no new shape). */
export function keepsSource(s: ExportSettings): boolean {
  // A size aim decides the bit rate itself: a cut that already fits is kept whatever the quality says.
  return s.res === "project" && !s.frame && s.fps === "project" && (s.quality === "high" || !!s.targetMb);
}

const QUALITY_FACTOR: Record<Quality, number> = { high: 1, balanced: 0.6, small: 0.35 };

/** The picture bitrate the render uses (media/shrink.rs `quality_plan` and compose.rs `quality_factor`). */
export function videoBps(w: number, h: number, fps: number, q: Quality): number {
  const base = Math.max(2_500_000, Math.min(40_000_000, w * h * Math.min(60, Math.max(1, fps)) * 0.09));
  return Math.min(base, Math.max(600_000, base * QUALITY_FACTOR[q]));
}

export const AUDIO_BPS = 160_000;

/** About how big a re-encode comes out, bytes (a size aim gives at most that). */
export function estimateBytes(seconds: number, w: number, h: number, fps: number, s: Pick<ExportSettings, "quality" | "targetMb">, sound: boolean): number {
  if (s.targetMb) return Math.min(s.targetMb * MB, ((videoBps(w, h, fps, s.quality) + (sound ? AUDIO_BPS : 0)) * seconds) / 8);
  return ((videoBps(w, h, fps, s.quality) + (sound ? AUDIO_BPS : 0)) * seconds) / 8;
}

/** Warnings worth saying before the export starts (never blocks it). */
export function warnings(o: { seconds: number; size: { w: number; h: number }; edit: { w: number; h: number }; preset?: Preset; targetMb: number | null }): string[] {
  const out: string[] = [];
  if (o.preset?.maxSeconds && o.seconds > o.preset.maxSeconds + 0.5) out.push(`${o.preset.maxNote}; this is ${clock(o.seconds)}.`);
  const sameShape = o.size.h > o.size.w === o.edit.h > o.edit.w;
  if (sameShape && Math.min(o.size.w, o.size.h) > Math.min(o.edit.w, o.edit.h) + 1) {
    out.push(`Bigger than the edit (${o.edit.w}×${o.edit.h}): the file grows but no detail is added.`);
  }
  if (o.targetMb) {
    // Below ~150 kbps the picture falls apart (the render refuses under that).
    const kbps = (o.targetMb * 8e6 * 0.9) / Math.max(0.1, o.seconds) / 1000 - AUDIO_BPS / 1000;
    if (kbps < 150) out.push(`${o.targetMb} MB is too small for ${clock(o.seconds)}: make it shorter or pick a bigger size.`);
    else if (kbps < 900) out.push(`${o.targetMb} MB for ${clock(o.seconds)} will look soft.`);
  }
  return out;
}

/** 0:42, 2:20, 1:02:03. */
export function clock(s: number): string {
  const t = Math.max(0, Math.round(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const ss = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** How an export will be made, decided before it starts (and said in the panel and the menus). */
export interface Decision {
  kind: "copy" | "segments" | "render";
  /** Why it re-encodes, in plain words; null for the plain cut. */
  why: string | null;
  size: { w: number; h: number };
  fps: number;
  /** The background for this export when it differs from the edit's (a wide edit into a vertical frame). */
  bg?: Background;
}

export function decide(p: EdProject, s: ExportSettings): Decision {
  const plan = exportPlan(p);
  const edit = outputSize(p);
  const size = exportSize(edit, s);
  const fps = exportFps(outputFps(p), s);
  if (plan.route.kind !== "render" && keepsSource(s)) return { kind: plan.route.kind, why: plan.why, size, fps };
  const why =
    plan.route.kind === "render"
      ? plan.why
      : s.frame
        ? "the export frame is set"
        : s.res !== "project"
          ? "the export size is set"
          : s.fps !== "project"
            ? "the export frame rate is set"
            : "the quality is lowered";
  // Another shape than the edit: the picture is fitted, with the blurred look unless a background was chosen.
  const reshaped = Math.abs(size.w / size.h - edit.w / edit.h) > 0.02;
  return { kind: "render", why, size, fps, ...(reshaped && !p.bg ? { bg: { kind: "blur" as const } } : {}) };
}

/** "Instant cut, the same quality" or "Rendered: the speed changed". */
export function howText(d: Pick<Decision, "kind" | "why">, targetMb: number | null): string {
  if (d.kind === "copy") return targetMb ? "Instant cut when it fits; made smaller only if not" : "Instant cut, the same quality";
  return `Rendered${d.why ? `: ${d.why}` : ""}`;
}
