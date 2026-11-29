/**
 * Subtitles and tracks for the viewer: .srt / .vtt next to the file are
 * loaded by name, others by drop or the picker; delay and size are kept.
 * Embedded tracks show only where the WebView exposes them (audio tracks,
 * for instance). Nothing here decodes video: Lastshot ships no ffmpeg.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { fs as files } from "../lib/files";
import { lastshot } from "../lib/bridge";
import { pickMedia, readText } from "./io";
import { baseName, dirOf, stemOf } from "./playlist";
import { activeCues, parseSubs, stepSize, subtitlesNextTo, type Cue } from "./subs";
import { errText } from "../lib/errors";

export interface SubTrack {
  id: string;
  label: string;
  path: string;
  cues: Cue[];
}

const KEY = "lastshot.viewer.subs";
function readPrefs(): { size: number; on: boolean } {
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (o) return { size: typeof o.size === "number" ? o.size : 100, on: o.on !== false };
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
      localStorage.setItem(KEY, JSON.stringify(p));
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
      const names = await files.listDir(dirOf(path)).catch(() => []);
      const found = subtitlesNextTo(path, names.filter((e) => !e.dir));
      const loaded: SubTrack[] = [];
      for (const f of found) {
        try {
          await lastshot.allowMedia([f.path]).catch(() => undefined);
          const cues = parseSubs(await readText(f.path));
          if (cues.length) loaded.push({ id: f.path, label: f.label, path: f.path, cues });
        } catch {
          /* a subtitle that cannot be read is skipped */
        }
      }
      if (mine !== token.current || !loaded.length) return;
      setTracks(loaded);
      if (prefsRef.current.on) setActiveId(loaded[0].id);
    })();
  }, [path, enabled]);

  const loadFile = useCallback(
    async (file: string, activate = true) => {
      try {
        const cues = parseSubs(await readText(file));
        if (!cues.length) return onToast("warn", "No subtitles in that file", `${baseName(file)} has no lines Lastshot can read (it reads .srt, .vtt, .ass and .ssa).`);
        const label = stemOf(file) === stemOf(path) ? "Subtitles" : stemOf(file).replace(stemOf(path), "").replace(/^[. _-]+/, "") || baseName(file);
        setTracks((t) => [...t.filter((x) => x.path !== file), { id: file, label, path: file, cues }]);
        if (activate) {
          setActiveId(file);
          savePrefs({ ...prefsRef.current, on: true });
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
    savePrefs({ ...prefsRef.current, on: id !== null });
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
    if (activeId) setActive(null);
    else setActive(tracks[0].id);
  };

  return { tracks, active, lines, delay, size: prefs.size, setActive, loadFile, loadMany, pick, bumpDelay, resetDelay, bumpSize, toggle };
}
