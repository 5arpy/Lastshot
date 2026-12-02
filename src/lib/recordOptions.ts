/**
 * Screen recording and encoder options, without the DOM: the file name
 * template (tokens, a local preview for the browser, inserting a token at the
 * cursor), what the PC can encode (labels, the codec fallback), and how the
 * time left and the countdown read.
 */
import type { EncoderBackend, EncoderCaps, VideoCodec } from "./types";

// ------------------------------------------------------------- file names

export const DEFAULT_RECORD_NAME = "{app} Recording {date} {time}";

/** The tokens a file name can use, with what each gives. */
export const RECORD_NAME_TOKENS: { token: string; hint: string }[] = [
  { token: "{app}", hint: "The game or app being recorded" },
  { token: "{game}", hint: "The same as {app}: handy as a folder, like {game}/{date}" },
  { token: "{date}", hint: "Date, like 2026-11-17" },
  { token: "{time}", hint: "Time, like 20-15-03" },
  { token: "{year}", hint: "Year, like 2026" },
  { token: "{month}", hint: "Month, 01-12" },
  { token: "{day}", hint: "Day of the month, 01-31" },
  { token: "{hour}", hint: "Hour, 00-23" },
  { token: "{minute}", hint: "Minute, 00-59" },
  { token: "{second}", hint: "Second, 00-59" },
  { token: "{res}", hint: "Resolution, like 1920x1080" },
  { token: "{fps}", hint: "Frame rate, like 60 (type {fps}fps for 60fps)" },
  { token: "{codec}", hint: "Video format: H264, HEVC or AV1" },
];

/** Characters Windows does not allow in a file or folder name (a / or \ makes a subfolder instead). */
const BAD_CHARS = /[:*?"<>|]/;

/** The deepest folder layout a name may make (the last part is the file). */
export const MAX_NAME_PARTS = 6;

/** Why a template cannot be a file name, in plain words, or null when it can. */
export function recordNameError(template: string): string | null {
  if (!template.trim()) return "Type a name, or press Default.";
  if (BAD_CHARS.test(template)) return 'A file name can\'t contain : * ? " < > |';
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f]/.test(template)) return "A file name can't contain control characters.";
  // Same words as the app's own check.
  const known = new Set(RECORD_NAME_TOKENS.map((t) => t.token.toLowerCase()));
  const unknown = template.match(/\{[^{}]*\}/g)?.find((t) => !known.has(t.toLowerCase()));
  if (unknown) return `Unknown name part ${unknown}. These work: ${RECORD_NAME_TOKENS.map((t) => t.token).join(" ")}.`;
  // A / or \ makes a folder: every part needs a name, and none may climb out.
  const parts = template.split(/[/\\]/).map((p) => p.trim());
  if (parts.length > 1) {
    if (parts.length > MAX_NAME_PARTS) return `At most ${MAX_NAME_PARTS - 1} folders deep.`;
    if (!parts[0]) return "Start with a folder name, not a slash.";
    const bad = parts.findIndex((p) => !p);
    if (bad >= 0 && bad < parts.length - 1) return "A folder in the name is empty (two slashes in a row).";
    if (parts.some((p) => p === "." || p === "..")) return "A folder can't be . or .. .";
    if (!parts[parts.length - 1]) return "The file name is empty: nothing after the last slash.";
  }
  return null;
}

export interface NameContext {
  app: string;
  at: Date;
  width: number;
  height: number;
  fps: number;
  codec: VideoCodec;
  ext: string;
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * The file name a template gives (the browser preview; the installed app asks
 * the backend). Unknown tokens stay as typed (recordNameError reports them); trailing dots and spaces go,
 * like Windows does.
 */
export function renderRecordName(template: string, c: NameContext): string {
  const d = c.at;
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  const values: Record<string, string> = {
    app: c.app,
    game: c.app,
    date,
    time,
    year: String(d.getFullYear()),
    month: pad(d.getMonth() + 1),
    day: pad(d.getDate()),
    hour: pad(d.getHours()),
    minute: pad(d.getMinutes()),
    second: pad(d.getSeconds()),
    res: `${c.width}x${c.height}`,
    fps: String(Math.round(c.fps)),
    // No dot, like the app: "H264".
    codec: CODEC_LABEL[c.codec].replace(".", ""),
  };
  // Each part between slashes is a folder; the last one is the file.
  const stem = template
    .split(/[/\\]/)
    .map((part) =>
      part
        .replace(/\{([a-z]+)\}/gi, (all, k: string) => values[k.toLowerCase()] ?? all)
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[. ]+$/, ""),
    )
    .filter(Boolean)
    .join("/");
  return `${stem || "Recording"}.${c.ext}`;
}

/**
 * Puts `token` in place of the selection [start, end) exactly as it is (no
 * spaces added, so "{year}{month}{day}" stays possible); the caret lands
 * after it.
 */
export function insertToken(text: string, start: number, end: number, token: string): { text: string; caret: number } {
  const a = Math.max(0, Math.min(start, end, text.length));
  const b = Math.max(a, Math.min(Math.max(start, end), text.length));
  return { text: text.slice(0, a) + token + text.slice(b), caret: a + token.length };
}

// --------------------------------------------------------------- encoders

export const CODEC_LABEL: Record<VideoCodec, string> = { h264: "H.264", hevc: "HEVC", av1: "AV1" };

/** What the app tries, in order, when a codec is missing. */
const FALLBACK: Record<VideoCodec, VideoCodec[]> = {
  av1: ["av1", "hevc", "h264"],
  hevc: ["hevc", "h264"],
  h264: ["h264"],
};

/** How this PC encodes a codec: on the graphics card, on the CPU, or not at all. */
export function codecSupport(caps: EncoderCaps, codec: VideoCodec): "hardware" | "software" | "none" {
  const c = caps.codecs.find((x) => x.codec === codec);
  if (!c) return "none";
  if (c.hardware.length) return "hardware";
  return c.software ? "software" : "none";
}

/** The codec that is actually used when `codec` is picked. */
export function codecInUse(caps: EncoderCaps, codec: VideoCodec): VideoCodec {
  return FALLBACK[codec].find((c) => codecSupport(caps, c) !== "none") ?? "h264";
}

/** A short note for a codec choice (null = it simply works). */
export function codecNote(caps: EncoderCaps | null, codec: VideoCodec): string | null {
  if (!caps) return null;
  const s = codecSupport(caps, codec);
  if (s === "hardware") return null;
  if (s === "software") return "Runs on the CPU on this PC (no graphics card encoder for it), which can cost game frames.";
  const use = codecInUse(caps, codec);
  return `Not available on this PC - uses ${CODEC_LABEL[use]} instead.`;
}

/** Every hardware encoder found, once. */
export function hardwareEncoders(caps: EncoderCaps | null): string[] {
  if (!caps) return [];
  return [...new Set(caps.codecs.flatMap((c) => c.hardware))];
}

type Vendor = Exclude<EncoderBackend, "auto" | "software">;
const VENDOR_RE: Record<Vendor, RegExp> = {
  nvidia: /nvidia|nvenc|geforce|\brtx\b|\bgtx\b|quadro/i,
  amd: /\bamd\b|\bamf\b|radeon/i,
  intel: /intel|\bqsv\b|quick ?sync|\barc\b/i,
};

/** Which graphics card makers have an encoder on this PC. */
export function vendorsFound(caps: EncoderCaps | null): Set<Vendor> {
  const out = new Set<Vendor>();
  for (const name of hardwareEncoders(caps))
    for (const v of Object.keys(VENDOR_RE) as Vendor[]) if (VENDOR_RE[v].test(name)) out.add(v);
  return out;
}

/** Whether a backend choice can work here (null = do not know yet). */
export function backendFound(caps: EncoderCaps | null, b: EncoderBackend): boolean | null {
  if (!caps) return null;
  if (b === "auto") return true;
  if (b === "software") return caps.codecs.some((c) => c.software);
  return vendorsFound(caps).has(b);
}

// ------------------------------------------------------------------- time

/** "45 s left", "12 min left", "1 h 20 min left". */
export function timeLeftText(seconds: number): string {
  const s = Math.max(0, seconds);
  if (s < 90) return `${Math.ceil(s)} s left`;
  if (s < 3600) return `${Math.round(s / 60)} min left`;
  const total = Math.round(s / 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return m ? `${h} h ${m} min left` : `${h} h left`;
}

/** The whole second a countdown shows, `elapsed` seconds after it said `left`. Never below 1. */
export function countdownShown(left: number, elapsed: number): number {
  return Math.max(1, Math.ceil(left - Math.max(0, elapsed)));
}

/** "Off", "10 min", "1 h", "1 h 30 min" for a length in minutes. */
export function minutesText(min: number): string {
  if (min <= 0) return "Off";
  if (min < 60) return `${+min.toFixed(1)} min`;
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** "No time limit." or "Stops by itself after 30 min or at 4 GB." */
export function recordLimitText(maxMinutes: number, maxGb: number): string {
  const parts = [maxMinutes > 0 && `after ${minutesText(maxMinutes)}`, maxGb > 0 && `at ${+maxGb.toFixed(1)} GB`].filter(Boolean);
  return parts.length ? `Stops by itself ${parts.join(" or ")}.` : "No time limit.";
}

// ---------------------------------------------------------------- quality

export type QualityLevel = "small" | "balanced" | "max";

export const QUALITY_LEVELS: { value: QualityLevel; label: string; hint: string }[] = [
  { value: "small", label: "Small", hint: "Half the bitrate: small files, lightest on the PC" },
  { value: "balanced", label: "Balanced", hint: "Looks good, files stay a sensible size (default)" },
  { value: "max", label: "Max", hint: "Twice the bitrate and the most detail: big files" },
];

/** One line of what recording quality is now ("Balanced, 60 fps, 12 Mbit/s, H.264, sound 128 kbit/s"): the Screen recording page shows it, because instant replay owns the values. */
export function qualitySummary(s: { recordQuality?: string; targetFps: number; bitrateKbps: number; codec: string; audioKbps?: number }): string {
  const level = QUALITY_LEVELS.find((q) => q.value === s.recordQuality)?.label ?? "Custom";
  const mbit = Math.round((s.bitrateKbps / 1000) * 10) / 10;
  const codec = s.codec.toUpperCase().replace("H264", "H.264").replace("HEVC", "H.265");
  return `${level}, ${s.targetFps} fps, ${mbit} Mbit/s, ${codec}${s.audioKbps ? `, sound ${s.audioKbps} kbit/s` : ""}`;
}

/** What the picture will be like: after Game Mode's 1080p / 60 fps cap, if it is on. */
export interface QualityContext {
  width: number;
  height: number;
  fps: number;
  codec: VideoCodec;
  /** Game Mode (light recording for games) caps the picture at 1080p and 60 fps. */
  lightRecording: boolean;
  /** Encodes on the CPU or an integrated graphics chip: leave the slow, detailed presets off. */
  gentle: boolean;
}

/** Mbit/s a quality level asks for at this picture size and frame rate. */
export function qualityMbit(level: QualityLevel, c: QualityContext): number {
  let { width, height, fps } = c;
  if (!(width > 0 && height > 0)) [width, height] = [1920, 1080];
  if (c.lightRecording && height > 1080) {
    width = Math.round((width * 1080) / height);
    height = 1080;
  }
  if (!(fps > 0)) fps = 60;
  if (c.lightRecording) fps = Math.min(fps, 60);
  // 12 Mbit/s at 1080p60 is the default; a bigger or faster picture needs more
  // (a little less than in proportion), HEVC and AV1 need about 30% less.
  const load = ((width * height) / (1920 * 1080)) ** 0.9 * (fps / 60) ** 0.8;
  const codec = c.codec === "h264" ? 1 : 0.7;
  const factor = { small: 0.5, balanced: 1, max: 2 }[level];
  return Math.max(3, Math.min(100, Math.round(12 * load * codec * factor)));
}

export interface QualityPatch {
  bitrateKbps: number;
  rateControl: "vbr" | "cbr";
  encoderPreset: "auto" | "speed" | "balanced" | "quality";
}

/** The settings one quality choice sets: bitrate, its mode and the encoder preset (typed values stay in Advanced). */
export function qualityPatch(level: QualityLevel, c: QualityContext, rate: string = "vbr"): QualityPatch {
  return {
    bitrateKbps: qualityMbit(level, c) * 1000,
    // The user's CBR / VBR stays; constant quality has no bitrate to set, so it becomes VBR.
    rateControl: rate === "cbr" ? "cbr" : "vbr",
    // Auto follows Game Mode (speed while it is on); Max asks for the most detail unless the PC is gentle.
    encoderPreset: level === "small" ? "speed" : level === "max" ? (c.gentle ? "balanced" : "quality") : "auto",
  };
}

/** Which choice the current settings are exactly, or null when they are custom values. */
export function currentQuality(
  s: { bitrateKbps: number; rateControl: string; encoderPreset: string },
  c: QualityContext,
): QualityLevel | null {
  for (const l of ["balanced", "small", "max"] as const) {
    const p = qualityPatch(l, c);
    if (s.bitrateKbps === p.bitrateKbps && s.rateControl === p.rateControl && s.encoderPreset === p.encoderPreset) return l;
  }
  return null;
}
