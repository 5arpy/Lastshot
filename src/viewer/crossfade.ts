/**
 * Crossfade between two songs: the old one's tail goes on playing on a second element, fading out,
 * while the viewer loads the next file and fades it in. The tail is a plain <audio> (its own volume
 * ramp, no audio graph), so a crossfade costs one more decoder for a few seconds.
 */
import { assetUrl } from "../lib/bridge";

/** The next file starts this early, and the old tail lasts this long (ms). Longer than the track: no crossfade. */
export function crossfadeStart(durationS: number, fadeMs: number): number | null {
  const f = fadeMs / 1000;
  if (!(f > 0) || !Number.isFinite(durationS) || durationS < f * 2 + 2) return null;
  return durationS - f;
}

/** Plays `path` from `from` seconds, fading its volume from `volume` to 0 over `ms`; the returned function stops it at once. */
export function playTail(path: string, from: number, ms: number, volume: number, rate = 1): () => void {
  const a = new Audio();
  a.crossOrigin = "anonymous";
  a.preload = "auto";
  a.src = assetUrl(path);
  a.volume = Math.max(0, Math.min(1, volume));
  a.playbackRate = rate;
  let done = false;
  let iv = 0;
  const stop = () => {
    if (done) return;
    done = true;
    window.clearInterval(iv);
    try {
      a.pause();
      a.removeAttribute("src");
      a.load();
    } catch {
      /* already gone */
    }
  };
  const start = () => {
    a.currentTime = from;
    void a.play().catch(stop);
    const t0 = performance.now();
    iv = window.setInterval(() => {
      const k = (performance.now() - t0) / ms;
      if (k >= 1) return stop();
      a.volume = Math.max(0, volume * (1 - k));
    }, 40);
  };
  if (a.readyState >= 1) start();
  else a.addEventListener("loadedmetadata", start, { once: true });
  a.addEventListener("error", stop, { once: true });
  // A safety net: never lives longer than the fade plus a second.
  window.setTimeout(stop, ms + 1500);
  return stop;
}
