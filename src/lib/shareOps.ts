/**
 * Builds what the Share menu needs for a clip, the same in every host: the
 * facts it plans with, and the one handler per verb. A host passes only what
 * is its own (how to copy, how to shrink, how to open the editor).
 */
import type { ShareInput } from "./share";
import { captionText, loadCaptionTemplate } from "./share";
import type { ShareOps } from "../components/ShareMenu";
import { defaultGifPart, openGifDialog } from "./shareUi";
import type { EditorIntent } from "../editor/inbox";

export interface ShareSubject {
  path: string;
  title: string;
  game?: string | null;
  createdMs?: number;
  sizeBytes: number;
  seconds: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  /** Only the clip is a video (a sound or a picture turns the video verbs off). */
  video: boolean;
}

export interface SharePart {
  start: number;
  end: number;
}

export interface ShareHandlers {
  copy: () => void;
  /** Shrink (or copy as it is when it fits) under `limitMb`. */
  shrink: (limitMb: number) => void;
  /** Send to a Discord channel (its index in Settings; -1 opens Settings), shrunk to `limitMb` when it does not fit. Left out where a host cannot send (the rows then hide). */
  discord?: (limitMb: number, channel: number) => void;
  /** Open the editor with the clip: Export… or Make vertical short. */
  edit: (intent: EditorIntent) => void;
  toast: (tone: "ok" | "info" | "err", title: string, body?: string) => void;
  native: boolean;
}

/** The facts of the clip, or of its marked part (its size is estimated by length). */
export function shareInput(s: ShareSubject, limitMb: number, part: SharePart | null | undefined, native: boolean, channels?: string[]): ShareInput {
  const whole = !part || (part.start <= 0.05 && part.end >= s.seconds - 0.05);
  const seconds = whole ? s.seconds : Math.max(0.1, part!.end - part!.start);
  return {
    facts: { sizeBytes: whole ? s.sizeBytes : (s.sizeBytes * seconds) / Math.max(0.1, s.seconds), seconds, width: s.width, height: s.height, fps: s.fps, hasAudio: s.hasAudio },
    limitMb,
    part: !whole,
    video: s.video,
    native,
    channels,
  };
}

export function shareOps(s: ShareSubject, part: SharePart | null | undefined, h: ShareHandlers): ShareOps {
  return {
    copy: () => h.copy(),
    shrink: (mb) => h.shrink(mb),
    discord: h.discord ? (mb, channel) => h.discord!(mb, channel ?? -1) : undefined,
    export: () => h.edit("export"),
    vertical: () => h.edit("vertical"),
    gif: (mb) => {
      const whole = !part || (part.start <= 0.05 && part.end >= s.seconds - 0.05);
      const d = whole ? defaultGifPart(s.seconds) : { start: part!.start, seconds: part!.end - part!.start };
      openGifDialog({ path: s.path, title: s.title, start: d.start, seconds: d.seconds, duration: s.seconds, width: s.width, height: s.height, limitMb: mb });
    },
    caption: () => {
      const text = captionText(loadCaptionTemplate(), { title: s.title, game: s.game, createdMs: s.createdMs, seconds: s.seconds });
      void navigator.clipboard?.writeText(text).then(
        () => h.toast("ok", "Caption copied", text),
        () => h.toast("err", "Could not copy the caption"),
      );
    },
  };
}
