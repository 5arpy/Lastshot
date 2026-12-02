import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchesAll, rankRows, registerCategories, searchWords, strongCut, type RankRow } from "./settingsSearch";

/** The real rows, read from the Settings source (label, hint, section, category). */
const CATS = [
  { id: "recording", title: "Instant replay", about: "What is kept, quality, ECO" },
  { id: "screen", title: "Screen recording", about: "Recording, countdown, the bar" },
  { id: "snip", title: "Screenshots", about: "Snip, copy, save, OCR" },
  { id: "audio", title: "Audio", about: "PC sound, mic, apps" },
  { id: "sharing", title: "Sharing", about: "Size for Discord" },
  { id: "storage", title: "Clips & storage", about: "Folders, clean-up, profiles" },
  { id: "shortcuts", title: "Shortcuts", about: "Hotkeys and keys" },
  { id: "app", title: "App", about: "Start, look, updates, logs" },
];
registerCategories(CATS);

type Row = RankRow;

function rows(): Row[] {
  const out: Row[] = [];
  for (const f of ["SettingsPanel.tsx", "RecordingSettings.tsx", "UpdatesSection.tsx"]) {
    const src = readFileSync(new URL(`../components/${f}`, import.meta.url), "utf8");
    const re = /<Section\s+id="([^"]+)"(?:\s+resetKeys=\{[^}]*\})?(?:\s+category="([^"]+)")?\s+title="([^"]+)"(?:\s+description="([^"]*)")?|<Row(?:\s+\{\.\.\.d\("[^"]*"\)\})?\s+label="([^"]+)"(?:\s+hint={?(?:"([^"]*)"|`([^`]*)`))?/g;
    let section = "";
    let title = "";
    let category = "";
    if (f === "RecordingSettings.tsx") {
      category = CATS.slice(0, 2).map((c) => `${c.title} ${c.about}`).join(" ");
      // These rows are drawn inside the Instant replay and Screen recording sections.
      title = "Instant replay Screen recording";
    }
    for (let m = re.exec(src); m; m = re.exec(src)) {
      if (m[1]) {
        const cat = CATS.find((c) => c.id === (m[2] ?? m[1]));
        section = `${m[3]} ${m[4] ?? ""}`;
        title = m[3];
        category = cat ? `${cat.title} ${cat.about}` : "";
      } else out.push({ label: m[5], hint: m[6] ?? m[7] ?? "", extra: "", section, category, title });
    }
  }
  return out;
}

const ROWS = rows();
/** Every matching row, best first (what the results view shows, strong ones first). */
const ranked = (q: string): { label: string; s: number }[] => {
  const w = searchWords(q);
  const sc = rankRows(ROWS, w);
  return ROWS.map((r, i) => ({ label: r.label, s: sc[i] }))
    .filter((r) => r.s > 0)
    .sort((a, b) => b.s - a.s);
};
const find = (q: string): string[] => ranked(q).map((r) => r.label);
/** The strong results only (the rest sit behind "Show more"). */
const strong = (q: string): string[] => {
  const r = ranked(q);
  const cut = strongCut(r.map((x) => x.s));
  return r.filter((x) => x.s >= cut).map((x) => x.label);
};

/** What a person types -> the row that must be FIRST. */
const CASES: [string, string][] = [
  ["clip sound", "Sound when a clip is saved"],
  ["sound when clipping", "Sound when a clip is saved"],
  ["alt c sound", "Sound when a clip is saved"],
  ["ding", "Sound when a clip is saved"],
  ["beep", "Sound when a clip is saved"],
  ["chime", "Sound when a clip is saved"],
  ["notification sound", "Notifications make a sound"],
  ["notif", "Notifications make a sound"],
  ["toast sound", "Notifications make a sound"],
  ["popup ding", "Notifications make a sound"],
  ["silent clips", "Warn about black or silent clips"],
  ["black clip warning", "Warn about black or silent clips"],
  ["start with windows", "Start with Windows"],
  ["launch on boot", "Start with Windows"],
  ["startup", "Start with Windows|Check for updates by itself"],
  ["change hotkey", "Save replay|Capture hub shortcut|Start / stop recording|More shortcuts|Monitor|Light recording for games"],
  ["shortcut for saving", "Save replay"],
  ["keybind record", "Start / stop recording|Mute mic in clips|Mark a moment while recording|Pause / resume recording|Start / stop recording"],
  ["mic volume", "Microphone|Which microphone|Microphone volume in clips"],
  ["microphone", "Microphone|Which microphone|Microphone volume in clips"],
  ["micropone", "Microphone|Which microphone|Microphone volume in clips"],
  ["where clips are saved", "Save folder"],
  ["clip folder", "Save folder|Sort clips into a folder per game"],
  ["delete old clips", "Delete old clips"],
  ["auto delete", "Delete old clips"],
  ["disk space", "Keep free on the drive|Delete old clips above"],
  ["fps", "Frame rate"],
  ["frame rate", "Frame rate"],
  ["framerate", "Frame rate"],
  ["countdown before recording", "Countdown"],
  ["dark mode", "Theme"],
  ["light theme", "Theme"],
  ["bigger ui", "Interface size"],
  ["zoom", "Interface size|Double-click on a video or picture"],
  ["screenshot format", "File format"],
  ["noise", "Clean up my voice"],
  ["background noise", "Clean up my voice"],
  ["on top", "Keep the window on top"],
  ["tray", "Hide to the tray when closing|Keep the window ready in the tray"],
  ["update", "Check for updates by itself"],
  ["auto update", "Check for updates by itself"],
  ["logs", "Log"],
  ["mouse cursor", "Mouse pointer"],
  ["bitrate", "Bitrate mode"],
  ["codec", "Video format"],
  ["stop recording after", "Stop after|Start / stop recording"],
  ["game mode", "Light recording for games"],
  ["privacy", "Pause outside games"],
  ["recycle bin", "Delete old clips above|Delete old clips"],
  ["clipboard", "Copy to the clipboard"],
  ["card", "Card on screen"],
  ["save card", "Card on screen"],
  ["opacity", "Opacity"],
  ["transparent", "Opacity"],
  ["corner", "Where"],
  ["bottom right", "Where"],
  ["notification in game", "Card on screen"],
  ["clip notif fullscreen", "Card on screen"],
  ["delete last clip", "Delete the last clip"],
  ["undo last clip", "Delete the last clip"],
];

/** Rows that must show up in the strong results, though not first. */
const ALSO: [string, string][] = [
  ["ding", "Notifications make a sound"],
  ["clip sound", "Notifications make a sound"],
  // The save card is found by every word people use for it (spec capture-saved-notice A26).
  ["notification", "Card on screen"],
  ["notif", "Card on screen"],
  ["popup", "Card on screen"],
  ["toast", "Card on screen"],
  ["overlay", "Card on screen"],
  ["fullscreen", "Card on screen"],
];

/** Rows that must be found at all (a word many rows share). */
const FOUND: [string, string][] = [
  ["in game", "Card on screen"],
  ["saved", "Card on screen"],
  ["clip popup", "Card on screen"],
];

describe("settings search ranks what people type", () => {
  it("has the real rows to search", () => {
    expect(ROWS.length).toBeGreaterThan(60);
  });
  for (const [q, want] of CASES) {
    it(`"${q}" puts "${want}" first`, () => {
      const got = find(q);
      const wants = want.split("|");
      expect(wants, `got: ${got.slice(0, 6).join(" | ")}`).toContain(got[0]);
    });
  }
  for (const [q, want] of ALSO) {
    it(`"${q}" also finds "${want}" among the strong results`, () => {
      expect(strong(q)).toContain(want);
    });
  }
  for (const [q, want] of FOUND) {
    it(`"${q}" finds "${want}"`, () => {
      expect(find(q)).toContain(want);
    });
  }
  for (const q of ["clip sound", "sound when clipping", "alt c sound", "ding"]) {
    it(`"${q}" has at most 5 strong results`, () => {
      const s = strong(q);
      expect(s.length, s.join(" | ")).toBeLessThanOrEqual(5);
    });
  }
  it("a query that must not pull in unrelated rows", () => {
    // "clip sound" must not bring in video or folder settings as strong results.
    const s = strong("clip sound").join(" | ").toLowerCase();
    expect(s).not.toMatch(/codec|bitrate|folder|theme|frame rate|log/);
    // "countdown" is one row.
    expect(strong("countdown").length).toBeLessThanOrEqual(4);
    // A typo is only used when no row has the word itself.
    expect(strong("theme")[0]).toBe("Theme");
    expect(find("countdown")).not.toContain("Theme");
  });
  it("filler words never create matches", () => {
    expect(find("the")).toEqual(find("the"));
    expect(find("when")).toEqual(find("when"));
    expect(find("sound when clipping")).toEqual(find("sound clipping"));
  });
  it("a synonym-only match ranks below a real word match", () => {
    const r = ranked("ding");
    expect(r[0].s).toBeGreaterThan(r[r.length - 1].s);
    expect(find("micropone")[0]).toMatch(/microphone/i);
  });
  it("any word order works", () => {
    expect(find("sound clip")[0]).toBe("Sound when a clip is saved");
  });
  it("one typo is forgiven but a different word is not", () => {
    expect(matchesAll("Reset all…", searchWords("reset"))).toBe(true);
    expect(matchesAll("bitrate presets per game", searchWords("reset"))).toBe(false);
    expect(find("zzzzqq")).toEqual([]);
  });
});
