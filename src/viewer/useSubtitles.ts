/**
 * Subtitles and tracks for the viewer: .srt / .vtt / .ass next to the
 * file (or in a Subs folder) and the text tracks stored inside MKV / MP4 are
 * found by themselves and shown at once, like VLC; others come by drop or the
 * picker. Off is per video; delay and size are kept. Picture subtitles are
 * listed but not drawn. Nothing here decodes video: Lastshot ships no ffmpeg.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { fs as files } from "../lib/files";
import { lastshot } from "../lib/bridge";
import { pickMedia, readText } from "./io";
import { baseName, dirOf, stemOf } from "./playlist";
import { activeCues, chooseTrack, embeddedLabel, parseSubs, SOURCE_TEXT, stepSize, SUB_FOLDER, subtitlesInFolder, subtitlesNextTo, type Cue, type SubFile, type SubSource } from "./subs";
import { isViewable, kindOf } from "./playlist";
import { errText } from "../lib/errors";

export interface SubTrack {
  id: string;
  label: string;
  path: string;
  cues: Cue[];
  source: SubSource;
  /** The video's own name (movie.srt): chosen before the tracks in the file. */
  exact?: boolean;
  default?: boolean;
  forced?: boolean;
  /** Picture subtitles: listed, but not drawn. */
  image?: boolean;
}

/** Videos whose subtitles were turned off (V): off is per video, for this session. */
const offFor = new Set<string>();

const KEY = "lastshot.viewer.subs";
function readPrefs(): { size: number; on: boolean } {
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (o) return { size: typeof o.size === "number" ? o.size : 100, on: o.show !== false };
  } catch {
    /* none */
  }
  return { size: 100, on: true };
}

export function useSubtitles(o: { path: string; enabled: boolean; time: number; say: (m: string) => void; onToast: (tone: "ok" | "info" | "warn" | "err", title: string, body?: string) => void }) {
  const { path, enabled, time, say, onToast } = o;
  const [tracks, setTracks] = useState<SubTrack[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [delay, setDelayState] = useState(0);
  const [prefs, setPrefs] = useState(readPrefs);
  const token = useRef(0);
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  const savePrefs = (p: { size: number; on: boolean }) => {
    prefsRef.current = p;
    setPrefs(p);
    try {
      localStorage.setItem(KEY, JSON.stringify({ size: p.size, show: p.on }));
    } catch {
      /* none */
    }
  };

  // A new file: forget the old tracks and look for the ones next to it.
  useEffect(() => {
    const mine = ++token.current;
    setTracks([]);
    setActiveId(null);
    setDelayState(0);
    if (!enabled || !path) return;
    void (async () => {
      const dir = dirOf(path);
      const names = await files.listDir(dir).catch(() => []);
      const plain = names.filter((e) => !e.dir);
      const loaded: SubTrack[] = [];
      const addFile = async (f: SubFile) => {
        try {
          await lastshot.allowMedia([f.path]).catch(() => undefined);
          const cues = parseSubs(await readText(f.path));
          if (cues.length) loaded.push({ id: f.path, label: f.label, path: f.path, cues, source: "next", exact: f.exact });
        } catch {
          /* a subtitle that cannot be read is skipped */
        }
      };
      for (const f of subtitlesNextTo(path, plain)) await addFile(f);
      // A Subs / Subtitles folder beside the video.
      const folder = names.find((e) => e.dir && SUB_FOLDER.test(e.name));
      if (folder) {
        const inside = await files.listDir(folder.path).catch(() => []);
        const single = plain.filter((e) => isViewable(e.name) && kindOf(e.name) === "video").length <= 1;
        for (const f of subtitlesInFolder(path, inside.filter((e) => !e.dir), single)) if (!loaded.some((l) => l.id === f.path)) await addFile(f);
      }
      // Tracks stored in the file (MKV, WebM, MP4).
      const inFile = await lastshot.embeddedSubtitles(path).catch(() => []);
      for (const t of inFile) {
        const label = embeddedLabel(t);
        if (t.image) loaded.push({ id: `file:${t.index}`, label, path, cues: [], source: "file", image: true, default: t.default, forced: t.forced });
        else if (t.cues.length) loaded.push({ id: `file:${t.index}`, label, path, cues: t.cues, source: "file", default: t.default, forced: t.forced });
      }
      if (mine !== token.current || !loaded.length) return;
      setTracks(loaded);
      const first = chooseTrack(loaded);
      if (first && prefsRef.current.on && !offFor.has(path)) setActiveId(first);
    })();
  }, [path, enabled]);

  const loadFile = useCallback(
    async (file: string, activate = true) => {
      try {
        const cues = parseSubs(await readText(file));
        if (!cues.length) return onToast("warn", "No subtitles in that file", `${baseName(file)} has no lines Lastshot can read (it reads .srt, .vtt, .ass and .ssa).`);
        const label = stemOf(file) === stemOf(path) ? "Subtitles" : stemOf(file).replace(stemOf(path), "").replace(/^[. _-]+/, "") || baseName(file);
        setTracks((t) => [...t.filter((x) => x.id !== file), { id: file, label, path: file, cues, source: "added" }]);
        if (activate) {
          setActiveId(file);
          offFor.delete(path);
        }
        say(`Subtitles: ${label}`);
      } catch (e) {
        onToast("err", "Could not read the subtitles", errText(e));
      }
    },
    [path, say, onToast],
  );

  const pick = useCallback(async () => {
    const f = await pickMedia("subtitles", dirOf(path)).catch(() => []);
    if (f[0]) await loadFile(f[0]);
  }, [path, loadFile]);

  const active = tracks.find((t) => t.id === activeId) ?? null;
  const lines = active ? activeCues(active.cues, time, delay) : [];

  const setActive = (id: string | null) => {
    setActiveId(id);
    if (id === null) offFor.add(path);
    else offFor.delete(path);
  };
  /** Several dropped files: all become tracks, the first is shown. */
  const loadMany = async (list: string[]) => {
    for (let i = 0; i < list.length; i++) await loadFile(list[i], i === 0);
  };
  const bumpDelay = (d: number) => {
    const n = Math.round((delay + d) * 10) / 10;
    setDelayState(n);
    say(`Subtitle delay ${n > 0 ? "+" : ""}${n.toFixed(1)} s${n > 0 ? " (later)" : n < 0 ? " (earlier)" : ""}`);
  };
  const resetDelay = () => {
    setDelayState(0);
    say("Subtitle delay reset");
  };
  const bumpSize = (dir: 1 | -1) => {
    const s = stepSize(prefsRef.current.size, dir);
    savePrefs({ ...prefsRef.current, size: s });
    say(`Subtitle size ${s} %`);
  };
  /** V: on / off (the first track when turning on). */
  const toggle = () => {
    if (!tracks.length) return void pick();
    if (activeId) return setActive(null);
    const first = chooseTrack(tracks) ?? tracks.find((t) => !t.image)?.id;
    if (first) setActive(first);
    else onToast("info", "Only picture subtitles", "This file's subtitles are pictures (PGS or VobSub), which Lastshot cannot show yet.");
  };
  /** The setting behind it all: show subtitles at once when a video has them (on by default). V and the menu still turn them off per video. */
  const setShowByDefault = (on: boolean) => savePrefs({ ...prefsRef.current, on });

  return { tracks, active, lines, delay, size: prefs.size, showByDefault: prefs.on, setShowByDefault, sourceText: SOURCE_TEXT, setActive, loadFile, loadMany, pick, bumpDelay, resetDelay, bumpSize, toggle };
}
