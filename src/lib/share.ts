/**
 * The share model: what a clip needs before it leaves Lastshot, said BEFORE
 * the click. Pure, so the Share menu, the size badge on a card, the tests and
 * the Rust side (media/shrink.rs `plan`, `share_route`) agree on every number.
 *
 * One verb set (F58): Copy (the file as it is), Shrink for Discord (fits a
 * size limit and copies), Export (a file you choose), Make vertical short
 * (9:16 for Shorts, TikTok, Reels), GIF (a loop for chats).
 */

/** What the plan needs to know about a clip (or the part of it that is shared). */
export interface ClipFacts {
  sizeBytes: number;
  seconds: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
}

/** MB as Explorer counts it (1 KB = 1024 B), the same unit as every size we show and as Discord's limit (20 MiB). */
import { MB } from "./format";
export { MB };

/** The limits offered at the point of action; Settings' value is the default (F04). */
export const LIMIT_CHOICES = [10, 20, 50, 100] as const;

// ---- the same numbers as media/shrink.rs (keep them in step) -------------------------------------
const AUDIO_BPS = 96_000;
const BUDGET_FILL = 0.9;
const MIN_VIDEO_BPS = 120_000;
const MIN_BPP = 0.04;
const HEIGHTS = [1080, 720, 540, 480, 360, 240];
/** A lossless cut starts at the key frame before the in point (up to this much more). */
const KEY_SLACK_S = 2;

export type ShareKind = "as-is" | "trim" | "encode" | "too-long";

export interface SharePlan {
  kind: ShareKind;
  /** The output size and rate (the clip's own when nothing is re-encoded). */
  width: number;
  height: number;
  fps: number;
  /** About how big the result is, bytes (at most the limit when it is re-encoded). */
  bytes: number;
  /** Longest this clip could be and still fit, seconds (only for "too-long"). */
  fitsSeconds?: number;
  /** Re-encoding went below the quality floor the user set (F61). */
  belowFloor?: boolean;
}

const evenInt = (v: number) => Math.max(2, Math.round(v)) & ~1;
const scaledWidth = (w: number, h: number, to: number) => evenInt((Math.max(2, w) * to) / Math.max(2, h));

/** What a share of `facts` under `limitMb` does: copy as it is, cut without re-encoding, re-encode (and to what), or cannot fit. */
export function planShare(facts: ClipFacts, limitMb: number, opts: { whole?: boolean; floorHeight?: number } = {}): SharePlan {
  const limit = Math.max(1, limitMb) * MB;
  const seconds = Math.max(0.1, facts.seconds);
  const whole = opts.whole ?? true;
  const base = { width: evenInt(facts.width || 1920), height: evenInt(facts.height || 1080), fps: Math.round(facts.fps || 60) };
  // The facts are already the part when `whole` is false and the size is the part's own estimate.
  if (facts.sizeBytes > 0 && (whole ? facts.sizeBytes <= limit : facts.sizeBytes * (1 + Math.min(1, KEY_SLACK_S / seconds)) <= limit * 0.95)) {
    return { kind: whole ? "as-is" : "trim", ...base, bytes: facts.sizeBytes };
  }
  const audio = facts.hasAudio ? AUDIO_BPS : 0;
  const totalBps = (limit * 8 * BUDGET_FILL) / seconds;
  const videoBps = totalBps - audio;
  if (videoBps < MIN_VIDEO_BPS) {
    const fits = Math.floor((limit * 8 * BUDGET_FILL) / (MIN_VIDEO_BPS + audio));
    return { kind: "too-long", ...base, bytes: limit, fitsSeconds: fits };
  }
  const srcFps = Math.min(240, Math.max(1, base.fps));
  const fps = videoBps < 2_500_000 && srcFps > 30 ? 30 : Math.min(60, srcFps);
  const srcH = Math.max(2, base.height);
  const top = Math.min(srcH, HEIGHTS[0]);
  const steps = [top, ...HEIGHTS.slice(1).filter((h) => h < top)];
  let pick = steps.length - 1;
  for (let i = 0; i < steps.length; i++) {
    const w = scaledWidth(base.width, srcH, steps[i]);
    if (videoBps / (w * steps[i] * fps) >= MIN_BPP) {
      pick = i;
      break;
    }
  }
  const height = steps[pick] & ~1;
  const out: SharePlan = { kind: "encode", width: scaledWidth(base.width, srcH, steps[pick]), height, fps, bytes: Math.min(limit, ((videoBps + audio) * seconds) / 8) };
  if (opts.floorHeight && height < opts.floorHeight) out.belowFloor = true;
  return out;
}

/** "10 MB", "8.5 MB", "500 KB". */
export function mbText(bytes: number): string {
  const mb = bytes / MB;
  if (mb >= 10) return `${Math.round(mb)} MB`;
  if (mb >= 1) return `${mb.toFixed(1).replace(/\.0$/, "")} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** "1280×720 · 30 fps". */
export const shapeText = (p: Pick<SharePlan, "width" | "height" | "fps">) => `${p.width}×${p.height} · ${p.fps} fps`;

/** The short badge next to the verb: "fits · 8.2 MB" or "12 MB → ≤ 10 MB". */
export function sizeBadge(facts: ClipFacts, limitMb: number, plan: SharePlan): string {
  if (plan.kind === "too-long") return `too long for ${limitMb} MB`;
  if (plan.kind === "as-is" || plan.kind === "trim") return `fits · ${mbText(plan.bytes)}`;
  return `${mbText(facts.sizeBytes)} → ≤ ${limitMb} MB`;
}

/** The one-line promise shown before anything runs (F02): what comes out, and how. */
export function planLine(_facts: ClipFacts, limitMb: number, plan: SharePlan): string {
  switch (plan.kind) {
    case "as-is":
      return `Already ${mbText(plan.bytes)}: copied as it is, nothing re-encoded`;
    case "trim":
      return `The part fits (about ${mbText(plan.bytes)}): cut without re-encoding`;
    case "too-long":
      return `Too long for ${limitMb} MB even at the lowest quality: trim it to about ${plan.fitsSeconds} s or pick a bigger size`;
    default:
      return `Made smaller: ${shapeText(plan)}, about ${mbText(plan.bytes)}${plan.belowFloor ? " (below your quality floor)" : ""}`;
  }
}

// ---- the menu ------------------------------------------------------------------------------------

export type ShareId = "copy" | "shrink" | "export" | "vertical" | "gif" | "caption" | "discord";

export interface ShareRow {
  id: ShareId;
  label: string;
  /** The line under the label: what happens, with the numbers. */
  hint: string;
  /** A small chip at the right (the size badge). */
  badge?: string;
  tone?: "ok" | "warn";
  off?: boolean;
  /** Why it is off (the tooltip). */
  why?: string;
  /** Send to Discord: the channel's index in Settings; -1 = none set up yet (the row opens Settings). */
  channel?: number;
}

export interface ShareInput {
  facts: ClipFacts;
  limitMb: number;
  /** The viewer's in-out part is what is shared. */
  part?: boolean;
  /** Sound-only or a picture: the video verbs are off. */
  video: boolean;
  /** Running in the app (the browser preview cannot encode). */
  native: boolean;
  /** The names of the Discord channels set up in Settings (one Send row each). */
  channels?: string[];
}

/** The rows of the one Share menu, in order. Hosts attach the handlers by `id`. */
export function shareRows(i: ShareInput): ShareRow[] {
  const plan = planShare(i.facts, i.limitMb, { whole: !i.part });
  const noVideo = i.video ? undefined : "Needs a video";
  const needApp = i.native ? undefined : "Only in the Lastshot app";
  const what = i.part ? "The marked part" : "The clip";
  // A file Lastshot has not measured (not in the library): the size is unknown, so the plan can only say what it will try.
  const known = i.facts.sizeBytes > 0;
  const over = known && i.facts.sizeBytes > i.limitMb * MB;
  const rows: ShareRow[] = [
    { id: "copy", label: i.part ? "Copy part" : "Copy", hint: `${what} as it is${known ? ` (${mbText(i.facts.sizeBytes)})` : ""}: paste it with Ctrl+V`, badge: over ? `${mbText(i.facts.sizeBytes)} > ${i.limitMb} MB` : undefined, tone: over ? "warn" : undefined },
    {
      id: "shrink",
      label: `Shrink for Discord (${i.limitMb} MB)`,
      hint: known ? planLine(i.facts, i.limitMb, plan) : `Copied as it is when it fits ${i.limitMb} MB, else made smaller${plan.kind === "encode" ? ` (about ${shapeText(plan)})` : ""}`,
      badge: known ? sizeBadge(i.facts, i.limitMb, plan) : undefined,
      tone: plan.kind === "too-long" ? "warn" : "ok",
      off: !!noVideo || !!needApp || plan.kind === "too-long",
      why: noVideo ?? needApp ?? (plan.kind === "too-long" ? planLine(i.facts, i.limitMb, plan) : undefined),
    },
    { id: "export", label: "Export…", hint: "Pick a size, quality, folder and name in the editor's Export", off: !!needApp, why: needApp },
    { id: "vertical", label: "Make vertical short (9:16)", hint: "Drag a 9:16 window over the picture, then one export for Shorts, TikTok and Reels (1080×1920)", off: !!noVideo || !!needApp, why: noVideo ?? needApp },
    { id: "gif", label: "GIF…", hint: "A looping picture for chats, sized to fit a limit", off: !!noVideo || !!needApp, why: noVideo ?? needApp },
    { id: "caption", label: "Copy caption", hint: "Title, game and hashtags on the clipboard", off: false },
  ];
  const names = i.channels ?? [];
  if (!names.length) {
    rows.push({ id: "discord", label: "Send to a Discord channel…", hint: "Add a channel in Settings", channel: -1 });
    return rows;
  }
  // What the send uploads: the clip as it is when it fits, else the same shrink as the Shrink row.
  const sendHint = !known
    ? `Sent as it is when it fits ${i.limitMb} MB, else made smaller first`
    : plan.kind === "as-is"
      ? `Sent as it is (${mbText(plan.bytes)}), nothing re-encoded`
      : planLine(i.facts, i.limitMb, plan);
  names.forEach((name, n) =>
    rows.push({
      id: "discord",
      label: `Send to Discord · ${name}`,
      hint: sendHint,
      badge: known ? sizeBadge(i.facts, i.limitMb, plan) : undefined,
      tone: plan.kind === "too-long" ? "warn" : "ok",
      channel: n,
      off: !!needApp || plan.kind === "too-long" || (!i.video && over),
      why: needApp ?? (plan.kind === "too-long" ? planLine(i.facts, i.limitMb, plan) : !i.video && over ? `Over ${i.limitMb} MB, and only a video can be made smaller` : undefined),
    }),
  );
  return rows;
}

// ---- remembered choices --------------------------------------------------------------------------

const LIMIT_KEY = "lastshot.share.limitMb";
const CAPTION_KEY = "lastshot.share.caption";

/** The limit last picked in the Share menu, or the Settings value. */
export function loadLimit(settingsMb: number): number {
  try {
    const v = Number(localStorage.getItem(LIMIT_KEY));
    if (Number.isFinite(v) && v >= 1 && v <= 2000) return v;
  } catch {
    /* no storage */
  }
  return settingsMb;
}

export function saveLimit(mb: number): void {
  try {
    if (Number.isFinite(mb) && mb >= 1 && mb <= 2000) localStorage.setItem(LIMIT_KEY, String(mb));
    else localStorage.removeItem(LIMIT_KEY);
  } catch {
    /* no storage */
  }
}

// ---- the caption copy (F14) ----------------------------------------------------------------------

export const DEFAULT_CAPTION = "{title} · {date} #{game} #gaming";

export function loadCaptionTemplate(): string {
  try {
    const v = localStorage.getItem(CAPTION_KEY);
    if (v && v.trim()) return v;
  } catch {
    /* no storage */
  }
  return DEFAULT_CAPTION;
}

export function saveCaptionTemplate(t: string): void {
  try {
    if (t.trim() && t !== DEFAULT_CAPTION) localStorage.setItem(CAPTION_KEY, t);
    else localStorage.removeItem(CAPTION_KEY);
  } catch {
    /* no storage */
  }
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Fills `{title} {game} {date} {time} {duration}`; a hashtag whose value is empty is dropped. */
export function captionText(template: string, c: { title: string; game?: string | null; createdMs?: number; seconds?: number }): string {
  const d = c.createdMs ? new Date(c.createdMs) : null;
  const tag = (c.game ?? "").replace(/[^\p{L}\p{N}]+/gu, "");
  const vals: Record<string, string> = {
    title: c.title.replace(/\.[a-z0-9]{2,4}$/i, "").replace(/[_]+/g, " ").trim(),
    game: tag,
    date: d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : "",
    time: d ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : "",
    duration: c.seconds ? `${Math.floor(c.seconds / 60)}:${pad(Math.floor(c.seconds % 60))}` : "",
  };
  return template
    .replace(/#?\{(\w+)\}/g, (all, k: string) => {
      const v = vals[k];
      if (v === undefined) return all;
      return all.startsWith("#") ? (v ? `#${v}` : "") : all;
    })
    .replace(/\{(\w+)\}/g, (all, k: string) => vals[k] ?? all)
    .replace(/[ \t]+/g, " ")
    .replace(/\s+·\s*$/, "")
    .trim();
}
