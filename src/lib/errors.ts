/**
 * One error model for the whole app (EC1): every failure the user sees reads
 * the same way, in every module. What happened in plain words, why when it is
 * known, and the one action that fixes it. Windows' own text and codes are
 * never the headline: they go under "Copy details".
 *
 * Rust sends a sentence and, on a second line, the kind and the raw text
 * (`src-tauri/src/errors.rs`):
 *
 *     The drive is full. Free up space, or save to another drive.
 *     [disk-full] There is not enough space on the disk. (os error 112)
 *
 * Errors that do not carry the line (older commands, the browser, WebView2)
 * are read by their codes and Windows' wording, so they get the same words.
 *
 * Pure: no imports from the app, so it runs in tests and in every window.
 * The actions that open something are in `errorFixes.ts`; the card is
 * `components/ErrorCard.tsx`; toasts use the same words through ToastCard.
 */

export type ErrKind =
  | "disk-full"
  | "access-denied"
  | "read-only"
  | "in-use"
  | "missing"
  | "drive-gone"
  | "share-offline"
  | "encoder"
  | "gpu"
  | "device-lost"
  | "timed-out"
  | "cancelled"
  | "no-contact"
  | "other";

const KINDS: readonly ErrKind[] = ["disk-full", "access-denied", "read-only", "in-use", "missing", "drive-gone", "share-offline", "encoder", "gpu", "device-lost", "timed-out", "cancelled", "no-contact", "other"];

/**
 * The sentence per kind when nothing more precise is known. The same words
 * as `Kind::sentence` in errors.rs (a test checks they match).
 */
export const SENTENCE: Record<ErrKind, string> = {
  "disk-full": "The drive is full. Free up space, or save to another drive.",
  "access-denied": "Windows did not let Lastshot do that (access denied). The folder may be protected, or an antivirus may be blocking it.",
  "read-only": "The drive or file is read-only. Save somewhere else, or remove the write protection.",
  "in-use": "Another app is using the file (a player, an editor, antivirus or search indexing). Close it, then try again.",
  missing: "It is not there any more (moved, renamed or deleted).",
  "drive-gone": "The drive was removed or stopped answering. Plug it back in, then try again.",
  "share-offline": "The network folder is not reachable. Check that the other PC or NAS is on and connected, then try again.",
  encoder: "The video encoder stopped working. Try again; if it keeps failing, update the graphics driver or pick another encoder in Settings > Instant replay.",
  gpu: "The graphics driver stopped or reset. Lastshot starts capture again by itself; if it keeps happening, update the graphics driver.",
  "device-lost": "The device was unplugged or stopped answering. Plug it back in, or pick another one.",
  "timed-out": "It did not answer in time. Try again.",
  cancelled: "Cancelled.",
  "no-contact": "Lastshot's engine did not answer. Try again; if it keeps happening, restart Lastshot from the tray.",
  other: "Something went wrong. Try again; if it keeps happening, Copy details has what to report.",
};

/** The one action that fixes a failure. A place offers it when it can run it. */
export type FixId = "retry" | "reveal" | "free-space" | "other-drive" | "encoder-settings" | "camera-privacy" | "mic-privacy";

export const FIX_LABEL: Record<FixId, string> = {
  retry: "Try again",
  reveal: "Show in Explorer",
  "free-space": "Free up space",
  "other-drive": "Pick another drive",
  "encoder-settings": "Open encoder settings",
  "camera-privacy": "Open camera privacy",
  "mic-privacy": "Open microphone privacy",
};

/** What usually fixes each kind, best first. */
const FIXES: Record<ErrKind, FixId[]> = {
  "disk-full": ["free-space", "other-drive", "retry"],
  "access-denied": ["retry", "reveal"],
  "read-only": ["other-drive", "reveal"],
  "in-use": ["retry"],
  missing: ["reveal", "retry"],
  "drive-gone": ["retry", "other-drive"],
  "share-offline": ["retry", "other-drive"],
  encoder: ["retry", "encoder-settings"],
  gpu: ["retry"],
  "device-lost": ["retry"],
  "timed-out": ["retry"],
  cancelled: [],
  "no-contact": ["retry"],
  other: ["retry"],
};

/** Where it went wrong, when it changes the words or the action. */
export type ErrContext = "save" | "camera" | "microphone";

export interface Explained {
  kind: ErrKind;
  /** The sentence the user reads: what happened, why, what to do. */
  text: string;
  /** Windows' or the engine's own text and codes, for Copy details ("" when there is none). */
  details: string;
  /** The actions that fix it, best first; a place shows the first one it can run. */
  fixes: FixId[];
  /** Not a failure: the user cancelled it. Shown as information. */
  info: boolean;
}

/** The raw text of anything thrown or rejected, without "Error: " in front. */
export function errText(e: unknown): string {
  let s: string;
  if (typeof e === "string") s = e;
  // The camera's and the microphone's errors say what they are in the name ("NotAllowedError").
  else if (typeof DOMException !== "undefined" && e instanceof DOMException) s = e.message ? `${e.name}: ${e.message}` : e.name;
  else if (e instanceof Error) s = e.message || e.name;
  else if (e && typeof e === "object" && "message" in e && typeof (e as { message: unknown }).message === "string") s = (e as { message: string }).message;
  else if (e === undefined || e === null) s = "";
  else {
    try {
      s = typeof e === "object" ? JSON.stringify(e) : String(e);
    } catch {
      s = String(e);
    }
  }
  return s.replace(/^(Error:\s*)+/i, "").trim();
}

/** The drive ("E:") or share ("\\nas\clips") of a path. */
export function placeOf(path: string | undefined): string | null {
  if (!path) return null;
  const p = path.replace(/\//g, "\\");
  const unc = /^\\\\([^\\]+)(?:\\([^\\]+))?/.exec(p);
  if (unc) return unc[2] ? `\\\\${unc[1]}\\${unc[2]}` : `\\\\${unc[1]}`;
  const d = /^([a-z]):/i.exec(p);
  return d ? `${d[1].toUpperCase()}:` : null;
}

const nameOf = (path: string | undefined): string | null => (path ? path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || null : null);

/** The sentence for a kind, naming the drive, share or file when that helps (as `sentence_at` in errors.rs). */
export function sentenceAt(kind: ErrKind, path?: string): string {
  const place = placeOf(path);
  const name = nameOf(path);
  const unc = !!place?.startsWith("\\\\");
  if (kind === "drive-gone" && place && !unc) return `Drive ${place} is not connected. Plug it back in, then try again.`;
  if (kind === "share-offline" && place && unc) return `The network folder ${place} is not reachable. Check that the other PC or NAS is on and connected, then try again.`;
  if (kind === "disk-full" && place && !unc) return `Drive ${place} is full. Free up space, or save to another drive.`;
  if (kind === "missing" && name) return `“${name}” is not there (moved, renamed or deleted).`;
  return SENTENCE[kind];
}

/** Codes first (they are exact), then Windows' and the browser's words. */
const OS_CODE: [RegExp, ErrKind][] = [
  [/os error (1223)\b/i, "cancelled"],
  [/os error (112|39)\b/i, "disk-full"],
  [/os error (32|33|1224)\b/i, "in-use"],
  [/os error (5|1314|225|226)\b/i, "access-denied"],
  [/os error 19\b/i, "read-only"],
  [/os error (21|15|1167|55|1006|483|1117|433)\b/i, "drive-gone"],
  [/os error (53|64|59|67|51|1231|1232|1222|1311)\b/i, "share-offline"],
  [/os error (2|3)\b/i, "missing"],
  [/os error (1460|121|258|10060)\b/i, "timed-out"],
];
const HRESULT: [RegExp, ErrKind][] = [
  [/0x80070070\b/i, "disk-full"],
  [/0x80070020\b/i, "in-use"],
  [/0x80070005\b/i, "access-denied"],
  [/0x8007000[23]\b/i, "missing"],
  [/0x887a000[567]\b|0x887a0020\b/i, "gpu"],
  [/0x88890004\b|0x8889000f\b/i, "device-lost"],
  [/0x8889000a\b/i, "in-use"],
  [/0xc00d[0-9a-f]{4}\b/i, "encoder"],
];
const WORDS: [RegExp, ErrKind][] = [
  [/^cancell?ed\b|\bwas cancell?ed\b|\bAbortError\b/i, "cancelled"],
  [/not enough space|disk is full|drive is full|StorageFull/i, "disk-full"],
  [/being used by another process|sharing violation|in use by another|NotReadableError|Could not start video source/i, "in-use"],
  [/write-protected|read-only file ?system/i, "read-only"],
  [/access is denied|permission denied|NotAllowedError|PermissionDenied/i, "access-denied"],
  [/device removed|device hung|DXGI_ERROR_DEVICE|graphics device lost/i, "gpu"],
  [/network path was not found|network name is no longer|network location cannot be reached|network folder \S* ?is not reachable/i, "share-offline"],
  [/device is not ready|drive was removed|no longer available|stopped responding/i, "drive-gone"],
  [/AUDCLNT_E_DEVICE_INVALIDATED|device (?:was |has been )?invalidated|NotFoundError|Requested device not found|OverconstrainedError/i, "device-lost"],
  [/\bencoder\b|\bnvenc\b|\bamf\b|quick sync|MF_E_/i, "encoder"],
  [/\btimed out\b|\btimeout\b|did not answer in time/i, "timed-out"],
  // Only Tauri's own words: "failed to fetch" or "IPC" in other text is not the engine.
  [/^command \S+ not found\b|window\.__TAURI__ is undefined|__TAURI_INTERNALS__/i, "no-contact"],
  // A file or a folder, not anything "not found" (a plugin, a device, a command).
  [/cannot find the (file|path)|no such file|\b(file|path|folder|directory|clip|picture|video) (was )?not found|is not there\b|not there any more|(file|path|folder|directory) does not exist/i, "missing"],
];

/** Text that is Windows', Rust's or the browser's own, not a sentence of ours. */
const RAW = /\(os error \d+\)|\b0x[0-9a-f]{6,8}\b|^\w*(Error|Exception)\b|^[a-z]|\bThe system cannot\b|\bAccess is denied\b|\bThe process cannot access\b|\bThere is not enough space\b/;

/** Codes in a sentence of ours ("(code 0x20)", "(0x887A0005)", "(os error 5)"): they go to the details. */
const CODES = /\s*\((?:os error \d+|code 0x[0-9a-f]+|0x[0-9a-f]{6,8})\)/gi;
/** The same, for a yes/no test (a /g regex keeps its place between tests). */
const HAS_CODE = new RegExp(CODES.source, "i");
/** Code talk, not words for the user: "TypeError: ...", a Rust panic, "GlobalLock returned null". */
const INTERNAL = /^\w*(Error|Exception)\b|\bpanicked\b|\bcalled `|\b[A-Z][a-z]+[A-Z]\w* (returned|failed)\b|\bunwrap\b/;

function classify(s: string): ErrKind | null {
  for (const [re, k] of OS_CODE) if (re.test(s)) return k;
  // 0x8007xxxx wraps a Win32 code (as `kind_of_hresult` in errors.rs).
  const w = /\b0x8007([0-9a-f]{4})\b/i.exec(s);
  if (w) {
    const code = `os error ${parseInt(w[1], 16)}`;
    for (const [re, k] of OS_CODE) if (re.test(code)) return k;
  }
  for (const list of [HRESULT, WORDS]) for (const [re, k] of list) if (re.test(s)) return k;
  return null;
}

/** A sentence starts with a capital and ends with a full stop. */
function sentence(s: string): string {
  const t = s.trim();
  if (!t) return t;
  const c = t[0].toUpperCase() + t.slice(1);
  return /[.!?…)”"]$/.test(c) ? c : `${c}.`;
}

/**
 * Anything thrown, read as the app's one error: its kind, the sentence, the
 * raw details and the actions that fix it. `path` names the file, drive or
 * share in the sentence; `context` adjusts the action (a save offers Pick
 * another drive; the camera and the microphone offer Windows' privacy page).
 */
export function explainError(e: unknown, opts: { path?: string; context?: ErrContext } = {}): Explained {
  const raw = errText(e);
  let kind: ErrKind | null = null;
  let text = "";
  let details = "";
  // The tag line from Rust: "\n[kind] details".
  const tag = /\n\[([a-z-]+)\](?: ([\s\S]*))?$/.exec(raw);
  if (tag && (KINDS as readonly string[]).includes(tag[1])) {
    kind = tag[1] as ErrKind;
    text = raw.slice(0, tag.index).trim();
    details = (tag[2] ?? "").trim();
  } else {
    kind = classify(raw);
    const codes = raw.match(CODES)?.map((c) => c.trim()).join(" ") ?? "";
    if (kind && kind !== "other" && RAW.test(raw)) {
      text = sentenceAt(kind, opts.path);
      details = raw;
    } else if (!kind && (INTERNAL.test(raw) || (HAS_CODE.test(raw) && !/^[A-Z“"]/.test(raw)))) {
      // (A sentence of ours with a code in it keeps its words; the code goes to the details below.)
      // Windows', Rust's or the browser's own text that matches no kind: never
      // the headline. The plain sentence, and the text under Copy details.
      text = SENTENCE.other;
      details = raw;
    } else {
      text = raw.replace(CODES, "").trim();
      details = codes ? raw : "";
    }
  }
  kind = kind ?? "other";
  if (!text) text = sentenceAt(kind, opts.path);
  text = sentence(text);
  let fixes = [...FIXES[kind]];
  if (opts.context === "camera" && (kind === "access-denied" || kind === "in-use")) fixes = kind === "access-denied" ? ["camera-privacy", "retry"] : ["retry"];
  if (opts.context === "microphone" && kind === "access-denied") fixes = ["mic-privacy", "retry"];
  if (opts.context !== "save") fixes = fixes.filter((f) => f !== "other-drive" || kind === "read-only");
  if (opts.context === "camera" && kind === "access-denied") text = "Windows is not letting Lastshot use the camera. Turn on camera access for desktop apps in Windows' privacy settings.";
  if (opts.context === "camera" && kind === "in-use") text = "Another app is using the camera. Close it there, then try again.";
  if (opts.context === "camera" && kind === "device-lost") text = "No camera found. Plug one in, or pick another in the layer's settings.";
  return { kind, text, details: details === text ? "" : details, fixes, info: kind === "cancelled" };
}

/** Just the sentence (for a toast body, a status line or `say`). */
export function errSentence(e: unknown, opts?: { path?: string; context?: ErrContext }): string {
  return explainError(e, opts).text;
}

/** True when the text carries a raw error worth mapping (a tag, a code, Windows' words). */
export function looksRaw(s: string | undefined): boolean {
  if (!s) return false;
  const t = s.replace(/^(Error:\s*)+/i, "");
  return /\n\[[a-z-]+\]/.test(t) || HAS_CODE.test(t) || (RAW.test(t) && classify(t) !== null);
}

/**
 * Details may be pasted into a public bug report, so who and where are hidden:
 * the profile folder (a name with spaces too, up to the next separator) becomes
 * %USERPROFILE%, and a network PC's name becomes <pc>. The rest of the path
 * stays (it is what tells why the file failed).
 */
export function redact(s: string): string {
  return s
    .replace(/\b[a-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+[^\\/\r\n"'“”<>|:*?()\]]+/gi, "%USERPROFILE%")
    .replace(/(^|[\s"'(“])(\\\\|\/\/)(?!\?\\|\.\\)[^\\/\s"'<>|:*?]+(?=[\\/])/g, "$1$2<pc>");
}

/**
 * The text "Copy details" puts on the clipboard: the title, the sentence,
 * the raw details and the version, with the user's own profile path hidden.
 */
export function copyDetailsText(title: string, text?: string, details?: string, version?: string): string {
  const lines = [title, text, details ? `Details: ${details}` : "", version ? `Lastshot ${version}` : ""].filter(Boolean) as string[];
  return redact([...new Set(lines)].join("\n"));
}
