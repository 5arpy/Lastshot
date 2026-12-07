/**
 * Quick edit in the viewer (E or the "Quick edit" button): the seek bar
 * becomes a cutting bar (drag the start and end, split, remove parts, drag a
 * cut) and an edit row offers crop, turn, speed, exact, save as new,
 * overwrite (with Undo), copy for Discord, frame, sound and the editor.
 *
 * The edit itself is data (cutEdit.ts); this file is the hook that owns it
 * for the clip on show (per file, kept across restarts) and the two pieces
 * the viewer mounts: the bar overlay and the row. The save goes to
 * `quick_edit_save` (lossless from the key frame, or exact).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { lastshot } from "../lib/bridge";
import { errText } from "../lib/errors";
import { formatBytes, formatDuration } from "../lib/format";
import { JobCancelled, runJob } from "../lib/jobs";
import { keyHint, withKeys } from "../lib/shortcuts";
import { layerCount } from "../lib/focusTrap";
import { useShortcuts } from "../lib/useShortcuts";
import type { CutKeys, QuickEditArgs, QuickEditDone } from "../lib/types";
import PopMenu, { type PopMenuItem } from "../components/PopMenu";
import { cn } from "../utils/cn";
import { EMPTY, bounds, earlyBy, endAt, isEmpty, kept, keptCount, keptSeconds, moveCut, partAt, parts, playAt, recall, remember, setRange, split, startAt, stops, toggle, type Edit } from "./cutEdit";
import { QUICKEDIT_SCOPE, qk } from "./quickEditKeys";

type Tone = "ok" | "info" | "warn" | "err";
type Act = { label: string; run: () => void };

export interface QuickEditHost {
  path: string;
  /** The library's key for the file (survives a followed rename). */
  fileKey: string;
  dur: number;
  fps: number;
  video: HTMLVideoElement | null;
  /** A sound file: no picture tools, saved as sound. */
  isSound: boolean;
  /** Whether the viewer may take keys now (tab active, no dialog, no text field). */
  keysOn: () => boolean;
  now: () => number;
  seek: (t: number) => void;
  say: (m: string, act?: Act) => void;
  toast: (tone: Tone, title: string, body?: string, action?: Act, more?: Act[], file?: string) => void;
  changed: () => void;
  tabId?: string;
  /** The view's crop as fractions of the source frame, or null. */
  crop: () => { x: number; y: number; w: number; h: number } | null;
  /** The view's turn, degrees clockwise. */
  turn: () => number;
  startCrop: () => void;
  turnBy: (deg: number) => void;
  /** The viewer's volume as a factor (1 = 100 %). */
  gain: () => number;
  /** The viewer's playback speed, set for a preview of the saved speed. */
  setSpeed: (s: number) => void;
  saveFrame: () => Promise<string | null>;
  /** The editor with the cut: its bounds, and the kept parts when there are holes. */
  openEditor: (range?: { start: number; end: number }, parts?: [number, number][]) => void;
  /** Lets go of the file before an overwrite; the returned function plays it again. */
  release: () => () => void;
  /** The file changed on disk (overwrite, undo): load it again. */
  reload: () => void;
  /** Open another file (an MKV overwritten became an MP4). */
  openPath: (p: string) => void;
  /** The viewer's own in / out, kept equal to the kept clip's edges while editing. */
  setCut: (c: { a: number | null; b: number | null }) => void;
  cutNow: () => { a: number | null; b: number | null };
}

const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 4];
const EXACT_KEY = "lastshot.viewer.quickExact";
const fmt = (s: number) => {
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return `${m}:${r < 10 ? "0" : ""}${r.toFixed(1)}`;
};
const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;
/** What a step did, in words, for "Undone: ..." (from the edit before it to the edit after it). */
function stepWords(a: Edit, b: Edit, dur: number): string {
  if (isEmpty(b) && !isEmpty(a)) return "keeping the whole clip";
  const ba = bounds(a, dur);
  const bb = bounds(b, dur);
  const s = Math.abs(ba.start - bb.start) > 0.01;
  const e = Math.abs(ba.end - bb.end) > 0.01;
  if (s && e) return "the start and end points";
  if (s) return "the start point";
  if (e) return "the end point";
  if (b.cuts.length > a.cuts.length) return "a split";
  if (b.cuts.length < a.cuts.length) return "a joined part";
  const off = (x: Edit) => x.off.filter(Boolean).length;
  if (off(b) > off(a)) return "a removed part";
  if (off(b) < off(a)) return "a part put back";
  return "a moved cut";
}
const quarter = (deg: number) => (((Math.round(deg / 90) * 90) % 360) + 360) % 360;

export interface QuickEdit {
  /** This clip was overwritten and the original can still come back. */
  canUndoOverwrite: boolean;
  undoOverwrite: () => void;
  on: boolean;
  setOn: (on: boolean) => void;
  toggleOn: () => void;
  edit: Edit;
  keys: CutKeys | null;
  exact: boolean;
  speed: number;
  busy: boolean;
  /** Something would be saved (a part removed, a crop, a turn, a speed or a volume). */
  changed: boolean;
  bar: React.ReactNode;
  row: React.ReactNode;
  /** The Delete key while editing removes a part, never the file. */
  removePart: () => void;
  /** Save (new / overwrite / copy) from outside (the viewer's own keys while editing). */
  save: (dest: QuickEditArgs["dest"]) => Promise<void>;
  startHere: () => void;
  endHere: () => void;
  /** Keep the whole clip again (one undo step). */
  clear: () => void;
  keptSecs: number;
  /** How many kept parts. */
  parts: number;
}

export function useQuickEdit(h: QuickEditHost): QuickEdit {
  const { path, dur } = h;
  const [on, setOnRaw] = useState(false);
  const [edit, setEditRaw] = useState<Edit>(EMPTY);
  const editRef = useRef(edit);
  editRef.current = edit;
  const undoStack = useRef<Edit[]>([]);
  const redoStack = useRef<Edit[]>([]);
  const [, bump] = useState(0);
  const [keys, setKeys] = useState<CutKeys | null>(null);
  const [exact, setExactRaw] = useState(() => {
    try {
      return localStorage.getItem(EXACT_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [speed, setSpeedRaw] = useState(1);
  const [keepVolume, setKeepVolume] = useState(false);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; kind: "more" | "speed" } | null>(null);
  const hRef = useRef(h);
  hRef.current = h;
  /** The last overwrite of this clip, kept while the clip is on show so Undo stays reachable after its toast is gone (the original waits until Lastshot restarts). */
  const [over, setOver] = useState<{ token: string; path: string; replaced: boolean; before: Edit; dur: number } | null>(null);
  const overRef = useRef(over);
  overRef.current = over;

  // ---------------------------------------------------------------- the edit and its history
  const commit = useCallback((next: Edit | null, why?: string) => {
    if (!next) {
      if (why) hRef.current.say(why);
      return false;
    }
    const prev = editRef.current;
    if (JSON.stringify(prev) === JSON.stringify(next)) return false;
    undoStack.current.push(prev);
    if (undoStack.current.length > 200) undoStack.current.shift();
    redoStack.current = [];
    editRef.current = next;
    setEditRaw(next);
    return true;
  }, []);
  /** A live change during a drag (one history step is taken when the drag starts). */
  const live = (next: Edit) => {
    editRef.current = next;
    setEditRaw(next);
  };

  // Per file: its edit comes back (this session and after a restart); a new file starts clean.
  const loadedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!(dur > 0)) return;
    if (loadedFor.current === h.fileKey) return;
    loadedFor.current = h.fileKey;
    const e = recall(h.fileKey, dur) ?? EMPTY;
    undoStack.current = [];
    redoStack.current = [];
    editRef.current = e;
    setEditRaw(e);
    setSpeedRaw(1);
    setKeys(null);
  }, [h.fileKey, dur]);
  useEffect(() => {
    if (!(dur > 0) || loadedFor.current !== h.fileKey) return;
    const t = window.setTimeout(() => remember(h.fileKey, edit, dur), 300);
    return () => window.clearTimeout(t);
  }, [edit, h.fileKey, dur]);

  // Where a lossless cut can start: read once per file when editing.
  useEffect(() => {
    if (!on || keys || !path) return;
    let alive = true;
    lastshot
      .cutKeyframes(path)
      .then((k) => alive && setKeys(k))
      .catch(() => alive && setKeys({ keys: [], duration: dur, lossless: false, why: "could not read the key frames" }));
    return () => {
      alive = false;
    };
  }, [on, keys, path, dur]);

  // While editing, the viewer's in / out are the kept clip's edges (the Share menu, Copy and GIF use them).
  useEffect(() => {
    if (!on || !(dur > 0)) return;
    const b = bounds(edit, dur);
    const want = { a: b.start > 0.01 ? b.start : null, b: b.end < dur - 0.01 ? b.end : null };
    const c = hRef.current.cutNow();
    if (c.a !== want.a || c.b !== want.b) hRef.current.setCut(want);
  }, [on, edit, dur]);

  const setOn = useCallback(
    (v: boolean) => {
      setOnRaw(v);
      setMenu(null);
      if (v) {
        // An in / out set before turns into the edit's edges.
        const c = hRef.current.cutNow();
        if (isEmpty(editRef.current) && dur > 0 && (c.a !== null || c.b !== null)) {
          let e: Edit | null = EMPTY;
          if (c.a !== null) e = startAt(e, Math.min(c.a, c.b ?? dur), dur) ?? e;
          if (c.b !== null && e) e = endAt(e, Math.max(c.b, c.a ?? 0), dur) ?? e;
          if (e) commit(e);
        }
      }
    },
    [dur, commit],
  );
  const toggleOn = useCallback(() => setOn(!on), [on, setOn]);

  // ---------------------------------------------------------------- playback over the edit
  // Removed parts are skipped while playing, and play stops at the end of the last kept part.
  useEffect(() => {
    const v = h.video;
    if (!on || !v || !(dur > 0)) return;
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      if (v.paused) return;
      const e = editRef.current;
      const t = v.currentTime;
      const r = playAt(e, t, dur);
      if (r === undefined) {
        const end = bounds(e, dur).end;
        if (end < dur - 0.01 && t >= end - 0.01) {
          v.pause();
          v.currentTime = end;
        }
        return;
      }
      if (r === null) {
        v.pause();
        v.currentTime = bounds(e, dur).end;
      } else v.currentTime = r;
    };
    // Play from the end (or from inside a removed part) starts at the next kept part, or the first.
    const onPlay = () => {
      const e = editRef.current;
      const b = bounds(e, dur);
      const t = v.currentTime;
      if (t >= b.end - 0.05 || t < b.start - 0.01) v.currentTime = b.start;
      else {
        const r = playAt(e, t, dur);
        if (r === null) v.currentTime = b.start;
        else if (r !== undefined) v.currentTime = r;
      }
    };
    v.addEventListener("play", onPlay);
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      v.removeEventListener("play", onPlay);
    };
  }, [on, h.video, dur]);

  // ---------------------------------------------------------------- actions
  const say = (m: string, act?: Act) => hRef.current.say(m, act);
  const t0 = () => hRef.current.now();
  const doSplit = () => {
    if (commit(split(editRef.current, t0(), dur), "Too close to a cut or an end to split here")) say(`Split at ${fmt(t0())}`);
  };
  const removePart = () => {
    const e = editRef.current;
    const i = partAt(e, t0());
    const p = parts(e, dur)[i];
    if (!p) return;
    if (!p.off && keptCount(e) <= 1) {
      if (e.cuts.length === 0) return say(`Split first (${qkHint("qe-split")}), or set where the clip starts (${qkHint("qe-start")}) and ends (${qkHint("qe-end")}); ${qkHint("qe-remove")} here never deletes the file`);
      return say("That is the last kept part: at least one part stays");
    }
    if (commit(toggle(e, i, dur))) say(p.off ? `Put back ${fmt(p.a)}–${fmt(p.b)}` : `Removed ${fmt(p.a)}–${fmt(p.b)} (${fmt(p.b - p.a)}). Ctrl+Z brings it back; the file is not deleted`);
  };
  const setStart = () => {
    if (commit(startAt(editRef.current, t0(), dur), "The start must be before the end")) say(`Starts at ${fmt(t0())}`);
  };
  const setEnd = () => {
    if (commit(endAt(editRef.current, t0(), dur), "The end must be after the start")) say(`Ends at ${fmt(t0())}`);
  };
  const trimLeft = () => {
    const e = editRef.current;
    const t = t0();
    const p = parts(e, dur)[partAt(e, t)];
    if (!p || p.off || t - p.a < 0.05) return say("Nothing to remove before the playhead in this part");
    commit(setRange(e, p.a, t, true, dur));
  };
  const trimRight = () => {
    const e = editRef.current;
    const t = t0();
    const p = parts(e, dur)[partAt(e, t)];
    if (!p || p.off || p.b - t < 0.05) return say("Nothing to remove after the playhead in this part");
    commit(setRange(e, t, p.b, true, dur));
  };
  const jump = (dir: 1 | -1) => {
    const s = stops(editRef.current, dur);
    const t = t0();
    const to = dir > 0 ? s.find((x) => x > t + 0.02) : [...s].reverse().find((x) => x < t - 0.02);
    if (to !== undefined) hRef.current.seek(to);
  };
  const undo = () => {
    const prev = undoStack.current.pop();
    if (!prev && overRef.current && overRef.current.path === hRef.current.path) return void undoOverwrite();
    if (!prev) return say("Nothing to undo in the cut");
    const was = editRef.current;
    redoStack.current.push(was);
    editRef.current = prev;
    setEditRaw(prev);
    bump((n) => n + 1);
    say(`Undone: ${stepWords(prev, was, dur)}`);
  };
  const redo = () => {
    const next = redoStack.current.pop();
    if (!next) return say("Nothing to redo");
    const was = editRef.current;
    undoStack.current.push(was);
    editRef.current = next;
    setEditRaw(next);
    bump((n) => n + 1);
    say(`Redone: ${stepWords(was, next, dur)}`);
  };
  const clearAll = () => {
    if (commit(EMPTY)) say("The whole clip is kept again (Ctrl+Z undoes)");
  };
  const setExact = (v: boolean) => {
    setExactRaw(v);
    try {
      localStorage.setItem(EXACT_KEY, v ? "1" : "0");
    } catch {
      /* the choice stays for this session */
    }
    say(v ? "Exact: each part starts on its frame (re-encoded on the graphics card)" : "Lossless: parts start at the key frame before (instant, no quality loss)");
  };
  const setSpeed = (s: number) => {
    setSpeedRaw(s);
    hRef.current.setSpeed(s);
    say(s === 1 ? "Speed: as recorded" : `Speed ${s}× in the saved clip (playing at ${s}× to preview)`);
  };

  // ---------------------------------------------------------------- what would be saved
  const ranges = useMemo(() => (dur > 0 ? kept(edit, dur) : []), [edit, dur]);
  const cropNow = h.isSound ? null : h.crop();
  const turnNow = h.isSound ? 0 : quarter(h.turn());
  const freeTurn = !h.isSound && Math.abs(((h.turn() % 90) + 90) % 90) > 0.5 && Math.abs((((h.turn() % 90) + 90) % 90) - 90) > 0.5;
  const gainNow = keepVolume ? Math.max(0, Math.min(8, h.gain())) : 1;
  const whole = ranges.length === 1 && ranges[0][0] < 0.01 && ranges[0][1] > dur - 0.01;
  const changed = !whole || !!cropNow || turnNow !== 0 || speed !== 1 || Math.abs(gainNow - 1) > 0.005;
  const encodes = exact || !!cropNow || speed !== 1 || Math.abs(gainNow - 1) > 0.005;
  const early = useMemo(() => (keys && !encodes ? earlyBy(keys.keys, ranges) : []), [keys, encodes, ranges]);
  const maxEarly = Math.max(0, ...early);
  const keptSecs = keptSeconds(edit, dur);
  const why = encodes ? [exact && "exact", cropNow && "crop", speed !== 1 && `${speed}×`, Math.abs(gainNow - 1) > 0.005 && `volume ${Math.round(gainNow * 100)} %`].filter(Boolean).join(", ") : "";

  const save = async (dest: QuickEditArgs["dest"]) => {
    const hh = hRef.current;
    if (busy) return say("A save is already running");
    if (!(dur > 0) || !ranges.length) return say("Nothing is kept");
    if (!changed && dest !== "share" && dest !== "send") return say("Nothing to save yet: remove a part, or crop, turn or change the speed first");
    if (dest === "replace" && hh.isSound) return say("A sound file is saved as a new file");
    if (freeTurn) say("A free turn is not saved: the saved clip turns by quarter turns only");
    const key = `quick-${Date.now()}`;
    const args: QuickEditArgs = {
      key,
      path,
      parts: ranges,
      exact,
      crop: cropNow,
      turn: turnNow,
      speed,
      gain: gainNow,
      soundOnly: hh.isSound,
      dest,
    };
    const label = dest === "replace" ? "Overwriting the clip" : dest === "share" ? "Copying the cut" : "Saving the cut";
    let back: (() => void) | null = null;
    const before = editRef.current;
    setBusy(true);
    try {
      const r = await runJob({ label, detail: baseName(path), tab: hh.tabId, cancel: () => lastshot.cancelShrink(key) }, async (j) => {
        const off = await lastshot.onQuickEditProgress((e) => {
          if (e.key !== key) return;
          if (e.pass > 1) j.pass(e.pass);
          j.progress(e.progress);
        });
        try {
          if (dest === "replace") back = hh.release();
          return await lastshot.quickEditSave(args);
        } finally {
          if (typeof off === "function") off();
        }
      });
      done(r, dest, before);
      if (dest === "replace") back = null;
    } catch (e) {
      if (!(e instanceof JobCancelled)) hh.toast("err", dest === "replace" ? "Could not overwrite the clip" : "Could not save the cut", errText(e));
      else say("Stopped: nothing was changed");
    } finally {
      setBusy(false);
      if (back) (back as () => void)();
    }
  };

  const describe = (r: QuickEditDone) => {
    const how = r.route === "copy" ? "lossless" : r.route === "shrink" ? "made smaller to fit" : "exact";
    return `${r.file_name} · ${formatDuration(r.duration_seconds)} · ${formatBytes(r.size_bytes)} · ${how}`;
  };

  /** Puts the original back (the toast's Undo, the bar's button, Ctrl+Z when the cut has nothing to undo, the viewer's menu). */
  const undoOverwrite = async () => {
    const o = overRef.current;
    if (!o) return;
    if (busy) return;
    const back = hRef.current.release();
    try {
      const p = await lastshot.quickEditUndo(o.token);
      setOver(null);
      editRef.current = o.before;
      setEditRaw(o.before);
      remember(hRef.current.fileKey, o.before, o.dur);
      setKeys(null);
      if (o.replaced) hRef.current.openPath(p);
      else hRef.current.reload();
      hRef.current.changed();
      hRef.current.toast("ok", "The original is back", baseName(p), undefined, undefined, p);
    } catch (e) {
      back();
      setOver(null);
      hRef.current.toast("err", "Could not undo the overwrite", errText(e));
    }
  };

  const done = (r: QuickEditDone, dest: QuickEditArgs["dest"], before: Edit) => {
    const hh = hRef.current;
    const note = r.note ? ` ${r.note}` : "";
    if (dest === "replace" && r.undo) {
      const token = r.undo;
      // The file is the cut now: its old edit no longer fits.
      undoStack.current = [];
      redoStack.current = [];
      editRef.current = EMPTY;
      setEditRaw(EMPTY);
      remember(hh.fileKey, EMPTY, r.duration_seconds);
      loadedFor.current = hh.fileKey;
      setKeys(null);
      if (r.replaced) hh.openPath(r.path);
      else hh.reload();
      hh.changed();
      setOver({ token, path: r.path, replaced: !!r.replaced, before, dur });
      hh.toast("ok", "Clip overwritten", `${describe(r)}. The original is kept until Lastshot restarts, then goes to the Recycle Bin.${note}`, { label: "Undo", run: () => void undoOverwrite() }, undefined, r.path);
      return;
    }
    if (dest === "replace") {
      // Kept as a new clip instead (the note says why).
      hh.changed();
      hh.toast("warn", "Saved as a new clip instead", `${describe(r)}.${note}`, undefined, undefined, r.path);
      return;
    }
    if (dest === "share") {
      if (r.copy_warning) hh.toast("warn", "Made, but not copied", `${describe(r)}. ${r.copy_warning}`, undefined, undefined, r.path);
      else hh.toast("ok", "Cut copied, ready to paste in Discord", `${describe(r)}.${note}`, undefined, undefined, r.path);
      return;
    }
    hh.changed();
    hh.toast("ok", hh.isSound ? "Saved the sound" : "Saved as a new clip", `${describe(r)}.${note}`, { label: "Open", run: () => hRef.current.openPath(r.path) }, [{ label: "Copy", run: () => void lastshot.copyClip(r.path).then(() => hRef.current.say("Copied, ready to paste")).catch((e) => hRef.current.toast("err", "Could not copy", errText(e))) }, { label: "Show in folder", run: () => void lastshot.revealClip(r.path).catch(() => undefined) }], r.path);
  };

  const frameToPng = async () => {
    try {
      const p = await hRef.current.saveFrame();
      if (p) hRef.current.toast("ok", "Frame saved", baseName(p), undefined, undefined, p);
    } catch (e) {
      hRef.current.toast("err", "Could not save the frame", errText(e));
    }
  };
  const soundOnly = async () => {
    const hh = hRef.current;
    const key = `quick-${Date.now()}`;
    try {
      const r = await runJob({ label: "Saving the sound", detail: baseName(path), tab: hh.tabId, cancel: () => lastshot.cancelShrink(key) }, async (j) => {
        const off = await lastshot.onQuickEditProgress((e) => e.key === key && j.progress(e.progress));
        try {
          return await lastshot.quickEditSave({ key, path, parts: ranges, exact, speed, gain: gainNow, soundOnly: true, dest: "clips" });
        } finally {
          if (typeof off === "function") off();
        }
      });
      hh.toast("ok", "Saved the sound", describe(r), undefined, undefined, r.path);
    } catch (e) {
      if (!(e instanceof JobCancelled)) hh.toast("err", "Could not save the sound", errText(e));
    }
  };

  // ---------------------------------------------------------------- keys (only while editing)
  const k = (id: string, run: () => void, when?: () => boolean) => ({ ...qk(id), run, when: () => hRef.current.keysOn() && (when ? when() : true) });
  useShortcuts(
    QUICKEDIT_SCOPE,
    [
      k("qe-split", doSplit),
      k("qe-remove", removePart),
      k("qe-start", setStart),
      k("qe-end", setEnd),
      k("qe-trim-left", trimLeft),
      k("qe-trim-right", trimRight),
      k("qe-prev-cut", () => jump(-1)),
      k("qe-next-cut", () => jump(1)),
      k("qe-undo", undo, () => undoStack.current.length > 0 || (!!overRef.current && overRef.current.path === hRef.current.path)),
      k("qe-redo", redo, () => redoStack.current.length > 0),
      k("qe-save", () => void save("clips")),
      k("qe-overwrite", () => void save("replace"), () => !h.isSound),
      k("qe-copy", () => void save("share")),
      k("qe-exact", () => setExact(!exact)),
      k("qe-done", () => setOn(false)),
    ],
    on,
    true,
  );

  // ---------------------------------------------------------------- the bar overlay
  const bar = on && dur > 0 ? <CutBar edit={edit} dur={dur} early={early} ranges={ranges} keys={keys?.keys ?? []} lossless={!encodes} at={h.now()} commit={commit} live={live} editRef={editRef} seek={(t) => hRef.current.seek(t)} /> : null;

  // ---------------------------------------------------------------- the row
  const btn = "flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] font-medium text-ink-2 transition-colors hover:bg-surface-2 hover:text-ink disabled:opacity-40";
  const at = partAt(edit, h.now());
  const here = parts(edit, dur)[at];
  const summary = (() => {
    const n = ranges.length;
    const head = `${fmt(keptSecs)} kept${n > 1 ? ` · ${n} parts` : ""}`;
    if (encodes) return { head, tail: `Exact (${why}): encoded on the graphics card`, warn: false };
    if (keys && !keys.lossless) return { head, tail: `Encoded: ${keys.why ?? "this file cannot be cut losslessly"}`, warn: true };
    if (maxEarly > 1 / Math.max(1, h.fps) + 0.005) return { head, tail: `Lossless: starts up to ${maxEarly.toFixed(1)} s early (key frame)`, warn: true };
    return { head, tail: "Lossless: instant, no quality loss", warn: false };
  })();
  const overHere = !!over && over.path === path;
  const turnLabel = turnNow ? `Turn ${turnNow}°` : "Turn";
  const row = on ? (
    <div className="@container mt-1 flex min-w-0 items-center gap-0.5 rounded-lg bg-accent/10 px-1 py-0.5 ring-1 ring-accent/30" role="toolbar" aria-label="Quick edit" data-testid="qe-row">
      <span className="mr-1 shrink-0 px-1 text-[11px] font-semibold uppercase tracking-wide text-accent-fg @max-[760px]:hidden">Quick edit</span>
      <button type="button" className={btn} onClick={doSplit} title={withKeys("Split at the playhead", QUICKEDIT_SCOPE, "qe-split")} data-testid="qe-split">
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round"><path d="M8 1.5v13M4.5 4L2 6.5 4.5 9M11.5 4L14 6.5 11.5 9" /></svg>
        <span className="@max-[1100px]:hidden">Split</span>
      </button>
      <button type="button" className={btn} onClick={removePart} title={withKeys(here?.off ? "Put this part back" : "Remove the part under the playhead (the file is never deleted)", QUICKEDIT_SCOPE, "qe-remove")} data-testid="qe-remove">
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round">{here?.off ? <path d="M3 8.5l3 3 7-7" /> : <path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.7 9h5.6l.7-9" />}</svg>
        <span className="@max-[1100px]:hidden">{here?.off ? "Put back" : "Remove part"}</span>
      </button>
      <button type="button" className={cn(btn, "px-1.5")} onClick={undo} disabled={!undoStack.current.length && !overHere} title={withKeys("Undo the last cut", QUICKEDIT_SCOPE, "qe-undo")} aria-label="Undo" data-testid="qe-undo">
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round"><path d="M5 3L2 6l3 3M2 6h7.5a4 4 0 010 8H7" /></svg>
      </button>
      <button type="button" className={cn(btn, "px-1.5 @max-[640px]:hidden")} onClick={redo} disabled={!redoStack.current.length} title={withKeys("Redo", QUICKEDIT_SCOPE, "qe-redo")} aria-label="Redo" data-testid="qe-redo">
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round"><path d="M11 3l3 3-3 3M14 6H6.5a4 4 0 000 8H9" /></svg>
      </button>
      {overHere && (
        <button type="button" className={cn(btn, "px-1.5 text-amber-400")} onClick={() => void undoOverwrite()} disabled={busy} title="Undo the overwrite: the original clip comes back (it is kept until Lastshot restarts)" data-testid="qe-undo-overwrite">
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round"><path d="M5 3L2 6l3 3M2 6h7.5a4 4 0 010 8H7" /></svg>
          <span className="@max-[1100px]:hidden">Undo overwrite</span>
        </button>
      )}
      {!h.isSound && (
        <>
          <span className="mx-0.5 h-4 w-px shrink-0 bg-line @max-[700px]:hidden" />
          <button type="button" className={cn(btn, cropNow && "text-accent-fg")} onClick={() => hRef.current.startCrop()} title="Crop: drag a box or pick a shape (16:9, 9:16 for a short, 1:1); the saved clip keeps that part" data-testid="qe-crop">
            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round"><path d="M4 1.5V12h10.5M1.5 4H12v10.5" /></svg>
            <span className="@max-[1000px]:hidden">Crop</span>
          </button>
          <button type="button" className={cn(btn, turnNow && "text-accent-fg")} onClick={() => hRef.current.turnBy(90)} title="Turn 90° clockwise (lossless: the clip is marked as turned, no re-encode)" data-testid="qe-turn">
            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round"><path d="M13 7.5A5 5 0 113.5 5M13 2.5v5H8" /></svg>
            <span className="@max-[1000px]:hidden">{turnLabel}</span>
          </button>
        </>
      )}
      <button
        type="button"
        className={cn(btn, "font-mono", speed !== 1 && "text-accent-fg")}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setMenu({ x: r.left, y: r.top, kind: "speed" });
        }}
        title="Speed of the saved clip: slow motion or faster (re-encoded; the sound keeps its pitch)"
        aria-haspopup="menu"
        data-testid="qe-speed"
      >
        {speed}×
      </button>
      <label className={cn(btn, "cursor-pointer", exact && "text-accent-fg")} title={withKeys("Exact: re-encode so each part starts on its exact frame. Off: lossless and instant, each part starts at the key frame before it", QUICKEDIT_SCOPE, "qe-exact")} data-testid="qe-exact">
        <input type="checkbox" className="accent-[var(--color-accent)]" checked={exact} onChange={(e) => setExact(e.currentTarget.checked)} />
        Exact
      </label>
      <span className={cn("ml-1 min-w-0 shrink truncate text-[11.5px]", summary.warn ? "text-amber-400" : "text-ink-3")} title={`${summary.head}. ${summary.tail}`} data-testid="qe-summary">
        <span className="font-mono text-ink-2">{summary.head}</span>
        <span className="@max-[1180px]:hidden"> · {summary.tail}</span>
      </span>
      <span className="flex-1" />
      <button type="button" className={btn} onClick={() => void save("share")} disabled={busy} title={withKeys("Copy for Discord: the cut, under the size limit, ready to paste", QUICKEDIT_SCOPE, "qe-copy")} data-testid="qe-copy">
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5"><rect x="5" y="5" width="8.5" height="8.5" rx="1.2" /><path d="M3 10.5V3.8C3 3.3 3.3 3 3.8 3h6.7" /></svg>
        <span className="@max-[900px]:hidden">Copy</span>
      </button>
      {!h.isSound && (
        <button type="button" className={btn} onClick={() => void save("replace")} disabled={busy || !changed} title={withKeys(changed ? "Overwrite the clip with the cut (the original is kept until Lastshot restarts; Undo puts it back)" : "Nothing to save yet", QUICKEDIT_SCOPE, "qe-overwrite")} data-testid="qe-overwrite">
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round"><path d="M3 2.5h7l3 3v8H3zM5.5 9.5h5M5.5 12h5" /></svg>
          <span className="@max-[960px]:hidden">Overwrite</span>
        </button>
      )}
      <button
        type="button"
        className="flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-accent px-2.5 text-[12px] font-semibold text-white transition-colors hover:bg-accent-hover disabled:opacity-50"
        onClick={() => void save("clips")}
        disabled={busy || !changed}
        title={withKeys(changed ? "Save the cut as a new clip next to this one" : "Nothing to save yet: remove a part, or crop, turn or change the speed", QUICKEDIT_SCOPE, "qe-save")}
        data-testid="qe-save"
      >
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.6" strokeLinecap="round"><path d="M8 2v8M4.5 6.5L8 10l3.5-3.5M3 13h10" /></svg>
        <span className="@max-[560px]:hidden">Save as new</span>
      </button>
      <button
        type="button"
        className={cn(btn, "px-1.5")}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setMenu({ x: r.right - 260, y: r.top, kind: "more" });
        }}
        title="More: frame to PNG, sound only, keep my volume, open in editor, keep the whole clip"
        aria-label="More quick edit actions"
        aria-haspopup="menu"
        data-testid="qe-more"
      >
        <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><circle cx="3.5" cy="8" r="1.3" /><circle cx="8" cy="8" r="1.3" /><circle cx="12.5" cy="8" r="1.3" /></svg>
      </button>
      <button type="button" className={cn(btn, "text-ink")} onClick={() => setOn(false)} title={withKeys("Leave quick edit (the cut stays on this clip until you clear it)", QUICKEDIT_SCOPE, "qe-done")} data-testid="qe-done">
        Done
      </button>
      {menu && (
        <PopMenu
          at={{ x: menu.x, y: menu.y }}
          above={menu.y - 4}
          label={menu.kind === "speed" ? "Speed of the saved clip" : "Quick edit"}
          onClose={() => setMenu(null)}
          items={
            menu.kind === "speed"
              ? SPEEDS.map((s): PopMenuItem => ({ label: s === 1 ? "1× (as recorded)" : `${s}×${s < 1 ? " (slow motion)" : ""}`, check: s === speed, run: () => setSpeed(s) }))
              : [
                  ...(!h.isSound ? [{ label: "Save this frame as PNG", run: () => void frameToPng() } as PopMenuItem] : []),
                  { label: "Save only the sound (.m4a)", run: () => void soundOnly(), off: !h.isSound && !h.video, title: "The kept parts' sound as a file of its own" },
                  { label: `Keep my volume in the saved clip (${Math.round(h.gain() * 100)} %)`, check: keepVolume, run: () => setKeepVolume((v) => !v), title: "Bakes the viewer's volume (boost included, limited so it never clips) into the saved clip, so your friends hear it as you do" },
                  "-",
                  { label: "Open in the editor (text, music, effects)", run: () => hRef.current.openEditor(whole ? undefined : bounds(edit, dur), whole ? undefined : kept(edit, dur)) },
                  { label: "Keep the whole clip (clear the cut)", run: clearAll, off: isEmpty(edit) },
                ]
          }
        />
      )}
    </div>
  ) : null;

  /** I and O from anywhere: quick edit opens and the clip starts / ends at the playhead. */
  const startHere = () => {
    if (!on) setOn(true);
    setStart();
  };
  const endHere = () => {
    if (!on) setOn(true);
    setEnd();
  };
  return { canUndoOverwrite: overHere, undoOverwrite: () => void undoOverwrite(), on, setOn, toggleOn, edit, keys, exact, speed, busy, changed, bar, row, removePart, save, startHere, endHere, clear: clearAll, keptSecs, parts: ranges.length };
}

function qkHint(id: string): string {
  return keyHint(QUICKEDIT_SCOPE, id) || qk(id).keys.split("|")[0].trim();
}

// ------------------------------------------------------------------ the cutting bar

interface CutBarProps {
  edit: Edit;
  dur: number;
  ranges: [number, number][];
  early: number[];
  keys: number[];
  lossless: boolean;
  at: number;
  commit: (e: Edit | null, why?: string) => boolean;
  live: (e: Edit) => void;
  editRef: React.MutableRefObject<Edit>;
  seek: (t: number) => void;
}

/** Drawn over the seek bar: removed parts dark and striped, cuts with grips, the start and end as brackets, where a lossless save really starts. */
function CutBar({ edit, dur, ranges, early, keys, lossless, at, commit, live, editRef, seek }: CutBarProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const pct = (t: number) => `${(Math.max(0, Math.min(dur, t)) / dur) * 100}%`;
  const ps = parts(edit, dur);
  const b = bounds(edit, dur);
  const here = partAt(edit, at);
  const tAt = (x: number) => {
    const r = ref.current?.getBoundingClientRect();
    if (!r || r.width <= 0) return 0;
    return Math.max(0, Math.min(dur, ((x - r.left) / r.width) * dur));
  };
  /** A drag of a grip: one history step (taken when it starts), the picture follows, Esc puts it back. */
  const drag = (e: React.PointerEvent, move: (start: Edit, t: number) => Edit | null) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const start = editRef.current;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture?.(e.pointerId);
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      const t = tAt(ev.clientX);
      const next = move(start, t);
      if (!next) return;
      moved = true;
      live(next);
      seek(t);
    };
    const onKey = (ev: KeyboardEvent) => {
      // Esc cancels the drag only when no menu or dialog above owns it (the layer stack).
      if (ev.key !== "Escape" || layerCount() > 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      moved = false;
      live(start);
      finish();
    };
    const finish = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("keydown", onKey, true);
    };
    const onUp = () => {
      finish();
      if (!moved) return;
      const next = editRef.current;
      live(start);
      commit(next);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("keydown", onKey, true);
  };
  const grip = "absolute top-0 z-[3] h-full w-3 -translate-x-1/2 cursor-ew-resize touch-none";
  const showKeys = keys.length > 0 && keys.length < (ref.current?.clientWidth ?? 600) / 4;
  return (
    <div ref={ref} className="pointer-events-none absolute inset-0 z-[2]" data-testid="qe-bar">
      {ps.map((p) =>
        p.off ? (
          <div
            key={`off${p.i}`}
            className={cn("absolute inset-y-0.5 rounded-sm", p.i === here ? "ring-1 ring-white/60" : "")}
            style={{ left: pct(p.a), width: pct(p.b - p.a), background: "repeating-linear-gradient(135deg, rgba(0,0,0,0.62) 0 5px, rgba(0,0,0,0.45) 5px 9px)" }}
            title={`Removed ${fmt(p.a)}–${fmt(p.b)}`}
            data-testid="qe-removed"
          />
        ) : p.i === here && ps.length > 1 ? (
          <div key={`on${p.i}`} className="absolute inset-y-0.5 rounded-sm ring-1 ring-accent/70" style={{ left: pct(p.a), width: pct(p.b - p.a) }} />
        ) : null,
      )}
      {lossless &&
        ranges.map(([a], i) =>
          early[i] > 0.02 ? (
            <div key={`early${i}`} className="absolute bottom-0 h-1.5 rounded-sm bg-amber-400/70" style={{ left: pct(a - early[i]), width: pct(early[i]) }} title={`A lossless save starts this part ${early[i].toFixed(2)} s early, at the key frame. Turn on Exact for the exact frame.`} data-testid="qe-early" />
          ) : null,
        )}
      {showKeys && keys.map((k, i) => <div key={`k${i}`} className="absolute bottom-0 h-1 w-px bg-white/35" style={{ left: pct(k) }} />)}
      {edit.cuts.map((c, ci) => {
        const edge = (c === b.start && b.start > 0) || (c === b.end && b.end < dur);
        return (
          <div key={`cut${ci}`} className={cn(grip, "pointer-events-auto")} style={{ left: pct(c) }} onPointerDown={(e) => drag(e, (s, t) => moveCut(s, ci, t, dur))} title={`Cut at ${fmt(c)}: drag to move it`} data-testid="qe-cut">
            <div className={cn("absolute left-1/2 top-0 h-full -translate-x-1/2", edge ? "w-[3px] bg-accent" : "w-0.5 bg-white")} />
            <div className={cn("absolute left-1/2 top-0 h-2 w-2.5 -translate-x-1/2 rounded-b-sm", edge ? "bg-accent" : "bg-white")} />
          </div>
        );
      })}
      {b.start <= 0.001 && (
        <div className={cn(grip, "pointer-events-auto")} style={{ left: 0 }} onPointerDown={(e) => drag(e, (s, t) => startAt(s, t, dur))} title={`The clip starts here: drag to cut the start (or press ${qkHint("qe-start")} at the playhead)`} data-testid="qe-start">
          <div className="absolute left-1/2 top-0 h-full w-[3px] bg-accent" />
          <div className="absolute left-1/2 top-0 h-full w-1.5 rounded-l-sm border-y-[3px] border-l-[3px] border-accent" />
        </div>
      )}
      {b.end >= dur - 0.001 && (
        <div className={cn(grip, "pointer-events-auto")} style={{ left: "100%" }} onPointerDown={(e) => drag(e, (s, t) => endAt(s, t, dur))} title={`The clip ends here: drag to cut the end (or press ${qkHint("qe-end")} at the playhead)`} data-testid="qe-end">
          <div className="absolute left-1/2 top-0 h-full w-[3px] -translate-x-full bg-accent" />
          <div className="absolute right-1/2 top-0 h-full w-1.5 rounded-r-sm border-y-[3px] border-r-[3px] border-accent" />
        </div>
      )}
    </div>
  );
}
