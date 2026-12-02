/**
 * The app's own undoable steps, as commands with an inverse: files (rename,
 * move, delete to the Recycle Bin, copy, new folder, link a folder), stars,
 * tags, pins, settings, shortcuts. Each module records a step with
 * `recordFiles` / `recordApp` after it did the thing; the scope runs the
 * inverse later (even after a restart: the data is plain).
 *
 * Rules: an undo never deletes for good (a copy on a drive with no Recycle Bin
 * is reported, not removed); an undo that no longer fits says why; outward
 * actions (uploads, sends) are listed as "cannot be undone", never undone.
 */
import { fs } from "../files";
import { currentWindowLabel, lastshot } from "../bridge";
import { recycleSafely } from "../safeDelete";
import { baseName, parentOf } from "../explorer";
import { library } from "../libraryStore";
import { registerCommand } from "./commands";
import { getScope, setMainWindowCheck, type Scope } from "./scope";
import type { CmdRef } from "./tree";

// ---------------------------------------------------------------- scopes
/** Files: everything done to files, clips, tags, stars and pins. One history for the app, kept across restarts. */
export const filesScope = (): Scope<unknown> => getScope<unknown>("files", { title: "Files", kind: "cmd", persist: true, mainOnly: true, group: "Files" });
/** The app's own settings: options, shortcuts, profiles. */
export const appScope = (): Scope<unknown> => getScope<unknown>("app", { title: "Settings", kind: "cmd", persist: true, mainOnly: true, group: "Settings" });

setMainWindowCheck(() => {
  const l = currentWindowLabel();
  return !l || l === "main";
});

/** Pinned pictures changed from the panel (look, opacity, always on top...). */
export const framesScope = (): Scope<unknown> => getScope<unknown>("frames", { title: "Pinned pictures", kind: "cmd", group: "Pinned pictures" });
export const FRAMES_SCOPE = "frames";

export const FILES_SCOPE = "files";
export const APP_SCOPE_ID = "app";

export function recordFiles(label: string, cmd: CmdRef, o: { group?: string; noGroup?: boolean } = {}): void {
  filesScope().recordCmd(label, cmd, { noGroup: true, ...o });
}
export function recordApp(label: string, cmd: CmdRef, o: { group?: string; merge?: (prev: CmdRef) => CmdRef | null; noGroup?: boolean } = {}): void {
  appScope().recordCmd(label, cmd, o);
}
/** Something that cannot be undone, listed so the history is honest about it. */
export function recordIrreversible(label: string, why: string): void {
  filesScope().irreversible(label, why);
}

// ---------------------------------------------------------------- moved bus
/** Items moved or renamed by a history step: a window that shows them (the viewer's side list) follows. */
type Moved = (pairs: [string, string][]) => void;
const movedSubs = new Set<Moved>();
export const onFilesMoved = (f: Moved): (() => void) => {
  movedSubs.add(f);
  return () => void movedSubs.delete(f);
};
const moved = (pairs: [string, string][]) => {
  if (!pairs.length) return;
  movedSubs.forEach((f) => f(pairs));
  // Pins follow the file (an undone rename must not leave a pin pointing at the old name).
  void import("../pins").then((p) => pairs.forEach(([a, b]) => p.repointPin(a, b)));
};

// ---------------------------------------------------------------- link handlers
/** The Files tab hands over how to link and unlink a folder (the app owns the list). */
export const linkHandlers: { link?: (dirs: string[]) => Promise<void>; unlink?: (dir: string) => Promise<void> } = {};

// ---------------------------------------------------------------- helpers
async function toBin(paths: string[]): Promise<void> {
  const r = await recycleSafely(paths, async () => false);
  if (r.kept.length) throw new Error(`${r.kept.length === 1 ? "It is" : `${r.kept.length} items are`} on a drive with no Recycle Bin, so Lastshot leaves ${r.kept.length === 1 ? "it" : "them"} alone`);
}
async function fromBin(paths: string[]): Promise<string[]> {
  const back = await fs.restore(paths);
  if (!back.length) throw new Error("They are no longer in the Recycle Bin");
  return back;
}

// ---------------------------------------------------------------- files
/** Items in the Recycle Bin / not: `paths` are where they sit while present. */
export interface BinData {
  paths: string[];
  /** true: the step deleted them (undo restores); false: the step made them (undo recycles). */
  deleted: boolean;
}
registerCommand<BinData>("fs.bin", {
  async undo(d) {
    if (d.deleted) return { data: { ...d, paths: await fromBin(d.paths) } };
    await toBin(d.paths);
  },
  async redo(d) {
    if (d.deleted) await toBin(d.paths);
    else return { data: { ...d, paths: await fromBin(d.paths) } };
  },
});

export interface MoveData {
  pairs: [string, string][];
}
registerCommand<MoveData>("fs.move", {
  async undo(d) {
    await fs.moveBack(d.pairs);
    moved(d.pairs.map(([a, b]) => [b, a] as [string, string]));
  },
  async redo(d) {
    const dest = parentOf(d.pairs[0][1]);
    const np = await fs.transfer(d.pairs.map((p) => p[0]), dest, "move");
    if (!np.length) throw new Error("Nothing was moved");
    moved(np);
    return { data: { pairs: np } };
  },
});

export interface RenameData {
  /** The path before and after the rename (the step is "from → to"). */
  from: string;
  to: string;
}
registerCommand<RenameData>("fs.rename", {
  async undo(d) {
    const back = await lastshot.renameLibraryItem(d.to, baseName(d.from));
    moved([[d.to, back]]);
    return { data: { from: d.to, to: back } satisfies RenameData };
  },
  async redo(d) {
    const next = await lastshot.renameLibraryItem(d.to, baseName(d.from));
    moved([[d.to, next]]);
    return { data: { from: d.to, to: next } satisfies RenameData };
  },
});

registerCommand<{ dirs: string[]; linked: boolean }>("files.link", {
  async undo(d) {
    if (d.linked) await Promise.all(d.dirs.map((x) => linkHandlers.unlink?.(x)));
    else await linkHandlers.link?.(d.dirs);
  },
  async redo(d) {
    if (d.linked) await linkHandlers.link?.(d.dirs);
    else await Promise.all(d.dirs.map((x) => linkHandlers.unlink?.(x)));
  },
  check: () => (linkHandlers.link ? null : "Open the Clips tab to do this"),
});

// ---------------------------------------------------------------- stars and tags
const keyOf = (p: string) => p.replace(/\//g, "\\").toLowerCase();
const clipOf = (path: string) => library.getSnapshot().clips.find((c) => keyOf(c.path) === keyOf(path));
/** Whether each path is starred now (call BEFORE changing it). */
export const starsNow = (paths: string[]): boolean[] => paths.map((p) => !!clipOf(p)?.favorite);
/** Whether each path has `tag` now (call BEFORE changing it). */
export const hasTagNow = (paths: string[], tag: string): boolean[] => paths.map((p) => !!clipOf(p)?.tags?.includes(tag));
export const tagsNow = (path: string): string[] => [...(clipOf(path)?.tags ?? [])];

export interface StarData {
  paths: string[];
  was: boolean[];
  now: boolean;
}
async function setStars(paths: string[], on: boolean) {
  if (!paths.length) return;
  library.patch(paths, (c) => ({ ...c, favorite: on }));
  await lastshot.setClipsFavorite(paths, on);
}
registerCommand<StarData>("clip.star", {
  async undo(d) {
    await setStars(d.paths.filter((_, i) => d.was[i]), true);
    await setStars(d.paths.filter((_, i) => !d.was[i]), false);
  },
  async redo(d) {
    await setStars(d.paths, d.now);
  },
});

export interface TagData {
  paths: string[];
  tag: string;
  add: boolean;
  /** Which paths had the tag before the step. */
  had: boolean[];
}
async function tagTo(paths: string[], tag: string, add: boolean) {
  if (!paths.length) return;
  library.patch(paths, (c) => (add ? (c.tags.includes(tag) ? c : { ...c, tags: [...c.tags, tag] }) : { ...c, tags: c.tags.filter((t) => t !== tag) }));
  if (add) await lastshot.addClipsTag(paths, tag);
  else await lastshot.removeClipsTag(paths, tag);
}
registerCommand<TagData>("clip.tag", {
  async undo(d) {
    if (d.add) await tagTo(d.paths.filter((_, i) => !d.had[i]), d.tag, false);
    else await tagTo(d.paths.filter((_, i) => d.had[i]), d.tag, true);
  },
  async redo(d) {
    await tagTo(d.paths, d.tag, d.add);
  },
});

registerCommand<{ path: string; was: string[]; now: string[] }>("clip.tags", {
  async undo(d) {
    library.patch([d.path], (c) => ({ ...c, tags: d.was }));
    await lastshot.setClipTags(d.path, d.was);
  },
  async redo(d) {
    library.patch([d.path], (c) => ({ ...c, tags: d.now }));
    await lastshot.setClipTags(d.path, d.now);
  },
});

// ---------------------------------------------------------------- pins
registerCommand<{ before: unknown; after: unknown }>("pins.store", {
  async undo(d) {
    (await import("../pins")).applyStore(d.before as never);
  },
  async redo(d) {
    (await import("../pins")).applyStore(d.after as never);
  },
});

// ---------------------------------------------------------------- settings and shortcuts
/** How the settings are read and put back (they live in App): the app registers this. */
export const settingsApply: { patch?: (p: Record<string, unknown>) => Promise<unknown> | unknown; get?: () => Record<string, unknown>; set?: (s: never) => void } = {};

export interface SettingsData {
  /** Only the keys that changed. */
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  /** Touches the engine (a restart of the replay buffer follows): say so. */
  engine?: boolean;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Undo only while the values are still what the step left; Redo only while they are what it started from (the audio guard rule). */
function settingsFit(want: Record<string, unknown>): string | null {
  if (!settingsApply.patch) return "Open the Settings or the main window to do this";
  const now = settingsApply.get?.();
  if (!now) return null;
  const moved = Object.keys(want).filter((k) => !same(now[k], want[k]));
  return moved.length ? `${moved.length === 1 ? "That setting was" : "Those settings were"} changed again since` : null;
}
registerCommand<SettingsData>("settings.patch", {
  async undo(d) {
    await settingsApply.patch?.(d.before);
  },
  async redo(d) {
    await settingsApply.patch?.(d.after);
  },
  check: (d, dir) => settingsFit(dir === "undo" ? d.after : d.before),
});
/** Two settings steps in a row on the same keys are one: keep the first before, the latest after. */
const mergeSettings = (next: SettingsData) => (prev: CmdRef): CmdRef | null => {
  const p = prev.data as SettingsData;
  const sameKeys = Object.keys(p.after).sort().join() === Object.keys(next.after).sort().join();
  return sameKeys ? { kind: prev.kind, data: { before: p.before, after: next.after, engine: p.engine || next.engine } satisfies SettingsData } : null;
};
const words = (k: string) => k.replace(/([A-Z])/g, " $1").toLowerCase().replace(/^./, (c) => c.toUpperCase());
/** "Shortcuts", "Buffer seconds", "Buffer seconds and 2 more". */
export function settingsLabel(keys: string[]): string {
  const known: Record<string, string> = { shortcuts: "Shortcuts", theme: "Theme", uiScale: "Interface size" };
  const first = known[keys[0]] ?? words(keys[0]);
  return `Change ${first.toLowerCase() === first ? first : first[0].toLowerCase() + first.slice(1)}${keys.length > 1 ? ` and ${keys.length - 1} more` : ""}`;
}
/** Keys the Files history owns (a linked folder is a Files step), so Settings does not list them twice. */
const NOT_HERE = new Set(["libraryFolders"]);
/** A settings change that went through: one step in the app history (merged while a slider moves). */
export function recordSettings(prev: Record<string, unknown>, next: Record<string, unknown>, keys: string[], o: { label?: string; engine?: boolean } = {}): void {
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  for (const k of keys) {
    if (NOT_HERE.has(k) || same(prev[k], next[k])) continue;
    before[k] = prev[k];
    after[k] = next[k];
  }
  const ks = Object.keys(after);
  if (!ks.length) return;
  const data: SettingsData = { before, after, engine: o.engine };
  recordApp(o.label ?? settingsLabel(ks), { kind: "settings.patch", data }, { group: `settings:${ks.sort().join()}`, merge: mergeSettings(data) });
}

// ---------------------------------------------------------------- profiles
export interface ProfileDelete {
  profile: unknown;
  map?: unknown;
  id: string;
}
registerCommand<ProfileDelete>("profile.delete", {
  async undo(d) {
    let back = await lastshot.saveProfile(d.profile as never);
    if (d.map && (d.map as unknown[]).length) back = await lastshot.setProfileMap(d.map as never);
    settingsApply.set?.(back as never);
  },
  async redo(d) {
    settingsApply.set?.((await lastshot.deleteProfile(d.id)) as never);
  },
});

// ---------------------------------------------------------------- pinned pictures
import { frames } from "../../popout/frames";

registerCommand<{ id: string; before: Record<string, unknown>; after: Record<string, unknown> }>("frame.patch", {
  async undo(d) {
    await frames.update(d.id, d.before as never);
  },
  async redo(d) {
    await frames.update(d.id, d.after as never);
  },
  async check(d) {
    const list = await frames.list().catch(() => []);
    return list.some((f) => f.id === d.id) ? null : "That pinned picture is closed";
  },
});
registerCommand<{ before: unknown; after: unknown }>("frame.look", {
  async undo(d) {
    await frames.setDefaultLook(d.before as never);
  },
  async redo(d) {
    await frames.setDefaultLook(d.after as never);
  },
});
registerCommand<{ before: string; after: string }>("frame.hotkey", {
  async undo(d) {
    await frames.setHotkey(d.before);
  },
  async redo(d) {
    await frames.setHotkey(d.after);
  },
});
