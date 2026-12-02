/**
 * Windows media keys and the system volume / lock-screen card (SMTC) through the Media Session API:
 * play, pause, previous, next and seek from the keyboard's media keys, a headset or the taskbar.
 * No hook or low-level input: the browser engine hands the keys over while this tab plays.
 */
import { useEffect, useRef } from "react";

export function useMediaSession(o: { active: boolean; title: string; video: HTMLVideoElement | null; onPrev: () => void; onNext: () => void; onSeek: (t: number) => void }) {
  const cb = useRef(o);
  cb.current = o;
  const { active, title, video } = o;
  useEffect(() => {
    const ms = typeof navigator !== "undefined" ? navigator.mediaSession : undefined;
    if (!ms || !active || !video) return;
    try {
      ms.metadata = new MediaMetadata({ title, artist: "Lastshot" });
    } catch {
      /* no MediaMetadata */
    }
    const set = (a: MediaSessionAction, f: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(a, f);
      } catch {
        /* an action this engine does not know */
      }
    };
    set("play", () => void video.play().catch(() => undefined));
    set("pause", () => video.pause());
    set("previoustrack", () => cb.current.onPrev());
    set("nexttrack", () => cb.current.onNext());
    set("seekbackward", (d) => cb.current.onSeek(Math.max(0, video.currentTime - (d.seekOffset ?? 10))));
    set("seekforward", (d) => cb.current.onSeek(video.currentTime + (d.seekOffset ?? 10)));
    set("seekto", (d) => d.seekTime !== undefined && cb.current.onSeek(d.seekTime));
    const pos = () => {
      try {
        if (Number.isFinite(video.duration) && video.duration > 0) ms.setPositionState({ duration: video.duration, position: Math.min(video.currentTime, video.duration), playbackRate: video.playbackRate || 1 });
      } catch {
        /* out of range while loading */
      }
    };
    const state = () => (ms.playbackState = video.paused ? "paused" : "playing");
    video.addEventListener("play", state);
    video.addEventListener("pause", state);
    video.addEventListener("seeked", pos);
    video.addEventListener("ratechange", pos);
    video.addEventListener("loadedmetadata", pos);
    state();
    pos();
    return () => {
      video.removeEventListener("play", state);
      video.removeEventListener("pause", state);
      video.removeEventListener("seeked", pos);
      video.removeEventListener("ratechange", pos);
      video.removeEventListener("loadedmetadata", pos);
      for (const a of ["play", "pause", "previoustrack", "nexttrack", "seekbackward", "seekforward", "seekto"] as MediaSessionAction[]) set(a, null);
    };
  }, [active, title, video]);
}
