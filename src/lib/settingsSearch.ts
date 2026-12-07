/**
 * Settings search as one system. A row is found when EVERY typed word matches
 * its words (label, hint, option names, its section and category), in any
 * order. A word matches by: the start of a word ("notif"), a synonym from the
 * one shared table below ("ding" = sound), or one typo (words of 4+ letters
 * with the right first letter: "micropone"). Nothing else lives elsewhere.
 */

/** Groups of words that mean the same to a person. One table for everything. */
export const SAME: string[][] = [
  ["clip", "clips", "replay", "instant replay", "save", "saved", "saving", "clipping", "alt c"],
  ["sound", "audio", "chime", "beep", "ding", "noise", "volume", "loud", "sfx"],
  ["record", "recording", "capture", "recorder"],
  ["hotkey", "shortcut", "keybind", "keybinding", "key", "keys", "keyboard", "binding"],
  ["screenshot", "snip", "snipping", "screen shot", "capture"],
  ["notification", "notifications", "toast", "popup", "alert", "notify", "warning", "warn", "card"],
  ["mic", "microphone", "voice"],
  ["track", "tracks", "multitrack", "multi track", "stems", "separate audio", "audio tracks", "split audio"],
  ["quality", "bitrate", "resolution"],
  ["fps", "frame rate", "framerate", "frames per second"],
  ["start", "startup", "launch", "boot", "autostart", "windows start", "login", "sign in"],
  ["delete", "remove", "clean", "cleanup", "clear"],
  ["folder", "location", "path", "directory", "where", "output"],
  ["disk", "storage", "space", "drive"],
  ["dark", "light", "theme", "appearance", "look"],
  ["zoom", "scale", "interface size", "ui size", "bigger", "smaller"],
  ["gpu", "graphics card", "graphics"],
  ["nvenc", "nvidia"],
  ["amf", "amd"],
  ["qsv", "quick sync", "intel"],
  ["ocr", "text from picture", "read text"],
  ["tray", "system tray", "notification area"],
  ["update", "updates", "upgrade", "version"],
  ["log", "logs", "diagnostics", "debug"],
  ["share", "sharing", "discord", "upload", "webhook", "channel", "server"],
  ["discord status", "rich presence", "presence", "activity status", "activity", "playing", "medal", "hide"],
  ["away", "afk", "idle", "inactive", "away from keyboard", "not at my pc", "discord status"],
  ["second card", "own card", "game card", "card mode", "sdk", "no details"],
  ["delay", "countdown", "timer"],
  ["split", "part", "parts", "new file", "segment", "auto split", "automatic file splitting"],
  ["repair", "fix", "cut off", "corrupt", "broken", "remux"],
  ["small", "balanced", "max", "maximum", "high quality", "low quality"],
  ["pointer", "cursor", "mouse"],
  ["codec", "video format"],
  ["eco", "shorter replay", "low battery", "low memory", "save power"],
  ["protect", "when the pc runs short", "lower the replay", "guard"],
  ["preload", "load ahead", "get ready", "warm"],
  ["index", "search list", "this pc search"],
  ["oscilloscope", "waveform line"],
  ["colour", "color"],
  ["star", "starred", "favourite", "favorite", "favourites", "favorites"],
  ["pin to screen", "pinned picture", "pop out", "pop-out", "popout"],
  ["buffer", "replay memory", "replay length"],
  ["lag", "latency", "stutter", "smooth", "slow", "performance", "game first"],
  ["hz", "refresh", "fps", "frame rate"],
  ["gain", "boost", "loudness", "volume"],
  ["restart", "apply", "relaunch", "restart needed"],
  ["reset", "default", "defaults", "restore", "factory"],
  ["privacy", "private", "privacy mode", "pause outside games"],
  ["opacity", "transparent", "transparency", "see-through", "see through", "translucent", "solid"],
  ["corner", "position", "placement", "bottom right", "top right"],
  ["fullscreen", "full screen", "full-screen", "in game", "in-game", "overlay", "over games"],
  // What clips record ("what channels lastshot captures", "only the game", "leave out spotify", "two mics").
  ["channel", "channels", "output", "outputs", "device", "devices", "speakers", "headphones", "cable", "vb"],
  ["except", "exclude", "leave out", "without", "ignore", "block"],
  ["several", "multiple", "two", "both", "many", "more than one"],
  ["app", "apps", "program", "programs", "process"],
];

/** The Settings categories' own names, so a row is found by its page too. */
const CATEGORY_TEXT = new Map<string, string>();
export function registerCategories(list: { id: string; title: string; about: string }[]): void {
  for (const c of list) CATEGORY_TEXT.set(c.id, `${c.title} ${c.about}`);
}
const CATEGORY_TITLE = new Map<string, string>();
export function registerCategoryTitles(list: { id: string; title: string }[]): void {
  for (const c of list) CATEGORY_TITLE.set(c.id, c.title);
}
export function categoryTitle(id: string): string {
  return CATEGORY_TITLE.get(id) ?? "";
}
export function categoryText(id: string): string {
  return CATEGORY_TEXT.get(id) ?? "";
}

/** The words of a search ("", spaces → none). */
export function searchWords(q: string): string[] {
  // "alt c" / "alt+c" is the save-clip key: it means clip.
  // "Ctrl + Shift + S" is one key (as a row shows it: "Ctrl+Shift+S"), not three words.
  const all = q.toLowerCase().replace(/\s*\+\s*/g, "+").replace(/\balt\+?\s*c\b/g, "clip").replace(/\bgame\s*mode\b/g, "light recording games").split(/\s+/).filter(Boolean);
  // Filler ("when", "the"), modifier keys and lone letters ("alt c sound")
  // only count when nothing else was typed.
  const rest = all.filter((w) => w.length > 1 && !FILLER.has(w));
  return rest.length ? rest : all;
}

const FILLER = new Set(["a", "an", "the", "to", "of", "my", "for", "in", "on", "is", "are", "when", "do", "does", "how", "i", "can", "and", "or", "with", "it", "me", "mode", "ui", "change", "set", "turn", "enable", "disable", "before", "after", "alt", "ctrl", "shift", "win"]);

/** Where `w` starts a word in `t` (lower case), from `from`; -1 when nowhere. */
export function wordAt(t: string, w: string, from = 0): number {
  for (let i = t.indexOf(w, from); i >= 0; i = t.indexOf(w, i + 1)) {
    if (i === 0 || !/[\p{L}\p{N}]/u.test(t[i - 1])) return i;
  }
  return -1;
}

/** The searched word and the other words that mean it (multi-word members stay whole). */
export function alikeWords(w: string): string[] {
  const out = new Set<string>([w]);
  if (w.length >= 3) {
    for (const g of SAME) {
      if (g.some((x) => x === w || (x.startsWith(w) && !x.includes(" ")) || (w.length >= 4 && w.startsWith(x) && x.length >= 4 && w.length - x.length <= 2))) {
        for (const x of g) out.add(x);
      }
    }
  }
  return [...out];
}

/** One edit apart (insert, delete, replace or swap), for typos. */
export function oneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  return s.slice(i) === l.slice(i + 1);
}

const wordsOf = (t: string): string[] => t.match(/[\p{L}\p{N}]+/gu) ?? [];

/** How well `w` matches the (lower-case) text: 3 = starts a word, 2 = a synonym does, 1 = a typo of a word, 0 = no. */
export function wordScore(t: string, w: string): number {
  if (wordAt(t, w) >= 0) return 3;
  const alike = alikeWords(w);
  if (alike.some((a) => a !== w && wordAt(t, a) >= 0)) return 2;
  if (w.length >= 4) {
    for (const x of wordsOf(t)) {
      if (x.length >= 4 && x[0] === w[0] && oneEdit(x, w)) return 1;
      // A typo in the middle of a longer word being typed ("micropone").
      if (x.length > w.length && x[0] === w[0] && oneEdit(x.slice(0, w.length), w)) return 1;
    }
  }
  return 0;
}

/** Every word matches the text or the context (section, category), any order. */
export function matchesAll(text: string, words: string[], context = ""): boolean {
  return score(text, words, context) > 0;
}

/** 0 when a word misses; otherwise higher is better. Words found in the
 *  row's own text weigh more than ones found only in its section. */
export function score(text: string, words: string[], context = ""): number {
  if (!words.length) return 1;
  const t = text.toLowerCase();
  const c = context.toLowerCase();
  let total = 0;
  for (const w of words) {
    const own = wordScore(t, w);
    const best = own > 0 ? own * 2 : c ? wordScore(c, w) : 0;
    if (best === 0) return 0;
    total += best;
  }
  return total;
}

// ------------------------------------------------------------------ ranking

/** One searchable row, split by where each text came from. */
export interface RankRow {
  label: string;
  hint: string;
  /** The control's own words (option names, titles). */
  extra: string;
  /** Its section's title and description. */
  section: string;
  /** Its section's title alone: a word there is the row's own ("Countdown" is about recording). */
  title?: string;
  /** Its category's title and description. */
  category: string;
}

type Tier = 0 | 1 | 2 | 3 | 4; // none, typo, synonym, prefix, exact
const FIELDS = ["label", "hint", "extra", "section", "category"] as const;
/** Points per field and tier (typo, synonym, prefix, exact). The label dominates. */
const POINTS: Record<(typeof FIELDS)[number], [number, number, number, number]> = {
  label: [10, 22, 70, 100],
  hint: [4, 10, 28, 40],
  extra: [3, 8, 20, 30],
  section: [3, 12, 30, 45],
  category: [2, 18, 30, 45],
};

/** A crude stem so "saving", "saved" and "save" are one word (matching only, never shown). */
export function stem(x: string): string {
  let s = x;
  if (s.length > 4 && s.endsWith("ing")) s = s.slice(0, -3);
  else if (s.length > 3 && s.endsWith("ed")) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith("es")) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith("s") && !s.endsWith("ss")) s = s.slice(0, -1);
  else if (s.length > 5 && s.endsWith("er")) s = s.slice(0, -2); // encoder = encode, recorder = record
  if (s.length > 3 && s.endsWith("e")) s = s.slice(0, -1);
  if (s.length > 3 && s[s.length - 1] === s[s.length - 2]) s = s.slice(0, -1);
  return s;
}

/** How `w` matches the (lower-case) text; `loose` allows synonyms and typos. */
/** A synonym counts as a whole word or phrase only ("key" must not find "keyframe"). */
function sameWord(t: string, a: string): boolean {
  // Phrases in SAME are plain words and spaces: a padded includes is a word-boundary match.
  if (a.includes(" ")) return ` ${wordsOf(t).join(" ")} `.includes(` ${a} `);
  const sa = stem(a);
  return wordsOf(t).some((x) => x === a || stem(x) === sa);
}

/** Categories whose rows ARE that thing: every row in Shortcuts is a hotkey. */
const KIND_CATEGORIES = ["shortcuts"];

function tierOf(t: string, w: string, loose: boolean): Tier {
  if (!t) return 0;
  const ws = stem(w);
  if (wordsOf(t).some((x) => x === w || stem(x) === ws)) return 4;
  if (wordAt(t, w) >= 0) return 3;
  if (!loose) return 0;
  if (alikeWords(w).some((a) => a !== w && sameWord(t, a))) return 2;
  return wordScore(t, w) === 1 ? 1 : 0;
}

/** Score of every row for the typed words, 0 = no match. Typos only count
 *  for a word that no row has as itself; synonyms always count, but less. */
export function rankRows(rows: RankRow[], words: string[]): number[] {
  if (!words.length) return rows.map(() => 1);
  const low = rows.map((r) => ({ label: r.label.toLowerCase(), hint: r.hint.toLowerCase(), extra: r.extra.toLowerCase(), section: r.section.toLowerCase(), category: r.category.toLowerCase(), title: (r.title ?? "").toLowerCase() }));
  const direct = words.map((w) => low.some((r) => FIELDS.some((f) => tierOf(r[f], w, false) > 0)));
  // How many of the words each row has in its own text (not only its section).
  const cover: number[] = low.map(() => 0);
  const scores = low.map((r, ri) => {
    let total = 0;
    let anyStrong = false;
    let inLabel = 0;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      let best = 0;
      let rest = 0;
      let bestTier: Tier = 0;
      let bestField = "";
      let mine = false;
      let mineDirect = false;
      for (const f of FIELDS) {
        const tier = tierOf(r[f], w, true);
        if (tier === 0 || (tier === 1 && direct[i])) continue;
        if (f === "label" || f === "hint" || f === "extra" || (f === "category" && KIND_CATEGORIES.some((k) => r.category.startsWith(k)))) {
          mine = true;
          if (tier >= 3) mineDirect = true;
        }
        const p = POINTS[f][tier - 1];
        // The same word again elsewhere in the row adds a little; in the section or category it adds nothing.
        if (f !== "section" && f !== "category") rest += p;
        if (p > best) {
          best = p;
          bestTier = tier;
          bestField = f;
        }
      }
      if (best === 0) return 0;
      // `rest` holds only the row's own fields; keep `rest - best` meaning "the other own matches".
      if (bestField === "section" || bestField === "category") rest += best;
      if (bestTier >= 3) anyStrong = true;
      if (!mineDirect && tierOf(r.title, w, false) > 0) mine = mineDirect = true;
      // Coverage counts the word itself (or its start), not a synonym.
      if (mineDirect) cover[ri]++;
      if (tierOf(r.label, w, true) > 0) inLabel++;
      // A word found only in the row's section or category, not in the row itself,
      // counts a quarter: "Whose sound" is not about clips just because its section is.
      total += (best + (rest - best) * 0.15) * (mine ? 1 : 0.25);
    }
    // All the words in the label, and then side by side: a phrase.
    if (words.length > 1 && inLabel === words.length) {
      total += 60;
      const lw = wordsOf(r.label);
      const at = lw.findIndex((x) => tierOf(x, words[0], false) > 0);
      if (at >= 0 && words.every((w, k) => lw[at + k] !== undefined && tierOf(lw[at + k], w, false) > 0)) total += 60;
    }
    // Only synonyms and typos matched: low.
    if (!anyStrong) total *= 0.6;
    return Math.max(0.1, total - r.label.length * 0.01);
  });
  // Several words and some rows have all of them in their own text: those are the
  // results (like VS Code); a row with only some of them is loosely related.
  if (words.length > 1 && cover.some((c, i) => c === words.length && scores[i] > 0))
    return scores.map((s, i) => (s > 0 && cover[i] < words.length ? s * 0.3 : s));
  return scores;
}

/** Rows scoring under this are "loosely related" (collapsed). */
export function strongCut(scores: number[]): number {
  return Math.max(0, ...scores) * 0.4;
}
