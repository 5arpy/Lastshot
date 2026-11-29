import { useEffect, useState } from "react";
import { lastshot } from "./bridge";

export type MediaDoubleClick = "none" | "fullscreen" | "playpause" | "zoom";

/**
 * The "Double-click on a video or picture" setting (Settings > App): nothing
 * by default. The viewer, the pinned pictures and their grip strip all read it
 * here, so one setting rules them all.
 */
export function useMediaDoubleClick(): MediaDoubleClick {
  const [v, setV] = useState<MediaDoubleClick>("none");
  useEffect(() => {
    let off: (() => void) | undefined;
    let dead = false;
    void lastshot
      .getSettings()
      .then((s) => !dead && setV((s.mediaDoubleClick ?? "none") as MediaDoubleClick))
      .catch(() => undefined);
    void lastshot
      .onSettings((s) => setV((s.mediaDoubleClick ?? "none") as MediaDoubleClick))
      .then((u) => (dead ? u() : (off = u)))
      .catch(() => undefined);
    return () => {
      dead = true;
      off?.();
    };
  }, []);
  return v;
}

/** The action for a double-click, or undefined when the setting is Nothing or Zoom. */
export function dblAction(mode: MediaDoubleClick, fullscreen: () => void, playPause: () => void): (() => void) | undefined {
  return mode === "fullscreen" ? fullscreen : mode === "playpause" ? playPause : undefined;
}

/**
 * What the picture viewer gets as its `onDoubleClick`: the action, nothing at
 * all (a handler that does nothing), or, for "Zoom fit / 100 %", no handler,
 * so the viewer's own zoom toggle runs (fit when zoomed in, 100 % at the
 * cursor when fitted).
 */
export function dblHandler(mode: MediaDoubleClick, fullscreen: () => void, playPause: () => void): (() => void) | undefined {
  if (mode === "zoom") return undefined;
  return dblAction(mode, fullscreen, playPause) ?? (() => undefined);
}
