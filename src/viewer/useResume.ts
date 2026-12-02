/**
 * Resume for the viewer: remembers where each file was left, and on opening
 * either jumps there (always), offers it without stopping playback (ask), or
 * does nothing (never). Rules (short clips, nearly finished) live in resume.ts.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { onPrefsChange } from "./prefs";
import { RESUME_MIN_POSITION, readResume, readResumeMode, resumePoint, writeResume, writeResumeMode, type ResumeEntry, type ResumeExtra, type ResumeMode } from "./resume";

/** What the viewer lends the resume: the file's size, what to remember besides the place, and how to put it back. */
export interface ResumeCtx {
  size: () => number | undefined;
  capture: () => ResumeExtra;
  apply: (e: ResumeExtra) => void;
}

const extraOf = (e: ResumeEntry | undefined): ResumeExtra => (e ? { s: e.s, a: e.a, u: e.u } : {});

export function useResume(video: HTMLVideoElement | null, path: string, say: (m: string) => void, fmt: (t: number) => string, ctx?: ResumeCtx) {
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const [mode, setModeState] = useState<ResumeMode>(readResumeMode);
  const [offer, setOffer] = useState<number | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const sayRef = useRef(say);
  sayRef.current = say;
  const fmtRef = useRef(fmt);
  fmtRef.current = fmt;

  // Settings (or another viewer) changed the choice.
  useEffect(() => onPrefsChange(() => setModeState(readResumeMode())), []);
  const setMode = (m: ResumeMode) => {
    setModeState(m);
    writeResumeMode(m);
    if (m !== "ask") setOffer(null);
  };

  // On opening: act on the saved place. A retry after an error remounts the video for
  // the same file; the choice already made (or offered) is not offered again.
  const handled = useRef<string | null>(null);
  useEffect(() => {
    setOffer(null);
    if (!video) return;
    if (handled.current !== path) handled.current = null;
    let done = false;
    const check = () => {
      if (done || !Number.isFinite(video.duration)) return;
      done = true;
      if (handled.current === path) return;
      handled.current = path;
      if (modeRef.current === "never") return;
      const saved = readResume()[path];
      const pt = resumePoint(saved?.t, video.duration, saved?.d, ctxRef.current?.size(), saved?.z);
      if (pt === null) return;
      if (modeRef.current === "always") {
        video.currentTime = pt;
        ctxRef.current?.apply(extraOf(saved));
        sayRef.current(`Resumed at ${fmtRef.current(pt)}`);
      } else setOffer(pt);
    };
    if (video.readyState >= 1) check();
    else video.addEventListener("loadedmetadata", check, { once: true });
    return () => {
      done = true;
      video.removeEventListener("loadedmetadata", check);
    };
  }, [video, path]);

  // The offer fades after a while, and when the viewer seeks on their own.
  useEffect(() => {
    if (offer === null) return;
    const t = window.setTimeout(() => setOffer(null), 10000);
    return () => window.clearTimeout(t);
  }, [offer]);

  // While watching: remember the place (every 3 s, on pause, on leaving).
  useEffect(() => {
    if (!video) return;
    const save = () => {
      if (modeRef.current === "never") return;
      // Opened and left within a few seconds: keep what was saved before.
      if (video.currentTime < RESUME_MIN_POSITION && !video.ended) return;
      writeResume(path, video.ended ? video.duration : video.currentTime, video.duration, undefined, undefined, { ...ctxRef.current?.capture(), z: ctxRef.current?.size() });
    };
    const iv = window.setInterval(() => !video.paused && save(), 3000);
    video.addEventListener("pause", save);
    video.addEventListener("ended", save);
    return () => {
      window.clearInterval(iv);
      video.removeEventListener("pause", save);
      video.removeEventListener("ended", save);
      save();
    };
  }, [video, path]);

  const accept = useCallback(() => {
    if (offer !== null && video) {
      video.currentTime = offer;
      ctxRef.current?.apply(extraOf(readResume()[path]));
    }
    setOffer(null);
  }, [offer, video, path]);
  const dismiss = useCallback(() => {
    // "Start over" also forgets the old place.
    if (offer !== null) writeResume(path, 0, 1e9);
    setOffer(null);
  }, [offer, path]);

  return { mode, setMode, offer, accept, dismiss };
}
