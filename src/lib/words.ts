/**
 * One word per thing. Built from `progress\GLOSSARY.md` (binding for all UI
 * text): `WORDS` is the "Use" column, `NEVER` the "Never in the UI" column
 * and the style rules. `words.test.ts` greps the visible strings of `src\`
 * for `NEVER`, so a second name for a thing cannot come back.
 *
 * Code identifiers are not text: only a string with a space in it, or JSX
 * text, is checked. A line that has to keep a banned word (a settings key
 * that is shown to nobody, a search synonym) is listed in `ALLOW`.
 */

/** The allowed name of each thing (the glossary's "Use" column). */
export const WORDS = {
  instantReplay: "Instant replay",
  saveReplay: "Save replay",
  sizeLimit: "Size limit",
  clip: "Clip",
  recording: "Recording",
  screenshot: "Screenshot",
  area: "Area",
  fullScreen: "Full screen",
  window: "Window",
  captureHub: "Capture hub",
  captureHubKey: "Capture hub key",
  controlBar: "Control bar",
  pinToScreen: "Pin to screen",
  pinnedPictures: "Pinned pictures",
  pinTab: "Pin tab",
  star: "Star",
  starred: "Starred",
  marker: "Marker",
  mark: "Mark",
  saveFolder: "Save folder",
  screenshotsFolder: "Screenshots folder",
  recordingsFolder: "Recordings folder",
  addedFolders: "Added folders",
  length: "Length",
  shortcut: "Shortcut",
  audio: "Audio",
  pcSound: "PC sound",
  microphone: "Microphone",
  muteMicInClips: "Mute mic in clips",
  muteMicForAllApps: "Mute mic for all apps",
  monitor: "Monitor",
  delete: "Delete",
  deletePermanently: "Delete permanently",
  removeFromEdit: "Remove from edit",
  deleteOldClips: "Delete old clips",
  showInFolder: "Show in folder",
  fileExplorer: "File Explorer",
  clips: "Clips",
  jobs: "Jobs",
  sleepingTab: "Sleeping tab",
  gameProfile: "Game profile",
  makeSmaller: "Make smaller",
  changeArea: "Change area",
  rotate: "Rotate",
  mirror: "Mirror",
  flip: "Flip",
  adjust: "Adjust",
  trim: "Trim",
  cut: "Cut",
  countdown: "Countdown",
  pauseOutsideGames: "Pause outside games",
  streamerMode: "Streamer mode",
  lightRecordingForGames: "Light recording for games",
  tool: "Tool",
  interfaceSize: "Interface size",
  encoderPreset: "Encoder preset",
  audioKbps: "Sound quality",
  audioMono: "Mono sound",
  hideToTray: "Hide to tray",
  moveToNewWindow: "Move to new window",
  moveToMainWindow: "Move to main window",
  closeWindow: "Close window",
  sleepTab: "Sleep this tab",
  loadToolsAtStart: "Load tools at start",
} as const;

export interface Never {
  /** What it matches in a visible string (never a code identifier: see `isText`). */
  re: RegExp;
  /** The word to use instead. */
  say: string;
  /** Only the frontend is checked for this one (the Rust text still has it in files other rounds own: see the handoff). */
  only?: "ts";
}

// A token is not part of a code word: no letters, digits, "-", "_", "." or "/" before it,
// and no letters, digits, "-" or "_" after it (class names, ids and paths are not text).
const B = "(?<![\\w./:{-])";
const E = "(?![\\w}-])";
const w = (body: string, flags = "i") => new RegExp(`${B}(?:${body})${E}`, flags);

/** Words that never appear in user text (the glossary's last column, and its "never in user text" list). */
export const NEVER: Never[] = [
  { re: w("hotkeys?"), say: "shortcut" },
  { re: w("(?:show|reveal|open)(?: it| the file| file)? in (?:the |file )?explorer"), say: "Show in folder (File Explorer only where Windows is meant)" },
  { re: w("open its folder"), say: "Show in folder" },
  { re: w("favou?rites?", "i"), say: "star / starred" },
  { re: w("colors?"), say: "colour (British)" },
  { re: w("minimize[sd]?"), say: "minimise (British)" },
  { re: w("pop(?:ped)?[- ]?outs?|pop(?:ped)? out"), say: "pin to screen / pinned picture" },
  { re: w("buffer(?:s|ed)?"), say: "instant replay (or: memory use, in a detail line)" },
  { re: w("armed|arm the buffer|arming"), say: "on / turned on" },
  { re: w("snips?"), say: "screenshot" },
  { re: w("engine"), say: "Lastshot, or the feature" },
  { re: w("widgets?"), say: "the thing by its name" },
  { re: w("capture layer"), say: "capture hub" },
  { re: w("persist(?:s|ed|ent)?"), say: "keep / stays" },
  { re: w("ocr"), say: "Copy text" },
  { re: w("codecs?"), say: "video format" },
  { re: w("pixels?"), say: "px, or size" },
  { re: w("executables?"), say: "program / app" },
  { re: w("Save (?:a|the) replay", ""), say: "Save replay" },
  { re: w("saved cards?"), say: "clip" },
  { re: w("lost contact|something is wrong"), say: "name the problem" },
  { re: w("lets go|let's go"), say: "say what happens" },
  { re: w("game mode"), say: "Light recording for games (Windows' own Game Mode: say \"Windows Game Mode\")" },
  { re: w("privacy mode"), say: "Pause outside games" },
  { re: w("save location|output folder|clips folder|save recordings to|save screenshots to|also show clips from"), say: "Save folder / Screenshots folder / Added folders" },
  { re: w("bigger interface|smaller interface"), say: "Increase / Decrease interface size" },
  { re: w("unload(?:s|ed|ing)?"), say: "sleep / sleeping tab" },
  { re: w("mute the mic|mic mute"), say: "Mute mic in clips / Mute mic for all apps" },
  { re: w("(?<!instant )replay (?:on|off)\b"), say: "Instant replay on / off" },
  { re: w("system audio"), say: "PC sound" },
  { re: w("recorders?"), say: "Lastshot, or the feature", only: "ts" },
  { re: w("speed or quality"), say: "Encoder preset" },
  { re: w("ECO", ""), say: "Shorter replay (on low battery or low memory)" },
  { re: w("oscilloscope"), say: "Waveform line" },
  { re: w("prepared frames?|prepare frames?"), say: "Pre-render" },
  { re: w("live hub|snip hub"), say: "Capture hub" },
  { re: w("get ready in the background|get ready, per item"), say: "Load ahead while idle / What to load ahead" },
  { re: w("index upkeep|index memory limit"), say: "Rebuild the search list / Search memory limit" },
  { re: w("protect the pc"), say: "When the PC runs short" },
  { re: /—/, say: "a comma, colon or full stop (no em dash)" },
  { re: /\bSettings >/, say: "Settings ›" },
];

/**
 * Lines that keep a banned word on purpose: `file` ends with the path, `has`
 * is the banned text as written on that line. Keep this short, with a reason.
 */
export const ALLOW: { file: string; has: string; why: string }[] = [
  { file: "annotate/shapes.ts", has: "Color Emoji", why: "font names" },
  { file: "annotate/StyleControls.tsx", has: "Color Emoji", why: "font names" },
  { file: "commands.rs", has: "engine task panicked", why: "internal error text, shown through the EC1 mapper" },
  { file: "recording.rs", has: "engine task failed", why: "internal error text, shown through the EC1 mapper" },
  { file: "media/rebuild.rs", has: "4096 pixels", why: "matches the encoder's raw error text, never shown" },
  { file: "media/compose.rs", has: "frame buffer", why: "internal error text" },
  { file: "media/shrink.rs", has: "frame buffer", why: "internal error text" },
  { file: "media/shrink_verify.rs", has: "decoder type", why: "diagnostic text" },
  { file: "media/container/mp4.rs", has: "codec setup", why: "internal error text" },
  { file: "media/audio.rs", has: "system audio loopback", why: "a detail line of the error, shown through the EC1 mapper" },
  { file: "ocr.rs", has: "OCR", why: "internal error text from the Windows OCR call, shown through the EC1 mapper" },
];

/** The Rust strings the user sees are checked in the same way by `words.test.ts` (src-tauri\src). */
