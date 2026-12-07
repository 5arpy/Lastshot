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
import { rememberUndone, settingName } from "../settingNames";
import { fs } from "../files";
import { currentWindowLabel, lastshot } from "../bridge";
import { recycleSafely } from "../safeDelete";
import { baseName, parentOf } from "../explorer";
import { library } from "../libraryStore";
import { registerCommand } from "./commands";
import { addValueCheck, bindValue, recordChange, type ValueData } from "./record";
import { getScope, setMainWindowCheck, type Scope } from "./scope";
import type { CmdRef } from "./tree";

// ---------------------------------------------------------------- scopes
/** Files: everything done to files, clips, tags, stars and pins. One history for the app, kept across restarts. */
export const filesScope = (): Scope<unknown> => getScope<unknown>("files", { title: "Files", kind: "cmd", persist: true, mainOnly: true, group: "Files" });
/** The app's own settings: options, shortcuts, profiles. */
export const appScope = (): Scope<unknown> => {
  const s = getScope<unknown>("app", { title: "Settings", kind: "cmd", persist: true, mainOnly: true, group: "Settings" });
  if (!prepared.has(s)) prepareApp(s);
  return s;
};
const prepared = new WeakSet<Scope<unknown>>();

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
/** Names of settings keys in the words their rows use (the rest: the row's own words, settingName). */
const KNOWN: Record<string, string> = {
  shortcuts: "Shortcuts",
  theme: "Theme",
  uiScale: "Interface size",
  wheelPolicy: "Mouse wheel",
  wheelMode: "Mouse wheel",
  bufferSeconds: "Replay length",
  targetFps: "Frame rate",
  bitrateKbps: "Quality",
  libraryFolders: "Library folders",
};
/** The words a row uses for its choices ("volume" -> "Only the volume"), said in its steps (C3). A row registers them where it lists them. */
const VALUE_WORDS: Record<string, Record<string, string>> = {};
export const sayValues = (key: string, words: Record<string, string>): void => void (VALUE_WORDS[key] = words);
const lower = (w: string) => (/^[A-Z][a-z]/.test(w) ? w[0].toLowerCase() + w.slice(1) : w);
/** A value said in a step's name: "On", "60", "dark"; null when it is not short (a list, an object, a long text). */
const shortValue = (v: unknown): string | null =>
  typeof v === "boolean" ? (v ? "on" : "off") : typeof v === "number" ? String(Math.round(v * 100) / 100) : typeof v === "string" && v.length && v.length <= 24 && !/[\\/]/.test(v) ? v : null;
/** "Replay length 30 -> 60" (one short value), "Change shortcuts", "Change replay length and 2 more" (card T15: a step names what changed). */
export function settingsLabel(keys: string[], before?: Record<string, unknown>, after?: Record<string, unknown>): string {
  const first = KNOWN[keys[0]] ?? settingName(keys[0]);
  if (keys.length === 1 && before && after) {
    const w = VALUE_WORDS[keys[0]];
    const say = (v: unknown) => (typeof v === "string" && w?.[v] ? lower(w[v]) : shortValue(v));
    const a = say(before[keys[0]]);
    const b = say(after[keys[0]]);
    if (a !== null && b !== null) {
      rememberUndone(`${first} ${a} -> ${b}`, `${first} ${b} -> ${a}`);
      return `${first} ${a} -> ${b}`;
    }
  }
  return `Change ${lower(first)}${keys.length > 1 ? ` and ${keys.length - 1} more` : ""}`;
}
/** Keys the Files history owns (a linked folder is a Files step), so Settings does not list them twice. */
const NOT_HERE = new Set(["libraryFolders"]);

/** The name of the next settings step ("Reset Recording", "Restore defaults"): one save that is not a plain change names itself. */
let nextName: { label: string; until: number; keys?: string[] } | null = null;
/** Names the next save of these keys (any save when none are given); a save of other keys (a slider still saving) neither takes the name nor drops it (R8). */
export const nameNextSettings = (label: string, keys?: string[]): void => void (nextName = { label, until: Date.now() + 3000, keys });
/** The next save of these keys writes no settings step: its caller records its own one step (Restore defaults, Reset all keys). `false` cancels (the save failed). */
let skipNext: { until: number; keys?: string[] } | null = null;
export const skipNextSettings = (on: boolean | string[] = true): void => void (skipNext = on === false ? null : { until: Date.now() + 3000, keys: Array.isArray(on) ? on : undefined });
const forThis = (w: { until: number; keys?: string[] } | null, ks: string[]): boolean => !!w && w.until >= Date.now() && (!w.keys || ks.every((k) => w.keys!.includes(k)));

/** A settings change that went through: one step in the app history (merged while a slider moves). */
export function recordSettings(prev: Record<string, unknown>, next: Record<string, unknown>, keys: string[], o: { label?: string; engine?: boolean } = {}): void {
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  // A key the Files history owns is in the Settings history only when the save is named for it:
  // Settings "Add folder" and "Remove" are one named step there (C5); a link from Clips stays a Files step.
  const naming = !!o.label || forThis(nextName, keys);
  for (const k of keys) {
    if ((NOT_HERE.has(k) && !naming) || same(prev[k], next[k])) continue;
    before[k] = prev[k];
    after[k] = next[k];
  }
  const ks = Object.keys(after);
  if (forThis(skipNext, keys)) {
    skipNext = null;
    return;
  }
  const named = forThis(nextName, keys) ? nextName!.label : undefined;
  if (named || (nextName && nextName.until < Date.now())) nextName = null;
  if (!ks.length) return;
  const data: SettingsData = { before, after, engine: o.engine };
  const label = o.label ?? named;
  if (!label && pairWithValue(before, after, o.engine)) return;
  recordApp(label ?? settingsLabel(ks, before, after), { kind: "settings.patch", data }, { group: label ? undefined : `settings:${ks.sort().join()}`, noGroup: !!label, merge: mergeSettings(data) });
}

// ---------------------------------------------------------------- resets that are one step (card T16)
export const RESTORE_LABEL = "Restore defaults";
/** "Restore defaults": the settings it changed and the viewer and file-list preferences it put back. */
export interface RestoreData {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  prefs?: { modules: unknown; controls: unknown };
}
const prefsBack = async (p: RestoreData["prefs"], dir: "undo" | "redo") => {
  if (!p) return;
  const [{ modulePrefs }, vc] = await Promise.all([import("../../fileview/prefs"), import("../valueControl")]);
  if (dir === "undo") (modulePrefs.replaceAll(p.modules), vc.applyControlPrefs(p.controls));
  else (modulePrefs.resetAll(), vc.resetControlPrefs());
};
registerCommand<RestoreData>("settings.restore", {
  async undo(d) {
    if (Object.keys(d.before).length) await settingsApply.patch?.(d.before);
    await prefsBack(d.prefs, "undo");
  },
  async redo(d) {
    if (Object.keys(d.after).length) await settingsApply.patch?.(d.after);
    await prefsBack(d.prefs, "redo");
  },
  check: (d, dir) => (Object.keys(d.after).length ? settingsFit(dir === "undo" ? d.after : d.before) : null),
});
/** "Reset all keys": the Windows-wide keys (settings) and the screenshot keys it cleared. */
export interface KeysResetData {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  snip: [string, string][];
}
const snipKeys = async (pairs: [string, string][], clear: boolean) => {
  const r = await Promise.allSettled(pairs.map(([a, v]) => lastshot.setSnipHotkey(a as never, clear ? "" : v)));
  const bad = r.filter((x) => x.status === "rejected") as PromiseRejectedResult[];
  if (bad.length) throw new Error(`${bad.length} screenshot key${bad.length === 1 ? "" : "s"} could not be set: ${String(bad[0].reason)}`);
};
registerCommand<KeysResetData>("keys.reset", {
  async undo(d) {
    if (Object.keys(d.before).length) await settingsApply.patch?.(d.before);
    await snipKeys(d.snip, false);
  },
  async redo(d) {
    await snipKeys(d.snip, true);
    if (Object.keys(d.after).length) await settingsApply.patch?.(d.after);
  },
  check: (d, dir) => (Object.keys(d.after).length ? settingsFit(dir === "undo" ? d.after : d.before) : null),
});

// ---------------------------------------------------------------- a Settings value control is one step
/**
 * A slider or knob in Settings writes its own named step ("Interface size 100 % -> 125 %", record.ts) and
 * the save it triggers comes here a moment later: both are ONE step (card T14, R4), so N changes are N
 * Ctrl+Z. The save rides on the value step (`settings`), which keeps its name and its "Undo change" (T17).
 * The step replays through the settings, so it works with its row off screen and after a restart (T18).
 */
type PairedValue = ValueData & { settings?: SettingsData; /** A control's own step for a row kept in a store: replays through `<store>.<keys>` (R20). */ store?: string };
/** When each step's data was first seen (the save pairs only with a value step of this moment). */
const seenAt = new WeakMap<object, number>();
const PAIR_MS = 1500;
function pairWithValue(before: Record<string, unknown>, after: Record<string, unknown>, engine?: boolean): boolean {
  const s = appScope();
  const n = s.tree.cur;
  if (n.cmd?.kind !== "value" || n.parent === null) return false;
  const d = n.cmd.data as PairedValue;
  if (d.key.startsWith("pref:")) return false;
  // A value step that already carries a save takes only the same settings again (the next tick of its burst).
  if (d.settings && Object.keys(d.settings.after).sort().join() !== Object.keys(after).sort().join()) return false;
  // A save that goes on from where the step's save ended (before = its after) is the same burst, however late (C22: debounced saves arrive
  // two in a row with no value tick between, the first of them already paired); any other save must come soon after the step.
  const goesOn = !!d.settings && Object.keys(before).every((k) => same(before[k], d.settings!.after[k]));
  if (!goesOn && Date.now() - (seenAt.get(d) ?? 0) > PAIR_MS) return false;
  const settings: SettingsData = d.settings ? { before: d.settings.before, after, engine: d.settings.engine || engine } : { before, after, engine };
  const nd: PairedValue = { ...d, settings };
  n.cmd = { kind: "value", data: nd };
  seenAt.set(nd, 0); // paired: a later unrelated save does not ride on it
  bindValue(d.key, applyBySettings(d.key));
  s.emit();
  return true;
}
/** Puts a value step's control value back through the settings it saved (its row may be off screen). */
const applyBySettings = (key: string) => (v: unknown) => {
  const s = appScope();
  const nodes = [...s.tree.nodes.values()].filter((x) => x.cmd?.kind === "value" && (x.cmd.data as PairedValue).key === key && (x.cmd.data as PairedValue).settings).sort((a, b) => b.id - a.id);
  for (const x of nodes) {
    const d = x.cmd!.data as PairedValue;
    const p = same(d.to, v) ? d.settings!.after : same(d.from, v) ? d.settings!.before : null;
    if (p) return void settingsApply.patch?.(p);
  }
};
/** Every Settings value step finds its way back, with or without its control on screen. */
function bindSettingsValues(s: Scope<unknown>): void {
  const keys = new Set<string>();
  for (const x of s.tree.nodes.values()) if (x.cmd?.kind === "value" && (x.cmd.data as PairedValue).settings) keys.add((x.cmd.data as PairedValue).key);
  keys.forEach((k) => bindValue(k, applyBySettings(k)));
  // A row kept in its own store replays through the store (its row may never have been opened since the start, T18).
  for (const x of s.tree.nodes.values()) {
    const k = x.cmd?.kind === "value" ? storeKeyOf((x.cmd.data as PairedValue).key) : null;
    if (k) {
      bindValue(`pref:${k}`, storeApply(k));
      loadStore(k.slice(0, k.indexOf(".")));
    }
    // A control's own step adopted by its store (a Slider, a Toggle that records) replays through the store too (R20).
    const st = x.cmd?.kind === "value" ? (x.cmd.data as PairedValue).store : undefined;
    if (st && STORES[st.slice(0, st.indexOf("."))]) bindValue((x.cmd!.data as PairedValue).key, storeApply(st));
  }
}
function prepareApp(s: Scope<unknown>): void {
  prepared.add(s);
  s.subscribe(() => {
    const d = s.tree.cur.cmd?.data;
    if (d && typeof d === "object" && !seenAt.has(d)) seenAt.set(d, Date.now());
  });
  // Before any step runs (Ctrl+Z, the toolbar, the panel, "Undo change", a branch switch), the Settings
  // value steps are bound: a control that came and went since took its binding with it.
  for (const m of ["undo", "redo", "jump", "undoStepOf", "switchBranch"] as const) {
    const f = (s[m] as (...a: unknown[]) => unknown).bind(s);
    (s as unknown as Record<string, unknown>)[m] = (...a: unknown[]) => {
      bindSettingsValues(s);
      const at = s.tree.current;
      const r = f(...a);
      // "Undo change" writes a new step with the values swapped: its save goes the other way too, else that step's own
      // undo would put the undone value back through the settings it carries (R7).
      const n = s.tree.cur;
      if (m === "undoStepOf" && n.id !== at && n.cmd?.kind === "value") {
        const d = n.cmd.data as PairedValue;
        if (d.settings) {
          const nd: PairedValue = { ...d, settings: { ...d.settings, before: d.settings.after, after: d.settings.before } };
          n.cmd = { kind: "value", data: nd };
          seenAt.set(nd, 0);
        }
      }
      return r;
    };
  }
}

// ---------------------------------------------------------------- prefs kept outside the settings file
/**
 * A Settings row whose value lives outside the settings file (the theme, the look of the viewer volume)
 * puts it and writes one step in the Settings history, like every other row (card T14). The step is
 * bound by a fixed key that is always alive, so it replays from any tab and after a restart (T18).
 */
export function recordPref<T>(p: { key: string; label: string; from: T; to: T; apply: (v: T) => void; show?: (v: T) => string }): void {
  const key = `pref:${p.key}`;
  bindValue<T>(key, p.apply);
  p.apply(p.to);
  recordChange<T>({ label: p.label, from: p.from, to: p.to, apply: p.apply, show: p.show, mergeKey: key, scope: appScope() });
}
/** Binds a pref before any step runs (on start), so a kept step finds it without its row on screen (T18). */
export const bindPref = <T>(key: string, apply: (v: T) => void): (() => void) => {
  appScope(); // the app history is watched from the start (a Settings value step pairs with its save)
  return bindValue<T>(`pref:${key}`, apply);
};

// ---------------------------------------------------------------- rows kept in their own stores (card T14, T18)
/** A store of Settings rows outside the settings file. Loaded on demand: a step replays without its row on screen and after a restart. */
interface PrefStore {
  get: () => Record<string, unknown>;
  set: (patch: Record<string, unknown>) => void;
}
const asRec = (o: unknown) => o as Record<string, unknown>;
const STORES: Record<string, () => Promise<PrefStore>> = {
  viewer: () => import("../../viewer/prefs").then((m) => ({ get: () => asRec(m.readPrefs()), set: (p) => void m.writePrefs(p as never) })),
  resume: () => import("../../viewer/resume").then((m) => ({ get: () => ({ mode: m.readResumeMode() }), set: (p) => m.writeResumeMode(p.mode as never) })),
  subStyle: () => import("../../viewer/subStyle").then((m) => ({ get: () => asRec(m.readSubStyle()), set: (p) => m.writeSubStyle({ ...m.readSubStyle(), ...p } as never) })),
  subs: () => import("../../viewer/subStyle").then((m) => ({ get: () => asRec(m.readSubPrefs()), set: (p) => m.writeSubPrefs({ ...m.readSubPrefs(), ...p } as never) })),
  editor: () => import("../../editor/ui").then((m) => ({ get: () => ({}), set: (p) => Object.entries(p).forEach(([k, v]) => m.writeEditorUi(k, v)) })),
  share: () => import("../shareLog").then((m) => ({ get: () => ({ on: m.sharingLogOn() }), set: (p) => m.setSharingLog(p.on !== false) })),
  history: () => import("./settings").then((m) => ({ get: () => asRec(m.getHistorySettings()), set: (p) => void m.setHistorySettings(p as never) })),
  // Every subtitle row in one store (the look and the on/size prefs), so a preset that sets both is one step (R23).
  sub: () =>
    import("../../viewer/subStyle").then((m) => ({
      get: () => ({ ...asRec(m.readSubStyle()), on: m.readSubPrefs().on, size: m.readSubPrefs().size }),
      set: (p) => {
        const { on, size, ...style } = p;
        if (Object.keys(style).length) m.writeSubStyle({ ...m.readSubStyle(), ...style } as never);
        if (on !== undefined || size !== undefined) m.writeSubPrefs({ ...m.readSubPrefs(), ...(on !== undefined ? { on } : {}), ...(size !== undefined ? { size } : {}) } as never);
      },
    })),
  // The Clips and list rows (fileview prefs) as the values their rows show: the side panel's place, rows with pictures, where long names are cut; `all` is the whole set (Lists reset).
  module: () => import("../../fileview/prefs").then((m) => ({ get: () => m.moduleRow(), set: (p) => m.putModuleRow(p) })),
};
/** Stores loaded so far: a step's check reads them at once (a store not loaded yet is loaded now and checked from the next step on). */
const loadedStores = new Map<string, PrefStore>();
const storePromises = new Map<string, Promise<PrefStore>>();
/** One load per store, shared by every step that replays through it. */
const storeOf = (name: string): Promise<PrefStore> | undefined => {
  let p = storePromises.get(name);
  if (!p && STORES[name]) {
    p = STORES[name]();
    storePromises.set(name, p);
    void p.then((s) => loadedStores.set(name, s));
  }
  return p;
};
const loadStore = (name: string): PrefStore | undefined => {
  storeOf(name);
  return loadedStores.get(name);
};
/** A step of a row kept in a store runs only while the store still holds what the step left (undo) or started from (redo): else a change made elsewhere (the viewer's panel, an editor panel) would be put over without a word (card C20). */
addValueCheck((d, dir) => {
  const spec = (d as PairedValue).store ?? storeKeyOf(d.key);
  if (!spec || spec.indexOf(".") < 1) return null;
  const dot = spec.indexOf(".");
  const ks = spec.slice(dot + 1).split("+");
  const st = loadStore(spec.slice(0, dot));
  if (!st) return null;
  const cur = st.get();
  const want = dir === "undo" ? d.to : d.from;
  const wantRec = ks.length > 1 ? asRec(want) : { [ks[0]]: want };
  const moved = ks.some((k) => cur[k] !== undefined && wantRec && wantRec[k] !== undefined && !same(cur[k], wantRec[k]));
  return moved ? "That setting was changed again since" : null;
});
export type PrefStoreName = "viewer" | "resume" | "subStyle" | "subs" | "sub" | "editor" | "share" | "history" | "module";
/** A row's choices as the words its steps say ({ value: label }). */
export const wordsOf = (options: { value: string; label: string }[]): Record<string, string> => Object.fromEntries(options.map((o) => [o.value, o.label]));
/** `<store>.<key>` (one key) or `<store>.<a>+<b>` (several, the values an object): puts the value back through its store. */
const storeApply = (key: string) => (v: unknown) => {
  const dot = key.indexOf(".");
  const ks = key.slice(dot + 1);
  void storeOf(key.slice(0, dot))?.then((st) => st.set(ks.includes("+") ? asRec(v) : { [ks]: v }));
};
const storeKeyOf = (key: string): string | null => {
  if (!key.startsWith("pref:")) return null;
  const k = key.slice(5);
  const dot = k.indexOf(".");
  return dot > 0 && STORES[k.slice(0, dot)] ? k : null;
};
/**
 * A change of a row kept in its own store (viewer, subtitles, editor, sharing log, history settings): `put` puts it at
 * once, and it is one step of the Settings history named in the row's words with its values (T14, T15), replayed through
 * the store from any tab and after a restart (T18). A value step its control just wrote for the same change takes the
 * store instead of a second step. `words` names choice values ("play" -> "Keep playing").
 */
export function recordStore(store: PrefStoreName, label: string, cur: Record<string, unknown>, patch: Record<string, unknown>, put: (patch: Record<string, unknown>) => void, words?: Record<string, string>): void {
  const ks = Object.keys(patch).filter((k) => !same(cur[k], patch[k])).sort();
  put(patch);
  if (!ks.length) return;
  const one = ks.length === 1;
  const key = `${store}.${ks.join("+")}`;
  const from = one ? cur[ks[0]] : Object.fromEntries(ks.map((k) => [k, cur[k]]));
  const to = one ? patch[ks[0]] : Object.fromEntries(ks.map((k) => [k, patch[k]]));
  const apply = storeApply(key);
  loadStore(store); // its check reads the store from the first Ctrl+Z on
  if (adoptValue(to, key)) return;
  bindValue(`pref:${key}`, apply);
  const say = (v: unknown): string | null => (words?.[String(v)] !== undefined ? lower(words[String(v)]) : shortValue(v));
  const show = one && say(from) !== null && say(to) !== null ? (v: unknown) => say(v) ?? "" : undefined;
  recordChange({ label, from, to, apply, show, mergeKey: `pref:${key}`, scope: appScope() });
}
/** The control's own fresh value step for this change replays through the store from now on (no second step). */
function adoptValue(to: unknown, store: string): boolean {
  const s = appScope();
  const n = s.tree.cur;
  if (n.cmd?.kind !== "value" || n.parent === null) return false;
  const d = n.cmd.data as PairedValue;
  // A fresh step, or the next tick of a burst already adopted by this store (its merge keeps `store`).
  if (d.key.startsWith("pref:") || d.settings || !same(d.to, to) || (d.store ? d.store !== store : Date.now() - (seenAt.get(d) ?? 0) > PAIR_MS)) return false;
  if (d.store !== store) {
    const nd: PairedValue = { ...d, store };
    n.cmd = { kind: "value", data: nd };
    seenAt.set(nd, 0);
    s.emit();
  }
  bindValue(d.key, storeApply(store));
  return true;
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

// ---------------------------------------------------------------- an automatic sound change put back
/**
 * The Sound tab, "Changed by Lastshot": the Undo of an automatic change is a step of that tab's
 * history (card T16), so Ctrl+Z gives the guard's change back and Ctrl+Y puts it back again. Both ways go
 * through the plain setters (the guard's own undo runs once and has no redo); the data is plain, so the step
 * replays in any history that keeps it. An app's own device has no setter that leaves no rule behind: that put-back is listed, not undone.
 */
export type SoundState =
  | { kind: "default"; flow: 0 | 1; comm: boolean; id: string; name: string }
  | { kind: "app"; exe: string; volume: number | null; mute: boolean | null };
export interface PutBackData {
  changeId: number;
  before: SoundState;
  after: SoundState;
}
type GuardUndo = import("../devices").Undo;
const pct = (v: number) => `${Math.round(v * 100)} %`;
/** The step's name: what the put-back does, in the user's words. */
export function putBackLabel(u: GuardUndo): string {
  switch (u.kind) {
    case "default":
      return `Default ${u.flow === 0 ? "output" : "microphone"} back to ${u.name || "the one before"}`;
    case "unmute":
      return `Unmute ${u.exe}`;
    case "volume":
      return `${u.exe} back to ${u.volume !== null ? pct(u.volume) : u.mute ? "muted" : "unmuted"}`;
    case "appDevice":
      return `${u.exe} back to ${u.name || "its own device"}`;
  }
}
/** What the put-back will change, as it is now (before) and as it will be (after); null = no plain setter. */
export async function putBackData(changeId: number, u: GuardUndo, defaults: { flow: number; role: number; id: string; name: string }[]): Promise<PutBackData | null> {
  if (u.kind === "appDevice") return null;
  if (u.kind === "default") {
    const comm = u.roles.includes(2);
    const now = defaults.find((d) => d.flow === u.flow && d.role === (u.roles[0] ?? 0));
    if (!now) return null;
    return { changeId, before: { kind: "default", flow: u.flow, comm, id: now.id, name: now.name }, after: { kind: "default", flow: u.flow, comm, id: u.id, name: u.name } };
  }
  const { guard } = await import("../devices");
  const app = (await guard.apps().catch(() => [])).find((a) => a.exe.toLowerCase() === u.exe.toLowerCase());
  if (u.kind === "unmute") return { changeId, before: { kind: "app", exe: u.exe, volume: null, mute: app ? app.mute : true }, after: { kind: "app", exe: u.exe, volume: null, mute: false } };
  if (!app) return null;
  return {
    changeId,
    before: { kind: "app", exe: u.exe, volume: u.volume !== null ? app.volume : null, mute: u.mute !== null ? app.mute : null },
    after: { kind: "app", exe: u.exe, volume: u.volume, mute: u.mute },
  };
}
/** Fired after the step runs either way, so the "Changed by Lastshot" list shows the row as it is now. */
export const PUTBACK_EVENT = "lastshot:guard-putback";
export async function applySound(s: SoundState): Promise<void> {
  const { guard } = await import("../devices");
  if (s.kind === "default") await guard.setDefault(s.flow, s.comm, s.id);
  else await guard.setAppVolume(s.exe, s.volume, s.mute, false);
}
const putBackRan = (d: PutBackData, back: boolean) => {
  try {
    window.dispatchEvent(new CustomEvent(PUTBACK_EVENT, { detail: { id: d.changeId, back } }));
  } catch {
    /* no window (tests) */
  }
};
registerCommand<PutBackData>("guard.putBack", {
  async undo(d) {
    await applySound(d.before);
    putBackRan(d, false);
  },
  async redo(d) {
    await applySound(d.after);
    putBackRan(d, true);
  },
  async check(d, dir) {
    const s = dir === "undo" ? d.before : d.after;
    if (s.kind !== "default") return null;
    const { guard } = await import("../devices");
    const v = await guard.status().catch(() => null);
    const list = v ? (s.flow === 0 ? v.render : v.capture) : null;
    return !list || list.some((e) => e.id === s.id) ? null : `${s.name || "That device"} is not connected`;
  },
});
