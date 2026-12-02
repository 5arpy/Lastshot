/**
 * Dialogs the Share menu opens from any host (a clip card, the viewer, the
 * editor). One store per window, shown by `ShareHost` (mounted once in the
 * app), so a host only says WHAT to make, never how the window looks.
 */
export interface GifAsk {
  path: string;
  title: string;
  /** Where the part starts and how long it is (the viewer's in-out, else the first seconds). */
  start: number;
  seconds: number;
  /** The whole video's length, seconds. */
  duration: number;
  width: number;
  height: number;
  /** The size limit to aim for, MB (the Share menu's). */
  limitMb: number;
}

let current: GifAsk | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

export const gifAskStore = {
  get: () => current,
  subscribe: (f: () => void) => {
    subs.add(f);
    return () => void subs.delete(f);
  },
  open: (a: GifAsk) => {
    current = a;
    emit();
  },
  close: () => {
    current = null;
    emit();
  },
};

/** Opens the GIF dialog for a video (a part of it when `start`/`seconds` say so). */
export const openGifDialog = (a: GifAsk) => gifAskStore.open(a);

/** The default part for a GIF when nothing is marked: the first `max` seconds (never past the end). */
export function defaultGifPart(duration: number, max = 8): { start: number; seconds: number } {
  const d = Math.max(0.5, duration);
  return { start: 0, seconds: Math.min(d, max) };
}
